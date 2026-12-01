'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { resolvePaths, expandTemplate, dirStat, rootGuard } = require('./util');

// 元数据库里读会话标题（WorkBuddy: sessions.id == jsonl 文件名）
function loadMetaTitles(store) {
  const m = new Map();
  if (!store['meta-db']) return m;
  const p = expandTemplate(store['meta-db']);
  if (!fs.existsSync(p)) return m;
  let db;
  try {
    db = new DatabaseSync(p, { readOnly: true });
    if (db.prepare("select name from sqlite_master where type='table' and name='sessions'").get()) {
      const cols = db.prepare('pragma table_info(sessions)').all().map(c => c.name);
      const q = 'select id,' + (cols.includes('custom_title') ? 'custom_title,' : '') + 'title from sessions';
      for (const r of db.prepare(q).all()) {
        const t = String((r.custom_title && String(r.custom_title).trim()) || (r.title || '')).trim();
        if (t) m.set(r.id, t.slice(0, 90));
      }
    }
  } catch (e) { /* 库被占用/结构不同：留空走兜底 */ } finally { try { db && db.close(); } catch (e2) {} }
  return m;
}
// jsonl 头部窥探标题（Qoder/Claude 系 summary 行、或首条 user 文本）
function jsonlPeekTitle(fp) {
  try {
    const fd = fs.openSync(fp, 'r');
    const buf = Buffer.alloc(8000);
    const n = fs.readSync(fd, buf, 0, 8000, 0);
    fs.closeSync(fd);
    for (const line of buf.toString('utf8').slice(0, n).split('\n')) {
      if (!line.trim()) continue;
      let j; try { j = JSON.parse(line); } catch (e) { continue; }
      if (j.type === 'summary' && j.summary) return String(j.summary).trim().slice(0, 90);
      // Codex rollout：response_item/message/user 文本
      if (j.type === 'response_item' && j.payload && j.payload.type === 'message' && j.payload.role === 'user') {
        const c = j.payload.content;
        const t = Array.isArray(c) ? (c.map(x => x.text || x.input_text || '').filter(Boolean).join(' ')) : String(c || '');
        const clean = t.replace(/^<(system-reminder|user-instructions)[^>]*>[\s\S]*?<\/\1>\s*/i, '').trim();
        if (clean && !/AGENTS.md instructions|environment_context/.test(clean.slice(0, 60))) return clean.slice(0, 90);
      }
      const msg = j.message || j;
      if (msg.role === 'user' || j.role === 'user') {
        const c = (msg.content !== undefined ? msg.content : j.content);
        let txt = '';
        if (Array.isArray(c)) { const t = c.find(x => x && typeof x.text === 'string' && /text/.test(x.type || '')); txt = t ? t.text : ''; }
        else if (typeof c === 'string') txt = c;
        txt = String(txt).trim();
        if (txt && !/^<(system-reminder|system|environment)/i.test(txt) && !/^\{\s*"type"/.test(txt)) return txt.slice(0, 90);
      }
    }
  } catch (e) {}
  return '';
}

function listFiles(dir, rx) {
  const out = [];
  (function walk(d) {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const fp = path.join(d, e.name);
      if (e.isDirectory()) walk(fp);
      else if (rx.test(e.name)) { try { out.push({ p: fp, st: fs.statSync(fp) }); } catch (err) {} }
    }
  })(dir);
  return out;
}

