// ─── 長納期品リスト（資材部の「電気品の納期遅れ対応リスト.xlsx」） ─────────────
// 2026-12-04 追加。最初は資材部の Excel を管理画面から取り込む。今後は Excel をやめて、このアプリで直接更新する（切り替えはアプリ完成後）
//   表 … denki_longlead_items（1行＝1品。取り込みは denki_longlead_replace で全部置き換え＝アプリで直した内容も消える）
//   編集できる人 … 今の3人（EDITORS）＋ 管理画面で登録した人（denki_longlead_editors。資材課など）。DB は is_longlead_editor() で判定
//   画面 … 上のタブ「長納期品」（全工番の一覧・追加・編集）と、進捗確認表の右の詳細
//   紐づけ … Excel の工事番号・機械 → 電気工程表の列（工番＋機械）。ユニット（EE・CL など）は分けず、同じ機械にまとめる
//   判定 … 納期を、同じ機械の「盤組開始日」「試運転開始日」と比べる。旬の表記は 初旬=10日・中旬=20日・下旬=月末
//   表示 … 進捗確認表の「長納期品手配」（LONGLEAD_NO）のマスに件数と⚠、右の詳細に一覧
const LONGLEAD_NO = 8;          // 長納期品手配（config.js の PROCESSES の no）
const LL_BANKUMI_NO = 20;       // 盤組開始日
const LL_TEST_NO = 22;          // 試運転開始日
// Excel の機械の書き方が電気工程表と違うもの（工番 → { Excelの機械: 電気工程表の機械 }）
const LONGLEAD_MACHINE_ALIAS = {
  '2810': { XT: 'FSBT1', FXT: 'FSBT1', SXT: 'FSBT2' },
};
// 分類の並び（先頭の数字）。9 納品済み・6 キャンセルは判定しないで、最初は畳んでおく
const LL_CAT_ORDER = ['3', '2', '1', '0', '6', '9'];
const LL_CLOSED_CATS = ['6', '9'];

let longleadItems = [];     // denki_longlead_items の行
let longleadReady = true;   // 表を読めるか（SQL を実行するまで false）
let longleadShowDone = false; // 詳細で納品済み・キャンセルも出すか
let longleadEditors = [];   // denki_longlead_editors の行（編集できる人。3人以外）
let canEditLL = false;      // ログイン中の人が長納期品リストを編集できるか

// ─── 読み込み ─────────────────────────────────────────
async function loadLonglead() {
  try {
    longleadItems = await fetchAll(() => sb.from('denki_longlead_items').select('*').order('row_no'));
    longleadReady = true;
  } catch (e) {
    console.warn('長納期品の表を読めません（SQL を実行していない？）', e);
    longleadItems = [];
    longleadReady = false;
  }
  try {
    const r = await sb.from('denki_longlead_editors').select('*').order('added_at');
    if (r.error) throw r.error;
    longleadEditors = r.data;
  } catch (e) {
    console.warn('長納期品の編集者の表を読めません（SQL を実行していない？）', e);
    longleadEditors = [];
  }
  try {
    const { data: { session } } = await sb.auth.getSession();
    const me = String(session?.user?.email || '').toLowerCase();
    canEditLL = longleadReady && !!me && (EDITORS.includes(me) || longleadEditors.some(x => x.email === me));
  } catch (_) { canEditLL = false; }
}
// 最後に Excel から取り込んだ行（アプリで足した行は source_file が無い）
function llLastImport() {
  return longleadItems.filter(it => it.source_file).reduce((a, it) => (!a || it.imported_at > a.imported_at ? it : a), null);
}

// ─── 紐づけ・判定 ─────────────────────────────────────
function llNorm(s) { return String(s ?? '').normalize('NFKC').replace(/\s+/g, '').toUpperCase(); }
function llCatKey(cat) { const m = String(cat || '').trim().match(/^\d/); return m ? m[0] : ''; }
function llCatName(cat) { return String(cat || '').replace(/^\d+\s*/, '').trim() || '分類なし'; }

// Excel の機械が、電気工程表の列（col）の機械か
function llMachineMatches(col, pn, excelMachine) {
  const m = llNorm(excelMachine);
  if (!m) return false;
  const alias = (LONGLEAD_MACHINE_ALIAS[pn] || {})[m];
  if (alias && llNorm(alias) === llNorm(col.machine)) return true;
  if (llNorm(col.machine) === m) return true;
  return splitMachines(col.link_machine || col.machine).some(x => llNorm(x) === m);
}
// Excel の行が紐づく列（完了工番も含めて探す）
function llColsOf(item) {
  const pn = llNorm(item.project_number);
  return allColumns.filter(c => llNorm(c.project_number) === pn && llMachineMatches(c, c.project_number, item.machine));
}
function longleadOf(pn, machine) {
  const col = allColumns.find(c => c.project_number === pn && c.machine === machine);
  if (!col) return [];
  return longleadItems.filter(it => llNorm(it.project_number) === llNorm(pn) && llMachineMatches(col, pn, it.machine));
}
// 判定： 'test' 試運転開始に間に合わない / 'bankumi' 盤組開始に間に合わない / '' 間に合う・判定しない
function llJudge(item, pn, machine) {
  if (LL_CLOSED_CATS.includes(llCatKey(item.category)) || !item.due_date) return '';
  const test = dateOf(recOf(pn, machine, LL_TEST_NO)), bank = dateOf(recOf(pn, machine, LL_BANKUMI_NO));
  if (test && item.due_date > test) return 'test';
  if (bank && item.due_date > bank) return 'bankumi';
  return '';
}
function llJudgeText(j, pn, machine) {
  if (j === 'test') return `試運転開始（${md(dateOf(recOf(pn, machine, LL_TEST_NO)))}）に間に合わない`;
  if (j === 'bankumi') return `盤組開始（${md(dateOf(recOf(pn, machine, LL_BANKUMI_NO)))}）に間に合わない`;
  return '';
}
// マスに出す数：未納品の件数と、間に合わない件数
function longleadSummary(pn, machine) {
  const items = longleadOf(pn, machine);
  const open = items.filter(it => !LL_CLOSED_CATS.includes(llCatKey(it.category)));
  const judged = open.map(it => llJudge(it, pn, machine));
  return { total: items.length, open: open.length, test: judged.filter(j => j === 'test').length, bankumi: judged.filter(j => j === 'bankumi').length };
}

// ─── 進捗確認表のマス ─────────────────────────────────
function longleadBadge(cell, pn, machine) {
  if (!longleadReady || !longleadItems.length) return;
  const s = longleadSummary(pn, machine);
  if (!s.total) return;
  const warn = s.test + s.bankumi;
  const b = el('span', 'll-badge' + (s.test ? ' late' : s.bankumi ? ' soon' : s.open ? '' : ' done'),
    warn ? `⚠${warn}` : s.open ? `${s.open}件` : '✓');
  cell.appendChild(b);
  cell.title += `\n長納期品：未納品 ${s.open}件（全${s.total}件）`
    + (s.test ? `\n⚠ 試運転開始に間に合わない ${s.test}件` : '')
    + (s.bankumi ? `\n⚠ 盤組開始に間に合わない ${s.bankumi}件` : '');
}

