// =============================================================
// ごはん帖：毎日のごはんを写真で残して、献立のヒントにする
// （家族のレシピアプリと同じSupabaseプロジェクト・同じ家族メンバーで使う）
// =============================================================
import { createClient } from 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm';
import { SUPABASE_URL, SUPABASE_KEY } from './config.js';

const APP_VERSION = '1.1.0';
const CATS = ['主菜', '副菜', '汁物', 'ご飯・麺・パン', 'おやつ', 'その他'];
const SLOTS = ['朝', '昼', '間食', '晩'];      // 1日の中での並び順
const RECIPE_APP = '../family-recipe/';       // 定番レシピアプリの場所
const BUCKET = 'meal-photos';
const CACHE_KEY = 'gohan-cho-cache-v1';
const VIEW_KEY = 'gohan-cho-view';
const STALE_DAYS = 14;          // 「しばらく作っていない」とみなす日数
const DAY_START_HOUR = 4;       // 午前4時までは前の日として扱う

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { flowType: 'pkce', detectSessionInUrl: true, persistSession: true, autoRefreshToken: true },
});

const $ = s => document.querySelector(s);
const app = $('#app');
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uuid = () => crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2);

const state = {
  session: null, me: null, members: [], meals: [], recipes: [], loaded: false,
  q: '', cat: '', who: '',
  view: (() => { try { return localStorage.getItem(VIEW_KEY) || 'photo'; } catch { return 'photo'; } })(),
};
let draft = null;               // 入力・編集中のデータ
const signed = {};              // 写真の場所 → { url, exp }

