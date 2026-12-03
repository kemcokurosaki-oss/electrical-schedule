-- 電気工程表：管理画面でステップ名を変えたとき、入力済みの確認事項が前の名前のまま残った分を新しい名前へ移す（2026-12-03）
-- 東京のプロジェクト（今の本番）の SQL Editor で実行する
-- （確認事項はステップ名でつないでいるので、前の名前の行は×付きの行になり、新しい名前の行が空で出ていた。
--   画面側は admin.js で、名前を変えて保存すると入力済みの行も移すように直した）

-- ─── A. 確認（先にこれだけ実行する） ───
-- 今のステップの設定に無い名前のステップ行（設定から外れた行）を、項目・名前ごとに数える
select c.process_no, c.label, count(*) as rows, max(c.updated_at) as last_update, d.steps as current_steps
from denki_item_checks c
left join denki_steps d on d.process_no = c.process_no
where c.kind = 'step' and not (c.label = any(coalesce(d.steps, '{}')))
group by c.process_no, c.label, d.steps
order by c.process_no, c.label;


-- ─── B. 移す（A で出た名前が下の4つだけのときに、ここから下を全部選んで実行する） ───
do $fix$
begin
  create table if not exists backup_denki_item_checks_20261203b as select * from denki_item_checks;
  alter table backup_denki_item_checks_20261203b enable row level security;

  create temp table r (process_no int, from_label text, to_label text);
  insert into r values
    (10, '機器リスト出図',     '機器リスト出図E→M'),
    (10, '機器リスト確認',     '機器リスト確認M→E'),
    (12, '操作盤外形図出図',   '操作盤外形図出図E→S'),
    (12, '操作盤外形図確認',   '操作盤外形図確認S→E');

  -- 新しい名前の行がもう作られている機械は、そちらを残し、前の名前の行を追加の確認事項にする
  -- （画面で名前を変えた後に✓などを入れた行のほうが新しいため）
  update denki_item_checks c
  set kind = 'free', updated_at = now(), updated_by = 'fix-20261203-rename'
  from r
  where c.kind = 'step' and c.process_no = r.process_no and c.label = r.from_label
    and exists (select 1 from denki_item_checks t
                where t.kind = 'step' and t.project_number = c.project_number and t.machine = c.machine
                  and t.process_no = r.process_no and t.label = r.to_label);

  -- それ以外は、前の名前の行を新しい名前に変える
  update denki_item_checks c
  set label = r.to_label, updated_at = now(), updated_by = 'fix-20261203-rename'
  from r
  where c.kind = 'step' and c.process_no = r.process_no and c.label = r.from_label;

  drop table r;
end
$fix$;

-- ─── C. 確認（B の後に実行する） ───
-- 前の名前のステップ行（0 件になるはず）と、追加の確認事項にした行の数
select 'old step rows' as t, count(*) from denki_item_checks
where kind = 'step' and ((process_no = 10 and label in ('機器リスト出図', '機器リスト確認'))
                      or (process_no = 12 and label in ('操作盤外形図出図', '操作盤外形図確認')))
union all
select 'renamed', count(*) from denki_item_checks where updated_by = 'fix-20261203-rename' and kind = 'step'
union all
select 'moved to free', count(*) from denki_item_checks where updated_by = 'fix-20261203-rename' and kind = 'free';