// ─── 右の詳細 ─────────────────────────────────────────
function renderLonglead(parent, pn, machine) {
  const sec = el('div', 'll-sec');
  const head = el('div', 'll-head');
  head.appendChild(el('b', '', '長納期品リスト'));
  if (canEditLL && pn !== GLOBAL_PN) head.appendChild(llAddBtn({ project_number: pn, machine, customer_name: customerOf[pn] || '' }));
  sec.appendChild(head);
  parent.appendChild(sec);

  if (!longleadReady) { sec.appendChild(el('div', 'dt-warn', '長納期品の表がまだありません（管理者が SQL を実行すると使えます）')); return; }
  const items = longleadOf(pn, machine);
  if (!items.length) { sec.appendChild(el('div', 'dt-muted', 'この機械の長納期品はありません')); return; }

  const s = longleadSummary(pn, machine);
  const sum = el('div', 'll-sum');
  sum.appendChild(el('span', '', `未納品 ${s.open}件 ／ 全${s.total}件`));
  if (s.test) sum.appendChild(el('span', 'll-j late', `⚠ 試運転に間に合わない ${s.test}件`));
  if (s.bankumi) sum.appendChild(el('span', 'll-j soon', `⚠ 盤組開始に間に合わない ${s.bankumi}件`));
  const bank = dateOf(recOf(pn, machine, LL_BANKUMI_NO)), test = dateOf(recOf(pn, machine, LL_TEST_NO));
  if (s.open && !bank && !test) sum.appendChild(el('span', 'll-j', '盤組開始日・試運転開始日が無いので判定していません'));
  sec.appendChild(sum);

  const groups = {};
  items.forEach(it => { (groups[llCatKey(it.category)] ||= []).push(it); });
  const keys = Object.keys(groups).sort((a, b) => llCatIdx(a) - llCatIdx(b));
  const closedCount = keys.filter(k => LL_CLOSED_CATS.includes(k)).reduce((n, k) => n + groups[k].length, 0);
  const addGroup = (parent, k) => {
    const g = el('div', 'll-group');
    g.appendChild(el('div', `ll-gtitle cat-${k || 'x'}`, `${llCatName(groups[k][0].category)}　${groups[k].length}件`));
    groups[k].forEach(it => g.appendChild(llItemRow(it, pn, machine)));
    parent.appendChild(g);
  };
  keys.filter(k => !LL_CLOSED_CATS.includes(k)).forEach(k => addGroup(sec, k));
  // 納品済み・キャンセルは、未納品の下に ▶／▼ の見出しで開閉（開いても閉じても見出しの位置は同じ）
  if (closedCount) {
    const fold = el('div', 'll-fold');
    const t = el('button', 'll-foldhead' + (longleadShowDone ? ' open' : ''));
    t.type = 'button';
    t.title = longleadShowDone ? '押すと閉じる' : '押すと開く';
    t.appendChild(el('span', 'll-caret', longleadShowDone ? '▼' : '▶'));
    t.appendChild(el('span', '', `納品済み・キャンセル　${closedCount}件`));
    t.addEventListener('click', () => { longleadShowDone = !longleadShowDone; renderDetail(); });
    fold.appendChild(t);
    if (longleadShowDone) keys.filter(k => LL_CLOSED_CATS.includes(k)).forEach(k => addGroup(fold, k));
    sec.appendChild(fold);
  }
}
function llCatIdx(k) { const i = LL_CAT_ORDER.indexOf(k); return i < 0 ? 99 : i; }

