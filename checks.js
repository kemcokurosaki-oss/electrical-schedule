// ─── 確認事項・決定事項・担当者の一覧 ─────────────────────────
// 項目ごとの「今の状況」を1行ずつ管理する（sheet.js の詳細表示から使う）
//   確認事項 … denki_item_checks（ステップは kind='step'、自由に足した行は kind='free'）
//               ステップの行は、何か入れるまで DB に無い（無いときの済/未は、状態が完了かどうかで決まる）
//               skipped=true のステップは、その工番・機械では「不要」（数にも次の行にも入れない）
//   決定事項 … denki_item_decisions（項目ごとに1行の自由に書く欄。decided_on は最後に書き直した日）
//   担当者   … profiles・notification_recipients・members をメールでまとめた一覧（承認フローと同じ表）
let itemChecks = {};     // noteKey → 行の配列（作った順）
let itemDecisions = {};  // noteKey → 行の配列
let people = [];         // [{ name, email, dept }]
let checksReady = true;  // 新しい表を読めるか（SQL を実行するまで false）
let skipReady = true;    // ステップの要・不要（skipped の列）を使えるか（SQL を実行するまで false）
const CUSTOMER = '客先'; // 社外の相手。アラートは行を作った人へ送る

// ─── 読み込み ─────────────────────────────────────────
async function loadPeople() {
  const [p, n, m] = await Promise.all([
    sb.from('profiles').select('name, email, department'),
    sb.from('notification_recipients').select('name, email, department, active'),
    sb.from('members').select('name, email'),
  ]);
  const map = new Map();
  const add = (name, email, dept) => {
    const e = String(email || '').trim().toLowerCase(), nm = String(name || '').trim();
    if (!e || !nm) return;
    const cur = map.get(e);
    if (!cur) map.set(e, { name: nm, email: e, dept: String(dept || '').trim() });
    else if (!cur.dept && dept) cur.dept = String(dept).trim();
  };
  (p.data || []).forEach(r => add(r.name, r.email, r.department));
  (n.data || []).filter(r => r.active !== false).forEach(r => add(r.name, r.email, r.department));
  (m.data || []).forEach(r => add(r.name, r.email, ''));
  people = [...map.values()].sort((a, b) => a.name.localeCompare(b.name, 'ja'));
}

function sortChecks(rows) { return rows.sort((a, b) => String(a.created_at).localeCompare(String(b.created_at))); }
function sortDecisions(rows) { return rows.sort((a, b) => String(a.decided_on).localeCompare(String(b.decided_on)) || String(a.created_at).localeCompare(String(b.created_at))); }

async function loadChecks(projectNumbers) {
  itemChecks = {}; itemDecisions = {};
  try {
    const [cs, ds, sk] = await Promise.all([
      fetchAll(() => sb.from('denki_item_checks').select('*').in('project_number', projectNumbers).order('created_at')),
      fetchAll(() => sb.from('denki_item_decisions').select('*').in('project_number', projectNumbers).order('decided_on')),
      sb.from('denki_item_checks').select('skipped').limit(1),
    ]);
    skipReady = !sk.error;
    if (sk.error) console.warn('denki_item_checks の skipped を読めないため、ステップの要・不要を切り替えられません（SQL を実行していない？）', sk.error);
    cs.forEach(r => { (itemChecks[noteKey(r.project_number, r.machine, r.process_no)] ||= []).push(r); });
    ds.forEach(r => { (itemDecisions[noteKey(r.project_number, r.machine, r.process_no)] ||= []).push(r); });
    Object.values(itemChecks).forEach(sortChecks);
    Object.values(itemDecisions).forEach(sortDecisions);
    checksReady = true;
  } catch (e) {
    console.warn('確認事項・決定事項の表を読めません（SQL を実行していない？）', e);
    checksReady = false;
  }
}

