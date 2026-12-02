'use strict';
// 全文检索：跨会话正文关键字搜索（只读），带扫描预算护栏
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');

const PER_FILE_BYTES = 8 * 1048576;   // 单文件最多读 8MB
const PER_STORE_ROWS = 600000;         // 单 store 最多扫 60 万行/条
const HITS_PER_SESSION = 3;
const MAX_HITS = 250;

function makeMatcher(query) {
  const q = String(query || '').toLowerCase();
  const terms = q.split(/\s+/).filter(Boolean);
  return text => {
    const t = String(text || '').toLowerCase();
    return terms.length > 0 && terms.every(x => t.includes(x));
  };
}
function snippet(text, query) {
  const t = String(text || '').replace(/\s+/g, ' ');
  const i = t.toLowerCase().indexOf(String(query).split(/\s+/)[0].toLowerCase());
  if (i < 0) return t.slice(0, 160);
  const from = Math.max(0, i - 70);
  return (from > 0 ? '…' : '') + t.slice(from, from + 230) + (from + 230 < t.length ? '…' : '');
}
function readHead(file, cap) {
  try {
    const sz = fs.statSync(file).size;
    const fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(Math.min(sz, cap || PER_FILE_BYTES));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    return buf.toString('utf8');
  } catch (e) { return ''; }
}

// 收集一条会话的命中片段到 bag
function addHit(bag, sess, role, text, query) {
  if (bag.hits.length >= MAX_HITS) { bag.full = true; return; }
  const n = bag.bySession[sess.id] = (bag.bySession[sess.id] || 0) + 1;
  if (n > HITS_PER_SESSION) return;
  bag.hits.push({ sessionId: sess.id, label: sess.label, role, snippet: snippet(text, query), lastMs: sess.lastMs, bytes: sess.bytes || 0 });
}

// ---- file-sessions：jsonl 逐行 ----
function searchFileSessions(info, query) {
  const bag = { hits: [], bySession: {}, full: false, scanned: 0, truncated: false };
  const match = makeMatcher(query);
  for (const s of info.sessions) {
    if (bag.hits.length >= MAX_HITS) { bag.full = true; break; }
    if (bag.scanned++ > PER_STORE_ROWS) { bag.truncated = true; break; }
    const text = readHead(s.targets[0]);
    if (!text) continue;
    if (!match(text)) continue; // 粗筛整文件
    let inBag = 0;
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let j; try { j = JSON.parse(line); } catch (e) { if (match(line)) addHit(bag, s, 'raw', line, query); continue; }
      const msg = j.message || j.payload || j;
      const role = msg.role || j.role || (j.payload && j.payload.role) || 'raw';
      let t = '';
      const c = msg.content !== undefined ? msg.content : (j.payload && j.payload.content !== undefined ? j.payload.content : j.content);
      if (typeof c === 'string') t = c;
      else if (Array.isArray(c)) t = c.map(x => (x && (x.text || x.input_text || '')) || '').join(' ');
      if (t && match(t)) addHit(bag, s, role === 'user' || role === 'assistant' ? role : 'raw', t, query);
      if ((bag.bySession[s.id] || 0) >= HITS_PER_SESSION) break;
    }
    void inBag;
  }
  return bag;
}

// ---- opencode-db：part data LIKE ----
function searchOpencodeDb(info, query) {
  const bag = { hits: [], bySession: {}, full: false, scanned: 0, truncated: false };
  let db;
  try { db = new DatabaseSync(info.dbPath, { readOnly: true }); } catch (e) { return bag; }
  try {
    const sessMap = {};
    for (const s of info.sessions) sessMap[s.id] = s;
    const lead = String(query).split(/\s+/)[0].replace(/[%_]/g, '');
    if (!lead) return { hits: [], err: '查询词无有效检索字符（纯通配/符号）' };
    const like = '%' + lead + '%';
    const pc = db.prepare('pragma table_info(part)').all().map(c => c.name);
    const col = pc.includes('session_id') ? 'session_id' : null;
    let rows;
    if (col) rows = db.prepare('select session_id sid, data from part where data like ? limit ?').all(like, PER_STORE_ROWS);
    else rows = db.prepare('select m.session_id sid, p.data from part p join message m on p.message_id=m.id where p.data like ? limit ?').all(like, PER_STORE_ROWS);
    if (rows.length >= PER_STORE_ROWS) bag.truncated = true;
    const match = makeMatcher(query);
    for (const r of rows) {
      const s = sessMap[r.sid];
      if (!s) continue;
      let d; try { d = JSON.parse(r.data); } catch (e) { continue; }
      const text = d.type === 'text' ? d.text : d.type === 'tool' ? JSON.stringify(d.state && d.state.input || '') : '';
      if (text && match(text)) addHit(bag, s, d.role || (d.type === 'tool' ? 'tool' : 'assistant'), text, query);
      bag.scanned++;
    }
  } catch (e) { /* 库锁/结构差异：返回已收集部分 */ } finally { try { db.close(); } catch (e2) {} }
  return bag;
}