function llItemRow(it, pn, machine) {
  const j = llJudge(it, pn, machine);
  const row = el('div', 'll-item' + (j ? ` j-${j}` : '') + (canEditLL ? ' editable' : ''));
  if (canEditLL) { row.title = '押すと編集'; row.addEventListener('click', () => llOpenEditor(it)); }
  const l1 = el('div', 'll-l1');
  l1.appendChild(el('b', 'll-name', it.item_name || '（品名なし）'));
  if (it.unit) l1.appendChild(el('span', 'll-unit', it.unit));
  if (it.quantity) l1.appendChild(el('span', 'll-qty', `×${it.quantity}`));
  if (it.row_no) l1.appendChild(el('span', 'll-no', `No.${it.row_no}`));
  row.appendChild(l1);
  if (it.model) row.appendChild(el('div', 'll-model', it.model));
  const l3 = el('div', 'll-l3');
  l3.appendChild(el('span', 'll-due', `納期 ${it.due_text || '未定'}`));
  if (it.supplier) l3.appendChild(el('span', 'll-sup', it.supplier));
  row.appendChild(l3);
  if (j) row.appendChild(el('div', `ll-j ${j === 'test' ? 'late' : 'soon'}`, `⚠ ${llJudgeText(j, pn, machine)}`));
  if (it.status_note) row.appendChild(el('div', 'll-note', it.status_note));
  if (it.comment) row.appendChild(el('div', 'll-cmt', it.comment));
  return row;
}
function fmtImported(iso) {
  const d = new Date(iso);
  return isNaN(d) ? '' : `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
}

// ─── 管理画面：取り込み ───────────────────────────────
let llPreview = null; // { file, rows }

function openLongleadImport(view) {
  llPreview = null;
  view.classList.add('ll-adminview');
  // 編集できる人（3人以外）
  const eb = el('div', 'am-bar');
  eb.appendChild(el('b', '', '長納期品リストを編集できる人'));
  eb.appendChild(el('span', 'am-hint', '黒崎・森村・常務に加えて、ここに登録した人（資材課など）が長納期品リストを追加・編集できます。ほかの項目は今までどおり見るだけです。'));
  view.appendChild(eb);
  const ed = el('div', 'll-imp ll-editors');
  view.appendChild(ed);
  renderLongleadEditors(ed);

  const bar = el('div', 'am-bar');
  bar.appendChild(el('b', '', '資材部の長納期品リスト（Excel）を取り込みます'));
  bar.appendChild(el('span', 'am-hint', 'Teams から最新の「電気品の納期遅れ対応リスト.xlsx」をダウンロードして選んでください。取り込むと、今のリストは全部置き換わります（アプリで追加・編集した内容も消えます）。アプリでの更新に切り替えたら、取り込みは使わないでください。'));
  view.appendChild(bar);
  const body = el('div', 'll-imp');
  view.appendChild(body);
  renderLongleadImport(body);
}

function renderLongleadImport(body) {
  body.innerHTML = '';
  if (!longleadReady) body.appendChild(el('div', 'dt-warn', '長納期品の表がまだありません。先に sql_20261204_longlead_items.sql を SQL Editor で実行してください。'));
  const last = llLastImport();
  body.appendChild(el('div', 'am-hint', last ? `最後の取り込み：${last.source_file || ''}（${fmtImported(last.imported_at)}）　今のリスト：${longleadItems.length}件` : '今のリスト：まだ取り込んでいません'));

  const pick = el('label', 'am-btn ll-pick', 'Excel ファイルを選ぶ');
  const input = el('input');
  input.type = 'file'; input.accept = '.xlsx'; input.hidden = true;
  input.addEventListener('change', async () => {
    const f = input.files[0];
    if (!f) return;
    try {
      const rows = await readLongleadXlsx(await f.arrayBuffer());
      llPreview = { file: f.name, rows };
    } catch (e) {
      console.error(e);
      llPreview = null;
      alert(`Excel を読めませんでした。\n${e.message || e}`);
    }
    renderLongleadImport(body);
  });
  pick.appendChild(input);
  body.appendChild(pick);
  if (llPreview) body.appendChild(llPreviewView(body));
}

function llPreviewView(body) {
  const { file, rows } = llPreview;
  const box = el('div', 'll-prev');
  box.appendChild(el('b', 'll-prev-title', `${file}　${rows.length}件`));

  // 分類ごとの件数
  const cats = {};
  rows.forEach(r => { const k = r.category || '分類なし'; cats[k] = (cats[k] || 0) + 1; });
  const cl = el('div', 'll-prev-cats');
  Object.keys(cats).sort((a, b) => llCatIdx(llCatKey(a)) - llCatIdx(llCatKey(b)))
    .forEach(k => cl.appendChild(el('span', `ll-chip cat-${llCatKey(k) || 'x'}`, `${llCatName(k)} ${cats[k]}`)));
  box.appendChild(cl);

  // 工番・Excelの機械ごとに、電気工程表のどの機械に紐づくか
  const map = new Map();
  rows.forEach(r => {
    const key = `${r.project_number}|${r.machine}`;
    if (!map.has(key)) map.set(key, { pn: r.project_number, m: r.machine, n: 0, cols: llColsOf(r) });
    map.get(key).n++;
  });
  const list = [...map.values()].sort((a, b) => (a.cols.length ? 1 : 0) - (b.cols.length ? 1 : 0) || String(a.pn).localeCompare(String(b.pn)) || String(a.m).localeCompare(String(b.m)));
  const ng = list.filter(x => !x.cols.length);
  if (ng.length) box.appendChild(el('div', 'dt-warn', `電気工程表の機械に紐づかない行が ${ng.reduce((n, x) => n + x.n, 0)}件あります（取り込みはできます。表示されないだけです）`));
  const tbl = el('table', 'll-map');
  tbl.innerHTML = '<thead><tr><th>工番</th><th>Excelの機械</th><th>件数</th><th>電気工程表の機械</th></tr></thead>';
  const tb = el('tbody');
  list.forEach(x => {
    const tr = el('tr', x.cols.length ? '' : 'ng');
    tr.appendChild(el('td', '', x.pn || '（なし）'));
    tr.appendChild(el('td', '', x.m || '（なし）'));
    tr.appendChild(el('td', 'num', String(x.n)));
    tr.appendChild(el('td', '', x.cols.length ? x.cols.map(c => c.machine).join('・') : '紐づかない'));
    tb.appendChild(tr);
  });
  tbl.appendChild(tb);
  box.appendChild(tbl);

  const foot = el('div', 'll-prev-foot');
  const go = amBtn('am-btn dark', 'この内容で取り込む（今のリストを置き換え）', async () => {
    const edited = longleadItems.filter(it => !it.source_file || it.updated_by).length; // updated_by はアプリで直したときだけ入る
    if (edited && !confirm(`アプリで追加・編集した長納期品が ${edited}件あります。取り込むと消えます。取り込みますか？`)) return;
    go.disabled = true; go.textContent = '取り込み中…';
    try {
      const res = await sb.rpc('denki_longlead_replace', { p_rows: rows, p_file: file });
      if (res.error) throw res.error;
      await loadLonglead();
      llPreview = null;
      renderLongleadImport(body);
      body.appendChild(el('div', 'll-ok', `✓ ${res.data}件を取り込みました`));
      renderSheet();
    } catch (e) {
      go.disabled = false; go.textContent = 'この内容で取り込む（今のリストを置き換え）';
      alert(`取り込めませんでした。\n${e.message || e}\n\nログインが切れている場合は、ページを再読み込みしてください。`);
    }
  });
  foot.appendChild(go);
  foot.appendChild(amBtn('am-btn', 'やめる', () => { llPreview = null; renderLongleadImport(body); }));
  box.appendChild(foot);
  return box;
}

// ─── Excel の読み取り（ライブラリを使わず、ブラウザの機能だけで xlsx を開く） ───
// 見出しの行（「工事番号」と「品名」がある行）を探し、見出しの名前で列を決める（列の並びが変わっても読める）
const LL_HEADERS = {
  'NO.': 'row_no', 'NO': 'row_no', '分類': 'category', '工事番号': 'project_number', '客先名': 'customer_name',
  '機械': 'machine', 'ユニット': 'unit', '通番': 'serial_no', '品名': 'item_name', '寸法・型式': 'model',
  'コメント': 'comment', '数量': 'quantity', '発注先': 'supplier', '納期': 'due', '状況・対応': 'status_note',
};

async function readLongleadXlsx(buf) {
  const zip = await unzipEntries(buf);
  const xml = async name => {
    const f = zip.get(name.replace(/^\//, ''));
    if (!f) return null;
    return new DOMParser().parseFromString(new TextDecoder().decode(await f()), 'application/xml');
  };
  const tags = (node, name) => [...node.getElementsByTagNameNS('*', name)];
  // 共有文字列（ふりがな rPh は除く）
  const shared = [];
  const ss = await xml('xl/sharedStrings.xml');
  if (ss) tags(ss, 'si').forEach(si => {
    let t = '';
    [...si.children].forEach(c => {
      if (c.localName === 't') t += c.textContent;
      else if (c.localName === 'r') tags(c, 't').forEach(x => { t += x.textContent; });
    });
    shared.push(t);
  });
  // シート：名前に「長納期」があるもの、無ければ最初のシート
  const wb = await xml('xl/workbook.xml');
  const rels = await xml('xl/_rels/workbook.xml.rels');
  if (!wb || !rels) throw new Error('xlsx の形式ではありません');
  const sheets = tags(wb, 'sheet');
  const sh = sheets.find(s => (s.getAttribute('name') || '').includes('長納期')) || sheets[0];
  if (!sh) throw new Error('シートがありません');
  const rid = [...sh.attributes].find(a => a.localName === 'id' && a.name !== 'sheetId')?.value;
  const rel = tags(rels, 'Relationship').find(r => r.getAttribute('Id') === rid);
  if (!rel) throw new Error('シートの場所がわかりません');
  const target = rel.getAttribute('Target');
  const doc = await xml(target.startsWith('/') ? target : 'xl/' + target);
  if (!doc) throw new Error('シートを読めません');

  // 行 → { 列番号: 値 }
  const colIdx = ref => { let n = 0; for (const ch of ref.replace(/\d+$/, '')) n = n * 26 + ch.charCodeAt(0) - 64; return n - 1; };
  const grid = tags(doc, 'row').map(r => {
    const cells = {};
    tags(r, 'c').forEach(c => {
      const t = c.getAttribute('t'), v = tags(c, 'v')[0];
      let val;
      if (t === 's') val = shared[Number(v?.textContent)] ?? '';
      else if (t === 'inlineStr') val = tags(c, 't').map(x => x.textContent).join('');
      else if (t === 'str' || t === 'e') val = v ? v.textContent : '';
      else if (t === 'b') val = v ? v.textContent === '1' : '';
      else val = v ? Number(v.textContent) : '';
      if (val !== '' && val !== null) cells[colIdx(c.getAttribute('r'))] = val;
    });
    return cells;
  });

  const hi = grid.findIndex(r => Object.values(r).some(v => llNorm(v) === '工事番号') && Object.values(r).some(v => llNorm(v) === '品名'));
  if (hi < 0) throw new Error('見出しの行（「工事番号」「品名」）が見つかりません');
  const cols = {};
  Object.entries(grid[hi]).forEach(([i, v]) => { const k = LL_HEADERS[llNorm(v)]; if (k && cols[k] === undefined) cols[k] = Number(i); });
  ['project_number', 'machine', 'item_name', 'due', 'category'].forEach(k => { if (cols[k] === undefined) throw new Error(`「${Object.keys(LL_HEADERS).find(h => LL_HEADERS[h] === k)}」の列がありません`); });

  const str = v => v === undefined || v === null ? '' : typeof v === 'number' ? String(v) : String(v).trim();
  return grid.slice(hi + 1).map(r => {
    const get = k => cols[k] === undefined ? undefined : r[cols[k]];
    const due = parseLongleadDue(get('due'));
    const row = {
      row_no: Number.isFinite(Number(get('row_no'))) && str(get('row_no')) ? Math.trunc(Number(get('row_no'))) : null,
      category: str(get('category')), project_number: str(get('project_number')), customer_name: str(get('customer_name')),
      machine: str(get('machine')), unit: str(get('unit')), serial_no: str(get('serial_no')), item_name: str(get('item_name')),
      model: str(get('model')), comment: str(get('comment')), quantity: str(get('quantity')), supplier: str(get('supplier')),
      due_text: due.text, due_date: due.date, status_note: str(get('status_note')),
    };
    Object.keys(row).forEach(k => { if (row[k] === '') row[k] = null; });
    return row;
  }).filter(r => r.item_name || r.model); // 分類だけの空行（検討中の枠など）は取り込まない
}

// 納期：Excel の日付（数字）か、「2026/12/7」「2026/12/下旬」のような文字。読めなければ date は null
function parseLongleadDue(v) {
  if (v === undefined || v === null || v === '') return { text: null, date: null };
  if (typeof v === 'number') {
    const d = new Date(Date.UTC(1899, 11, 30) + Math.round(v) * 86400000);
    const ds = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    return { text: `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`, date: ds };
  }
  const text = String(v).trim();
  const m = text.normalize('NFKC').match(/(\d{4})\s*[\/\-.年]\s*(\d{1,2})\s*(?:[\/\-.月]\s*(\d{1,2}|初旬|上旬|中旬|下旬|初|上|中|下|末)?)?/);
  if (!m) return { text, date: null };
  const y = Number(m[1]), mo = Number(m[2]);
  if (mo < 1 || mo > 12) return { text, date: null };
  const last = new Date(y, mo, 0).getDate();
  const w = m[3];
  let d;
  if (!w) d = last;                                   // 「2026/12」だけなら月末
  else if (/^\d+$/.test(w)) d = Math.min(Number(w), last);
  else if (/初|上/.test(w)) d = 10;
  else if (/中/.test(w)) d = 20;
  else d = last;                                      // 下旬・末
  return { text, date: `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}` };
}

// zip の中身を取り出す（xlsx は zip）。返すのは ファイル名 → 中身を読む関数
async function unzipEntries(buf) {
  const u8 = new Uint8Array(buf), dv = new DataView(buf);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error('xlsx の形式ではありません（zip として読めません）');
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out = new Map();
  for (let n = 0; n < count; n++) {
    if (dv.getUint32(p, true) !== 0x02014b50) throw new Error('xlsx の中身が壊れています');
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extraLen = dv.getUint16(p + 30, true), cmtLen = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen));
    out.set(name, async () => {
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const data = u8.subarray(start, start + size);
      if (method === 0) return data;
      if (method !== 8) throw new Error('対応していない圧縮方式です');
      return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    });
    p += 46 + nameLen + extraLen + cmtLen;
  }
  return out;
}

// ─── 編集できる人（管理画面） ─────────────────────────
function renderLongleadEditors(box) {
  box.innerHTML = '';
  const list = el('div', 'll-edlist');
  if (!longleadEditors.length) list.appendChild(el('span', 'am-hint', 'まだ登録されていません'));
  longleadEditors.forEach(e => {
    const chip = el('span', 'll-edchip');
    chip.appendChild(el('b', '', e.name || e.email));
    chip.appendChild(el('span', '', e.email));
    const x = el('button', 'll-edx', '✕');
    x.type = 'button'; x.title = '編集できる人から外す';
    x.addEventListener('click', async () => {
      if (!confirm(`${e.name || e.email} を、長納期品リストを編集できる人から外しますか？`)) return;
      const r = await sb.from('denki_longlead_editors').delete().eq('email', e.email).select('email');
      if (r.error || !r.data.length) { alert(`外せませんでした。\n${r.error ? r.error.message : '権限がないか、ログインが切れています'}`); return; }
      await loadLonglead(); renderLongleadEditors(box);
    });
    chip.appendChild(x);
    list.appendChild(chip);
  });
  box.appendChild(list);

  const row = el('div', 'll-edadd');
  const sel = el('select', 'll-input');
  const taken = new Set([...EDITORS, ...longleadEditors.map(e => e.email)]);
  sel.appendChild(new Option('名簿から選ぶ…', ''));
  // 製管（資材課を含む）の人を先に出す
  const cand = people.filter(p => !taken.has(p.email))
    .sort((a, b) => (b.dept === '製管') - (a.dept === '製管') || a.name.localeCompare(b.name, 'ja'));
  cand.forEach(p => sel.appendChild(new Option(`${p.name}${p.dept ? '（' + p.dept + '）' : ''}`, p.email)));
  row.appendChild(sel);
  row.appendChild(amBtn('am-btn sm dark', '追加', async () => {
    const p = people.find(x => x.email === sel.value);
    if (!p) return;
    const r = await sb.from('denki_longlead_editors').insert({ email: p.email, name: p.name, added_by: await currentEmail() }).select('email');
    if (r.error || !r.data.length) { alert(`追加できませんでした。\n${r.error ? r.error.message : '権限がないか、ログインが切れています'}`); return; }
    await loadLonglead(); renderLongleadEditors(box);
  }));
  box.appendChild(row);
}

// ─── 追加・編集のフォーム ─────────────────────────────
const LL_CATEGORIES = ['0 検討中', '1 納期OK', '2 納期OK要短縮', '3 納期NG代替品', '6 キャンセル', '9 納品済み'];
const LL_FIELDS = [
  // [キー, 見出し, 入力の種類]
  ['category', '分類', 'cat'], ['project_number', '工事番号', 'pn'], ['customer_name', '客先名', 'text'],
  ['machine', '機械', 'machine'], ['unit', 'ユニット', 'text'], ['serial_no', '通番', 'text'],
  ['item_name', '品名', 'text'], ['model', '寸法・型式', 'text'], ['quantity', '数量', 'text'],
  ['supplier', '発注先', 'supplier'], ['due_text', '納期', 'due'], ['status_note', '状況・対応', 'area'], ['comment', 'コメント', 'area'],
];

function llAddBtn(preset) {
  const b = el('button', 'll-add', '＋ 追加');
  b.type = 'button';
  b.title = '長納期品を追加';
  b.addEventListener('click', e => { e.stopPropagation(); llOpenEditor(null, preset); });
  return b;
}
function llModal() {
  let m = document.getElementById('ll-modal');
  if (!m) {
    m = el('div', 'll-modal'); m.id = 'll-modal'; m.hidden = true;
    m.addEventListener('mousedown', e => { if (e.target === m && confirm('入力を破棄して閉じますか？')) m.hidden = true; });
    document.body.appendChild(m);
  }
  return m;
}
function llDatalist(id, values) {
  const dl = el('datalist'); dl.id = id;
  [...new Set(values.filter(Boolean))].sort().forEach(v => dl.appendChild(new Option(v)));
  return dl;
}

function llOpenEditor(item, preset) {
  if (!canEditLL) return;
  const m = llModal();
  m.innerHTML = '';
  m.hidden = false;
  const box = el('div', 'll-modal-box');
  m.appendChild(box);
  const v = { category: '1 納期OK', ...(preset || {}), ...(item || {}) };
  const head = el('div', 'll-mhead');
  head.appendChild(el('b', '', item ? `長納期品を編集${item.row_no ? '（No.' + item.row_no + '）' : ''}` : '長納期品を追加'));
  if (item && item.updated_by) head.appendChild(el('span', 'll-src', `最後に直した人：${item.updated_by}　${fmtImported(item.updated_at)}`));
  box.appendChild(head);

  const form = el('div', 'll-form');
  const inputs = {};
  const pnInput = () => inputs.project_number.value.trim();
  const dlm = el('datalist'); dlm.id = 'll-dl-machine';
  const refreshMachines = () => {
    const pn = pnInput();
    dlm.innerHTML = '';
    [...new Set([...allColumns.filter(c => c.project_number === pn).map(c => c.machine), ...longleadItems.filter(x => x.project_number === pn).map(x => x.machine)].filter(Boolean))]
      .sort().forEach(x => dlm.appendChild(new Option(x)));
  };
  LL_FIELDS.forEach(([key, label, type]) => {
    const f = el('label', 'll-field' + (type === 'area' ? ' wide' : ''));
    f.appendChild(el('span', '', label + (key === 'item_name' || key === 'project_number' ? ' *' : '')));
    let inp;
    if (type === 'cat') {
      inp = el('select', 'll-input');
      [...new Set([...LL_CATEGORIES, ...longleadItems.map(x => x.category).filter(Boolean)])]
        .sort((a, b) => llCatIdx(llCatKey(a)) - llCatIdx(llCatKey(b)) || a.localeCompare(b))
        .forEach(c => inp.appendChild(new Option(c, c)));
    } else if (type === 'area') {
      inp = el('textarea', 'll-input'); inp.rows = 2;
    } else {
      inp = el('input', 'll-input'); inp.type = 'text';
    }
    inp.value = v[key] ?? '';
    inputs[key] = inp;
    if (type === 'pn') {
      inp.setAttribute('list', 'll-dl-pn');
      f.appendChild(llDatalist('ll-dl-pn', [...allColumns.map(c => c.project_number), ...longleadItems.map(x => x.project_number)]));
      inp.addEventListener('change', () => {
        if (!inputs.customer_name.value && customerOf[pnInput()]) inputs.customer_name.value = customerOf[pnInput()];
        refreshMachines();
      });
    }
    if (type === 'machine') inp.setAttribute('list', 'll-dl-machine');
    if (type === 'supplier') {
      inp.setAttribute('list', 'll-dl-sup');
      f.appendChild(llDatalist('ll-dl-sup', longleadItems.map(x => x.supplier)));
    }
    if (type === 'due') {
      inp.placeholder = '例 2027/1/20、2027/1/下旬';
      const pick = el('input', 'll-input ll-datepick'); pick.type = 'date'; pick.title = 'カレンダーから選ぶ';
      const hint = el('span', 'll-duehint');
      const showDue = () => {
        const p = parseLongleadDue(inp.value);
        hint.textContent = !inp.value.trim() ? '' : p.date ? `判定には ${p.date.replace(/-/g, '/')} を使います` : '日付として読めないので判定しません';
      };
      const d0 = parseLongleadDue(inp.value).date;
      if (d0 && /^\d{4}\/\d{1,2}\/\d{1,2}$/.test(inp.value.trim())) pick.value = d0;
      pick.addEventListener('change', () => {
        if (!pick.value) return;
        const [y, mo, d] = pick.value.split('-').map(Number);
        inp.value = `${y}/${mo}/${d}`; showDue();
      });
      inp.addEventListener('input', showDue); showDue();
      const wrap = el('div', 'll-duerow'); wrap.appendChild(inp); wrap.appendChild(pick);
      f.appendChild(wrap); f.appendChild(hint);
    } else f.appendChild(inp);
    form.appendChild(f);
  });
  form.appendChild(dlm);
  refreshMachines();
  box.appendChild(form);

  const foot = el('div', 'll-mfoot');
  if (item) foot.appendChild(amBtn('am-btn sm ll-del', '削除', async () => {
    if (!confirm(`「${item.item_name || ''}」を削除しますか？`)) return;
    await llWrite(async () => {
      const r = await sb.from('denki_longlead_items').delete().eq('id', item.id).select('id');
      if (r.error) throw r.error;
      if (!r.data.length) throw new Error('権限がないか、ログインが切れています');
    }, m);
  }));
  foot.appendChild(el('span', 'll-grow'));
  foot.appendChild(amBtn('am-btn', 'やめる', () => { m.hidden = true; }));
  const save = amBtn('am-btn dark', '保存', async () => {
    const row = {};
    LL_FIELDS.forEach(([key]) => { const x = inputs[key].value.trim(); row[key] = x === '' ? null : x; });
    if (!row.project_number || !row.item_name) { alert('工事番号と品名は必ず入れてください'); return; }
    row.due_date = parseLongleadDue(row.due_text).date;
    row.updated_at = new Date().toISOString();
    row.updated_by = await currentEmail();
    save.disabled = true;
    await llWrite(async () => {
      if (item) {
        const cur = await sb.from('denki_longlead_items').select('updated_at').eq('id', item.id).maybeSingle();
        if (cur.error) throw cur.error;
        if (!cur.data) throw new Error('ほかの人がこの品を削除していました');
        if (!sameTime(cur.data.updated_at, item.updated_at)) { const e = new Error('conflict'); e.conflict = true; throw e; }
        const r = await sb.from('denki_longlead_items').update(row).eq('id', item.id).select('id');
        if (r.error) throw r.error;
        if (!r.data.length) throw new Error('権限がないか、ログインが切れています');
      } else {
        row.row_no = longleadItems.reduce((n, x) => Math.max(n, x.row_no || 0), 0) + 1;
        const r = await sb.from('denki_longlead_items').insert(row).select('id');
        if (r.error) throw r.error;
        if (!r.data.length) throw new Error('権限がないか、ログインが切れています');
      }
    }, m);
    save.disabled = false;
  });
  foot.appendChild(save);
  box.appendChild(foot);
  setTimeout(() => (item ? inputs.status_note : inputs.item_name).focus(), 0);
}

async function llWrite(fn, modal) {
  setSaveStatus('saving');
  try {
    await fn();
    setSaveStatus('saved');
    modal.hidden = true;
  } catch (e) {
    setSaveStatus('error');
    if (e.conflict) {
      alert('ほかの人が先にこの品を更新していました。最新の内容を読み込みます。\n内容を確かめてから、もう一度入力してください。');
      modal.hidden = true;
    } else alert(`保存できませんでした。\n${e.message || e}\n\nログインが切れている場合は、ページを再読み込みしてください。`);
  }
  await loadLonglead();
  renderAll();
}

// ─── 一覧画面（上のタブ「長納期品」）：Excel のオートフィルターに近い形 ───────────
// 列の見出しの ▼ で、並べ替え（昇順・降順）と値のチェックによる絞り込み。選べる値は、ほかの列で絞り込んだ後の値だけ。
// 絞り込みは「外した値」で持つ（後から増えた値は表示される）。最初は分類の 納品済み・キャンセル を外す
const LL_BLANK = '(空白)';
const LL_COLS = [
  { key: 'row_no', label: 'No.', cls: 'num', num: true },
  { key: 'category', label: '分類', chip: true, sort: it => llCatIdx(llCatKey(it.category)) },
  { key: 'project_number', label: '工事番号' },
  { key: 'customer_name', label: '客先名', cls: 'nowrap' },
  { key: 'machine', label: '機械', machine: true },
  { key: 'unit', label: 'ﾕﾆｯﾄ' },
  { key: 'serial_no', label: '通番', cls: 'num', num: true },
  { key: 'item_name', label: '品名', cls: 'll-strong' },
  { key: 'model', label: '寸法・型式', cls: 'll-clip ll-w-model' },
  { key: 'comment', label: 'コメント', cls: 'll-clip ll-w-cmt' },
  { key: 'quantity', label: '数量', cls: 'num', num: true },
  { key: 'supplier', label: '発注先', cls: 'nowrap' },
  { key: 'due_text', label: '納期', cls: 'nowrap', sort: it => it.due_date || it.due_text || null },
  { key: 'judge', label: '判定', cls: 'll-j nowrap' },
  { key: 'status_note', label: '状況・対応', cls: 'll-clip ll-w-note', wide: true },
];
let llExcl = null;          // 列キー → 外した値の Set
let llSort = null;          // { key, dir: 1 | -1 }（null は 工番→機械→No. の順）
let llHidden = new Set();   // 隠している列のキー
let llQuery = '';          // 一覧の文字検索（今は使わない。絞り込みは見出しの ▼ だけ）
let llPop = null;           // 開いているフィルターの小窓

function llDefaultExcl() {
  const cats = [...new Set([...LL_CATEGORIES, ...longleadItems.map(x => x.category).filter(Boolean)])];
  return { category: new Set(cats.filter(c => LL_CLOSED_CATS.includes(llCatKey(c)))) };
}
function llLoadState() {
  if (llExcl) return;
  llExcl = llDefaultExcl();
  try {
    const s = JSON.parse(localStorage.getItem('denki_ll_filter') || 'null');
    if (s && s.excl) { llExcl = {}; Object.entries(s.excl).forEach(([k, v]) => { llExcl[k] = new Set(v); }); }
    if (s && s.sort) llSort = s.sort;
    if (s && Array.isArray(s.hidden)) llHidden = new Set(s.hidden.filter(k => LL_COLS.some(c => c.key === k)));
  } catch (_) { /* 覚えていなければ最初の状態 */ }
}
function llSaveState() {
  try {
    const excl = {};
    Object.entries(llExcl).forEach(([k, v]) => { if (v.size) excl[k] = [...v]; });
    localStorage.setItem('denki_ll_filter', JSON.stringify({ excl, sort: llSort, hidden: [...llHidden] }));
  } catch (_) { /* 覚えなくても表示はする */ }
}
function llVisibleCols() { return LL_COLS.filter(c => !llHidden.has(c.key)); }

// 1行ぶんの表示用の値（判定・紐づく列も）
function llRowCtx(it) {
  const col = llColsOf(it)[0];
  const closed = LL_CLOSED_CATS.includes(llCatKey(it.category));
  const j = col ? llJudge(it, col.project_number, col.machine) : '';
  let judge = '';
  let judgeFull = '';
  if (j) {
    judgeFull = '⚠ ' + llJudgeText(j, col.project_number, col.machine);
    judge = `⚠ ${j === 'test' ? '試運転' : '盤組'} ${md(dateOf(recOf(col.project_number, col.machine, j === 'test' ? LL_TEST_NO : LL_BANKUMI_NO)))} に遅れ`;
  }
  else if (!col) judge = '未登録';
  else if (!closed && it.due_date && !dateOf(recOf(col.project_number, col.machine, LL_BANKUMI_NO)) && !dateOf(recOf(col.project_number, col.machine, LL_TEST_NO))) judge = '（日程なし）';
  return { it, col, j, closed, judge, judgeFull };
}
// フィルターで使う値（判定は「試運転に間に合わない」などの種類でまとめる）
function llCellVal(ctx, key) {
  if (key === 'judge') return ctx.j === 'test' ? '⚠ 試運転に間に合わない' : ctx.j === 'bankumi' ? '⚠ 盤組開始に間に合わない' : ctx.judge || LL_BLANK;
  if (key === 'category') return ctx.it.category || LL_BLANK;
  const v = ctx.it[key];
  return v === null || v === undefined || v === '' ? LL_BLANK : String(v);
}
function llPassQuery(it) {
  const q = llNorm(llQuery);
  return !q || [it.item_name, it.model, it.supplier, it.status_note, it.comment, it.machine, it.customer_name].some(x => llNorm(x).includes(q));
}
// except の列の絞り込みだけ無視する（その列の小窓に出す値を決めるため）
function llFilteredCtx(except) {
  return longleadItems.map(llRowCtx).filter(c => llPassQuery(c.it)
    && Object.entries(llExcl).every(([k, set]) => k === except || !set.size || !set.has(llCellVal(c, k))));
}
function llCompare(a, b) {
  if (llSort) {
    const def = LL_COLS.find(c => c.key === llSort.key);
    const va = def.sort ? def.sort(a.it) : def.key === 'judge' ? a.judge : a.it[def.key];
    const vb = def.sort ? def.sort(b.it) : def.key === 'judge' ? b.judge : b.it[def.key];
    const ea = va === null || va === undefined || va === '', eb = vb === null || vb === undefined || vb === '';
    if (ea !== eb) return ea ? 1 : -1; // 空白はいつも下
    if (!ea) {
      const r = def.num && !isNaN(Number(va)) && !isNaN(Number(vb)) ? Number(va) - Number(vb)
        : typeof va === 'number' && typeof vb === 'number' ? va - vb : String(va).localeCompare(String(vb), 'ja', { numeric: true });
      if (r) return r * llSort.dir;
    }
  }
  return String(a.it.project_number).localeCompare(String(b.it.project_number)) || String(a.it.machine).localeCompare(String(b.it.machine)) || (a.it.row_no || 0) - (b.it.row_no || 0);
}

function renderLongleadList() {
  const box = document.getElementById('view-longlead');
  if (!box) return;
  if (llEdit) return; // 入力中は描き直さない（自動の読み直しなど）
  llClosePop();
  box.innerHTML = '';
  if (!longleadReady) { box.appendChild(el('div', 'no-data', '長納期品の表がまだありません（管理者が SQL を実行すると使えます）')); return; }
  llLoadState();

  const bar = el('div', 'll-bar');
  const cnt = el('span', 'll-count'); cnt.id = 'll-count';
  bar.appendChild(cnt);
  const colsBtn = el('button', 'll-clear', '列の表示 ▾');
  colsBtn.type = 'button'; colsBtn.id = 'll-colsbtn';
  colsBtn.title = '表示する列を選びます';
  colsBtn.addEventListener('click', e => { e.stopPropagation(); llOpenColsPop(colsBtn); });
  bar.appendChild(colsBtn);
  if (canEditLL) bar.appendChild(llAddBtn(null));
  box.appendChild(bar);

  const last = llLastImport();
  box.appendChild(el('div', 'll-info', (canEditLL
    ? 'セルを押して選び、ダブルクリック（または F2）で入力。矢印キー・Tab・Enter で移動、Esc で取り消し。No. を押すと全項目のフォーム。'
    : '見るだけの権限です。')
    + '見出しの ▼ で並べ替え・絞り込み。判定は、電気工程表の同じ機械の盤組開始日・試運転開始日と納期を比べています。'
    + (last ? `　最後の Excel 取り込み：${fmtImported(last.imported_at)}` : '')));
  const wrap = el('div', 'll-tablewrap'); wrap.id = 'll-tablewrap';
  wrap.addEventListener('scroll', llClosePop);
  box.appendChild(wrap);
  llRenderTable();
}

// 列の表示・非表示の小窓
function llOpenColsPop(btn) {
  if (llPop && llPop.dataset.key === '__cols') { llClosePop(); return; }
  llClosePop();
  const pop = el('div', 'll-fpop');
  pop.dataset.key = '__cols';
  pop.addEventListener('click', e => e.stopPropagation());
  llPop = pop;
  pop.appendChild(el('b', 'll-ftitle', '表示する列'));
  const list = el('div', 'll-flist');
  LL_COLS.forEach(c => {
    const row = el('label', 'll-fitem');
    const cb = el('input'); cb.type = 'checkbox'; cb.checked = !llHidden.has(c.key);
    cb.disabled = c.key === 'item_name'; // 品名はいつも出す
    cb.addEventListener('change', () => { cb.checked ? llHidden.delete(c.key) : llHidden.add(c.key); llSaveState(); llRenderTable(); });
    row.appendChild(cb); row.appendChild(el('span', 'll-fval', c.label));
    list.appendChild(row);
  });
  pop.appendChild(list);
  const foot = el('div', 'll-ffoot');
  foot.appendChild(el('span', 'll-grow'));
  const all = el('button', 'am-btn sm', 'すべて表示'); all.type = 'button';
  all.addEventListener('click', () => { llHidden.clear(); llSaveState(); llClosePop(); llRenderTable(); });
  foot.appendChild(all);
  pop.appendChild(foot);
  llPlacePop(pop, btn);
}
function llPlacePop(pop, btn) {
  document.body.appendChild(pop);
  const r = btn.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(r.bottom + 4, window.innerHeight - h - 8))}px`;
}