// ---------------------------------------------------------------
// 日付
// ---------------------------------------------------------------
const W = '日月火水木金土';
function today() {
  const d = new Date();
  if (d.getHours() < DAY_START_HOUR) d.setDate(d.getDate() - 1);
  return d.toLocaleDateString('sv');
}
const fmtDate = s => { const d = new Date(s + 'T00:00'); return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日（${W[d.getDay()]}）`; };
// 登録した時刻から 朝・昼・晩 を決める（4〜10時台:朝 11〜15時台:昼 それ以外:晩）
function autoSlot() { const h = new Date().getHours(); return h >= 4 && h < 11 ? '朝' : h >= 11 && h < 16 ? '昼' : '晩'; }
const slotOrder = s => { const i = SLOTS.indexOf(s); return i < 0 ? 9 : i; };
const daysAgo = s => Math.round((new Date(today() + 'T00:00') - new Date(s + 'T00:00')) / 864e5);
const agoText = n => n <= 0 ? '今日' : n === 1 ? '昨日' : n < 30 ? `${n}日前` : n < 365 ? `${Math.floor(n / 30)}か月前` : `${Math.floor(n / 365)}年前`;

// ---------------------------------------------------------------
// データの読み込み
// ---------------------------------------------------------------
async function fetchAllMeals() {
  const out = [];
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from('meals').select('*')
      .order('eaten_on', { ascending: false }).order('created_at', { ascending: false })
      .range(from, from + 999);
    if (error) throw error;
    out.push(...data);
    if (data.length < 1000) return out;
  }
}

async function loadAll() {
  const [m, meals, r] = await Promise.all([
    sb.from('members').select('*'),
    fetchAllMeals(),
    sb.from('recipes').select('id, title, category').is('deleted_at', null),
  ]);
  if (m.error) throw m.error;
  state.recipes = r.error ? [] : r.data;
  state.members = m.data;
  state.meals = meals.map(x => ({ ...x, dishes: Array.isArray(x.dishes) ? x.dishes : [] }))
    .sort((a, b) => b.eaten_on.localeCompare(a.eaten_on) || slotOrder(a.meal_slot) - slotOrder(b.meal_slot)
      || String(a.created_at).localeCompare(String(b.created_at)));
  const email = (state.session?.user?.email ?? '').toLowerCase();
  state.me = state.members.find(x => x.email.toLowerCase() === email) ?? state.me;
  try { localStorage.setItem(CACHE_KEY, JSON.stringify({ members: state.members, meals: state.meals, me: state.me, recipes: state.recipes })); } catch {}
}
function loadCache() { try { return JSON.parse(localStorage.getItem(CACHE_KEY)); } catch { return null; } }

// 定番レシピを料理名で探す（全角半角・空白の違いは無視）
const norm = s => String(s ?? '').normalize('NFKC').replace(/\s/g, '').toLowerCase();
const recipeByName = name => { const k = norm(name); return k ? state.recipes.find(r => norm(r.title) === k) : null; };
const recipeById = id => state.recipes.find(r => r.id === id);
const memberName = uid => state.members.find(m => m.user_id === uid)?.display_name ?? '';
const photoFull = p => p ? `${p}.jpg` : '';
const photoThumb = p => p ? `${p}_t.jpg` : '';

// 料理ごとの回数・最後に食べた日（家族全員の記録から）
function dishStats() {
  const map = new Map();
  for (const m of state.meals) for (const d of m.dishes) {
    const k = (d.name || '').trim(); if (!k) continue;
    const s = map.get(k) || { name: k, cat: d.cat, n: 0, last: '0000-00-00' };
    s.n++; if (m.eaten_on > s.last) { s.last = m.eaten_on; s.cat = d.cat; }
    map.set(k, s);
  }
  return map;
}

// ---------------------------------------------------------------
// 写真：非公開バケットなので、一時的なURLを発行して表示する
// ---------------------------------------------------------------
async function hydrateImages(root = app) {
  const imgs = [...root.querySelectorAll('img[data-path]')];
  const now = Date.now();
  const need = [...new Set(imgs.map(i => i.dataset.path))].filter(p => !signed[p] || signed[p].exp < now + 6e5);
  for (let i = 0; i < need.length; i += 100) {
    const { data, error } = await sb.storage.from(BUCKET).createSignedUrls(need.slice(i, i + 100), 60 * 60 * 6);
    if (error) { console.warn(error); break; }
    for (const x of data) if (x.signedUrl) signed[x.path] = { url: x.signedUrl, exp: now + 6 * 36e5 };
  }
  for (const img of imgs) { const s = signed[img.dataset.path]; if (s && img.src !== s.url) img.src = s.url; }
}

function resizeImage(file, max, quality) {
  return new Promise((res, rej) => {
    const u = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const r = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * r); c.height = Math.round(img.naturalHeight * r);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      URL.revokeObjectURL(u);
      c.toBlob(b => b ? res(b) : rej(new Error('写真を変換できませんでした')), 'image/jpeg', quality);
    };
    img.onerror = () => { URL.revokeObjectURL(u); rej(new Error('写真を読み込めませんでした')); };
    img.src = u;
  });
}

// ---------------------------------------------------------------
// 起動とログイン（レシピアプリと同じ仕組み）
// ---------------------------------------------------------------
async function start() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('./sw.js').catch(() => {});
  window.addEventListener('hashchange', route);
  if (SUPABASE_URL.includes('YOUR-PROJECT')) {
    app.innerHTML = `<div class="center"><h1>設定が必要です</h1><p>js/config.js に SupabaseのURLとキーを書いてください。</p></div>`;
    return;
  }
  const { data: { session } } = await sb.auth.getSession();
  if (new URLSearchParams(location.search).has('code')) history.replaceState(null, '', location.pathname + location.hash);
  sb.auth.onAuthStateChange((event, s) => { state.session = s; if (event === 'SIGNED_OUT') renderLogin(); });
  state.session = session;
  if (!session) { renderLogin(); return; }
  await afterLogin();
}

async function afterLogin() {
  const cached = loadCache();
  if (cached) { Object.assign(state, cached); state.loaded = true; route(); }
  else app.innerHTML = '<div class="center"><p>読み込み中…</p></div>';
  try {
    const email = (state.session.user.email ?? '').toLowerCase();
    const { data, error } = await sb.from('members').select('*');
    if (error) throw error;
    const me = data.find(m => m.email.toLowerCase() === email);
    if (!me) { renderNotMember(state.session.user.email); return; }
    if (!me.user_id) await sb.from('members').update({ user_id: state.session.user.id }).eq('email', me.email);
    await loadAll();
    const wasLoaded = state.loaded;
    state.loaded = true;
    if (!(wasLoaded && /^#\/(new|edit)/.test(location.hash))) route();   // 入力中は描き直さない
  } catch (e) {
    console.warn(e);
    if (cached) toast('オフラインのため、保存済みのデータを表示しています');
    else app.innerHTML = `<div class="center"><p>読み込めませんでした。電波の良いところでもう一度開いてください。</p><button class="btn" onclick="location.reload()">再読み込み</button></div>`;
  }
}

function renderLogin() {
  app.innerHTML = `<div class="center"><h1>ごはん<span style="color:var(--acc)">帖</span></h1>
    <p>毎日のごはんを写真で残して、<br>献立のヒントにするアプリです。</p>
    <button class="btn pri big" id="login">Googleでログイン</button></div>`;
  $('#login').onclick = () => sb.auth.signInWithOAuth({ provider: 'google', options: { redirectTo: location.origin + location.pathname } });
}

function renderNotMember(email) {
  app.innerHTML = `<div class="center"><h1>このアカウントは登録されていません</h1>
    <p>${esc(email)} は、家族のメンバーに登録されていません。</p><button class="btn" id="logout">ログアウト</button></div>`;
  $('#logout').onclick = logout;
}

async function logout() {
  await sb.auth.signOut();
  try { localStorage.removeItem(CACHE_KEY); } catch {}
  Object.assign(state, { session: null, loaded: false, meals: [] });
  renderLogin();
}

// ---------------------------------------------------------------
// 画面の切り替え  #/  #/new  #/m/<id>  #/edit/<id>
// ---------------------------------------------------------------
function route() {
  if (!state.session) { renderLogin(); return; }
  if (!state.loaded) return;
  const h = location.hash;
  let m;
  if (h === '#/new') { if (!draft || draft.id) draft = newDraft(); viewForm(); }
  else if ((m = h.match(/^#\/edit\/(.+)$/))) {
    const meal = state.meals.find(x => x.id === m[1]);
    if (!meal) return go('#/');
    if (!draft || draft.id !== meal.id) draft = editDraft(meal);
    viewForm();
  }
  else if ((m = h.match(/^#\/m\/(.+)$/))) viewDetail(m[1]);
  else viewList();
  hydrateImages();
}
const go = h => { if (location.hash === h) route(); else location.hash = h; scrollTo(0, 0); };

// ---------------------------------------------------------------
// 一覧（写真／料理名だけ を切り替え）
// ---------------------------------------------------------------
function viewList() {
  draft = null;
  const q = state.q.trim().toLowerCase();
  const hit = state.meals.filter(m =>
    (!state.who || m.created_by === state.who) &&
    (!state.cat || m.dishes.some(d => d.cat === state.cat)) &&
    (!q || m.dishes.some(d => (d.name || '').toLowerCase().includes(q)) || (m.comment || '').toLowerCase().includes(q)));
  const days = [];
  for (const m of hit) { const g = days.at(-1); g && g.date === m.eaten_on ? g.items.push(m) : days.push({ date: m.eaten_on, items: [m] }); }

  const stale = [...dishStats().values()]
    .filter(s => daysAgo(s.last) >= STALE_DAYS && (!state.cat || s.cat === state.cat))
    .sort((a, b) => b.n - a.n || a.last.localeCompare(b.last)).slice(0, 10);

  const showWho = state.members.length > 1;
  const photoView = state.view === 'photo';
  const dishLabel = m => m.dishes.map(d => d.name).join('・') || '（料理名なし）';

  const dayHtml = g => photoView
    ? `<div class="grid">${g.items.map(m => `<button class="tile" data-id="${m.id}" aria-label="${esc(dishLabel(m))}">
        ${m.photo_path ? `<img data-path="${esc(photoThumb(m.photo_path))}" alt="" loading="lazy">` : ''}
        ${showWho && !state.who ? `<span class="who">${esc(memberName(m.created_by))}</span>` : ''}
        ${m.meal_slot ? `<span class="slot">${esc(m.meal_slot)}</span>` : ''}
        <span class="cap">${esc(dishLabel(m))}</span></button>`).join('')}</div>`
    : `<ul class="rows">${g.items.map(m => `<li><button class="row" data-id="${m.id}">
        <span class="who"><b>${esc(m.meal_slot || '')}</b>${showWho ? esc(memberName(m.created_by)) : ''}</span>
        <span class="names">${m.dishes.length ? m.dishes.map(d => `${esc(d.name)}<small>${esc(d.cat)}</small>`).join('') : '（料理名なし）'}</span>
        ${m.comment ? `<span class="cmt">${esc(m.comment)}</span>` : ''}</button></li>`).join('')}</ul>`;

  app.innerHTML = `
  <header class="top"><h1>ごはん<span>帖</span></h1><span class="count">${state.meals.length}食</span></header>
  <div class="search">
    <input id="q" type="search" placeholder="料理名・コメントで探す" value="${esc(state.q)}">
    <div class="seg" role="group" aria-label="表示の切り替え">
      <button data-view="photo" aria-pressed="${photoView}">写真</button><button data-view="text" aria-pressed="${!photoView}">料理名</button>
    </div>
  </div>
  <div class="chips">${['', ...CATS].map(c => `<button class="chip" data-cat="${c}" aria-pressed="${state.cat === c}">${c || 'すべて'}</button>`).join('')}</div>
  ${showWho ? `<div class="chips">${[{ user_id: '', display_name: 'みんな' }, ...state.members.filter(m => m.user_id)].map(m =>
      `<button class="chip" data-who="${m.user_id}" aria-pressed="${state.who === m.user_id}">${esc(m.display_name)}</button>`).join('')}</div>` : ''}
  ${stale.length && !q ? `<div class="hint"><h3>しばらく作っていない料理</h3><div class="chips">${stale.map(s =>
      `<button class="chip" data-q="${esc(s.name)}">${esc(s.name)}<small>${agoText(daysAgo(s.last))}・${s.n}回</small></button>`).join('')}</div></div>` : ''}
  ${days.length ? days.map(g => `<section class="day"><h2>${fmtDate(g.date)}<small>${agoText(daysAgo(g.date))}</small></h2>${dayHtml(g)}</section>`).join('')
    : `<div class="empty">${state.meals.length ? '<b>見つかりませんでした</b>検索語や分類を変えてみてください'
      : '<b>まだ記録がありません</b>右下の「＋ 記録する」から、今日のごはんの写真を登録しましょう'}</div>`}
  <div class="note">${esc(state.me?.display_name ?? '')}でログイン中・v${APP_VERSION}<button class="btn" id="logout">ログアウト</button></div>
  <button class="fab" id="new">＋ 記録する</button>`;

  const qi = $('#q');
  qi.oninput = () => { state.q = qi.value; const p = qi.selectionStart; viewList(); hydrateImages(); const n = $('#q'); n.focus(); n.setSelectionRange(p, p); };
  app.querySelectorAll('[data-view]').forEach(b => b.onclick = () => {
    state.view = b.dataset.view; try { localStorage.setItem(VIEW_KEY, state.view); } catch {}
    viewList(); hydrateImages();
  });
  app.querySelectorAll('[data-cat]').forEach(b => b.onclick = () => { state.cat = b.dataset.cat; viewList(); hydrateImages(); });
  app.querySelectorAll('[data-who]').forEach(b => b.onclick = () => { state.who = b.dataset.who; viewList(); hydrateImages(); });
  app.querySelectorAll('[data-q]').forEach(b => b.onclick = () => { state.q = b.dataset.q; viewList(); hydrateImages(); });
  app.querySelectorAll('[data-id]').forEach(b => b.onclick = () => go(`#/m/${b.dataset.id}`));
  $('#new').onclick = () => { draft = newDraft(); go('#/new'); };
  $('#logout').onclick = () => confirmBox('ログアウトしますか？', 'ログアウト', logout);
}

