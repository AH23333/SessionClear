'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { resolvePaths, dirStat } = require('./util');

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
      sessions.push({
        id: path.basename(f.p, path.extname(f.p)),
        lastMs: Math.max(f.st.mtimeMs, sideM),
        bytes: f.st.size + sideBytes,
        files: 1 + sideFiles,
        label: parts.length > 1 ? parts[parts.length - 2] + '/' + path.basename(f.p) : rel,
        targets: store.sidecar && fs.existsSync(side) ? [f.p, side] : [f.p],
      });
    }
  }
  return { kind: 'file-sessions', label: store.path, sessions };
}

// kind=file-sessions-dir: one session == one subdirectory (mtime of dir tree = last use)
function scanDirSessions(store) {
  const roots = resolvePaths(store.path);
  const sessions = [];
  for (const root of roots) {
    if (!fs.existsSync(root)) continue;
    let ents; try { ents = fs.readdirSync(root, { withFileTypes: true }); } catch (e) { continue; }
    for (const e of ents) {
      if (!e.isDirectory()) continue;
      const fp = path.join(root, e.name);
      const d = dirStat(fp);
      sessions.push({
        id: e.name, lastMs: d.maxM || fs.statSync(fp).mtimeMs, bytes: d.bytes, files: d.files,
        label: (store.labelPrefix || '') + e.name.slice(0, 80),
        targets: [fp],
      });
    }
  }
  return { kind: 'file-sessions-dir', label: store.path, sessions };
}

// kind=vscdb: workspaceStorage/<hash> dirs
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
      sessions.push({
        id: e.name, lastMs: d.maxM, bytes: d.bytes, files: d.files,
        label: (ws || e.name).replace(root + '/', 'ws:').slice(-80),
        targets: [fp],
        extra: ws,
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
      const rows = db.prepare('select id,' + tcol + ' t,' + (hasTitle ? 'title' : "'' as title") + ' ttl from session').all();
      for (const r of rows) sessions.push({ id: r.id, lastMs: Number(r.t), bytes: 0, files: 0, label: String(r.ttl || r.id).slice(0, 80), targets: [], db: true });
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