function llRenderTable() {
  const wrap = document.getElementById('ll-tablewrap');
  if (!wrap) return;
  llLoadState();
  llEdit = null;
  const cols = llVisibleCols();
  const rows = llFilteredCtx(null).sort(llCompare);
  const cnt = document.getElementById('ll-count');
  if (cnt) cnt.textContent = `${rows.length}件／全${longleadItems.length}件`;
  const cb = document.getElementById('ll-colsbtn');
  if (cb) cb.textContent = llHidden.size ? `列の表示（${llHidden.size}列を非表示）▾` : '列の表示 ▾';

  const t = el('table', 'll-table' + (canEditLL ? ' can-edit' : ''));
  const thead = el('thead'), hr = el('tr');
  cols.forEach(c => {
    const th = el('th', c.wide ? 'wide' : '');
    const filtered = llExcl[c.key] && llExcl[c.key].size, sorted = llSort && llSort.key === c.key;
    th.appendChild(el('span', '', c.label));
    const b = el('button', 'll-fbtn' + (filtered || sorted ? ' on' : ''), sorted ? (llSort.dir > 0 ? '▲' : '▼') : '▼');
    b.type = 'button';
    b.title = `${c.label}で並べ替え・絞り込み` + (filtered ? '（絞り込み中）' : '');
    if (filtered) b.classList.add('filtered');
    b.addEventListener('click', e => { e.stopPropagation(); llOpenPop(c, b); });
    th.appendChild(b);
    hr.appendChild(th);
  });
  thead.appendChild(hr);
  t.appendChild(thead);

  const tb = el('tbody');
  rows.forEach(ctx => tb.appendChild(llBuildRow(ctx)));
  t.appendChild(tb);
  if (canEditLL) {
    // 押す：選ぶ（No. はフォームを開く）／ダブルクリック：入力
    t.addEventListener('mousedown', e => {
      const td = e.target.closest('td');
      if (!td || !td.dataset.key || td.classList.contains('ll-editing')) return;
      const id = td.closest('tr').dataset.id;
      if (td.dataset.key === 'row_no') { e.preventDefault(); llFinishEdit(true).then(() => { const it = llItemById(id); if (it) llOpenEditor(it); }); return; }
      e.preventDefault();
      if (llEdit) llFinishEdit(true);
      llSelect(id, td.dataset.key);
    });
    t.addEventListener('dblclick', e => {
      const td = e.target.closest('td');
      if (!td || !td.dataset.key || td.classList.contains('ll-editing')) return;
      llStartEdit(td.closest('tr').dataset.id, td.dataset.key);
    });
  }
  const scroll = { l: wrap.scrollLeft, t: wrap.scrollTop };
  wrap.innerHTML = '';
  wrap.appendChild(t);
  if (!rows.length) wrap.appendChild(el('div', 'dt-muted ll-empty', '条件に合う長納期品はありません'));
  wrap.scrollLeft = scroll.l; wrap.scrollTop = scroll.t;
  if (llSel && !llCellTd(llSel.id, llSel.key)) llSel = null;
  llMarkSel();
}