// ---------------------------------------------------------------
// 詳細
// ---------------------------------------------------------------
function viewDetail(id) {
  const m = state.meals.find(x => x.id === id);
  if (!m) return go('#/');
  const st = dishStats();
  const who = memberName(m.created_by);
  app.innerHTML = `<div class="bar"><button class="btn" id="back">← 一覧</button><h1></h1></div>
  <div class="detail">
    ${m.photo_path ? `<img class="hero" data-path="${esc(photoFull(m.photo_path))}" alt="">` : ''}
    <div class="date">${fmtDate(m.eaten_on)}${m.meal_slot ? `・${esc(m.meal_slot)}` : ''}${who ? `・${esc(who)}` : ''}</div>
    <ul class="dlist">${m.dishes.map(d => { const s = st.get((d.name || '').trim());
      const r = d.recipe_id && recipeById(d.recipe_id);
      return `<li><span class="cat">${esc(d.cat)}</span><span>${esc(d.name)}${r ? `<a class="rlink" href="${RECIPE_APP}#/r/${r.id}">レシピを見る</a>` : ''}</span>${s && s.n > 1 ? `<button class="past chip" data-q="${esc(d.name)}">これまで${s.n}回</button>` : ''}</li>`; }).join('')}</ul>
    ${m.comment ? `<div class="comment">${esc(m.comment)}</div>` : ''}
    <div class="actions"><button class="btn pri" id="edit">編集</button><button class="btn" id="again">この献立をもう一度記録</button><button class="btn del" id="rm">削除</button></div>
  </div>`;
  $('#back').onclick = () => go('#/');
  $('#edit').onclick = () => { draft = editDraft(m); go(`#/edit/${m.id}`); };
  $('#again').onclick = () => { draft = newDraft(); draft.dishes = m.dishes.map(d => ({ ...d })); go('#/new'); };
  $('#rm').onclick = () => confirmBox('この記録を削除しますか？写真も消え、元に戻せません。', '削除する', () => removeMeal(m));
  app.querySelectorAll('[data-q]').forEach(b => b.onclick = () => { state.q = b.dataset.q; go('#/'); });
}

