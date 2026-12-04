-- 電気工程表：長納期品リストをアプリで編集できるようにする（2026-12-04）
-- 東京のプロジェクト（今の本番）の SQL Editor で実行する（sql_20261204_longlead_items.sql の後）
--   ・編集できる人 ＝ 今の3人（is_core_admin）＋ 管理画面で登録した人（denki_longlead_editors。資材課の人など）
--   ・登録・削除できるのは3人だけ。登録された人も、長納期品リスト以外の表は今までどおり見るだけ
--   ・Excel からの全部置き換え（denki_longlead_replace）は今までどおり3人だけ
--   ・外注先のログイン（is_contractor）は、この2つの表を読めない

-- 編集できる人
create table if not exists public.denki_longlead_editors (
  email     text primary key,     -- 小文字で入れる
  name      text,
  added_at  timestamptz not null default now(),
  added_by  text
);
alter table public.denki_longlead_editors enable row level security;
drop policy if exists m365_denki_longlead_editors_read  on public.denki_longlead_editors;
drop policy if exists m365_denki_longlead_editors_write on public.denki_longlead_editors;
drop policy if exists contractor_default_deny on public.denki_longlead_editors;
create policy m365_denki_longlead_editors_read  on public.denki_longlead_editors for select to authenticated using (true);
create policy m365_denki_longlead_editors_write on public.denki_longlead_editors for all to authenticated
  using (is_core_admin()) with check (is_core_admin());
create policy contractor_default_deny on public.denki_longlead_editors as restrictive to authenticated using (not is_contractor());
revoke all on public.denki_longlead_editors from anon;
grant select, insert, update, delete on public.denki_longlead_editors to authenticated;

-- 長納期品リストを編集できるか
create or replace function public.is_longlead_editor()
returns boolean
language sql stable security definer
set search_path = public
as $$
  select is_core_admin() or exists (
    select 1 from denki_longlead_editors e
    where e.email = lower(coalesce(auth.jwt() ->> 'email', ''))
  );
$$;
revoke execute on function public.is_longlead_editor() from public, anon;
grant execute on function public.is_longlead_editor() to authenticated;

-- 長納期品：最後に直した日時・人（ほかの人と同時に直したときの上書きを防ぐ）
alter table public.denki_longlead_items add column if not exists updated_at timestamptz not null default now();
alter table public.denki_longlead_items add column if not exists updated_by text;

drop policy if exists m365_denki_longlead_items_write on public.denki_longlead_items;
drop policy if exists contractor_default_deny on public.denki_longlead_items;
create policy m365_denki_longlead_items_write on public.denki_longlead_items for all to authenticated
  using (is_longlead_editor()) with check (is_longlead_editor());
create policy contractor_default_deny on public.denki_longlead_items as restrictive to authenticated using (not is_contractor());

-- 確認（ポリシーが editors に3つ、items に3つあれば OK）
select tablename, policyname, cmd, permissive from pg_policies
where tablename in ('denki_longlead_editors', 'denki_longlead_items') order by tablename, policyname;
