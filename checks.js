// ─── 確認事項・決定事項・担当者の一覧 ─────────────────────────
// 項目ごとの「今の状況」を1行ずつ管理する（sheet.js の詳細表示から使う）
//   確認事項 … denki_item_checks（ステップは kind='step'、自由に足した行は kind='free'）
//               ステップの行は、何か入れるまで DB に無い（無いときの済/未は、状態が完了かどうかで決まる）
//   決定事項 … denki_item_decisions（日付付きで1件ずつ）
//   担当者   … profiles・notification_recipients・members をメールでまとめた一覧（承認フローと同じ表）
let itemChecks = {};     // noteKey → 行の配列（作った順）
let itemDecisions = {};  // noteKey → 行の配列
let people = [];         // [{ name, email, dept }]
let checksReady = true;  // 新しい表を読めるか（SQL を実行するまで false）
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
    const [cs, ds] = await Promise.all([
      fetchAll(() => sb.from('denki_item_checks').select('*').in('project_number', projectNumbers).order('created_at')),
      fetchAll(() => sb.from('denki_item_decisions').select('*').in('project_number', projectNumbers).order('decided_on')),
    ]);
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
    || { id: null, kind: 'step', label, done: done0, assignee_email: null, assignee_name: null, due_date: null });
  const free = saved.filter(r => r.kind !== 'step' || !defs.includes(r.label)).map(r => r.kind === 'step' ? { ...r, orphan: true } : r);
  return [...steps, ...free];
}
function decisionsOf(pn, machine, no) { return itemDecisions[noteKey(pn, machine, no)] || []; }
function checkCountText(rows) {
  if (!rows.length) return '';
  const n = rows.filter(r => r.done).length;
  return n === rows.length ? '✓ すべて済' : `${n} / ${rows.length}`;
}
function checkDue(r) {
  if (r.done || !r.due_date) return '';
  const n = daysFromToday(r.due_date);
  return n < 0 ? 'late' : n <= WARN_DAYS ? 'soon' : '';
}

// 議事録用
function checksSnap(pn, machine, no) {
  return checkRows(pn, machine, no).map(r => ({ k: r.kind === 'step' && !r.orphan ? 's:' + r.label : r.id, l: r.label, d: !!r.done, w: r.assignee_name || '', due: r.due_date || '' }));
}
function decisionsSnap(pn, machine, no) {
  return decisionsOf(pn, machine, no).map(r => ({ k: r.id, date: r.decided_on, body: r.body }));
}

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
function saveDecision(row, patch) {
  return trackSave(runSave(async (pn, machine, no) => {
    const saved = await writeRow('denki_item_decisions', row, { project_number: pn, machine, process_no: no }, patch);
    putCache(itemDecisions, noteKey(pn, machine, no), saved, sortDecisions);
  }));
}
function removeDecision(row) {
  return trackSave(runSave(async (pn, machine, no) => {
    await deleteRow('denki_item_decisions', row);
    dropCache(itemDecisions, noteKey(pn, machine, no), row.id);
  }));
}

