'use strict';
/* SessionClear 前端：档案柜 × 焚毁单 */
const $ = s => document.querySelector(s);
const esc = s => String(s == null ? '' : s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---- helpers ----
const human = b => { if (b == null) return '–'; if (b > 1073741824) return (b / 1073741824).toFixed(2) + ' GB'; if (b > 1048576) return (b / 1048576).toFixed(1) + ' MB'; if (b > 1024) return (b / 1024).toFixed(0) + ' KB'; return b + ' B'; };
const dstr = ms => { const d = new Date(ms); return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0'); };
const agoCls = ms => { const age = Date.now() - ms; return age < 86400000 * 7 ? 'age-c' : age < 86400000 * 30 ? 'age-h' : 'age-m'; };
async function api(path, opts) {
  const r = await fetch(path, opts);
  return { code: r.status, body: await r.json().catch(() => ({})) };
}
function pollJob(id, onProg) {
  return new Promise((resolve, reject) => {
    (async function tick() {
      const { body } = await api('/api/jobs/' + id);
      if (!body || body.error) return reject(new Error(body && body.error || 'job lost'));
      if (onProg) onProg(body);
      if (body.state === 'done') return resolve(body);
      if (body.state === 'error') return reject(new Error(body.error || '任务失败'));
      setTimeout(tick, 700);
    })();
  });
}
async function waitForOverview(rounds = 60) {
  for (let i = 0; i < rounds; i++) {
    const { body } = await api('/api/overview');
    if (body && body.apps) return body;
    await new Promise(r => setTimeout(r, 2000));
  }
  return null;
}

// ---- state ----
const S = { apps: [], maxBytes: 1, app: null, store: 0, sessions: [], picked: new Set(), filter: '', jobs: [] };

// ---- rail ----
function renderRail() {
  const box = $('#app-list'); box.innerHTML = '';
  const withData = S.apps.filter(a => a.stores.some(s => s.sessions > 0 || s.dbBytes > 1e6));
  const gone = S.apps.length - withData.length;
  $('#rail-count').textContent = '(' + withData.length + (gone ? ' +' + gone + ' 空' : '') + ')';
  S.maxBytes = Math.max(1, ...withData.map(a => Math.max(a.totalBytes, ...a.stores.map(s => s.dbBytes || 0))));
  for (const a of withData) {
    const card = document.createElement('div');
    card.className = 'app-card' + (a.locked ? ' locked' : '');
    const sum = Math.max(a.totalBytes, a.stores.reduce((x, s) => x + (s.dbBytes || s.bytes), 0));
    const nSess = a.stores.reduce((x, s) => x + s.sessions, 0);
    const last = Math.max(...a.stores.map(s => s.lastMs || 0), 0);
    const isRemnant = a.source === 'registered' && (!a.exe || !a.exe.length || a.exe.length === 0);
    card.innerHTML =
      '<div class="ac-top"><span class="ac-name">' + esc(a.name.replace('（自动发现）', '')) + '</span>' +
      '<div class="ac-tags">' +
      (a.source === 'auto' ? '<span class="tag auto">AUTO</span>' : '') +
      (isRemnant ? '<span class="tag remnant">卸载残留</span>' : '') +
      (a.running ? '<span class="stamp">在用</span>' : (a.storeLock && a.storeLock.selfProtect ? '<span class="stamp gold">自护</span>' : '')) +
      '</div></div>' +
      '<div class="ac-bar"><div class="ac-fill" style="width:' + Math.min(100, Math.round(sum / S.maxBytes * 100)) + '%"></div></div>' +
      '<div class="ac-meta"><span class="b">' + human(sum) + '</span><span>' + nSess + ' 会话 · ' + (last ? dstr(last) : '–') + '</span></div>';
    card.onclick = () => openApp(a);
    a._card = card;
    box.appendChild(card);
  }
  const st = { apps: withData.length, sessions: withData.reduce((x, a) => x + a.stores.reduce((y, s) => y + s.sessions, 0), 0), size: withData.reduce((x, a) => x + Math.max(a.totalBytes, a.stores.reduce((y, s) => y + (s.dbBytes || s.bytes), 0)), 0) };
  $('#st-apps').textContent = st.apps; $('#st-sessions').textContent = st.sessions; $('#st-size').textContent = human(st.size);
}

// ---- overview refresh ----
async function doScan(force) {
  const btn = $('#btn-scan'); btn.classList.add('on');
  try {
    if (force) {
      const { body, code } = await api('/api/scan', { method: 'POST' });
      if (code === 409) { noteScan('已有任务在执行，等待完成…'); await new Promise(r => setTimeout(r, 3000)); }
      else if (body.jobId) { dockAdd('scan', '全景扫描'); await pollJob(body.jobId, j => dockProg('scan', j.progress)); }
      const ov = await api('/api/overview?fresh=1');
      if (ov.body && ov.body.apps) { S.apps = ov.body.apps; $('#home-chip').textContent = ov.body.home || ''; renderRail(); noteScan(null); }
    } else {
      const first = await waitForOverview();
      if (first) { S.apps = first.apps; $('#home-chip').textContent = first.home || ''; renderRail(); noteScan(null); }
    }
  } catch (e) { noteScan('扫描失败：' + e.message + '（稍后点右上重试）'); }
  btn.classList.remove('on');
  if (!S.apps.length) noteScan('未发现带会话数据的 agent 软件。点「重新扫描」或稍后再试。');
}
function noteScan(msg) {
  const box = $('#app-list');
  let note = $('#scan-note');
  if (msg) { if (!note) { note = document.createElement('div'); note.id = 'scan-note'; note.className = 'empty-note'; note.style.color = '#c9a24b'; box.appendChild(note); } note.textContent = msg; }
  else if (note) note.remove();
  const bn = $('#boot-note'); if (bn) bn.remove();
}

// ---- open app ----
function openApp(a) {
  S.app = a; S.picked.clear();
  document.querySelectorAll('.app-card').forEach(c => c.classList.remove('sel'));
  if (a._card) a._card.classList.add('sel');
  $('#ledger-empty').classList.add('hide');
  $('#ledger-body').classList.remove('hide');
  $('#ld-name').textContent = a.name.replace('（自动发现）', '') + (a.source === 'auto' ? ' · 自动发现' : '');
  const bg = $('#ld-badges'); bg.innerHTML = '';
  const mk = (t, cls) => { const e = document.createElement('span'); e.className = cls || 'tag'; e.textContent = t; bg.appendChild(e); };
  a.stores.forEach(s => mk(s.kind + ' ×' + s.sessions, 'tag'));
  if (a.running) mk('进程运行中 · 删除禁用', 'stamp');
  if (a.selfProtect) mk('工具自护中', 'stamp gold');
  $('#ld-sess').textContent = a.stores.reduce((x, s) => x + s.sessions, 0);
  $('#ld-size').textContent = human(a.totalBytes);
  const first = a.stores.reduce((m, s) => Math.min(m || 1e18, s.firstMs || 1e18), null);
  const last = a.stores.reduce((m, s) => Math.max(m || 0, s.lastMs || 0), 0);
  $('#ld-range').textContent = (first && last && first !== 1e18) ? dstr(first).slice(2) + '→' + dstr(last).slice(2) : '–';
  const chips = $('#store-chips'); chips.innerHTML = '';
  a.stores.forEach((s, i) => {
    const c = document.createElement('button');
    c.className = 'chip' + (i === S.store ? ' on' : '') + (s.aux ? ' aux' : '');
    c.textContent = (s.storeLabel || s.kind) + ' · ' + s.sessions + ' 条 · ' + human(Math.max(s.bytes, s.dbBytes || 0));
    c.title = s.path;
    c.onclick = () => { S.store = i; loadSessions(); chips.querySelectorAll('.chip').forEach(x => x.classList.remove('on')); c.classList.add('on'); };
    chips.appendChild(c);
  });
  loadSessions();
}

async function loadSessions() {
  S.sessions = []; S.picked.clear();
  $('#rows').innerHTML = ''; $('#rows-loading').classList.remove('hide'); $('#rows-empty').classList.add('hide');
  updBar();
  try {
    const { body, code } = await api('/api/sessions?app=' + encodeURIComponent(S.app.id) + '&store=' + S.store);
    if (!body.jobId) { $('#rows-loading').classList.add('hide'); $('#rows-empty').classList.remove('hide'); S.err = '会话列表读取失败（' + JSON.stringify(body) + '）'; noteScan(S.err); return; }
    const done = await pollJob(body.jobId, j => { if (j.progress) $('#rows-loading').textContent = '开卷清点 ' + (j.progress.done || 0) + '/' + (j.progress.total || '?'); });
    S.sessions = done.result.items;
    S.lockNow = done.result.running || (S.app.stores[S.store].selfProtect && !window.forceMode);
    S.auxNow = !!done.result.aux; S.auxLabel = done.result.storeLabel || '';
    $('#rows-loading').classList.add('hide');
    if (!S.sessions.length) $('#rows-empty').classList.remove('hide');
    renderRows();
  } catch (e) {
    $('#rows-loading').textContent = '读取失败：' + e.message; noteScan('读取失败：' + e.message);
  }
}

function renderRows() {
  const tb = $('#rows'); tb.innerHTML = '';
  let bn = $('#aux-banner');
  if (S.auxNow) {
    if (!bn) { bn = document.createElement('div'); bn.id = 'aux-banner'; bn.className = 'aux-banner'; document.querySelector('.rows-wrap').prepend(bn); }
    bn.textContent = 'ⓘ ' + S.auxLabel + ' —— 附属数据（日志/快照/缓存），不是会话记录，不参与会话恢复；可删但请知悉其性质。';
    bn.classList.remove('hide');
  } else if (bn) bn.classList.add('hide');
  const f = S.filter.toLowerCase();
  const list = S.sessions.filter(s => !f || (s.label + ' ' + (s.extra || '') + ' ' + s.id).toLowerCase().includes(f));
  for (const s of list) {
    const tr = document.createElement('tr');
    if (S.picked.has(s.id)) tr.className = 'picked';
    const box = '<input type="checkbox" class="punch"' + (S.lockNow ? ' disabled title="所在应用进程或存储被锁定"' : '') + (S.picked.has(s.id) ? ' checked' : '') + '>';
    const hot = Date.now() - s.lastMs < 5 * 60000;
    tr.innerHTML = '<td class="col-punch">' + box + '</td>' +
      '<td><div class="cell-title"><div><div class="sess-name" data-peek="' + esc(s.id) + '" title="' + esc(s.label) + '">' + (hot ? '<span style="color:var(--flare)" title="5 分钟内仍活跃，删除可能导致该会话丢失">⚡</span> ' : '') + esc(s.label) + '</div>' +
      (s.extra ? '<div class="sess-sub">' + esc(String(s.extra).replace(/^file:/, '')) + '</div>' : '') + '</div></div></td>' +
      '<td class="col-when ' + agoCls(s.lastMs) + '">' + dstr(s.lastMs) + '</td>' +
      '<td class="col-size">' + (s.bytes ? human(s.bytes) : '·') + '</td>';
    tr.querySelector('.punch').addEventListener('change', ev => {
      if (ev.target.checked) S.picked.add(s.id); else S.picked.delete(s.id);
      tr.classList.toggle('picked', ev.target.checked); updBar();
    });
    const nm = tr.querySelector('.sess-name');
    if (nm) nm.addEventListener('click', () => openPeek(s));
    tb.appendChild(tr);
  }
}

function updBar() {
  const ab = $('#actionbar');
  const picked = S.sessions.filter(s => S.picked.has(s.id));
  const bytes = picked.reduce((x, s) => x + s.bytes, 0);
  if (S.picked.size) {
    ab.classList.remove('hide');
    $('#pk-n').textContent = S.picked.size;
    $('#pk-b').textContent = bytes ? human(bytes) : '待计量';
  } else ab.classList.add('hide');
}

// ---- dock ----
function dockAdd(kind, label) {
  const d = $('#dock'); d.classList.remove('hide');
  let row = $('#dj-' + kind);
  if (!row) { row = document.createElement('div'); row.className = 'dj'; row.id = 'dj-' + kind; $('#dock-list').prepend(row); }
  row.innerHTML = '<span class="dot"></span><span class="txt"><b>' + label + '</b> …</span>';
  return kind;
}
function dockProg(kind, prog) {
  const row = $('#dj-' + kind); if (!row || !prog) return;
  row.querySelector('.txt').innerHTML = '<b>' + kind + '</b> · ' + (prog.phase || '') + ' ' + (prog.done || '') + (prog.total ? '/' + prog.total : '');
}
function dockDone(kind, txt) {
  const row = $('#dj-' + kind); if (!row) return;
  row.classList.add('done');
  row.querySelector('.txt').innerHTML = '<b>' + kinds(kind) + '</b> ✓ ' + esc(txt || '完成');
}
function dockFail(kind, msg) { const row = $('#dj-' + kind); if (!row) return; row.classList.add('error'); row.querySelector('.txt').innerHTML = '<b>' + kind + '</b> ✗ ' + esc(msg); }
function kinds(k) { return k === 'scan' ? '扫描' : k; }

// ---- burn slip ----
function openSlip() {
  const picked = S.sessions.filter(s => S.picked.has(s.id));
  if (!picked.length) return;
  const bytes = picked.reduce((x, s) => x + s.bytes, 0);
  const st = S.app.stores[S.store];
  $('#slip-no').textContent = String(Math.floor(Math.random() * 900000) + 100000);
  $('#slip-app').textContent = S.app.name;
  $('#slip-store').textContent = st.kind + ' — ' + (st.path || st.rawPath);
  $('#slip-sum').textContent = picked.length + ' 份 · ' + (bytes ? human(bytes) : '体积待计量') + (st.kind === 'opencode-db' ? '（库文件 VACUUM 后收缩）' : '');
  const ul = $('#slip-list'); ul.innerHTML = '';
  picked.slice(0, 10).forEach(s => {
    const li = document.createElement('li');
    li.textContent = (dstr(s.lastMs) + '  ' + s.label);
    ul.appendChild(li);
  });
  $('#slip-more').textContent = picked.length > 10 ? '… 以及另外 ' + (picked.length - 10) + ' 份' : '';
  const WARN_BASE = '<b>⚠ 警告</b>：会话数据删除后不可恢复（除勾选备份）。云端同步型软件（豆包/Trae 等）本地清除不代表云端记录消失；正在运行的应用会被拒绝写入。';
  const sharedN = picked.filter(s => s.sharedTarget).length;
  const sharedNote = sharedN ? '<br><b style="color:#b3412f">⚠ 存储粒度提示</b>：该存储的会话集中存放于同一文件，删除其中任一条 = 整个历史文件被删除（涉及 ' + sharedN + ' 条选中会话）。' : '';
  const hotN = picked.filter(s => Date.now() - s.lastMs < 5 * 60000).length;
  document.querySelector('.slip-warn').innerHTML = WARN_BASE + sharedNote + (hotN ? '<br><b style="color:#b3412f">⚡ 批次含 ' + hotN + ' 个 5 分钟内活跃会话</b>——应用可能正在使用它们，删除后当前上下文即丢。' : '');
  $('#slip-type').value = '';
  $('#slip-fire').disabled = true;
  $('#opt-force-wrap').classList.toggle('hide', true);
  $('#slip-run').classList.add('hide');
  $('#slip-body-wrap') && $('#slip-body-wrap').classList.remove('hide');
  document.querySelectorAll('.slip-body,.slip-foot').forEach(e => e.classList.remove('hide'));
  $('#modal').classList.remove('hide');
  setTimeout(() => $('#slip-type').focus(), 50);
}
function openForceUI(on) { $('#opt-force-wrap').classList.toggle('hide', !on); }

$('#slip-type').addEventListener('input', e => { $('#slip-fire').disabled = e.target.value !== 'DELETE'; });
$('#run-close').addEventListener('click', () => $('#modal').classList.add('hide'));
$('#slip-cancel').addEventListener('click', () => $('#modal').classList.add('hide'));
$('#modal-veil').addEventListener('click', () => $('#modal').classList.add('hide'));
document.addEventListener('keydown', e => { if (e.key === 'Escape') $('#modal').classList.add('hide'); });

$('#btn-export').addEventListener('click', async () => {
  const ids = [...S.picked];
  if (!ids.length) return;
  dockAdd('export', '导出');
  try {
    const { body, code } = await api('/api/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app: S.app.id, store: S.store, ids }) });
    if (code !== 200) throw new Error(body.error || ('HTTP ' + code));
    const done = await pollJob(body.jobId);
    dockDone('export', done.result.count + ' 会话 → ' + done.result.destDir);
    toast('已导出 ' + done.result.count + ' 会话到 ' + done.result.destDir);
  } catch (e) { dockFail('export', e.message); }
});
function toast(msg) {
  let t = $('#toast');
  if (!t) { t = document.createElement('div'); t.id = 'toast'; t.className = 'toast'; document.body.appendChild(t); }
  t.textContent = msg; t.classList.add('show');
  setTimeout(() => t.classList.remove('show'), 5000);
}

$('#slip-fire').addEventListener('click', async () => {
  const ids = [...S.picked];
  const body = { app: S.app.id, store: S.store, ids: ids, backup: $('#slip-backup').checked, force: $('#slip-force').checked, confirm: 'DELETE' };
  document.querySelectorAll('.slip-body,.slip-foot').forEach(e => e.classList.add('hide'));
  $('#slip-run').classList.remove('hide');
  $('#run-label').textContent = '焚烧中 · ' + ids.length + ' 份';
  $('#run-fill').style.width = '8%';
  $('#run-log').textContent = '';
  if (body.force) openForceUI(true);
  dockAdd('delete', '焚毁');
  try {
    // 焚毁前导出（只读，失败不阻断删除，但会在日志提示）
    if ($('#slip-export').checked) {
      $('#run-label').textContent = '先导出会话原文…';
      try {
        const ex = await api('/api/export', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app: S.app.id, store: S.store, ids }) });
        if (ex.body.jobId) { const exj = await pollJob(ex.body.jobId); $('#run-log').textContent += '\n· 已导出 ' + (exj.result.count || 0) + ' 会话 → ' + (exj.result.destDir || ''); }
      } catch (e) { $('#run-log').textContent += '\n· 导出失败（不阻断焚毁）: ' + e.message; }
    }
    $('#run-label').textContent = '焚烧中 · ' + ids.length + ' 份';
    $('#run-fill').style.width = '20%';
    const { body: rs, code } = await api('/api/delete', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
    if (code !== 200) throw new Error(rs.error || ('HTTP ' + code));
    const done = await pollJob(rs.jobId, j => {
      dockProg('delete', j.progress);
      const p = j.progress || {};
      let w = 8, label = '焚烧中';
      if (p.phase === 'backup') { w = 25; label = '先入备份区…'; }
      if (p.phase === 'rows') { label = '清删数据行'; w = 25 + 60 * ((p.done || 0) / (p.total || 1)); }
      if (p.phase === 'files') { label = '删除文件'; w = 25 + 60 * ((p.done || 0) / (p.total || 1)); }
      if (p.phase === 'vacuum') { label = '压缩整库（可能需要几分钟）…'; w = 88; }
      $('#run-fill').style.width = Math.min(w, 92) + '%';
      $('#run-label').textContent = label;
      if (p.phase) $('#run-log').textContent += '\n· ' + p.phase + ' ' + (p.done || '');
    });
    $('#run-fill').style.width = '100%';
    dockDone('delete', ids.length + ' 份');
    const r = done.result || {};
    const rep = $('#run-report'); rep.classList.remove('hide');
    rep.innerHTML = '<span class="ok">已焚毁</span>' +
      ids.length + ' 份会话 · ' + (r.freed ? '回收 ' + human(r.freed) : '空间待 VACUUM 生效') +
      (r.backup ? '<br>备份留存：' + esc(r.backup) : '') +
      (!$('#slip-backup').checked ? '' : '') +
      (r.vacuumed ? '<br>整库 VACUUM 完成：' + human(r.before) + ' → ' + human(r.after) : '') +
      (r.vacuumSkip ? '<br><b style="color:#b3412f">' + esc(r.vacuumSkip) + '</b>' : '') +
      (r.rows ? '<br><span class="sub" style="color:#6b5f42;font-size:11px">行数据：' + esc(JSON.stringify(r.rows)) + '</span>' : '');
    $('#run-label').textContent = '执行完毕';
    btn2vis();
    // 刷新当前视图数据
    S.app._deletedIds = ids;
    loadSessions().then(() => doScan(false));
  } catch (e) {
    $('#run-label').textContent = '执行失败';
    $('#run-log').textContent += '\nERR ' + e.message;
    dockFail('delete', e.message);
    btn2vis();
  }
});
function btn2vis() { const b = $('#run-close'); b.style.display = 'block'; }

// ---- quick selects ----
$('.quick').addEventListener('click', e => {
  const b = e.target; if (!b.classList || !b.classList.contains('qbtn')) return;
  const days = Number(b.dataset.days || 0);
  if (b.id === 'q-all') { S.sessions.forEach(s => S.picked.add(s.id)); }
  else if (b.id === 'q-none') S.picked.clear();
  if (days) {
    const cut = Date.now() - days * 86400000;
    S.sessions.forEach(s => { if (s.lastMs < cut) S.picked.add(s.id); });
  }
  if (b.id === 'q-empty') { S.sessions.forEach(s => { if (s.bytes && s.bytes <= 1024) S.picked.add(s.id); }); }
  renderRows(); updBar();
});
$('#search').addEventListener('input', e => { S.filter = e.target.value.trim(); renderRows(); });
$('#btn-scan').addEventListener('click', () => doScan(true));
$('#btn-burn').addEventListener('click', openSlip);
$('#dock-fold').addEventListener('click', () => $('#dock-list').classList.toggle('hide'));

// ---- 预览抽屉 ----
async function openPeek(s) { await peekTo(S.app.id, S.store, s.id, s.label); }
async function peekTo(appId, storeIndex, sessionId, label) {
  const dr = $('#drawer');
  dr.classList.add('open');
  $('#dr-title').textContent = label || sessionId;
  $('#dr-body').innerHTML = '<div class="dr-note">开卷中…</div>';
  try {
    const { body, code } = await api('/api/peek', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app: appId, store: storeIndex, id: sessionId }) });
    if (code !== 200) throw new Error(body.error || ('HTTP ' + code));
    const done = await pollJob(body.jobId);
    const items = (done.result && done.result.items) || [];
    if (!items.length) { $('#dr-body').innerHTML = '<div class="dr-note">' + (done.result && done.result.err ? '该会话暂无可读正文：' + esc(done.result.err) : '会话为空或正文不落本地（云端型）') + '</div>'; return; }
    $('#dr-body').innerHTML = items.map(it => {
      const who = { user: '用户', assistant: '助手', tool: '工具', system: '系统' }[it.role] || it.role;
      return '<div class="bub ' + it.role + '"><span class="who">' + who + '</span>' + esc(it.text) + '</div>';
    }).join('');
  } catch (e) {
    $('#dr-body').innerHTML = '<div class="dr-note">预览失败：' + esc(e.message) + '</div>';
  }
}
$('#dr-close').addEventListener('click', () => $('#drawer').classList.remove('open'));
document.addEventListener('keydown', e => { if (e.key === 'Escape') { $('#drawer').classList.remove('open'); $('#searchpanel').classList.add('hide'); } });

