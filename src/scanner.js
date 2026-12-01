'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { resolvePaths, expandTemplate, dirStat } = require('./util');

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
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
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
      });
    }
  }
  return { kind: 'file-sessions', label: store.path, sessions };
}

// kind=file-sessions-dir: one session == one subdirectory (mtime of dir tree = last use)
// unit:'file' 时：一个文件=一个会话（如 DeepSeek Harness 的 *.zstd 压缩会话）
function scanDirSessions(store) {
  const roots = resolvePaths(store.path);
  const sessions = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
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
      sessions.push({
        id: e.name, lastMs: d.maxM || fs.statSync(fp).mtimeMs, bytes: d.bytes, files: d.files,
        label: (store.labelPrefix || '') + e.name.slice(0, 80),
        targets: [fp],
      });
    }
  }
  return { kind: 'file-sessions-dir', label: store.path, sessions };
}

// kind=vscdb: workspaceStorage/<hash> dirs —— 附带从 state.vscdb kv / chatSessions 目录提取会话标题摘要
const VSC_TITLE_KEYS = ['chat.ChatSessionStore.index', 'interactive.sessions', 'memento/interactive-session'];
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
          const list = Array.isArray(j) ? j : (j.sessions || j.entries || []);
          for (const s of list.slice(-3).reverse()) {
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
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let ents; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const fp = path.join(root, e.name);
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
      });
    }
  }
  return { kind: 'vscdb', label: store.path, sessions };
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

function scanStore(store) {
  switch (store.kind) {
    case 'file-sessions': return scanFileSessions(store);
    case 'file-sessions-dir': return scanDirSessions(store);
    case 'vscdb': return scanVscdb(store);
    case 'opencode-db': return scanOpencodeDb(store);
    default: return { kind: store.kind, label: store.path, sessions: [], err: 'unknown kind' };
  }
}

module.exports = { scanStore };
