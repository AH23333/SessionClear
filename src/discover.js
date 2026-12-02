'use strict';
// 自动发现 agent 软件会话数据：三类签名
//  A file-sessions : 目录内有 **\*.jsonl（会话正文）
//  B opencode-db   : 目录内有 *.db/*.sqlite，只读打开后存在 session 表 + 时间列
//  C vscdb         : <dir>/User/workspaceStorage/* 且内有 state.vscdb（VSCode 系）
const fs = require('fs');
const path = require('path');
const { HOME, procRunning } = require('./util');

const SKIP_NAMES = /^(windows|Microsoft|Packages|Temp|Pub|Cache|CrashDumps|IAOverlay|Connected Devices Storage|SystemAppData|Known.Caches|Comms|IconCacheUser|INetCache|Shell|SolPart|Speech|AppData|Low|internet explorer|Quick( |)Launch|Recent|SendTo|Start Menu|Templates|Video|node_modules|Python\d.*|pip|npm-cache|pnpm(-store|-cache|-state)?|NuGet|JetBrains|dotnet|D3DSP|NVIDIA|Dolby Desktop|Steam(PinnedGames)?|TencentMeeting?|Unity(Hub|Editor)?|ProgramData-|Microsoft Help)$/i;
// 敏感/无会话意义目录（dot 目录不能全排——agent 正身都在 dot 目录）
const SKIP_DOT = /^(\.ssh|\.aws|\.azure|\.gnupg|\.net|\.dws|\.matplotlib|\.nuget|\.dotnet|\.gradle|\.m2|\.rustup|\.cargo|\.venv[\w.-]*|\.virtualenv[\w.-]*|\.bun|\.sbt|\.ivy2?)$/i;
const DB_NAME_RX = /\.(db|sqlite|sqlite3)$/i;
const MAX_JSONL_SCAN = 3000;   // 每候选目录 jsonl 采样上限
const BUDGET = 150000;         // 每个候选目录的条目访问预算

function listDirs(d) {
  let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return []; }
  return ents.filter(e => { try { return e.isDirectory() && !e.isSymbolicLink(); } catch (err) { return false; } }).map(e => e.name);
}

function countJsonlDeep(dir, cap) {
  let n = 0, bytes = 0, maxM = 0, truncated = false, visits = 0;
  (function walk(d) {
    if (n >= cap || visits++ > BUDGET) { truncated = true; return; }
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const fp = path.join(d, e.name);
      let st; try { st = fs.lstatSync(fp); } catch (err) { continue; }
      if (st.isDirectory()) { if (!e.isSymbolicLink() && !SKIP_NAMES.test(e.name)) walk(fp); }
      else if (/\.jsonl$/i.test(e.name)) { try { const s2 = fs.statSync(fp); n++; bytes += s2.size; if (s2.mtimeMs > maxM) maxM = s2.mtimeMs; } catch (err) {} }
    }
  })(dir);
  return { n, bytes, maxM, truncated };
}

function tryOpencodeDb(fp) {
  try {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(fp, { readOnly: true });
    try {
      const t = db.prepare("select name from sqlite_master where type='table'").all().map(x => x.name);
      if (!t.includes('session')) return null;
      const cols = db.prepare('pragma table_info(session)').all().map(c => c.name);
      const tcol = cols.includes('time_updated') ? 'time_updated' : cols.includes('time_created') ? 'time_created' : null;
      if (!tcol) return null;
      const cnt = db.prepare('select count(*) n, min(' + tcol + ') a, max(' + tcol + ') b, sum(0) z from session').get();
      const info = db.prepare('pragma page_count').get();
      const psz = db.prepare('pragma page_size').get();
      return { kind: 'opencode-db', rowCount: Number(cnt.n), firstMs: Number(cnt.a), lastMs: Number(cnt.b), approxBytes: (Number(info.c || (info.page_count || 0)) || 0) * (Number(psz.page_size || psz) || 0) };
    } finally { try { db.close(); } catch (e) {} }
  } catch (e) { return null; }
}

function findDbs(dir, cap, depth) {
  const out = []; let visits = 0;
  (function walk(d, dep) {
    if (dep > depth || out.length >= cap || visits++ > BUDGET) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const fp = path.join(d, e.name);
      let st; try { st = fs.lstatSync(fp); } catch (err) { continue; }
      if (st.isDirectory()) { if (!SKIP_NAMES.test(e.name) && e.name !== 'node_modules') walk(fp, dep + 1); }
      else if (DB_NAME_RX.test(e.name) && st.size > 4096) out.push(fp);
      if (out.length >= cap) return;
    }
  })(dir, 0);
  return out;
}