// ---- 全文检索 ----
function escRx(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }
async function runSearch() {
  const q = $('#gsearch').value.trim();
  if (!q) return;
  const panel = $('#searchpanel');
  panel.classList.remove('hide');
  $('#sp-q').textContent = '「' + q + '」';
  $('#sp-meta').textContent = '检索中…';
  $('#sp-body').innerHTML = '';
  try {
    const { body, code } = await api('/api/search', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ query: q }) });
    if (code !== 200) throw new Error(body.error || body.message || ('HTTP ' + code));
    const done = await pollJob(body.jobId, j => { if (j.progress) $('#sp-meta').textContent = '扫描中 ' + (j.progress.done || 0) + '/' + (j.progress.total || '?') + ' · ' + (j.progress.app || ''); });
    const r = done.result || {};
    const groups = r.groups || [];
    $('#sp-meta').textContent = (done.result.ms || 0) + 'ms · ' + groups.reduce((x, g) => x + g.hits.length, 0) + ' 处命中' + (r.truncated ? '（已达扫描上限，结果可能不全）' : '');
    if (!groups.length) { $('#sp-body').innerHTML = '<div class="sp-note">没有命中的会话正文</div>'; return; }
    const first = q.split(/\s+/)[0];
    $('#sp-body').innerHTML = groups.map(g =>
      '<div class="sp-group"><div class="sp-gname">' + esc(g.appName) + ' · ' + g.kind + '（' + g.hits.length + '）</div>' +
      g.hits.map(h =>
        '<div class="sp-hit" data-app="' + esc(g.appId) + '" data-store="' + g.storeIndex + '" data-id="' + esc(h.sessionId) + '">' +
        '<div class="hlabel"><span class="role">' + h.role + '</span>' + esc(h.label) + '</div>' +
        '<div class="hsnippet">' + esc(h.snippet).replace(new RegExp(escRx(first), 'i'), m0 => '<mark>' + m0 + '</mark>') + '</div></div>'
      ).join('') + '</div>').join('');
    $('#sp-body').querySelectorAll('.sp-hit').forEach(el => el.addEventListener('click', () => {
      const g = groups.find(x => x.appId === el.dataset.app);
      const h = g && g.hits.find(x => x.sessionId === el.dataset.id);
      peekTo(el.dataset.app, Number(el.dataset.store), el.dataset.id, h ? h.label : el.dataset.id);
    }));
  } catch (e) {
    $('#sp-meta').textContent = '';
    $('#sp-body').innerHTML = '<div class="sp-note">检索失败：' + esc(e.message) + '</div>';
  }
}
$('#gsearch').addEventListener('keydown', e => { if (e.key === 'Enter') runSearch(); });
$('#sp-close').addEventListener('click', () => $('#searchpanel').classList.add('hide'));