function llBuildRow(ctx) {
  const it = ctx.it;
  const tr = el('tr', [ctx.j ? `j-${ctx.j}` : '', ctx.closed ? 'closed' : ''].filter(Boolean).join(' '));
  tr.dataset.id = it.id;
  llVisibleCols().forEach(c => {
    const v = c.key === 'judge' ? ctx.judge : it[c.key];
    const td = el('td', (c.cls || '') + (c.wide ? ' wide' : ''), c.chip ? '' : v === null || v === undefined ? '' : String(v));
    td.dataset.key = c.key;
    if (c.chip && it.category) td.appendChild(el('span', `ll-chip cat-${llCatKey(it.category) || 'x'}`, llCatName(it.category)));
    if (c.cls && c.cls.includes('ll-clip') && v) td.title = String(v); // 省略した文字はマウスを乗せると全文
    if (c.machine && ctx.col && ctx.col.machine !== it.machine) { td.classList.add('ll-mapped'); td.title = `電気工程表では「${ctx.col.machine}」`; }
    if (c.key === 'row_no' && canEditLL) td.title = '押すと全項目のフォーム（削除もここから）';
    if (c.key === 'judge') {
      if (ctx.j) { td.classList.add(ctx.j === 'test' ? 'late' : 'soon'); td.title = ctx.judgeFull.replace('⚠ ', ''); }
      if (!ctx.col) td.title = '電気工程表に、この工番・機械の行がありません（進捗確認表には出ません）';
    }
    tr.appendChild(td);
  });
  return tr;
}