// 判定一个候选目录的形态（返回 store 数组）
function probeDir(dir) {
  const stores = [];
  const name = path.basename(dir);
  // C: VSCode 系
  const userDir = path.join(dir, 'User');
  const ws = path.join(dir, 'User', 'workspaceStorage');
  if (fs.existsSync(ws)) {
    let n = 0, bytes = 0, maxM = 0;
    try { for (const e of fs.readdirSync(ws, { withFileTypes: true })) { const fp = path.join(ws, e.name); const d = statTree(fp); n++; bytes += d.b; if (d.m > maxM) maxM = d.m; if (n > 200) break; } } catch (e) {}
    if (n > 0 && n <= 400) stores.push({ kind: 'vscdb', path: ws.replace(/\\/g, '/'), probeCount: n, probeBytes: bytes, probeLast: maxM });
  }
  // A: jsonl 签名（projects|sessions|chats 根优先，否则整目录浅扫）
  // 会话名启发：目录名需像会话容器（杀 pnpm-cache 这类元数据 jsonl 假阳）
  const SESS_NAME_RX = /^(projects?|sessions?|chats?|conversations?|memor\w*|hist\w*|tasks?|rollout\w*|\w*agents?\w*|spaces?|workspaces?|\w*history\w*)$/i;
  let bestRoot = null;
  try {
    for (const sub of listDirs(dir)) {
      if (/^(logs?|cache|bin|binaries|plugins|extensions|tmp|backup|node_modules|python.*|storage|shell-snapshots|files|store)$/i.test(sub)) continue;
      const q = path.join(dir, sub);
      if (!SESS_NAME_RX.test(sub)) continue; // 子目录必须名字像会话容器
      const c = countJsonlDeep(q, 12);
      if (c.n >= 2 && !c.truncated) {
        if (!bestRoot || c.n > bestRoot.n) bestRoot = { n: c.n, bytes: c.bytes, maxM: c.maxM, dir: q, name: sub };
      }
    }
  } catch (e) {}
  if (!bestRoot) {
    if (SESS_NAME_RX.test(path.basename(dir))) {
      const c = countJsonlDeep(dir, 40);
      if (c.n >= 2) bestRoot = { n: c.n, bytes: c.bytes, maxM: c.maxM, dir, name: path.basename(dir) };
    }
  }
  if (bestRoot && bestRoot.n <= MAX_JSONL_SCAN) {
    stores.push({ kind: 'file-sessions', path: bestRoot.dir.replace(/\\/g, '/'), probeCount: bestRoot.n, probeBytes: bestRoot.bytes, probeLast: bestRoot.maxM });
  }
  // B2: json-array 签名（marscode 式 chat/<uid>/chat_histories.json）
  if (!stores.some(s => s.kind === 'json-array')) {
    const hits = [];
    (function findH(d, dep) {
      if (dep > 3 || hits.length) return;
      let es; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of es) {
        const fp = path.join(d, e.name);
        if (e.isDirectory()) findH(fp, dep + 1);
        else if (e.name === 'chat_histories.json') { hits.push(fp); return; }
      }
    })(dir, 0);
    if (hits.length) {
      const file = hits[0].replace(/\\/g, '/'); // .../chat/<uid>/chat_histories.json
      stores.push({ kind: 'json-array', path: file.replace(/\/[^/]+\/(chat_histories\.json)$/, '/*/$1'), idField: 'chatId', titlePath: 'turns.-1.query', timeField: 'timestamp', label: path.basename(dir) });
    }
  }
  // B: opencode 类 sqlite
  if (!stores.some(s => s.kind === 'opencode-db')) {
    const dbs = findDbs(dir, 8, 3);
    for (const fp of dbs) {
      const m = tryOpencodeDb(fp);
      if (m && m.rowCount > 0) { stores.push({ kind: 'opencode-db', path: fp.replace(/\\/g, '/'), rowCount: m.rowCount, firstMs: m.firstMs, lastMs: m.lastMs }); break; }
    }
  }
  return stores;
}
function statTree(p) {
  let b = 0, m = 0;
  (function walk(d, dep) {
    if (dep > 4) return;
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const fp = path.join(d, e.name);
      let st; try { st = fs.lstatSync(fp); } catch (err) { continue; }
      if (st.isDirectory()) { if (!e.isSymbolicLink()) walk(fp, dep + 1); }
      else { b += st.size; if (st.mtimeMs > m) m = st.mtimeMs; }
    }
  })(p, 0);
  return { b, m };
}

function discover(knownPaths) {
  const hits = [];
  const roots = [HOME, path.join(HOME, 'AppData', 'Roaming'), path.join(HOME, 'AppData', 'Local'), path.join(HOME, '.local', 'share'), 'C:/ProgramData', path.join(HOME, 'Documents')].filter(d => fs.existsSync(d));
  const seen = new Set();
  const norm = s => s.toLowerCase().replace(/[\\/]/g, '/').replace(/\/+$/, '');
  for (const rp of roots) {
    let dirs = [];
    try { dirs = listDirs(rp); } catch (e) { continue; }
    for (const d of dirs) {
      if (SKIP_NAMES.test(d) || SKIP_DOT.test(d)) continue;
      const full = path.join(rp, d);
      const nf = norm(full);
      if (seen.has(nf)) continue;
      // 已被注册表覆盖？（store path 前缀匹配）
      if (knownPaths.some(k => norm(k).startsWith(nf) || nf.startsWith(norm(k)))) { seen.add(nf); continue; }
      seen.add(nf);
      let st; try { st = fs.statSync(full); } catch (e) { continue; }
      if (Date.now() - st.mtimeMs > 200 * 86400000 && d.startsWith('.')) continue; // 很旧的隐藏目录跳过深探
      const stores = probeDir(full);
      if (!stores.length) continue;
      // 同名进程启发
      const exeGuess = [d.toLowerCase().replace(/\s+/g, '') + '.exe'];
      const running = procRunning(exeGuess, 4000);
      hits.push({ id: 'auto:' + d, name: d + '（自动发现）', source: 'auto', exe: running ? exeGuess : [], stores, running });
      if (hits.length >= 40) return hits;
    }
  }
  return hits;
}

module.exports = { discover, statTree };
