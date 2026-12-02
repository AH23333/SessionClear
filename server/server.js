'use strict';
// SessionClear UI Server —— 零依赖：内置 http 静态服务 + JSON API + 子进程任务队列
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');

const HERE = path.join(__dirname, '..');
const WEB = path.join(HERE, 'web');
const WORKER = path.join(HERE, 'src', 'job-worker.js');
const PORT = Number(process.env.SESSIONCLEAR_PORT || 53129);
const CACHE = process.env.SESSIONCLEAR_CACHE || path.join(HERE, '.cache');

let scanCache = null;            // 上次 scan 结果 {ts, apps}
try { const c = JSON.parse(fs.readFileSync(path.join(CACHE, 'scan.json'), 'utf8')); if (c && c.apps && Date.now() - c.ts < 6 * 3600 * 1000) scanCache = c; } catch (e) {}
let busy = false;                 // 同时只允许一个重任务（VACUUM 独占）
const jobs = new Map();           // id -> {type,state,progress,log,result,error}

function newId() { return 'j' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7); }
// jobs 容量封顶：常驻 server + 定时扫描会无限累积任务记录（内存泄漏）
const JOBS_CAP = 60;
function capJobs() { while (jobs.size > JOBS_CAP) jobs.delete(jobs.keys().next().value); }

function spawnWorker(spec, tag) {
  const id = newId();
  const job = { id, ...tag, state: 'running', progress: null, result: null, error: null, log: [] };
  jobs.set(id, job);
  capJobs();
  // spec 走 stdin（argv 传大 JSON 会撞 Windows 32K 命令行上限 ENAMETOOLONG）
  const child = spawn(process.execPath, [WORKER], {
    env: process.env, windowsHide: true, cwd: HERE,
  });
  child.stdin.on('error', () => {}); // worker 早退时 EPIPE 不得掀翻 server
  child.stdin.end(JSON.stringify(spec));
  child.on('error', e => { job.state = 'error'; job.error = 'spawn failed: ' + e.message; });
  let buf = '';
  child.stdout.on('data', d => {
    buf += d.toString('utf8');
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl); buf = buf.slice(nl + 1);
      if (!line.trim()) continue;
      let m; try { m = JSON.parse(line); } catch (e) { continue; }
      if (m.ev === 'progress') { job.progress = m; if (job.log.length < 200) job.log.push(m); }
      else if (m.ev === 'result') { job.state = 'done'; job.result = m.data; }
      else if (m.ev === 'error') { job.state = 'error'; job.error = m.message; }
    }
  });
  child.stderr.on('data', d => { const s = d.toString('utf8'); if (!/ExperimentalWarning|trace-warnings/.test(s) && job.log.length < 200) job.log.push({ ev: 'stderr', text: s.slice(0, 200) }); });
  child.on('exit', code => {
    if (job.state === 'running') { job.state = code === 0 ? 'done' : 'error'; if (code !== 0) job.error = 'worker exit ' + code; }
  });
  return { job, child };
}
function runJob(spec, tag) {
  const { job, child } = spawnWorker(spec, tag);
  child.on('exit', () => {
    busy = false;
    if (job.state === 'done' && tag && tag.cacheScan && job.result) {
      scanCache = { ts: Date.now(), apps: job.result.apps };
      try { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(path.join(CACHE, 'scan.json'), JSON.stringify(scanCache)); } catch (e) {}
    }
    if (job.state === 'done' && tag && (tag.kind === 'delete' || tag.kind === 'delete-multi')) {
      // 缓存作废以"实际发生删除"为准：被守卫全组拒绝（漂移/进程/selfProtect）的删除任务不动缓存
      const g = job.result || {};
      const realDeleted = tag.kind === 'delete'
        ? ((g.items || 0) > 0 || Object.keys(g.rows || {}).length > 0 || (g.freed || 0) > 0)
        : (g.groups || []).some(x => (x.items || 0) > 0 || (x.freed || 0) > 0);
      if (realDeleted) scanCache = null;
    }
  });
  return job;
}
// 只读轻量任务（peek）：不占 busy 闸，可与后台扫描并行
function runJobDetached(spec, tag) {
  const { job } = spawnWorker(spec, tag);
  return job;
}

// ---- 定时扫描 settings ----
function loadSettings() {
  try { return { autoScan: false, intervalMin: 30, ...JSON.parse(fs.readFileSync(path.join(CACHE, 'settings.json'), 'utf8')) }; } catch (e) { return { autoScan: false, intervalMin: 30 }; }
}
function saveSettings(s) { try { fs.mkdirSync(CACHE, { recursive: true }); fs.writeFileSync(path.join(CACHE, 'settings.json'), JSON.stringify(s)); } catch (e) {} }
let scanTimer = null;
function applyAutoScan() {
  if (scanTimer) { clearInterval(scanTimer); scanTimer = null; }
  const s = loadSettings();
  if (s.autoScan) {
    scanTimer = setInterval(() => {
      if (!busy) { busy = true; runJob({ type: 'scan' }, { kind: 'scan', cacheScan: true }); }
    }, s.intervalMin * 60000);
    scanTimer.unref && scanTimer.unref();
  }
}

