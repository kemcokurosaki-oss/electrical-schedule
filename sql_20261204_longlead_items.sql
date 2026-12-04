-- 電気工程表：資材部の「電気品の納期遅れ対応リスト.xlsx」を取り込む表（2026-12-04）
-- 東京のプロジェクト（今の本番）の SQL Editor で実行する
--   ・Excel の1行＝1行。工番・機械はExcelのまま持ち、電気工程表の機械への紐づけは画面で行う
--   ・取り込みは「全部置き換え」。denki_longlead_replace(rows) を1回呼ぶ（途中で失敗したら元のまま）
--   ・読むのはログインした人、書くのは編集者（is_core_admin：黒崎・森村・常務）。ほかの denki_* の表と同じ

create table if not exists public.denki_longlead_items (
  id              bigint generated always as identity primary key,
  row_no          integer,        -- Excel の No.
  category        text,           -- 分類（例「3 納期NG代替品」）
  project_number  text,           -- 工事番号
  customer_name   text,           -- 客先名
  machine         text,           -- 機械（Excel の表記のまま）
  unit            text,           -- ユニット
  serial_no       text,           -- 通番
  item_name       text,           -- 品名
  model           text,           -- 寸法・型式
  comment         text,           -- コメント
  quantity        text,           -- 数量
  supplier        text,           -- 発注先
  due_text        text,           -- 納期（Excel の表示のまま。例「2026/12/下旬」）
  due_date        date,           -- 納期を日付にしたもの（初旬=10日・中旬=20日・下旬=月末。読めなければ null）
  status_note     text,           -- 状況・対応
  source_file     text,           -- 取り込んだファイル名
  imported_at     timestamptz not null default now(),
  imported_by     text
);
create index if not exists denki_longlead_items_pn on public.denki_longlead_items (project_number);

alter table public.denki_longlead_items enable row level security;
drop policy if exists m365_denki_longlead_items_read  on public.denki_longlead_items;
drop policy if exists m365_denki_longlead_items_write on public.denki_longlead_items;
create policy m365_denki_longlead_items_read  on public.denki_longlead_items for select to authenticated using (true);
create policy m365_denki_longlead_items_write on public.denki_longlead_items for all to authenticated
  using (is_core_admin()) with check (is_core_admin());
revoke all on public.denki_longlead_items from anon;
grant select, insert, update, delete on public.denki_longlead_items to authenticated;

-- 全部置き換え（呼んだ人の権限で動く＝RLS がそのまま効く。編集者以外は何も変わらない）
create or replace function public.denki_longlead_replace(p_rows jsonb, p_file text)
returns integer
language plpgsql
security invoker
set search_path = public
as $$
declare n integer;
begin
  if not is_core_admin() then
    raise exception '長納期品リストを取り込む権限がありません';
  end if;
  delete from denki_longlead_items where true;
  insert into denki_longlead_items (row_no, category, project_number, customer_name, machine, unit, serial_no,
    item_name, model, comment, quantity, supplier, due_text, due_date, status_note, source_file, imported_by)
  select r.row_no, r.category, r.project_number, r.customer_name, r.machine, r.unit, r.serial_no,
    r.item_name, r.model, r.comment, r.quantity, r.supplier, r.due_text, r.due_date, r.status_note,
    p_file, auth.jwt() ->> 'email'
  from jsonb_to_recordset(p_rows) as r(row_no integer, category text, project_number text, customer_name text,
    machine text, unit text, serial_no text, item_name text, model text, comment text, quantity text,
    supplier text, due_text text, due_date date, status_note text);
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke execute on function public.denki_longlead_replace(jsonb, text) from public, anon;
grant execute on function public.denki_longlead_replace(jsonb, text) to authenticated;

-- 確認（RLS が有効で、ポリシーが2つあれば OK。件数は取り込むまで 0）
select relrowsecurity from pg_class where relname = 'denki_longlead_items';
select policyname, cmd from pg_policies where tablename = 'denki_longlead_items';
select count(*) from denki_longlead_items;