// ─── セルの選択と入力（Excel に近い操作） ───────────────────
// 選んでいるとき：矢印キー・Tab（Shift+Tab）・Enter（Shift+Enter）で移動、F2 かダブルクリックで入力、文字を打つと上書きで入力、Esc で選択を外す
// 入力中：Tab・Enter で確定して次のマスを選ぶ、Esc で取り消し、ほかを押すと確定。1マス確定するごとに保存する
// 並び順は、並べ替え・絞り込みをし直すまで変えない
const LL_EDIT_KEYS = LL_COLS.map(c => c.key).filter(k => k !== 'row_no' && k !== 'judge');
let llEdit = null;              // { id, key, input, td, done }
let llSel = null;               // { id, key } 選んでいるマス
let llSaveChain = Promise.resolve();

function llItemById(id) { return longleadItems.find(x => String(x.id) === String(id)); }
function llCellTd(id, key) { return document.querySelector(`#ll-tablewrap tr[data-id="${id}"] td[data-key="${key}"]`); }
function llMarkSel() {
  document.querySelectorAll('#ll-tablewrap td.ll-sel').forEach(x => x.classList.remove('ll-sel'));
  if (!llSel) return;
  const td = llCellTd(llSel.id, llSel.key);
  if (td) td.classList.add('ll-sel');
}
function llSelect(id, key) {
  llSel = { id: String(id), key };
  llMarkSel();
  const td = llCellTd(id, key);
  if (td) td.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}

