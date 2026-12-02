-- 電気工程表：22項目を14項目にまとめる（2026-12-01）
-- Supabase の SQL Editor で、全部を選んで1回で実行する（途中で失敗したら何も変わらない）
--
-- まとめ方（項目のキー＝process_no は、まとめた中の最後の旧項目の番号を使う）
--   購入部品表   ＝ 旧2・3・4   → キー4
--   回路図       ＝ 旧5・6      → キー6
--   機器リスト   ＝ 旧9・10     → キー10
--   操作盤外形図 ＝ 旧11・12    → キー12
--   旧15・16 → 最終電気図出図（17）のステップ
--   旧21     → 試運転開始日（22）のステップ
--
-- 移すもの
--   ステップの設定 … 旧項目名 → 旧項目にあったステップ（→ 17・22 はもとからのステップ）の順
--   ステップの行   … 旧項目名の行：期限＝旧項目の予定日、済＝旧項目が完了か対象外
--                    旧ステップの行：そのまま移す。追加の確認事項：「追加の確認事項」として移す
--   項目の状態     … まとめた4項目だけ。全部完了（対象外を含む）なら完了、全部対象外なら対象外、
--                    それ以外は最初の未完了の旧項目の状態。予定日は最後の旧項目の予定日
--   決定事項・申し送り … 「【旧◯ 名前】」を付けて1つの欄にまとめる（17・22 はもとからの文章を先頭に）
-- 旧項目の状態・予定日（denki_process_status）と議事録の記録（denki_history）は消さずに残す（画面には出ない）