// kind=file-sessions: one session == one jsonl (+ optional same-name sidecar dir + meta-db rows)
function scanFileSessions(store) {
  const roots = resolvePaths(store.path);
  const metaTitles = loadMetaTitles(store);
  const sessions = [];
  let guardErr = '';
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const g = rootGuard(root);
    if (g) { guardErr = g; continue; }
    const all = listFiles(root, /\.jsonl$/i);
    // 排除 sidecar 目录内的子 jsonl：<parent>/<uuid>.jsonl 存在时，<parent>/<uuid>/** 里的文件属于同一会话
    const isSidecarInner = f => {
      // 向上走目录祖先链：任一祖先目录 X 旁存在 X.jsonl，则本文件属于该会话的 sidecar
      let dir = path.dirname(f.p);
      while (dir.length > root.length && !path.relative(root, dir).startsWith('..')) {
        if (fs.existsSync(dir + '.jsonl')) return true;
        const up = path.dirname(dir);
        if (up === dir) break;
        dir = up;
      }
      return false;
    };
    for (const f of all) {
      if (isSidecarInner(f)) continue;
      const side = f.p.replace(/\.jsonl$/i, '');
      let sideBytes = 0, sideFiles = 0, sideM = 0;
      if (store.sidecar && fs.existsSync(side) && fs.statSync(side).isDirectory()) {
        const d = dirStat(side); sideBytes = d.bytes; sideFiles = d.files; sideM = d.maxM;
      }
      const rel = path.relative(root, f.p).replace(/\\/g, '/');
      const parts = rel.split('/');
      const pathLabel = parts.length > 1 ? parts[parts.length - 2] + '/' + path.basename(f.p) : rel;
      const title = metaTitles.get(path.basename(f.p, '.jsonl')) || jsonlPeekTitle(f.p) || '';
      sessions.push({
        id: path.basename(f.p, path.extname(f.p)),
        lastMs: Math.max(f.st.mtimeMs, sideM),
        bytes: f.st.size + sideBytes,
        files: 1 + sideFiles,
        label: title || pathLabel,
        extra: title ? pathLabel : '',
        targets: store.sidecar && fs.existsSync(side) ? [f.p, side] : [f.p],
        scope: root,
      });
    }
  }
  return { kind: 'file-sessions', label: store.path, sessions, err: guardErr || null };
}

// kind=file-sessions-dir: one session == one subdirectory (mtime of dir tree = last use)
// unit:'file' 时：一个文件=一个会话（如 DeepSeek Harness 的 *.zstd 压缩会话）
function scanDirSessions(store) {
  const roots = resolvePaths(store.path);
  const sessions = [];
  let guardErr = '';
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const g = rootGuard(root);
    if (g) { guardErr = g; continue; }
    if (store.unit === 'file') {
      const rx = new RegExp(store.glob || '\\.(zstd|jsonl|json|db)$', 'i');
      let ents; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
      for (const e of ents) {
        if (!e.isFile() || !rx.test(e.name)) continue;
        const fp = path.join(root, e.name);
        let s = null; try { s = fs.statSync(fp); } catch (err) { continue; }
        sessions.push({
          id: e.name, lastMs: s.mtimeMs, bytes: s.size, files: 1,
          label: (store.label || '') + ' · ' + e.name.replace(/\.(zstd|jsonl|json|db)$/i, '').slice(0, 70),
          targets: [fp],
          scope: root,
        });
      }
      continue;
    }
    let ents; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const fp = path.join(root, e.name);
      const d = dirStat(fp);
      if (!d.files) continue; // 空壳目录不算会话（如 dsh/sessions/v1 版本占位）
      const hint = d.files <= 50 ? dirTitleHint(fp) : '';
      sessions.push({
        id: e.name, lastMs: d.maxM || fs.statSync(fp).mtimeMs, bytes: d.bytes, files: d.files,
        label: hint || e.name,
        targets: [fp],
        scope: root,
      });
    }
  }
  return { kind: 'file-sessions-dir', label: store.path, sessions, err: guardErr || null };
}