// ─── 詳細表示の部品 ───────────────────────────────────
let addingCheck = false;     // 「＋確認事項を追加」の入力欄を出しているか
let addingDecision = false;  // 「＋追加」（決定事項）の入力欄を出しているか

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
  const next = rows.findIndex(r => !r.done);
  const list = el('div', 'ck-list');
  rows.forEach((r, i) => {
    const it = el('div', 'ck-row' + (r.done ? ' on' : '') + (i === next ? ' next' : ''));
    const top = el('div', 'ck-top');
    const cb = el('button', 'dt-check ck-box');
    cb.type = 'button'; cb.disabled = ro; cb.textContent = r.done ? '✓' : '';
    cb.title = r.done ? '未に戻す' : '済にする';
    cb.addEventListener('click', () => saveCheck(r, { done: !r.done }));
    top.appendChild(cb);
    if (r.kind === 'step' && !r.orphan) {
      top.appendChild(el('span', 'ck-label', r.label));
    } else {
      const li = el('input', 'ck-label-input');
      li.type = 'text'; li.value = r.label; li.defaultValue = r.label; li.readOnly = ro;
      li.title = '確認事項（押すと名前を直せます）';
      if (!ro) commitOnce(li, v => { if (v && v !== r.label) saveCheck(r, { label: v }); else li.value = r.label; });
      top.appendChild(li);
      if (!ro) {
        const x = el('button', 'ck-del', '×');
        x.type = 'button'; x.title = 'この確認事項を消す';
        x.addEventListener('click', () => { if (confirm(`「${r.label}」を消しますか？`)) removeCheck(r); });
        top.appendChild(x);
      }
    }
    it.appendChild(top);

    const sub = el('div', 'ck-sub');
    sub.appendChild(personSelect(r, ro));
    sub.appendChild(dateInput('ck-due', r.due_date, ro, v => saveCheck(r, { due_date: v })));
    const due = checkDue(r);
    if (due) {
      const n = daysFromToday(r.due_date);
      sub.appendChild(el('span', 'dt-due ' + due, due === 'late' ? `${-n}日遅れ` : n === 0 ? '今日まで' : `あと${n}日`));
    }
    it.appendChild(sub);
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
  const box = el('div', 'dc-box');
  const head = el('div', 'dc-head');
  head.appendChild(el('span', 'dt-label', '決定事項'));
  if (!ro && !addingDecision) {
    const add = el('button', 'ck-add dc-addbtn', '＋ 追加');
    add.type = 'button';
    add.addEventListener('click', () => { addingDecision = true; renderDetail(); });
    head.appendChild(add);
  }
  box.appendChild(head);

  const rows = decisionsOf(pn, machine, no);
  rows.forEach(r => {
    const it = el('div', 'dc-row');
    const top = el('div', 'dc-top');
    top.appendChild(dateInput('dc-date', r.decided_on, ro, v => { if (v) saveDecision(r, { decided_on: v }); else renderDetail(); }));
    if (!ro) {
      const x = el('button', 'ck-del', '×');
      x.type = 'button'; x.title = 'この決定事項を消す';
      x.addEventListener('click', () => { if (confirm('この決定事項を消しますか？')) removeDecision(r); });
      top.appendChild(x);
    }
    it.appendChild(top);
    const ta = el('textarea', 'dc-body');
    ta.value = r.body; ta.defaultValue = r.body; ta.readOnly = ro; ta.rows = 2;
    if (!ro) ta.addEventListener('blur', () => {
      const v = ta.value.replace(/\s+$/, '');
      if (!v) { ta.value = r.body; alert('決定事項を消すときは × を押してください。'); return; }
      if (v !== r.body) saveDecision(r, { body: v });
    });
    it.appendChild(ta);
    box.appendChild(it);
  });

  if (!ro && addingDecision) {
    const it = el('div', 'dc-row dc-new');
    const today = meetingActive() ? meetingToday.meeting_date : todayStr();
    const top = el('div', 'dc-top');
    const di = dateInput('dc-date', today, false, () => {});
    top.appendChild(di);
    it.appendChild(top);
    const ta = el('textarea', 'dc-body');
    ta.rows = 2; ta.placeholder = '決まったこと（例：盤の扉は両開きで決定）';
    // 日付と本文の間を行き来している間は閉じない（どちらからも外れたら確定）
    let finished = false;
    const finish = () => setTimeout(() => {
      if (finished || it.contains(document.activeElement)) return;
      finished = true;
      const v = ta.value.replace(/\s+$/, '');
      addingDecision = false;
      if (v) saveDecision({ id: null }, { decided_on: di.value || today, body: v }); else renderDetail();
    }, 0);
    ta.addEventListener('blur', finish);
    di.addEventListener('blur', finish);
    it.appendChild(ta);
    box.appendChild(it);
    setTimeout(() => ta.focus(), 0);
  }
  if (!rows.length && (ro || !addingDecision)) box.appendChild(el('span', 'dt-muted', 'まだありません'));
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
      const extra = [x.w && `担当 ${x.w}`, x.due && `期限 ${md(x.due)}`, x.d && '済'].filter(Boolean).join('、');
      out.push(`追加「${x.l}」${extra ? `（${extra}）` : ''}`); other = true;
      return;
    }
    const parts = [];
    if (o.l !== x.l) parts.push(`名前「${o.l}」→「${x.l}」`);
    if (o.d !== x.d) parts.push(x.d ? '済' : '未に戻す');
    if (o.w !== x.w) parts.push(`担当 ${who(o.w)} → ${who(x.w)}`);
    if (o.due !== x.due) parts.push(`期限 ${dd(o.due)} → ${dd(x.due)}`);
    if (!parts.length) return;
    if (parts.length === 1 && o.d !== x.d && x.d) flips.push(x); else other = true;
    out.push(`「${x.l}」：${parts.join('、')}`);
  });
  (base || []).forEach(x => { if (!c.has(x.k)) { out.push(`削除「${x.l}」`); other = true; } });
  // 状態を完了にして全部が済になったときは、1行にまとめる
  if (!other && flips.length > 1 && (cur || []).every(x => x.d)) return ['すべて済'];
  return out;
}
function diffDecisions(base, cur) {
  const b = new Map((base || []).map(x => [x.k, x])), c = new Map((cur || []).map(x => [x.k, x]));
  const out = [];
  (cur || []).forEach(x => {
    const o = b.get(x.k);
    if (!o) out.push(`${md(x.date)} ${x.body}`);
    else if (o.body !== x.body || o.date !== x.date) out.push(`（修正）${md(x.date)} ${x.body}`);
  });
  (base || []).forEach(x => { if (!c.has(x.k)) out.push(`（削除）${md(x.date)} ${x.body}`); });
  return out;
}
// 1件の記録（denki_history の行）を、見出しと内容の組に直す
function histLines(r) {
  const lines = [];
  (r.changed || []).forEach(f => {
    const b = (r.base || {})[f], c = (r.cur || {})[f];
    if (f === 'checks') diffChecks(b, c).forEach(v => lines.push({ k: '確認事項', v }));
    else if (f === 'decide') diffDecisions(b, c).forEach(v => lines.push({ k: '決定事項', v }));
    else if (f === 'memo') lines.push({ k: r.process_no ? '申し送り・その他' : 'メモ', v: c || '（なし）' });
    else lines.push({ k: SNAP_LABELS[f] || f, v: `${histValue(f, b)} → ${histValue(f, c)}` });
  });
  return lines;
}