function llStartEdit(id, key, firstChar) {
  if (llEdit) { llFinishEdit(true).then(() => llStartEdit(id, key, firstChar)); return; }
  if (!LL_EDIT_KEYS.includes(key)) { llSelect(id, key); return; } // No.・判定は入力できない
  const it = llItemById(id), td = llCellTd(id, key);
  if (!it || !td) return;
  llSelect(id, key);
  let input;
  if (key === 'category') {
    input = el('select', 'll-cellinput');
    [...new Set([...LL_CATEGORIES, ...longleadItems.map(x => x.category).filter(Boolean)])]
      .sort((a, b) => llCatIdx(llCatKey(a)) - llCatIdx(llCatKey(b)) || a.localeCompare(b))
      .forEach(c => input.appendChild(new Option(c, c)));
  } else {
    input = el('input', 'll-cellinput'); input.type = 'text';
    const lists = {
      project_number: () => [...allColumns.map(c => c.project_number), ...longleadItems.map(x => x.project_number)],
      machine: () => [...allColumns.filter(c => c.project_number === it.project_number).map(c => c.machine), ...longleadItems.filter(x => x.project_number === it.project_number).map(x => x.machine)],
      unit: () => longleadItems.map(x => x.unit),
      supplier: () => longleadItems.map(x => x.supplier),
      customer_name: () => longleadItems.map(x => x.customer_name),
    };
    if (lists[key]) {
      td.appendChild(llDatalist('ll-dl-cell', lists[key]()));
      input.setAttribute('list', 'll-dl-cell');
    }
    if (key === 'due_text') input.placeholder = '例 2027/1/20、1/下旬';
  }
  input.value = it[key] ?? '';
  const w = td.getBoundingClientRect().width;
  td.classList.add('ll-editing');
  td.style.minWidth = `${Math.max(w, key === 'status_note' || key === 'comment' || key === 'model' ? 260 : 90)}px`;
  [...td.childNodes].forEach(n => { if (n.tagName !== 'DATALIST') n.remove(); });
  td.title = '';
  td.appendChild(input);
  llEdit = { id: String(id), key, input, td, done: false };
  input.focus();
  if (firstChar !== undefined && input.tagName === 'INPUT') { input.value = firstChar; input.setSelectionRange(firstChar.length, firstChar.length); }
  else if (input.tagName === 'INPUT') input.setSelectionRange(input.value.length, input.value.length); // ダブルクリック・F2 は末尾から
  input.addEventListener('keydown', e => {
    if (e.isComposing || e.keyCode === 229) return; // 日本語の変換中の Enter は確定に使わない
    if (e.key === 'Tab') { e.preventDefault(); llFinishEdit(true, { col: e.shiftKey ? -1 : 1 }); }
    else if (e.key === 'Enter') { e.preventDefault(); llFinishEdit(true, { row: e.shiftKey ? -1 : 1 }); }
    else if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); llFinishEdit(false); }
  });
  input.addEventListener('blur', () => { if (llEdit && llEdit.input === input) llFinishEdit(true); });
}

// 入力を終える。save=false は取り消し。move があれば次のマスを選ぶ
async function llFinishEdit(save, move) {
  const ed = llEdit;
  if (!ed || ed.done) return;
  ed.done = true;
  llEdit = null;
  const it = llItemById(ed.id);
  if (!it) return;
  let val = ed.input.value.trim();
  val = val === '' ? null : val;
  const old = it[ed.key] ?? null;
  if (save && val !== old && (ed.key === 'project_number' || ed.key === 'item_name') && !val) {
    alert(`${ed.key === 'item_name' ? '品名' : '工事番号'}は空にできません`);
    save = false;
  }
  const changed = save && val !== old;
  const patch = {};
  if (changed) {
    patch[ed.key] = val;
    if (ed.key === 'due_text') patch.due_date = parseLongleadDue(val).date;
    Object.assign(it, patch); // 先に画面に出す（保存は後ろで順番に）
  }
  // 行を描き直す（判定・色も変わる）
  const tr = ed.td.closest('tr');
  if (tr) tr.replaceWith(llBuildRow(llRowCtx(it)));
  if (changed) llQueueSave(it, patch, old, ed.key);
  llMarkSel();
  if (move) llMoveSel(move);
}

// 選んでいるマスを動かす（隠している列は飛ばす。Tab は行の端で次の行へ）
function llMoveSel(move) {
  if (!llSel) return;
  const trs = [...document.querySelectorAll('#ll-tablewrap tbody tr')];
  const keys = llVisibleCols().map(c => c.key);
  let r = trs.findIndex(x => x.dataset.id === llSel.id);
  let c = keys.indexOf(llSel.key);
  if (r < 0 || c < 0) return;
  if (move.col) {
    c += move.col;
    if (move.wrap && c >= keys.length) { c = 0; r++; }
    if (move.wrap && c < 0) { c = keys.length - 1; r--; }
    c = Math.max(0, Math.min(keys.length - 1, c));
  }
  if (move.row) r += move.row;
  if (r < 0 || r >= trs.length) return;
  llSelect(trs[r].dataset.id, keys[c]);
}

// 選んでいるときのキー操作（入力中・フォームや小窓を開いているときは使わない）
document.addEventListener('keydown', e => {
  if (currentView !== 'longlead' || !canEditLL || !llSel || llEdit) return;
  const a = document.activeElement;
  if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
  const m = document.getElementById('ll-modal');
  if ((m && !m.hidden) || llPop || !document.getElementById('admin-modal').hidden) return;
  if (e.ctrlKey || e.metaKey || e.altKey) return;
  const moves = { ArrowRight: { col: 1 }, ArrowLeft: { col: -1 }, ArrowDown: { row: 1 }, ArrowUp: { row: -1 } };
  if (moves[e.key]) { e.preventDefault(); llMoveSel(moves[e.key]); return; }
  if (e.key === 'Tab') { e.preventDefault(); llMoveSel({ col: e.shiftKey ? -1 : 1, wrap: true }); return; }
  if (e.key === 'Enter') { e.preventDefault(); llMoveSel({ row: e.shiftKey ? -1 : 1 }); return; }
  if (e.key === 'F2') { e.preventDefault(); llStartEdit(llSel.id, llSel.key); return; }
  if (e.key === 'Escape') { llSel = null; llMarkSel(); return; }
  // 文字を打つと上書きで入力を始める（日本語入力中は Process になるので、ダブルクリック・F2 を使う）
  if (e.key.length === 1 && LL_EDIT_KEYS.includes(llSel.key) && llSel.key !== 'category') { e.preventDefault(); llStartEdit(llSel.id, llSel.key, e.key); }
});