// ---- 瘦身估算 ----
$('#btn-shrink').addEventListener('click', async () => {
  const ids = [...S.picked];
  if (!ids.length) return;
  toast('瘦身估算中（只读盘点 base64 载荷）…');
  try {
    const { body, code } = await api('/api/shrink', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ app: S.app.id, store: S.store, ids }) });
    if (code !== 200) throw new Error(body.error || ('HTTP ' + code));
    const done = await pollJob(body.jobId);
    const r = done.result || {};
    toast('瘦身估算：' + ids.length + ' 会话中冗余 base64 载荷 ≈ ' + human(r.reclaimBytes || 0) + (r.detail && r.detail.hits ? '（' + r.detail.hits + ' 处）' : '') + ' —— 实际瘦身未启用');
  } catch (e) { toast('估算失败：' + e.message); }
});

// ---- 定时扫描 settings ----
(async () => {
  try {
    const { body } = await api('/api/settings');
    $('#set-autoscan').checked = !!body.autoScan;
    $('#set-interval').value = String(body.intervalMin || 30);
  } catch (e) {}
})();
$('#set-autoscan').addEventListener('change', async e => {
  await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoScan: e.target.checked, intervalMin: Number($('#set-interval').value) }) });
  toast(e.target.checked ? '定时扫描已开启（服务存活期间生效）' : '定时扫描已关闭');
});
$('#set-interval').addEventListener('change', async e => {
  await api('/api/settings', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ autoScan: $('#set-autoscan').checked, intervalMin: Number(e.target.value) }) });
});

// ---- boot ----
doScan(false);
