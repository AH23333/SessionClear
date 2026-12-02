'use strict';
// 会话内容只读预览：按存储形态提取对话时间线（绝不写盘）
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const { DatabaseSync } = require('node:sqlite');

const CAP = 60;          // 时间线条目上限
const TEXT_CAP = 600;    // 单条文本截断
const SCAN_BYTES = 3 * 1048576; // 大文件只扫前 3MB

function clip(s) { s = String(s == null ? '' : s).replace(/\r/g, '').trim(); return s.length > TEXT_CAP ? s.slice(0, TEXT_CAP) + '…' : s; }
function stripTags(s) { return String(s || '').replace(/<[^>]{0,200}>/g, '').trim(); }
function cleanUserText(s) {
  s = String(s || '');
  // 连续多段注入块（system-reminder 等）逐段剥离，露出真实用户输入
  for (let guard = 0; guard < 12; guard++) {
    const m = s.match(/^\s*<(system-reminder|system|environment|user-instructions|environment_context)[^>]*>[\s\S]*?<\/\1>/i);
    if (!m) break;
    s = s.slice(m[0].length);
  }
  s = s.replace(/^\s+/, '');
  const uq = s.match(/^<user_query>\s*([\s\S]*?)\s*<\/user_query>\s*$/i); // WorkBuddy 包装层解套
  if (uq) s = uq[1];
  return clip(s);
}
// content 多形态 → 文本
function contentText(c, preferAssistant) {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  if (preferAssistant) { const a = c.find(x => x && typeof x.text === 'string' && /text|output/.test(x.type || '')); if (a) return a.text; }
  const t = c.find(x => x && typeof x.text === 'string');
  return t ? t.text : '';
}

// ---- file-sessions（jsonl 家族）----
function peekJsonl(file) {
  const items = [];
  let buf = null;
  try {
    const fd = fs.openSync(file, 'r');
    buf = Buffer.alloc(Math.min(SCAN_BYTES, fs.fstatSync(fd).size));
    fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
  } catch (e) { return { err: e.message.slice(0, 100), items }; }
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line.trim() || items.length >= CAP) break;
    let j; try { j = JSON.parse(line); } catch (e) { continue; }
    if (j.type === 'summary') continue;
    // codex response_item
    if (j.type === 'response_item' && j.payload && j.payload.type === 'message') {
      const role = j.payload.role;
      const txt = contentText(j.payload.content, role === 'assistant');
      if (txt) items.push({ role: role === 'assistant' ? 'assistant' : role === 'developer' ? 'system' : 'user', text: role === 'user' ? cleanUserText(txt) : clip(txt), ts: j.timestamp });
      continue;
    }
    // qoder/workbuddy/loomy 家族：{type:'message'|'user'|'assistant', message:{role,content}}
    const msg = j.message || j;
    const role = msg.role || j.role;
    if (role === 'user' || role === 'assistant' || role === 'system') {
      const txt = contentText(msg.content !== undefined ? msg.content : j.content, role === 'assistant');
      const t = role === 'user' ? cleanUserText(txt) : clip(txt);
      if (t) items.push({ role, text: t, ts: j.timestamp || j.createdAt });
    }
  }
  return { items };
}

// ---- opencode-db ----
function peekOpencode(dbPath, sessionId) {
  const items = [];
  let db;
  try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch (e) { return { err: e.message.slice(0, 100), items }; }
  try {
    const cols = t => db.prepare('pragma table_info("' + t + '")').all().map(c => c.name);
    if (!db.prepare("select name from sqlite_master where type='table' and name='part'").get()) return { err: 'no part table', items };
    const pc = cols('part');
    const rows = pc.includes('session_id')
      ? db.prepare('select id, data from part where session_id=? order by id limit 400').all(sessionId)
      : db.prepare('select p.id, p.data from part p join message m on p.message_id=m.id where m.session_id=? order by p.id limit 400').all(sessionId);
    for (const r of rows) {
      if (items.length >= CAP) break;
      let d; try { d = JSON.parse(r.data); } catch (e) { continue; }
      if (d.type === 'text') {
        const role = d.role || (d.ignored ? 'system' : 'assistant');
        const t = role === 'user' ? cleanUserText(d.text) : clip(d.text);
        if (t) items.push({ role, text: t });
      } else if (d.type === 'tool') {
        items.push({ role: 'tool', text: clip(d.tool + (d.state && d.state.status ? ' · ' + d.state.status : '') + (d.state && d.state.input ? ' · ' + JSON.stringify(d.state.input).slice(0, 120) : '')) });
      } else if (d.type === 'step-start' || d.type === 'patch' || d.type === 'file') { /* 噪声跳过 */ }
    }
  } catch (e) { return { err: e.message.slice(0, 100), items }; } finally { try { db.close(); } catch (e2) {} }
  return { items };
}

