-- =============================================================
-- ごはん帖  テーブル定義（Supabase / Postgres）
-- レシピアプリと同じSupabaseプロジェクトで実行します。
--   家族のメンバー表（members）と is_member()・set_updated() は
--   レシピアプリの 001_schema.sql で作成済みのものをそのまま使います。
-- 使い方：SQL Editor → このファイルを貼り付けて Run（1回だけ）
-- =============================================================

-- -------------------------------------------------------------
-- meals：1食（1人分の献立 = 写真1枚）
--   dishes は料理の一覧： [{"name":"肉じゃが","cat":"主菜"}, ...]
--   photo_path は写真の置き場所（拡張子なし）
--     本体  : <photo_path>.jpg
--     縮小版: <photo_path>_t.jpg （一覧用）
-- -------------------------------------------------------------
create table public.meals (
  id          uuid primary key default gen_random_uuid(),
  eaten_on    date not null default current_date,
  photo_path  text,
  dishes      jsonb not null default '[]'::jsonb
              check (jsonb_typeof(dishes) = 'array'),
  comment     text,
  created_at  timestamptz not null default now(),
  created_by  uuid default auth.uid(),   -- 記録した人（members.user_id）
  updated_at  timestamptz not null default now(),
  updated_by  uuid default auth.uid()
);
create index meals_eaten_on_idx on public.meals (eaten_on desc);

create trigger meals_set_updated
  before update on public.meals
  for each row execute function public.set_updated();

-- 料理ごとの回数・最後に食べた日（あとでClaudeで分析するときなどに使う）
create view public.meal_dish_stats
with (security_invoker = true)
as
select
  d->>'name'          as dish_name,
  max(d->>'cat')      as category,
  count(*)            as times,
  max(m.eaten_on)     as last_eaten_on
from public.meals m
cross join lateral jsonb_array_elements(m.dishes) d
group by d->>'name';

-- -------------------------------------------------------------
-- アクセス制限：家族（members）だけが読み書き・削除できる
-- -------------------------------------------------------------
alter table public.meals enable row level security;

create policy meals_all on public.meals
  for all to authenticated
  using (public.is_member()) with check (public.is_member());

-- -------------------------------------------------------------
-- 写真の保存場所：非公開バケット meal-photos
-- -------------------------------------------------------------
insert into storage.buckets (id, name, public)
values ('meal-photos', 'meal-photos', false)
on conflict (id) do nothing;

create policy meal_photos_select on storage.objects
  for select to authenticated
  using (bucket_id = 'meal-photos' and public.is_member());

create policy meal_photos_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'meal-photos' and public.is_member());

create policy meal_photos_update on storage.objects
  for update to authenticated
  using (bucket_id = 'meal-photos' and public.is_member())
  with check (bucket_id = 'meal-photos' and public.is_member());

create policy meal_photos_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'meal-photos' and public.is_member());