-- ※ SQL Editor は文を1つずつ別の接続で動かすことがあるので、全体を1つの DO ブロックにしている
--   （一時表が次の文から見えなくなるのを防ぐ。途中で失敗したら何も変わらない）
do $migrate$
begin
  -- ─── 0. 今の内容を写しておく（戻すとき用。RLS を有効にして画面・API からは読めないようにする） ───
  create table if not exists backup_denki_process_status_20261201 as select * from denki_process_status;
  create table if not exists backup_denki_item_checks_20261201    as select * from denki_item_checks;
  create table if not exists backup_denki_item_decisions_20261201 as select * from denki_item_decisions;
  create table if not exists backup_denki_item_memos_20261201     as select * from denki_item_memos;
  create table if not exists backup_denki_steps_20261201          as select * from denki_steps;
  alter table backup_denki_process_status_20261201 enable row level security;
  alter table backup_denki_item_checks_20261201    enable row level security;
  alter table backup_denki_item_decisions_20261201 enable row level security;
  alter table backup_denki_item_memos_20261201     enable row level security;
  alter table backup_denki_steps_20261201          enable row level security;

  -- ─── 1. 旧項目 → 新しい項目 ───
  create temp table m (old_no int, new_no int, ord int, label text) ;
  insert into m values
    ( 2,  4, 1, 'リスト（モータ・電磁弁）出図'),
    ( 3,  4, 2, '購入部品表（モータ・シリンダ）出図'),
    ( 4,  4, 3, '購入部品表（モータ・サーボ・インバータ等）出図'),
    ( 5,  6, 1, 'エア回路図出図'),
    ( 6,  6, 2, '油圧回路図出図'),
    ( 9, 10, 1, '機器リスト出図'),
    (10, 10, 2, '機器リスト確認'),
    (11, 12, 1, '操作盤外形図出図'),
    (12, 12, 2, '操作盤外形図確認'),
    (15, 17, 1, '確認用電気図出図（事前見積り用）'),
    (16, 17, 2, '確認用電気図確認'),
    (21, 22, 1, '盤立ち上げ');
  -- 17・22 は名前が変わらない（もとの項目の分。label が null）
  create temp table src (old_no int, new_no int, ord int, label text) ;
  insert into src select * from m;
  insert into src values (17, 17, 0, null), (22, 22, 0, null);

  -- ─── 2. 新しいステップの設定 ───
  -- src_label：旧ステップの名前（旧項目名の行は null）。同じ名前が2つになったら、前のほう（まとめる側の旧項目）に「（旧N）」を付ける
  create temp table sdef (new_no int, src_no int, src_label text, pos int, label text) ;
  insert into sdef select new_no, old_no, null, ord, label from m;
  insert into sdef
  select s.new_no, s.old_no, t.step, 1000 + (case when s.label is null then 99 else s.ord end) * 100 + t.i, t.step
  from src s
  join denki_steps d on d.process_no = s.old_no
  cross join lateral unnest(d.steps) with ordinality as t(step, i);
  update sdef s set label = s.label || '（旧' || s.src_no || '）'
  where exists (select 1 from sdef o where o.new_no = s.new_no and o.label = s.label and o.pos > s.pos);

  insert into denki_steps (process_no, steps, updated_at, updated_by)
  select new_no, array_agg(label order by pos), now(), 'migration-20261201' from sdef group by new_no
  on conflict (process_no) do update set steps = excluded.steps, updated_at = excluded.updated_at, updated_by = excluded.updated_by;
  delete from denki_steps where process_no in (select old_no from m where old_no <> new_no);

  -- ─── 3. 確認事項の行 ───
  -- 3-1. 旧ステップの行：新しい項目へ（名前を変えたものは名前も）
  update denki_item_checks c
  set process_no = s.new_no, label = s.label, updated_at = now(), updated_by = 'migration-20261201'
  from sdef s
  where s.src_label is not null and c.kind = 'step'
    and c.process_no = s.src_no and c.label = s.src_label
    and (c.process_no <> s.new_no or c.label <> s.label);
  -- 3-2. 残りの旧項目の行（追加の確認事項など）：追加の確認事項として新しい項目へ。同じ名前があれば「（旧N）」を付ける
  update denki_item_checks c
  set process_no = m.new_no, kind = 'free',
      label = case when exists (select 1 from denki_item_checks t
                                where t.project_number = c.project_number and t.machine = c.machine
                                  and t.process_no = m.new_no and t.label = c.label)
                   then c.label || '（旧' || m.old_no || '）' else c.label end,
      updated_at = now(), updated_by = 'migration-20261201'
  from m
  where m.old_no <> m.new_no and c.process_no = m.old_no;
  -- 3-3. 旧項目名のステップの行：期限＝旧項目の予定日、済＝完了か対象外（状態も予定日も無い機械は作らない）
  insert into denki_item_checks (project_number, machine, process_no, kind, label, done, due_date, created_at, created_by, updated_at, updated_by)
  select p.project_number, p.machine, m.new_no, 'step', s.label,
         coalesce(p.status in ('完了', '対象外'), false), coalesce(p.end_date, p.start_date),
         now(), 'migration-20261201', now(), 'migration-20261201'
  from m
  join sdef s on s.new_no = m.new_no and s.src_no = m.old_no and s.src_label is null
  join denki_process_status p on p.process_no = m.old_no
  where (p.status is not null or p.end_date is not null or p.start_date is not null)
    and not exists (select 1 from denki_item_checks c
                    where c.project_number = p.project_number and c.machine = p.machine
                      and c.process_no = m.new_no and c.kind = 'step' and c.label = s.label);

  -- ─── 4. まとめた4項目（4・6・10・12）の状態・予定日 ───
  with mach as (
    select distinct p.project_number, p.machine, m.new_no
    from denki_process_status p join m on m.old_no = p.process_no
    where m.new_no in (4, 6, 10, 12)
  ), mem as (
    select mach.project_number, mach.machine, mach.new_no, m.old_no, m.ord, p.status,
           coalesce(p.end_date, p.start_date) as d
    from mach
    join m on m.new_no = mach.new_no
    left join denki_process_status p on p.project_number = mach.project_number and p.machine = mach.machine and p.process_no = m.old_no
  ), agg as (
    select project_number, machine, new_no,
           bool_and(coalesce(status in ('完了', '対象外'), false)) as all_done,
           bool_and(coalesce(status = '対象外', false)) as all_na,
           (array_agg(status order by ord) filter (where status is not null and status not in ('完了', '対象外')))[1] as first_open,
           max(d) filter (where old_no = new_no) as key_d,
           max(d) as max_d
    from mem group by project_number, machine, new_no
  )
  insert into denki_process_status (project_number, machine, process_no, status, start_date, end_date, updated_at, updated_by)
  select project_number, machine, new_no,
         case when all_na then '対象外' when all_done then '完了' else first_open end,
         coalesce(key_d, max_d), coalesce(key_d, max_d), now(), 'migration-20261201'
  from agg
  on conflict (project_number, machine, process_no) do update
  set status = excluded.status, start_date = excluded.start_date, end_date = excluded.end_date,
      updated_at = excluded.updated_at, updated_by = excluded.updated_by;

  -- ─── 5. 決定事項（項目ごとに1行にまとめる） ───
  create temp table dec_new  as
  select d.project_number, d.machine, s.new_no,
         string_agg(case when s.label is null then d.body else '【旧' || s.old_no || ' ' || s.label || '】' || E'\n' || d.body end,
                    E'\n\n' order by (s.label is not null), s.ord, d.decided_on, d.created_at) as body,
         max(d.decided_on) as decided_on
  from denki_item_decisions d join src s on s.old_no = d.process_no
  group by d.project_number, d.machine, s.new_no
  having bool_or(s.label is not null);
  delete from denki_item_decisions d
  using dec_new n, src s
  where s.old_no = d.process_no and s.new_no = n.new_no and d.project_number = n.project_number and d.machine = n.machine;
  insert into denki_item_decisions (project_number, machine, process_no, body, decided_on, created_at, created_by, updated_at, updated_by)
  select project_number, machine, new_no, body, decided_on, now(), 'migration-20261201', now(), 'migration-20261201' from dec_new;

  -- ─── 6. 申し送り・その他 ───
  create temp table memo_new  as
  select d.project_number, d.machine, s.new_no,
         string_agg(case when s.label is null then d.body else '【旧' || s.old_no || ' ' || s.label || '】' || E'\n' || d.body end,
                    E'\n\n' order by (s.label is not null), s.ord) as body
  from denki_item_memos d join src s on s.old_no = d.process_no
  group by d.project_number, d.machine, s.new_no
  having bool_or(s.label is not null);
  delete from denki_item_memos d
  using memo_new n, src s
  where s.old_no = d.process_no and s.new_no = n.new_no and d.project_number = n.project_number and d.machine = n.machine;
  insert into denki_item_memos (project_number, machine, process_no, body, updated_at, updated_by)
  select project_number, machine, new_no, body, now(), 'migration-20261201' from memo_new;

  drop table m;
  drop table src;
  drop table sdef;
  drop table dec_new;
  drop table memo_new;
end
$migrate$;


-- ─── 確認（実行後に結果を見る） ───
-- 旧項目に残っている確認事項・決定事項・申し送り（どれも 0 件になるはず）
select 'checks' as t, count(*) from denki_item_checks where process_no in (2, 3, 5, 9, 11, 15, 16, 21)
union all select 'decisions', count(*) from denki_item_decisions where process_no in (2, 3, 5, 9, 11, 15, 16, 21)
union all select 'memos', count(*) from denki_item_memos where process_no in (2, 3, 5, 9, 11, 15, 16, 21)
union all select 'steps', count(*) from denki_steps where process_no in (2, 3, 5, 9, 11, 15, 16, 21)
union all select 'migrated checks', count(*) from denki_item_checks where updated_by = 'migration-20261201'
union all select 'backup checks', count(*) from backup_denki_item_checks_20261201;