// ---------------------------------------------------------------
// 入力・編集
// ---------------------------------------------------------------
const newDraft = () => ({ id: null, date: today(), slot: autoSlot(), dishes: [{ name: '', cat: '主菜' }], comment: '', photo_path: null, orig_path: null, file: null, preview: null });
const editDraft = m => ({ id: m.id, date: m.eaten_on, slot: m.meal_slot || '', dishes: m.dishes.length ? m.dishes.map(d => ({ ...d })) : [{ name: '', cat: '主菜' }],
  comment: m.comment || '', photo_path: m.photo_path, orig_path: m.photo_path, file: null, preview: null });

function viewForm() {
  const d = draft, isEdit = !!d.id;
  const names = [...new Set([...dishStats().keys(), ...state.recipes.map(r => r.title)])];
  const photoHtml = d.preview ? `<img src="${d.preview}" alt="選んだ写真">`
    : d.photo_path ? `<img data-path="${esc(photoFull(d.photo_path))}" alt="今の写真">` : '<span>写真はまだありません</span>';
  app.innerHTML = `<div class="bar"><button class="btn" id="cancel">キャンセル</button><h1>${isEdit ? '記録を編集' : 'ごはんを記録'}</h1><button class="btn pri" id="save">保存</button></div>
  <div class="photo">${photoHtml}</div>
  <div class="photo-btns">
    <button class="btn" id="camBtn">カメラで撮る</button><button class="btn" id="libBtn">写真から選ぶ</button>
    ${d.preview || d.photo_path ? '<button class="rmphoto" id="rmPhoto">写真を外す</button>' : ''}
  </div>
  <label class="f" for="date">日付</label><input class="in" type="date" id="date" value="${d.date}">
  <div class="seg slots" role="group" aria-label="朝・昼・晩・間食">${['朝', '昼', '晩', '間食'].map(s =>
    `<button data-slot="${s}" aria-pressed="${d.slot === s}">${s}</button>`).join('')}</div>
  <label class="f">料理名と分類</label>
  <div id="dishes">${d.dishes.map((x, i) => `<div class="dish">
    <input class="in" list="names" data-i="${i}" data-k="name" value="${esc(x.name)}" placeholder="例：肉じゃが" enterkeyhint="next">
    <select class="in" data-i="${i}" data-k="cat">${CATS.map(c => `<option ${c === x.cat ? 'selected' : ''}>${c}</option>`).join('')}</select>
    <button data-rm="${i}" aria-label="この料理を消す" ${d.dishes.length < 2 ? 'disabled' : ''}>×</button>
    <div class="linkbox" data-lb="${i}">${linkHtml(x, i)}</div></div>`).join('')}</div>
  <datalist id="names">${names.map(n => `<option value="${esc(n)}">`).join('')}</datalist>
  <button class="add" id="addDish">＋ 料理を追加</button>
  <label class="f" for="comment">コメント</label>
  <textarea class="in" id="comment" placeholder="味付け・家族の反応・次はこうしたい など">${esc(d.comment)}</textarea>`;

  const sync = () => {
    d.date = $('#date').value || today();
    d.comment = $('#comment').value;
    app.querySelectorAll('#dishes [data-k]').forEach(el => d.dishes[el.dataset.i][el.dataset.k] = el.value);
  };
  // 料理名を入れたとき：前に入れたことのある料理なら分類も前回と同じに、
  // 定番レシピと同じ名前なら「つくった」連携を付ける
  app.querySelectorAll('#dishes input[data-k=name]').forEach(el => el.onchange = () => {
    sync();
    const x = d.dishes[el.dataset.i];
    const s = dishStats().get(x.name.trim());
    const r = recipeByName(x.name);
    if (s) x.cat = s.cat; else if (r && CATS.includes(r.category)) x.cat = r.category;
    x.recipe_id = r ? r.id : null;
    el.nextElementSibling.value = x.cat;
    app.querySelector(`[data-lb="${el.dataset.i}"]`).innerHTML = linkHtml(x, el.dataset.i);
  });
  $('#dishes').addEventListener('change', e => {
    const cb = e.target.closest('[data-link]'); if (!cb) return;
    sync();
    const x = d.dishes[cb.dataset.link];
    x.recipe_id = cb.checked ? recipeByName(x.name)?.id ?? null : null;
  });
  app.querySelectorAll('[data-slot]').forEach(b => b.onclick = () => {
    sync(); d.slot = d.slot === b.dataset.slot ? '' : b.dataset.slot;
    app.querySelectorAll('[data-slot]').forEach(x => x.setAttribute('aria-pressed', x.dataset.slot === d.slot));
  });
  $('#camBtn').onclick = () => { sync(); $('#cam').click(); };
  $('#libBtn').onclick = () => { sync(); $('#lib').click(); };
  if ($('#rmPhoto')) $('#rmPhoto').onclick = () => { sync(); clearPick(); d.photo_path = null; viewForm(); };
  $('#addDish').onclick = () => {
    sync(); d.dishes.push({ name: '', cat: '副菜' }); viewForm(); hydrateImages();
    app.querySelectorAll('#dishes input[data-k=name]')[d.dishes.length - 1].focus();
  };
  app.querySelectorAll('[data-rm]').forEach(b => b.onclick = () => { sync(); d.dishes.splice(+b.dataset.rm, 1); viewForm(); hydrateImages(); });
  $('#cancel').onclick = () => { clearPick(); const id = d.id; draft = null; go(id ? `#/m/${id}` : '#/'); };
  $('#save').onclick = e => { sync(); saveMeal(e.currentTarget); };
}