// kind=vscdb: workspaceStorage/<hash> dirs —— 只列**确实有聊天数据**的工作区；标题三源提取
const VSC_TITLE_KEYS = ['chat.ChatSessionStore.index', 'interactive.sessions', 'memento/interactive-session'];
function hasChatEvidence(fp) {
  const cs = path.join(fp, 'chatSessions');
  try {
    const files = fs.readdirSync(cs).filter(f => f.endsWith('.json'));
    for (const f of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(cs, f), 'utf8'));
        if ((j.requests && j.requests.length) || String(j.customTitle || j.title || '').trim()) return true;
      } catch (e) {}
    }
  } catch (e) {}
  const dbp = path.join(fp, 'state.vscdb');
  if (fs.existsSync(dbp)) {
    let db;
    try {
      db = new DatabaseSync(dbp, { readOnly: true });
      for (const key of VSC_TITLE_KEYS) {
        try {
          const r = db.prepare('select value from ItemTable where key=?').get(key);
          const s = r ? String(r.value) : '';
          if (s.length > 10 && s !== '[]' && s !== '{}' && /title|sessions|entries|header|initialPrompt/i.test(s)) { db.close(); return true; }
        } catch (e) {}
      }
      db.close();
    } catch (e) { return false; }
  }
  return false;
}
function vscdbTitleHints(fp) {
  const titles = [];
  const dbp = path.join(fp, 'state.vscdb');
  if (fs.existsSync(dbp)) {
    let db;
    try {
      db = new DatabaseSync(dbp, { readOnly: true });
      for (const key of VSC_TITLE_KEYS) {
        try {
          const row = db.prepare('select value from ItemTable where key=?').get(key);
          if (!row || !row.value) continue;
          const j = JSON.parse(String(row.value));
          let list = Array.isArray(j) ? j : (j.sessions || j.entries || []);
          if (!Array.isArray(list)) list = Object.values(list); // v2 索引：entries 是 {id:{...}} 对象
          const dated = list.map(s => ({ s, t: (s.lastMessageDate || (s.timing && s.timing.lastRequestEnded) || 0) })).sort((a, b) => a.t - b.t).slice(-3).reverse();
          for (const { s } of dated) {
            if (s.isEmpty) continue;
            const t = String(s.title || s.customTitle || s.label || s.header || s.initialPrompt || '').trim();
            if (t && !titles.includes(t.slice(0, 50))) titles.push(t.slice(0, 50));
          }
        } catch (e) { /* kv 结构不同 */ }
        if (titles.length) break;
      }
    } catch (e) { /* 非明文 sqlite（如 Trae 加密库场景）*/ } finally { try { db && db.close(); } catch (e2) {} }
  }
  if (!titles.length) {
    const cs = path.join(fp, 'chatSessions');
    let ents = []; try { ents = fs.readdirSync(cs).filter(f => f.endsWith('.json')); } catch (e) {}
    // 按修改时间取最近 3 条
    ents = ents.map(f => ({ f, m: (fs.statSync(path.join(cs, f)) || {}).mtimeMs || 0 })).sort((a, b) => b.m - a.m).slice(0, 3);
    for (const { f } of ents) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(cs, f), 'utf8'));
        let t = String(j.customTitle || j.title || '').trim();
        if (!t && j.requests && j.requests.length) {
          const rq = j.requests[j.requests.length - 1];
          const m = rq.message;
          t = String((m && typeof m === 'object' ? (m.text || m.messageText || '') : (m || rq.messageText || '')).toString()).trim().replace(/^<[a-z-]+[^>]*>[\s\S]*?<\/[a-z-]+>/i, '');
        }
        if (t && !titles.includes(t.slice(0, 50))) titles.push(t.slice(0, 50));
      } catch (e) {}
    }
  }
  return titles.join(' · ');
}
function scanVscdb(store) {
  const roots = resolvePaths(store.path);
  const sessions = [];
  let guardErr = '';
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    const g = rootGuard(root);
    if (g) { guardErr = g; continue; }
    let ents; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const fp = path.join(root, e.name);
      if (!hasChatEvidence(fp)) continue; // 无聊天数据的工作区不算会话条目
      const d = dirStat(fp);
      let ws = '';
      try {
        const j = JSON.parse(fs.readFileSync(path.join(fp, 'workspace.json'), 'utf8'));
        let f = j.folder || j.workspace || '';
        if (f.startsWith('file://')) { try { f = decodeURIComponent(f); } catch (e) {} f = f.replace(/^file:\/\/\/?/, ''); }
        ws = f;
      } catch (err) {}
      const hints = vscdbTitleHints(fp);
      const relLabel = (() => { try { const r = path.relative(root, fp).replace(/\\/g, '/'); return r || e.name; } catch (err) { return e.name; } })();
      sessions.push({
        id: e.name, lastMs: d.maxM, bytes: d.bytes, files: d.files,
        label: hints || ws || relLabel,
        targets: [fp],
        extra: ws || '',
        scope: root,
      });
    }
  }
  return { kind: 'vscdb', label: store.path, sessions, err: guardErr || null };
}