// 保存は1つずつ順番に（同じ行を続けて直しても、前の保存の後の updated_at で上書き確認ができる）
function llQueueSave(it, patch, old, key) {
  savingCount++;
  setSaveStatus('saving');
  llSaveChain = llSaveChain.then(async () => {
    try {
      const cur = await sb.from('denki_longlead_items').select('updated_at').eq('id', it.id).maybeSingle();
      if (cur.error) throw cur.error;
      if (!cur.data) throw new Error('ほかの人がこの品を削除していました');
      if (!sameTime(cur.data.updated_at, it.updated_at)) { const e = new Error('conflict'); e.conflict = true; throw e; }
      const r = await sb.from('denki_longlead_items')
        .update({ ...patch, updated_at: new Date().toISOString(), updated_by: await currentEmail() })
        .eq('id', it.id).select('updated_at, updated_by');
      if (r.error) throw r.error;
      if (!r.data.length) throw new Error('権限がないか、ログインが切れています');
      it.updated_at = r.data[0].updated_at;
      it.updated_by = r.data[0].updated_by;
      setSaveStatus('saved');
    } catch (e) {
      setSaveStatus('error');
      if (e.conflict) alert('ほかの人が先にこの品を更新していました。最新の内容を読み込みます。\n内容を確かめてから、もう一度入力してください。');
      else alert(`保存できませんでした（${key}）。\n${e.message || e}\n\nログインが切れている場合は、ページを再読み込みしてください。`);
      if (llEdit) llFinishEdit(false);
      await loadLonglead();
      renderAll();
    } finally {
      savingCount--;
    }
  });
  return llSaveChain;
}

// ─── フィルターの小窓（Excel のオートフィルター） ─────────
function llClosePop() { if (llPop) { llPop.remove(); llPop = null; } }
function llOpenPop(c, btn) {
  if (llPop && llPop.dataset.key === c.key) { llClosePop(); return; }
  llClosePop();
  const pop = el('div', 'll-fpop');
  pop.dataset.key = c.key;
  pop.addEventListener('click', e => e.stopPropagation());
  llPop = pop;

  const sortBtn = (label, dir) => {
    const s = el('button', 'll-fsort' + (llSort && llSort.key === c.key && llSort.dir === dir ? ' on' : ''), label);
    s.type = 'button';
    s.addEventListener('click', () => { llSort = { key: c.key, dir }; llSaveState(); llClosePop(); llRenderTable(); });
    pop.appendChild(s);
  };
  sortBtn(c.num || c.key === 'due_text' ? '↑ 昇順（小さい順・早い順）' : '↑ 昇順（あ→ん・A→Z）', 1);
  sortBtn(c.num || c.key === 'due_text' ? '↓ 降順（大きい順・遅い順）' : '↓ 降順（ん→あ・Z→A）', -1);
  if (llSort && llSort.key === c.key) {
    const s = el('button', 'll-fsort', '並べ替えを外す'); s.type = 'button';
    s.addEventListener('click', () => { llSort = null; llSaveState(); llClosePop(); llRenderTable(); });
    pop.appendChild(s);
  }
  if (c.key !== 'item_name') {
    const h = el('button', 'll-fsort', 'この列を隠す'); h.type = 'button';
    h.addEventListener('click', () => { llHidden.add(c.key); llSaveState(); llClosePop(); llRenderTable(); });
    pop.appendChild(h);
  }
  pop.appendChild(el('div', 'll-fsep'));

  // 値の一覧（ほかの列で絞り込んだ後の値）。並びは列の並べ替えと同じ考え方
  const counts = new Map(), order = new Map();
  llFilteredCtx(c.key).forEach(ctx => {
    const v = llCellVal(ctx, c.key);
    counts.set(v, (counts.get(v) || 0) + 1);
    if (!order.has(v)) order.set(v, c.sort ? c.sort(ctx.it) : v);
  });
  (llExcl[c.key] || new Set()).forEach(v => { if (!counts.has(v)) { counts.set(v, 0); order.set(v, v); } }); // 外した値も戻せるように出す
  const vals = [...counts.keys()].sort((a, b) => {
    if ((a === LL_BLANK) !== (b === LL_BLANK)) return a === LL_BLANK ? 1 : -1;
    const oa = order.get(a), ob = order.get(b);
    if (c.num && !isNaN(Number(a)) && !isNaN(Number(b))) return Number(a) - Number(b);
    return typeof oa === 'number' && typeof ob === 'number' ? oa - ob || String(a).localeCompare(String(b), 'ja')
      : String(oa).localeCompare(String(ob), 'ja', { numeric: true });
  });
  const excl = new Set(llExcl[c.key] || []); // 小窓の中で変えている途中の値

  const search = el('input', 'll-input ll-fsearch'); search.type = 'search'; search.placeholder = '検索';
  pop.appendChild(search);
  const list = el('div', 'll-flist');
  pop.appendChild(list);
  const drawList = () => {
    list.innerHTML = '';
    const q = llNorm(search.value);
    const shown = vals.filter(v => !q || llNorm(v).includes(q));
    const all = el('label', 'll-fitem all');
    const ac = el('input'); ac.type = 'checkbox';
    const nOn = shown.filter(v => !excl.has(v)).length;
    ac.checked = nOn === shown.length; ac.indeterminate = nOn > 0 && nOn < shown.length;
    ac.addEventListener('change', () => { shown.forEach(v => ac.checked ? excl.delete(v) : excl.add(v)); drawList(); });
    all.appendChild(ac); all.appendChild(el('span', '', q ? '(検索結果をすべて選択)' : '(すべて選択)'));
    list.appendChild(all);
    shown.forEach(v => {
      const row = el('label', 'll-fitem');
      const cb = el('input'); cb.type = 'checkbox'; cb.checked = !excl.has(v);
      cb.addEventListener('change', () => { cb.checked ? excl.delete(v) : excl.add(v); drawList(); });
      row.appendChild(cb);
      row.appendChild(el('span', 'll-fval', c.key === 'category' && v !== LL_BLANK ? llCatName(v) : v));
      row.appendChild(el('em', '', String(counts.get(v))));
      list.appendChild(row);
    });
    if (!shown.length) list.appendChild(el('div', 'dt-muted', '該当なし'));
    ok.disabled = vals.every(v => excl.has(v));
  };
  search.addEventListener('input', drawList);

  const foot = el('div', 'll-ffoot');
  const ok = el('button', 'am-btn sm dark', 'OK'); ok.type = 'button';
  ok.addEventListener('click', () => { llExcl[c.key] = excl; llSaveState(); llClosePop(); llRenderTable(); });
  const cancel = el('button', 'am-btn sm', 'キャンセル'); cancel.type = 'button';
  cancel.addEventListener('click', llClosePop);
  if (llExcl[c.key] && llExcl[c.key].size) {
    const off = el('button', 'am-btn sm', '絞り込みを外す'); off.type = 'button';
    off.addEventListener('click', () => { delete llExcl[c.key]; llSaveState(); llClosePop(); llRenderTable(); });
    foot.appendChild(off);
  }
  foot.appendChild(el('span', 'll-grow'));
  foot.appendChild(ok); foot.appendChild(cancel);
  pop.appendChild(foot);
  drawList();

  document.body.appendChild(pop);
  const r = btn.getBoundingClientRect();
  const w = pop.offsetWidth, h = pop.offsetHeight;
  pop.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
  pop.style.top = `${Math.max(8, Math.min(r.bottom + 4, window.innerHeight - h - 8))}px`;
  setTimeout(() => search.focus(), 0);
}
document.addEventListener('click', () => llClosePop());
document.addEventListener('keydown', e => { if (e.key === 'Escape') llClosePop(); });