// ---- json-array（marscode）----
function peekJsonArray(file, sessionId) {
  const items = [];
  let arr; try { arr = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { err: e.message.slice(0, 100), items }; }
  if (!Array.isArray(arr)) return { err: 'not array', items };
  const hit = arr.find(x => String(x.chatId || x.id) === sessionId);
  if (!hit) return { err: 'session not in file', items };
  for (const t of (hit.turns || []).slice(0, CAP)) {
    const u = stripTags(t.userContent || t.query);
    const a = stripTags(t.systemContent || t.answer || '');
    if (u) items.push({ role: 'user', text: cleanUserText(u) });
    if (a) items.push({ role: 'assistant', text: clip(a) });
  }
  return { items };
}

// ---- vscdb（chatSessions）----
function peekVscdb(wsDir, sessionId) {
  const items = [];
  const cs = path.join(wsDir, 'chatSessions');
  let files = []; try { files = fs.readdirSync(cs); } catch (e) {}
  const targets = files.length ? files : [];
  for (const f of targets) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(cs, f), 'utf8'));
      if (sessionId && j.sessionId !== sessionId) continue;
      for (const r of (j.requests || []).slice(0, 20)) {
        const m = r.message;
        const t = typeof m === 'string' ? m : (m && (m.text || m.messageText)) || r.messageText || '';
        if (t) items.push({ role: 'user', text: cleanUserText(t) });
        const resp = r.response;
        if (Array.isArray(resp)) for (const p of resp.slice(0, 3)) { const v = typeof p === 'string' ? p : (p && (p.value || p.text)) || ''; if (v) { items.push({ role: 'assistant', text: clip(v) }); break; } }
        if (items.length >= CAP) break;
      }
    } catch (e) {}
  }
  if (!items.length) {
    // 退回 kv 索引标题
    try {
      const db = new DatabaseSync(path.join(wsDir, 'state.vscdb'), { readOnly: true });
      const row = db.prepare("select value from ItemTable where key='chat.ChatSessionStore.index'").get();
      if (row) {
        const j = JSON.parse(String(row.value));
        let list = Array.isArray(j) ? j : (j.sessions || Object.values(j.entries || {}));
        for (const s of list.slice(0, CAP)) { const t = String(s.title || '').trim(); if (t) items.push({ role: 'assistant', text: '（索引标题）' + t }); }
      }
      db.close();
    } catch (e) {}
  }
  return { items };
}

// ---- dir 会话（dsh 等）----
function peekDir(dir) {
  const zlibOk = typeof zlib.zstdDecompressSync === 'function';
  let files = []; try { files = fs.readdirSync(dir); } catch (e) { return { err: 'empty dir', items: [] }; }
  const data = files.find(f => /\.(zstd|jsonl|json)$/i.test(f));
  if (!data) return { err: 'no data file', items: [] };
  const tmp = path.join(require('os').tmpdir(), 'sc-peek-' + Date.now() + '.jsonl');
  try {
    if (/\.zstd$/i.test(data)) {
      if (!zlibOk) return { err: 'zstd unavailable', items: [] };
      fs.writeFileSync(tmp, zlib.zstdDecompressSync(fs.readFileSync(path.join(dir, data))));
      const r = peekJsonl(tmp);
      fs.rmSync(tmp, { force: true });
      return r;
    }
    return peekJsonl(path.join(dir, data));
  } catch (e) { try { fs.rmSync(tmp, { force: true }); } catch (e2) {} return { err: e.message.slice(0, 100), items: [] }; }
}

// 入口：info=scanStore 结果, session=会话对象
function peekSession(info, session) {
  try {
    switch (info.kind) {
      case 'file-sessions': return peekJsonl(session.targets[0]);
      case 'opencode-db': return peekOpencode(info.dbPath, session.id);
      case 'json-array': return peekJsonArray(session.targets[0], session.id);
      case 'vscdb': return peekVscdb(session.targets[0], session.id);
      case 'file-sessions-dir': {
        const t = session.targets[0];
        return fs.statSync(t).isDirectory() ? peekDir(t) : peekJsonl(t);
      }
      default: return { err: 'kind 不支持预览', items: [] };
    }
  } catch (e) { return { err: e.message.slice(0, 120), items: [] }; }
}

module.exports = { peekSession };