function linkHtml(x, i) {
  const r = recipeByName(x.name);
  return r ? `<label class="link"><input type="checkbox" data-link="${i}" ${x.recipe_id === r.id ? 'checked' : ''}>
    定番レシピ「${esc(r.title)}」に「つくった」を付ける</label>` : '';
}

function clearPick() {
  if (draft?.preview) URL.revokeObjectURL(draft.preview);
  if (draft) { draft.preview = null; draft.file = null; }
}

async function onPick(e) {
  const f = e.target.files[0]; e.target.value = '';
  if (!f || !draft) return;
  clearPick();
  draft.file = f;
  draft.preview = URL.createObjectURL(f);
  viewForm(); hydrateImages();
}
$('#cam').onchange = onPick;
$('#lib').onchange = onPick;

async function saveMeal(btn) {
  const d = draft;
  const dishes = d.dishes.map(x => {
    const name = x.name.trim();
    const r = x.recipe_id && recipeByName(name)?.id === x.recipe_id;   // 名前を変えたら連携は外れる
    return r ? { name, cat: x.cat, recipe_id: x.recipe_id } : { name, cat: x.cat };
  }).filter(x => x.name);
  if (!d.file && !d.photo_path && !dishes.length) { toast('写真か料理名を入れてください'); return; }
  if (!navigator.onLine) { toast('オフラインでは保存できません。電波の良いところでもう一度お試しください'); return; }
  btn.disabled = true; btn.textContent = '保存中…';
  try {
    const id = d.id || uuid();
    let path = d.photo_path;
    if (d.file) {
      btn.textContent = '写真を保存中…';
      const [full, thumb] = await Promise.all([resizeImage(d.file, 1600, 0.85), resizeImage(d.file, 480, 0.8)]);
      path = `${id}/${uuid()}`;
      for (const [name, blob] of [[photoFull(path), full], [photoThumb(path), thumb]]) {
        const up = await sb.storage.from(BUCKET).upload(name, blob, { contentType: 'image/jpeg' });
        if (up.error) throw up.error;
      }
    }
    const { error } = await sb.from('meals').upsert({ id, eaten_on: d.date, meal_slot: d.slot || null, photo_path: path, dishes, comment: d.comment.trim() || null });
    if (error) throw error;
    if (d.orig_path && d.orig_path !== path) await sb.storage.from(BUCKET).remove([photoFull(d.orig_path), photoThumb(d.orig_path)]);
    clearPick(); draft = null;
    await loadAll();
    go(`#/m/${id}`);
  } catch (err) {
    console.warn(err);
    toast('保存できませんでした：' + (err.message || err));
    btn.disabled = false; btn.textContent = '保存';
  }
}