// ---- 路由 ----
function json(res, code, obj) { const b = JSON.stringify(obj); res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(b); }
function readBody(req) {
  return new Promise((resolve, reject) => {
    let d = ''; req.on('data', c => { d += c; if (d.length > 1e6) reject(new Error('body too big')); });
    req.on('end', () => { try { resolve(d ? JSON.parse(d) : {}); } catch (e) { reject(e); } });
  });
}

const MIME = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.ico': 'image/x-icon' };

function serveStatic(res, urlPath) {
  let fp = path.join(WEB, urlPath === '/' ? 'index.html' : urlPath);
  if (!fp.startsWith(WEB)) { res.writeHead(403); return res.end('forbidden'); }
  fs.readFile(fp, (err, data) => {
    if (err) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(fp)] || 'application/octet-stream' });
    res.end(data);
  });
}

function appById(id) {
  if (!scanCache) return null;
  return scanCache.apps.find(a => a.id === id) || null;
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname;
  try {
    if (p.startsWith('/api/')) {
      if (req.method === 'POST' && p === '/api/scan') {
        if (busy) return json(res, 409, { error: 'busy', message: '已有任务在执行，请稍候' });
        busy = true;
        const job = runJob({ type: 'scan', skipDiscover: u.searchParams.get('quick') === '1' }, { kind: 'scan', cacheScan: true });
        return json(res, 200, { jobId: job.id });
      }
      if (req.method === 'GET' && p === '/api/overview') {
        if (scanCache) return json(res, 200, scanCache);
        if (!busy) { busy = true; runJob({ type: 'scan', skipDiscover: u.searchParams.get('quick') === '1' }, { kind: 'scan', cacheScan: true }); }
        return json(res, 202, { pending: true, message: '扫描进行中' });
      }
      if (req.method === 'GET' && p === '/api/jobs') return json(res, 200, [...jobs.values()].map(j => ({ id: j.id, kind: j.kind, state: j.state, progress: j.progress, error: j.error })));
      const mJob = p.match(/^\/api\/jobs\/([\w.]+)$/);
      if (req.method === 'GET' && mJob) {
        const j = jobs.get(mJob[1]);
        if (!j) return json(res, 404, { error: 'no job' });
        return json(res, 200, { id: j.id, kind: j.kind, state: j.state, progress: j.progress, result: j.result, error: j.error, log: j.log.slice(-20) });
      }
      if (req.method === 'GET' && p === '/api/sessions') {
        if (busy) return json(res, 409, { error: 'busy' });
        const app = appById(u.searchParams.get('app'));
        if (!app) return json(res, 404, { error: 'app 不存在或先 scan' });
        busy = true;
        const job = runJob({ type: 'sessions', app, storeIndex: Number(u.searchParams.get('store') || 0) }, { kind: 'sessions', app: app.id });
        return json(res, 200, { jobId: job.id });
      }
      if (req.method === 'POST' && p === '/api/delete') {
        const body = await readBody(req);
        const app = appById(body.app);
        if (!app) return json(res, 404, { error: 'app 不存在或先 scan' });
        if (busy) return json(res, 409, { error: 'busy', message: '有任务在跑（可能正在 VACUUM 大库）' });
        // 删除前置守卫：进程状态现查（用 overview 的 running 可能过期，worker 里还会查一次）
        if (!Array.isArray(body.ids) || !body.ids.length) return json(res, 400, { error: 'ids 必填' });
        if (body.confirm !== 'DELETE') return json(res, 400, { error: 'confirm token 不符：必须为 DELETE' });
        busy = true;
        const job = runJob({ type: 'delete', app, storeIndex: Number(body.store || 0), ids: body.ids, backup: !!body.backup, force: !!body.force }, { kind: 'delete', app: app.id, count: body.ids.length });
        return json(res, 200, { jobId: job.id });
      }
      if (req.method === 'POST' && p === '/api/export') {
        const body = await readBody(req);
        const app = appById(body.app);
        if (!app) return json(res, 404, { error: 'app 不存在或先 scan' });
        if (busy) return json(res, 409, { error: 'busy' });
        if (!Array.isArray(body.ids) || !body.ids.length) return json(res, 400, { error: 'ids 必填' });
        busy = true;
        const job = runJob({ type: 'export', app, storeIndex: Number(body.store || 0), ids: body.ids }, { kind: 'export', app: app.id, count: body.ids.length });
        return json(res, 200, { jobId: job.id });
      }
      if (req.method === 'POST' && p === '/api/prune') {
        const body = await readBody(req);
        if (body.confirm !== 'PRUNE') return json(res, 400, { error: 'confirm 必须为 PRUNE' });
        if (busy) return json(res, 409, { error: 'busy' });
        busy = true;
        const job = runJob({ type: 'prune', days: Number(body.days || 7), apply: !!body.apply }, { kind: 'prune' });
        return json(res, 200, { jobId: job.id });
      }
      if (req.method === 'POST' && (p === '/api/peek' || p === '/api/shrink')) {
        const body = await readBody(req);
        const app = appById(body.app);
        if (!app) return json(res, 404, { error: 'app 不存在或先 scan' });
        if (busy && p === '/api/shrink') return json(res, 409, { error: 'busy' });
        const type = p === '/api/peek' ? 'peek' : 'shrink-estimate';
        if (type === 'peek' && !body.id) return json(res, 400, { error: 'id 必填' });
        if (type === 'shrink-estimate' && (!Array.isArray(body.ids) || !body.ids.length)) return json(res, 400, { error: 'ids 必填' });
        // peek 是只读轻量任务，允许与后台扫描并行：直接起独立 worker（不入 busy 闸）
        if (type === 'peek') {
          const job = runJobDetached({ type, app, storeIndex: Number(body.store || 0), sessionId: body.id }, { kind: 'peek', app: app.id });
          return json(res, 200, { jobId: job.id });
        }
        busy = true;
        const job = runJob({ type, app, storeIndex: Number(body.store || 0), ids: body.ids }, { kind: 'shrink' });
        return json(res, 200, { jobId: job.id });
      }
      if (p === '/api/settings' && (req.method === 'GET' || req.method === 'POST')) {
        if (req.method === 'GET') return json(res, 200, loadSettings());
        const body = await readBody(req);
        const s = loadSettings();
        if (typeof body.autoScan === 'boolean') s.autoScan = body.autoScan;
        if (body.intervalMin) s.intervalMin = Math.max(5, Math.min(1440, Number(body.intervalMin)));
        saveSettings(s);
        applyAutoScan();
        return json(res, 200, s);
      }
      if (req.method === 'POST' && p === '/api/search') {
        const body = await readBody(req);
        if (!scanCache) return json(res, 202, { pending: true, message: '先扫描' });
        if (!body.query || !String(body.query).trim()) return json(res, 400, { error: 'query 必填' });
        let apps = scanCache.apps;
        if (body.app) { const one = appById(body.app); if (!one) return json(res, 404, { error: 'app 不存在' }); apps = [one]; }
        // 搜索只读，detached 并行安全
        const job = runJobDetached({ type: 'search', apps, query: String(body.query).trim() }, { kind: 'search' });
        return json(res, 200, { jobId: job.id });
      }
      if (req.method === 'POST' && p === '/api/delete-multi') {
        const body = await readBody(req);
        if (body.confirm !== 'DELETE') return json(res, 400, { error: 'confirm token 不符：必须为 DELETE' });
        if (!Array.isArray(body.groups) || !body.groups.length) return json(res, 400, { error: 'groups 必填' });
        const apps = [];
        for (const g of body.groups) {
          const app = appById(g.appId);
          if (!app) return json(res, 404, { error: 'app 不存在: ' + g.appId });
          if (!Array.isArray(g.ids) || !g.ids.length) return json(res, 400, { error: '每组 ids 必填' });
          apps.push({ app, store: Number(g.store || 0), kind: g.kind, ids: g.ids });
        }
        if (busy) return json(res, 409, { error: 'busy', message: '有任务在跑' });
        busy = true;
        const job = runJob({ type: 'delete-multi', groups: apps, backup: !!body.backup, exportFirst: !!body.exportFirst, force: !!body.force }, { kind: 'delete-multi', count: apps.reduce((x, g) => x + g.ids.length, 0) });
        return json(res, 200, { jobId: job.id });
      }
      return json(res, 404, { error: 'unknown api' });
    }
    return serveStatic(res, p);
  } catch (e) { return json(res, 500, { error: e.message.slice(0, 200) }); }
});

server.on('error', e => { console.error('[SessionClear] server error: ' + e.message + (e.code === 'EADDRINUSE' ? ' —— 端口被占用，可能已有实例在跑（先关掉旧进程或换 SESSIONCLEAR_PORT）' : '')); process.exit(1); });
server.listen(PORT, '127.0.0.1', () => {
  console.log('SessionClear UI: http://127.0.0.1:' + PORT);
  console.log('home: ' + (process.env.SESSIONCLEAR_HOME || process.env.USERPROFILE || require('os').homedir()));
  if (!scanCache) { busy = true; runJob({ type: 'scan' }, { kind: 'scan', cacheScan: true }); } // 无缓存才预热扫描
  applyAutoScan();
});