// 選んだ項目だけ読み直す
async function refreshChecks(pn, machine, no) {
  if (!checksReady) return;
  const m = q => q.eq('project_number', pn).eq('machine', machine).eq('process_no', no);
  const [c, d] = await Promise.all([m(sb.from('denki_item_checks').select('*')), m(sb.from('denki_item_decisions').select('*'))]);
  const key = noteKey(pn, machine, no);
  if (!c.error) { if (c.data.length) itemChecks[key] = sortChecks(c.data); else delete itemChecks[key]; }
  if (!d.error) { if (d.data.length) itemDecisions[key] = sortDecisions(d.data); else delete itemDecisions[key]; }
}

// ─── 表示用の行 ───────────────────────────────────────
// ステップ（管理画面の順）→ 自由に足した行（作った順）。ステップの設定から外れた行は、自由な行として残す
function checkRows(pn, machine, no) {
  const saved = itemChecks[noteKey(pn, machine, no)] || [];
  const defs = stepDefs[no] || [];
  const done0 = recOf(pn, machine, no).status === '完了';
  const steps = defs.map(label => saved.find(r => r.kind === 'step' && r.label === label)
    || { id: null, kind: 'step', label, done: done0, skipped: false, assignee_email: null, assignee_name: null, due_date: null });
  const free = saved.filter(r => r.kind !== 'step' || !defs.includes(r.label)).map(r => r.kind === 'step' ? { ...r, orphan: true } : r);
  return [...steps, ...free];
}
function decisionsOf(pn, machine, no) { return itemDecisions[noteKey(pn, machine, no)] || []; }
function decisionText(pn, machine, no) { return decisionsOf(pn, machine, no).map(r => r.body).join('\n\n'); }
// 不要にしたステップは、済/未の数に入れない
const isSkipped = r => r.kind === 'step' && !r.orphan && !!r.skipped;
function checkCountText(rows) {
  rows = rows.filter(r => !isSkipped(r));
  if (!rows.length) return '';
  const n = rows.filter(r => r.done).length;
  return n === rows.length ? '✓ すべて済' : `${n} / ${rows.length}`;
}
function checkDue(r) {
  if (r.done || isSkipped(r) || !r.due_date) return '';
  const n = daysFromToday(r.due_date);
  return n < 0 ? 'late' : n <= WARN_DAYS ? 'soon' : '';
}

// 議事録用
function checksSnap(pn, machine, no) {
  return checkRows(pn, machine, no).map(r => ({ k: r.kind === 'step' && !r.orphan ? 's:' + r.label : r.id, l: r.label, d: !!r.done, x: isSkipped(r), w: r.assignee_name || '', due: r.due_date || '' }));
}
function decisionsSnap(pn, machine, no) { return decisionText(pn, machine, no); }

// ─── 保存 ─────────────────────────────────────────────
// 行ごとに書く。ほかの人が先に変えていたら conflict にする（sheet.js の runSave が読み直す）
async function writeRow(table, row, base, patch) {
  const now = new Date().toISOString(), by = await currentEmail();
  if (!row.id) {
    const res = await sb.from(table).insert({ ...base, ...patch, created_by: by, updated_at: now, updated_by: by }).select('*');
    if (res.error) { if (res.error.code === '23505') { const e = new Error('conflict'); e.conflict = true; throw e; } throw res.error; }
    if (!res.data.length) throw new Error('権限がないか、ログインが切れています');
    return res.data[0];
  }
  const cur = await sb.from(table).select('updated_at').eq('id', row.id).maybeSingle();
  if (cur.error) throw cur.error;
  if (!cur.data || !sameTime(cur.data.updated_at, row.updated_at)) { const e = new Error('conflict'); e.conflict = true; throw e; }
  const res = await sb.from(table).update({ ...patch, updated_at: now, updated_by: by }).eq('id', row.id).select('*');
  if (res.error) throw res.error;
  if (!res.data.length) throw new Error('権限がないか、ログインが切れています');
  return res.data[0];
}
async function deleteRow(table, row) {
  const cur = await sb.from(table).select('updated_at').eq('id', row.id).maybeSingle();
  if (cur.error) throw cur.error;
  if (!cur.data || !sameTime(cur.data.updated_at, row.updated_at)) { const e = new Error('conflict'); e.conflict = true; throw e; }
  const res = await sb.from(table).delete().eq('id', row.id).select('id');
  if (res.error) throw res.error;
  if (!res.data.length) throw new Error('権限がないか、ログインが切れています');
}
function putCache(store, key, saved, sorter) {
  const list = (store[key] || []).filter(r => r.id !== saved.id);
  list.push(saved);
  store[key] = sorter(list);
}
function dropCache(store, key, id) {
  const list = (store[key] || []).filter(r => r.id !== id);
  if (list.length) store[key] = list; else delete store[key];
}

