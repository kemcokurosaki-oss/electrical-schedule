-- 電気工程表：2026-12-01 の移行SQL（sql_20261201_merge_items.sql）が2回実行されて重なった分を直す（2026-12-03）
-- 東京のプロジェクト（今の本番）の SQL Editor で実行する
--
-- 2回目の実行で起きたこと
--   ・ステップの設定：旧項目名のステップが「名前（旧N）」でもう1つ増えた（4・6・10・12・17・22）
--   ・ステップの行  ：その「名前（旧N）」の行が機械ごとに作られた
--   ・決定事項・申し送り（4・6・10・12）：先頭に「【旧N 名前】」の見出しがもう1つ付いた
--   （項目の状態・予定日は、計算し直しても同じなので直さない）
--
-- 1回目と2回目は、作った日時（created_at・updated_at）で見分ける（1回の実行の中では同じ日時になる）

-- ─── A. 確認（先にこれだけ実行する） ───
-- 移行で作った確認事項の作成日時が2つ（1回目・2回目）あれば、2回実行されている
select created_at, count(*) from denki_item_checks
where created_by = 'migration-20261201' group by created_at order by created_at;


-- ─── B. 直す（A で日時が2つだったときだけ、ここから下を全部選んで実行する） ───
do $fix$
declare
  t2 timestamptz;
  n  int;
begin
  select count(distinct created_at), max(created_at) into n, t2
  from denki_item_checks where created_by = 'migration-20261201';
  if n <> 2 then
    raise exception '移行の実行が % 回分あります（2回のときだけ直す）。何も変えていません', n;
  end if;

  -- 今の内容を写しておく（戻すとき用）
  create table if not exists backup_denki_item_checks_20261203    as select * from denki_item_checks;
  create table if not exists backup_denki_item_decisions_20261203 as select * from denki_item_decisions;
  create table if not exists backup_denki_item_memos_20261203     as select * from denki_item_memos;
  create table if not exists backup_denki_steps_20261203          as select * from denki_steps;
  alter table backup_denki_item_checks_20261203    enable row level security;
  alter table backup_denki_item_decisions_20261203 enable row level security;
  alter table backup_denki_item_memos_20261203     enable row level security;
  alter table backup_denki_steps_20261203          enable row level security;

  create temp table m (old_no int, new_no int, label text);
  insert into m values
    ( 2,  4, 'リスト（モータ・電磁弁）出図'),
    ( 3,  4, '購入部品表（モータ・シリンダ）出図'),
    ( 4,  4, '購入部品表（モータ・サーボ・インバータ等）出図'),
    ( 5,  6, 'エア回路図出図'),
    ( 6,  6, '油圧回路図出図'),
    ( 9, 10, '機器リスト出図'),
    (10, 10, '機器リスト確認'),
    (11, 12, '操作盤外形図出図'),
    (12, 12, '操作盤外形図確認'),
    (15, 17, '確認用電気図出図（事前見積り用）'),
    (16, 17, '確認用電気図確認'),
    (21, 22, '盤立ち上げ');

  -- 1. ステップの行：2回目に作った「名前（旧N）」の行を消す（あとで人が変えた行は残す）
  delete from denki_item_checks c
  using m
  where c.created_by = 'migration-20261201' and c.created_at = t2
    and c.updated_by = 'migration-20261201'
    and c.kind = 'step' and c.process_no = m.new_no
    and c.label = m.label || '（旧' || m.old_no || '）';

  -- 2. ステップの設定：同じ名前が別にあるときだけ「名前（旧N）」を外す
  update denki_steps d
  set steps = array(
        select u.x from unnest(d.steps) with ordinality as u(x, i)
        where not exists (select 1 from m
                          where m.new_no = d.process_no
                            and u.x = m.label || '（旧' || m.old_no || '）'
                            and m.label = any(d.steps))
        order by u.i),
      updated_at = now(), updated_by = 'fix-20261203'
  where d.process_no in (select new_no from m);

  -- 3. 決定事項・申し送り：2回目に先頭へ付けた「【旧N 名前】」を外す
  update denki_item_decisions d
  set body = substr(d.body, length(k.p) + 1), updated_at = now(), updated_by = 'fix-20261203'
  from (select new_no, '【旧' || old_no || ' ' || label || '】' || E'\n' as p from m where old_no = new_no) k
  where d.process_no = k.new_no and d.updated_by = 'migration-20261201' and d.updated_at = t2
    and left(d.body, length(k.p)) = k.p;

  update denki_item_memos d
  set body = substr(d.body, length(k.p) + 1), updated_at = now(), updated_by = 'fix-20261203'
  from (select new_no, '【旧' || old_no || ' ' || label || '】' || E'\n' as p from m where old_no = new_no) k
  where d.process_no = k.new_no and d.updated_by = 'migration-20261201' and d.updated_at = t2
    and left(d.body, length(k.p)) = k.p;

  drop table m;
end
$fix$;

-- ─── C. 確認（B の後に実行する） ───
-- 「（旧N）」の付いたステップの行・設定が残っていないか（どれも 0 件になるはず。人が変えた行が残ればその件数）
select 'step rows (旧N)' as t, count(*) from denki_item_checks
where kind = 'step' and process_no in (4, 6, 10, 12, 17, 22) and label ~ '（旧[0-9]+）$'
union all
select 'step defs (旧N)', count(*) from denki_steps d, unnest(d.steps) x
where d.process_no in (4, 6, 10, 12, 17, 22) and x ~ '（旧[0-9]+）$'
union all
select 'fixed decisions', count(*) from denki_item_decisions where updated_by = 'fix-20261203'
union all
select 'fixed memos', count(*) from denki_item_memos where updated_by = 'fix-20261203';
