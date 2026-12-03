-- 電気工程表：決まったステップを、工番・機械ごとに要・不要で切り替えられるようにする（2026-12-03）
-- 東京のプロジェクト（今の本番）の SQL Editor で実行する
-- （ステップの行 denki_item_checks の kind='step' に skipped を足す。true のときその工番・機械では不要。
--   今ある行はすべて false＝必要のまま。RLS は今の行単位のポリシーがそのまま効く）

alter table denki_item_checks add column if not exists skipped boolean not null default false;

-- 確認（skipped の列ができて、すべて false なら OK）
select skipped, count(*) from denki_item_checks group by skipped;