function saveCheck(row, patch) {
  return trackSave(runSave(async (pn, machine, no) => {
    const p = { ...patch };
    // 行を新しく作るステップは、済/未を今の見た目のまま残す
    if (!row.id && row.kind === 'step' && p.done === undefined) p.done = !!row.done;
    if (row.orphan) p.kind = 'free'; // 設定から外れたステップは、自由な行に変える
    const saved = await writeRow('denki_item_checks', row,
      { project_number: pn, machine, process_no: no, kind: row.kind, label: row.label }, p);
    putCache(itemChecks, noteKey(pn, machine, no), saved, sortChecks);
  }));
}
function addCheck(label) {
  return saveCheck({ id: null, kind: 'free', label }, {});
}
function removeCheck(row) {
  return trackSave(runSave(async (pn, machine, no) => {
    await deleteRow('denki_item_checks', row);
    dropCache(itemChecks, noteKey(pn, machine, no), row.id);
  }));
}
// 決定事項の欄を保存する（項目ごとに1行。空にしたら消す。同時に作られて2行あれば1行にまとめる）
function saveDecisionFrom(ta) {
  if (!canEdit || !sheetSel || ta.dataset.note !== noteKey(sheetSel.pn, sheetSel.machine, sheetSel.no)) return Promise.resolve();
  const body = ta.value.replace(/\s+$/, '');
  if (body === decisionText(sheetSel.pn, sheetSel.machine, sheetSel.no)) return Promise.resolve();
  return trackSave(runSave(async (pn, machine, no) => {
    const nk = noteKey(pn, machine, no);
    const [first, ...rest] = decisionsOf(pn, machine, no);
    for (const r of rest) { await deleteRow('denki_item_decisions', r); dropCache(itemDecisions, nk, r.id); }
    if (!body) {
      if (first) { await deleteRow('denki_item_decisions', first); dropCache(itemDecisions, nk, first.id); }
      return;
    }
    const saved = await writeRow('denki_item_decisions', first || { id: null }, { project_number: pn, machine, process_no: no },
      { decided_on: todayStr(), body });
    putCache(itemDecisions, nk, saved, sortDecisions);
  }));
}

// ─── 詳細表示の部品 ───────────────────────────────────
let addingCheck = false;     // 「＋確認事項を追加」の入力欄を出しているか

function personSelect(row, ro) {
  const s = el('select', 'ck-who');
  s.disabled = ro;
  const opt = (value, text, parent) => { const o = el('option', '', text); o.value = value; (parent || s).appendChild(o); return o; };
  opt('', '担当者 －');
  opt('@customer', CUSTOMER);
  const curEmail = String(row.assignee_email || '').toLowerCase();
  if (curEmail && !people.some(p => p.email === curEmail)) opt(curEmail, row.assignee_name || curEmail);
  const depts = [...new Set(people.map(p => p.dept))].sort((a, b) =>
    (!a) - (!b) || (b.includes('電') - a.includes('電')) || a.localeCompare(b, 'ja'));
  depts.forEach(d => {
    const g = el('optgroup');
    g.label = d || 'その他';
    people.filter(p => p.dept === d).forEach(p => opt(p.email, p.name, g));
    s.appendChild(g);
  });
  s.value = curEmail || (row.assignee_name === CUSTOMER ? '@customer' : '');
  s.addEventListener('change', () => {
    const v = s.value;
    if (v === '@customer') saveCheck(row, { assignee_email: null, assignee_name: CUSTOMER });
    else if (!v) saveCheck(row, { assignee_email: null, assignee_name: null });
    else saveCheck(row, { assignee_email: v, assignee_name: (people.find(p => p.email === v) || {}).name || row.assignee_name || v });
  });
  return s;
}