// kind=opencode-db: session table
function scanOpencodeDb(store) {
  const roots = resolvePaths(store.path);
  const sessions = [];
  let dbPath = null, dbBytes = 0, err = null;
  for (const p of roots) {
    if (!fs.existsSync(p)) continue;
    dbPath = p; dbBytes = fs.statSync(p).size;
    let db;
    try {
      db = new DatabaseSync(p, { readOnly: true });
      const cols = db.prepare('pragma table_info(session)').all().map(c => c.name);
      const tcol = cols.includes('time_updated') ? 'time_updated' : 'time_created';
      const hasTitle = cols.includes('title');
      const cnt = db.prepare('select count(*) n from session').get();
      // 首条用户 text part 兜底（opencode 家族 title 可能是泛用 agent 名）
      const firstMap = new Map();
      try {
        const rows = db.prepare(
          "select s.id sid, (" +
          " select substr(p.data,1,400) from message m join part p on p.message_id=m.id" +
          " where m.session_id=s.id and m.data like '%\"role\":\"user\"%' and p.data like '%\"type\":\"text\"%'" +
          " order by p.id limit 1) d from session s").all();
        for (const r of rows) {
          if (!r.d) continue;
          try { const j = JSON.parse(r.d); if (j && typeof j.text === 'string') firstMap.set(r.sid, j.text.trim().replace(/^<(system|environment)[^>]*>/i, '').slice(0, 90)); }
          catch (e) { const m2 = /"text":"([^"]{1,90})/.exec(r.d); if (m2) firstMap.set(r.sid, m2[1]); }
        }
      } catch (e) { /* 无 message/part 结构则跳过 */ }
      // 泛型标题判定：同一 title 占比>60% 且会话数>=10
      const hasDir = cols.includes('directory');
      const rows = db.prepare('select id,' + tcol + ' t,' + (hasTitle ? 'title' : "'' as title") + ' ttl' + (hasDir ? ', directory' : ", '' as directory") + ' from session').all();
      const freq = {};
      for (const r of rows) { const t = String(r.ttl || '').trim(); if (t) freq[t] = (freq[t] || 0) + 1; }
      const generic = new Set(Object.entries(freq).filter(([, c]) => rows.length >= 10 && c / rows.length > 0.6).map(([t]) => t));
      for (const r of rows) {
        let t = String(r.ttl || '').trim();
        if (!t || generic.has(t)) t = firstMap.get(r.id) || t;
        sessions.push({ id: r.id, lastMs: Number(r.t), bytes: 0, files: 0, label: (t || r.id).slice(0, 90), extra: String(r.directory || '').slice(0, 80), targets: [], db: true });
      }
      // payload bytes per session if part table available
      try {
        const pc = db.prepare('pragma table_info(part)').all().map(c => c.name);
        if (pc.includes('session_id') && pc.includes('data')) {
          const agg = db.prepare('select session_id sid, sum(length(data)) b, count(*) n from part group by session_id').all();
          const m = new Map(agg.map(a => [a.sid, a]));
          for (const s of sessions) if (m.has(s.id)) { s.bytes = Number(m.get(s.id).b) || 0; s.files = Number(m.get(s.id).n) || 0; }
        }
      } catch (e2) {}
      db.close();
    } catch (e0) { err = e0.message.slice(0, 140); try { db && db.close(); } catch (e1) {} }
    break;
  }
  return { kind: 'opencode-db', label: store.path, dbPath, dbBytes, err, sessions };
}