// ---- json-array ----
function searchJsonArray(info, query) {
  const bag = { hits: [], bySession: {}, full: false, scanned: 0, truncated: false };
  const match = makeMatcher(query);
  const seen = new Set();
  for (const s of info.sessions) {
    if (seen.has(s.targets[0])) continue;
    seen.add(s.targets[0]);
    const sessMap = {};
    for (const x of info.sessions) sessMap[x.id] = x;
    let arr; try { arr = JSON.parse(readHead(s.targets[0], 32 * 1048576)); } catch (e) { continue; }
    if (!Array.isArray(arr)) continue;
    for (const it of arr) {
      const id = String(it.chatId || it.id || '');
      const sess = sessMap[id];
      if (!sess) continue;
      for (const t of (it.turns || [])) {
        const u = String(t.userContent || t.query || ''), a = String(t.systemContent || t.answer || '');
        if (u && match(u)) addHit(bag, sess, 'user', u, query);
        if (a && match(a)) addHit(bag, sess, 'assistant', a, query);
      }
    }
  }
  return bag;
}

// ---- vscdb：chatSessions 文件 + kv ----
function searchVscdb(info, query) {
  const bag = { hits: [], bySession: {}, full: false, scanned: 0, truncated: false };
  const match = makeMatcher(query);
  for (const s of info.sessions) {
    if (bag.hits.length >= MAX_HITS) { bag.full = true; break; }
    const cs = path.join(s.targets[0], 'chatSessions');
    let files = []; try { files = fs.readdirSync(cs); } catch (e) {}
    for (const f of files) {
      try {
        const j = JSON.parse(fs.readFileSync(path.join(cs, f), 'utf8'));
        for (const r of (j.requests || [])) {
          const m = r.message; const t = typeof m === 'string' ? m : (m && (m.text || m.messageText)) || '';
          if (t && match(t)) { addHit(bag, s, 'user', t, query); break; }
        }
      } catch (e) {}
      bag.scanned++;
    }
  }
  return bag;
}

// ---- dir（dsh 等）----
function searchDir(info, query) {
  const bag = { hits: [], bySession: {}, full: false, scanned: 0, truncated: false };
  const match = makeMatcher(query);
  for (const s of info.sessions) {
    const t = s.targets[0];
    try {
      let text = '';
      const one = fs.readdirSync(t).find(f => /\.(zstd|jsonl|json)$/i.test(f));
      if (!one) continue;
      const fp = path.join(t, one);
      if (/\.zstd$/i.test(one) && zlib.zstdDecompressSync) text = zlib.zstdDecompressSync(fs.readFileSync(fp)).toString('utf8');
      else text = readHead(fp);
      if (match(text)) addHit(bag, s, 'raw', text, query);
    } catch (e) {}
    if (++bag.scanned > PER_STORE_ROWS) { bag.truncated = true; break; }
  }
  return bag;
}

function searchStore(info, query) {
  if (!query || !String(query).trim()) return { hits: [], err: 'query 为空' };
  switch (info.kind) {
    case 'file-sessions': return searchFileSessions(info, query);
    case 'opencode-db': return searchOpencodeDb(info, query);
    case 'json-array': return searchJsonArray(info, query);
    case 'vscdb': return searchVscdb(info, query);
    case 'file-sessions-dir': return searchDir(info, query);
    default: return { hits: [], err: 'kind 不支持搜索' };
  }
}

// 全局：storeInfos=[{app, storeIndex, info}]，onProg 回调进度
function searchAll(storeInfos, query, onProg) {
  const groups = [];
  let total = 0, done = 0, truncated = false;
  for (const { info } of storeInfos) total += info.sessions.length;
  for (const { app, storeIndex, info } of storeInfos) {
    const bag = searchStore(info, query);
    done += info.sessions.length;
    if (bag.truncated || bag.full) truncated = true;
    if (bag.hits.length) {
      groups.push({ appId: app.id, appName: app.name, kind: info.kind, storeIndex, hits: bag.hits.sort((a, x) => x.lastMs - a.lastMs) });
    }
    onProg && onProg({ phase: 'search', done, total, app: app.id });
  }
  groups.sort((a, x) => x.hits.length - a.hits.length);
  return { groups, truncated, scannedSessions: done, ms: 0 };
}

module.exports = { searchStore, searchAll, makeMatcher, snippet };