function dateInput(cls, value, ro, onChange) {
  const d = el('input', cls);
  d.type = 'date'; d.value = value || ''; d.disabled = ro;
  d.addEventListener('click', () => { try { d.showPicker(); } catch (_) { /* 対応していないブラウザ */ } });
  d.addEventListener('change', () => onChange(d.value || null));
  return d;
}

// 一度だけ保存するように、Enter と blur の両方から呼ばれても1回にする
function commitOnce(input, fn) {
  let done = false;
  const go = () => { if (done) return; done = true; fn(input.value.trim()); };
  input.addEventListener('focus', () => { done = false; });
  input.addEventListener('blur', go);
  input.addEventListener('keydown', e => {
    if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); input.blur(); }
    if (e.key === 'Escape') { input.value = input.defaultValue; input.blur(); }
  });
  return go;
}

function renderChecks(parent, pn, machine, no, ro) {
  const rows = checkRows(pn, machine, no);
  const next = rows.findIndex(r => !r.done && !isSkipped(r));
  const list = el('div', 'ck-list');
  rows.forEach((r, i) => {
    // 1行に ✓・名前・担当者・期限・× を並べる（期限が近い・過ぎたら期限の欄に色）
    const off = isSkipped(r);
    const it = el('div', 'ck-row' + (off ? ' off' : r.done ? ' on' : '') + (i === next ? ' next' : ''));
    const cb = el('button', 'dt-check ck-box');
    cb.type = 'button'; cb.disabled = ro || off; cb.textContent = r.done ? '✓' : '';
    cb.title = r.done ? '未に戻す' : '済にする';
    cb.addEventListener('click', () => saveCheck(r, { done: !r.done }));
    it.appendChild(cb);
    const free = !(r.kind === 'step' && !r.orphan);
    if (!free) {
      // 決まったステップは、名前の右に要・不要のトグル（この工番・機械だけに効く）
      const cell = el('div', 'ck-labelcell');
      cell.appendChild(el('span', 'ck-label', r.label));
      const tg = el('button', 'ck-tog' + (off ? '' : ' on'));
      tg.type = 'button';
      tg.setAttribute('role', 'switch');
      tg.setAttribute('aria-checked', off ? 'false' : 'true');
      tg.appendChild(el('span', 'ck-tog-text', off ? '不要' : '要'));
      tg.appendChild(el('i', 'ck-tog-knob'));
      tg.disabled = ro || !skipReady;
      tg.title = !skipReady ? '要・不要の切り替えは、管理者が SQL を実行すると使えます'
        : off ? 'この工番・機械では不要（押すと必要に戻す）' : 'この工番・機械で必要（押すと不要にする）';
      tg.addEventListener('click', () => saveCheck(r, { skipped: !off }));
      cell.appendChild(tg);
      it.appendChild(cell);
    } else {
      // 名前の欄と × を同じ枠に入れ、担当者・期限を右端にそろえる
      const cell = el('div', 'ck-labelcell');
      const li = el('input', 'ck-label-input');
      li.type = 'text'; li.value = r.label; li.defaultValue = r.label; li.readOnly = ro;
      li.title = r.label + (ro ? '' : '（押すと名前を直せます）');
      if (!ro) commitOnce(li, v => { if (v && v !== r.label) saveCheck(r, { label: v }); else li.value = r.label; });
      cell.appendChild(li);
      if (!ro) {
        const x = el('button', 'ck-del', '×');
        x.type = 'button'; x.title = 'この確認事項を消す';
        x.addEventListener('click', () => { if (confirm(`「${r.label}」を消しますか？`)) removeCheck(r); });
        cell.appendChild(x);
      }
      it.appendChild(cell);
    }
    it.appendChild(personSelect(r, ro || off));
    const due = checkDue(r);
    const dd = dateInput('ck-due' + (due ? ' ' + due : ''), r.due_date, ro || off, v => saveCheck(r, { due_date: v }));
    if (due) {
      const n = daysFromToday(r.due_date);
      dd.title = due === 'late' ? `${-n}日遅れ` : n === 0 ? '今日まで' : `あと${n}日`;
    }
    it.appendChild(dd);
    list.appendChild(it);
  });

  if (!ro) {
    if (addingCheck) {
      const ai = el('input', 'ck-new');
      ai.type = 'text'; ai.placeholder = '確認事項（例：盤メーカーの寸法回答待ち）';
      commitOnce(ai, v => { addingCheck = false; if (v) addCheck(v); else renderDetail(); });
      list.appendChild(ai);
      setTimeout(() => ai.focus(), 0);
    } else {
      const add = el('button', 'ck-add', '＋ 確認事項を追加');
      add.type = 'button';
      add.addEventListener('click', () => { addingCheck = true; renderDetail(); });
      list.appendChild(add);
    }
  }
  if (!rows.length && ro) list.appendChild(el('span', 'dt-muted', '確認事項はありません'));
  parent.appendChild(list);
}