// DSH 式：目录内首个 .zstd/.jsonl → 解出 session 头/首条用户消息当标题
function dirTitleHint(dir) {
  const zlib = require('zlib');
  let files = []; try { files = fs.readdirSync(dir); } catch (e) { return ''; }
  const data = files.find(f => /\.(zstd|jsonl|json)$/i.test(f));
  if (!data) return '';
  let text = '';
  try {
    const raw = fs.readFileSync(path.join(dir, data));
    if (/\.zstd$/i.test(data)) { if (!zlib.zstdDecompressSync) return ''; text = zlib.zstdDecompressSync(raw).toString('utf8'); }
    else text = raw.toString('utf8');
  } catch (e) { return ''; }
  let head = null;
  for (const line of text.split('\n').slice(0, 12)) {
    if (!line.trim()) continue;
    let j; try { j = JSON.parse(line); } catch (e) { continue; }
    if (j.type === 'session' && j.cwd) head = j;
    const t = jsonlPeekLine(j);
    if (t) return t;
  }
  if (head) {
    const cwd = String(head.cwd).replace(/\\/g, '/');
    const leaf = cwd.split('/').filter(Boolean).pop() || cwd;
    return 'DSH会话 · ' + leaf + (head.agentPreset ? ' · ' + head.agentPreset : '') + (head.origin === 'subagent' ? '（子代理）' : '');
  }
  return '';
}
function jsonlPeekLine(j) {
  if (j.type === 'summary' && j.summary) return String(j.summary).trim().slice(0, 90);
  if (j.type === 'response_item' && j.payload && j.payload.type === 'message' && j.payload.role === 'user') {
    const c = j.payload.content;
    const t = Array.isArray(c) ? (c.map(x => x.text || x.input_text || '').filter(Boolean).join(' ')) : String(c || '');
    const clean = t.replace(/^<(system-reminder|user-instructions)[^>]*>[\s\S]*?<\/\1>\s*/i, '').trim();
    if (clean && !/AGENTS.md instructions|environment_context/.test(clean.slice(0, 60))) return clean.slice(0, 90);
  }
  const msg = j.message || j;
  if (msg.role === 'user' || j.role === 'user') {
    const c = (msg.content !== undefined ? msg.content : j.content);
    let txt = '';
    if (Array.isArray(c)) { const t = c.find(x => x && typeof x.text === 'string' && /text/.test(x.type || '')); txt = t ? t.text : (typeof c[0] === 'string' ? c[0] : ''); }
    else if (typeof c === 'string') txt = c;
    txt = String(txt).trim();
    if (txt && !/^<(system-reminder|system|environment)/i.test(txt)) return txt.slice(0, 90);
  }
  return '';
}

// kind=json-array：单个 json 文件内数组=多会话（MarsCode chat_histories.json）
function scanJsonArray(store) {
  const roots = resolvePaths(store.path);
  const sessions = [];
  let guardErr = '';
  for (const file of roots) {
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) continue;
    const g = rootGuard(path.dirname(file));
    if (g) { guardErr = g; continue; }
    let arr;
    try { arr = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { continue; }
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      const id = String(it[store.idField || 'id'] || it.chatId || '').slice(0, 60);
      if (!id) continue;
      let title = '';
      const tf = store.titlePath || 'turns.-1.query';
      try {
        const segs = tf.split('.');
        let cur = it;
        for (const sg of segs) {
          if (sg === '-1' && Array.isArray(cur)) cur = cur[cur.length - 1];
          else if (Array.isArray(cur)) cur = cur[Number(sg)];
          else cur = cur[sg];
          if (cur == null) break;
        }
        title = String(cur || '').replace(/<[^>]+>/g, '').trim().slice(0, 90);
      } catch (e) {}
      const ts = Number(it[store.timeField || 'timestamp'] || 0);
      sessions.push({
        id, lastMs: ts > 9e12 ? ts : ts * 1000, bytes: 0, files: 0,
        label: title || id, extra: (store.label || '') + ' · ' + path.basename(file),
        targets: [file], sharedTarget: true,
        scope: path.dirname(file),
      });
    }
  }
  return { kind: 'json-array', label: store.path, sessions, err: guardErr || null };
}

function scanStore(store) {
  switch (store.kind) {
    case 'file-sessions': return scanFileSessions(store);
    case 'file-sessions-dir': return scanDirSessions(store);
    case 'vscdb': return scanVscdb(store);
    case 'opencode-db': return scanOpencodeDb(store);
    case 'json-array': return scanJsonArray(store);
    default: return { kind: store.kind, label: store.path, sessions: [], err: 'unknown kind' };
  }
}

module.exports = { scanStore };