async function removeMeal(m) {
  if (!navigator.onLine) { toast('オフラインでは削除できません'); return; }
  try {
    const { error } = await sb.from('meals').delete().eq('id', m.id);
    if (error) throw error;
    if (m.photo_path) await sb.storage.from(BUCKET).remove([photoFull(m.photo_path), photoThumb(m.photo_path)]);
    await loadAll();
    go('#/');
  } catch (err) { toast('削除できませんでした：' + (err.message || err)); }
}

// ---------------------------------------------------------------
// 小物
// ---------------------------------------------------------------
function confirmBox(msg, okLabel, ok) {
  const md = $('#modal');
  md.innerHTML = `<div class="modal"><div><p>${esc(msg)}</p><div class="actions"><button class="btn" id="mn">やめる</button><button class="btn pri" id="my">${esc(okLabel)}</button></div></div></div>`;
  $('#mn').onclick = () => md.innerHTML = '';
  $('#my').onclick = () => { md.innerHTML = ''; ok(); };
}
function toast(msg) {
  const md = $('#modal');
  md.innerHTML = `<div class="modal"><div><p>${esc(msg)}</p><div class="actions"><button class="btn pri" id="mok">OK</button></div></div></div>`;
  $('#mok').onclick = () => md.innerHTML = '';
}

start();