function renderDecisions(parent, pn, machine, no, ro) {
  const box = el('div', 'dt-memo dc-box');
  box.appendChild(el('span', 'dt-label', '決定事項'));
  const ta = el('textarea', 'dt-memo-input dc-input');
  ta.value = decisionText(pn, machine, no);
  ta.readOnly = ro;
  ta.dataset.note = noteKey(pn, machine, no);
  ta.placeholder = '決まったこと（例：11/28 盤の扉は両開きで決定）';
  ta.addEventListener('blur', () => saveDecisionFrom(ta));
  box.appendChild(ta);
  parent.appendChild(box);
}

// ─── 履歴・議事録の書き方 ─────────────────────────────
function diffChecks(base, cur) {
  const b = new Map((base || []).map(x => [x.k, x])), c = new Map((cur || []).map(x => [x.k, x]));
  const out = [], flips = [];
  let other = false;
  (cur || []).forEach(x => {
    const o = b.get(x.k);
    const who = v => v || 'なし', dd = v => v ? md(v) : 'なし';
    if (!o) {
      const extra = [x.x && '不要', x.w && `担当 ${x.w}`, x.due && `期限 ${md(x.due)}`, x.d && '済'].filter(Boolean).join('、');
      out.push(`追加「${x.l}」${extra ? `（${extra}）` : ''}`); other = true;
      return;
    }
    const parts = [];
    if (o.l !== x.l) parts.push(`名前「${o.l}」→「${x.l}」`);
    if (!!o.x !== !!x.x) parts.push(x.x ? '不要にする' : '必要に戻す');
    if (o.d !== x.d) parts.push(x.d ? '済' : '未に戻す');
    if (o.w !== x.w) parts.push(`担当 ${who(o.w)} → ${who(x.w)}`);
    if (o.due !== x.due) parts.push(`期限 ${dd(o.due)} → ${dd(x.due)}`);
    if (!parts.length) return;
    if (parts.length === 1 && o.d !== x.d && x.d) flips.push(x); else other = true;
    out.push(`「${x.l}」：${parts.join('、')}`);
  });
  (base || []).forEach(x => { if (!c.has(x.k)) { out.push(`削除「${x.l}」`); other = true; } });
  // 状態を完了にして全部が済になったときは、1行にまとめる
  if (!other && flips.length > 1 && (cur || []).every(x => x.d || x.x)) return ['すべて済'];
  return out;
}
// 1件の記録（denki_history の行）を、見出しと内容の組に直す
function histLines(r) {
  const lines = [];
  (r.changed || []).forEach(f => {
    const b = (r.base || {})[f], c = (r.cur || {})[f];
    if (f === 'checks') diffChecks(b, c).forEach(v => lines.push({ k: '確認事項', v }));
    else if (f === 'decide') lines.push({ k: '決定事項', v: (Array.isArray(c) ? c.map(x => x.body).join('\n') : c) || '（なし）' });
    else if (f === 'memo') lines.push({ k: r.process_no ? '申し送り・その他' : 'メモ', v: c || '（なし）' });
    else lines.push({ k: SNAP_LABELS[f] || f, v: `${histValue(f, b)} → ${histValue(f, c)}` });
  });
  return lines;
}
