'use strict';
// SessionClear job worker: 每任务一个子进程，stdout 输出 JSON 行协议
// 输入: argv[2] = job JSON {type, ...}
// 输出: {ev:"progress",...} / {ev:"result",data} / {ev:"error",message}
const fs = require('fs');
const path = require('path');
process.stderr.setMaxListeners && process.stderr.setMaxListeners(0);
const S = m => process.stdout.write(JSON.stringify(m) + '\n');
const HERE = path.join(__dirname, '..');
try { require('module').Module._cache; } catch (e) {}
const util = require('./util');
const { scanStore } = require('./scanner');
const { discover } = require('./discover');
const { planSessions, cleanFiles, cleanOpencodeDb } = require('./cleaner');

// spec 来源：argv[2]（调试用）或 stdin（server 用，避开 Windows 32K 命令行上限）
let rawSpec = '';
try { rawSpec = process.argv[2] || fs.readFileSync(0, 'utf8'); } catch (e) { rawSpec = process.argv[2] || ''; }
const job = JSON.parse(rawSpec);
const REG = JSON.parse(fs.readFileSync(path.join(HERE, 'apps.json'), 'utf8'));
let EXTRA = [];
try { EXTRA = JSON.parse(fs.readFileSync(path.join(HERE, 'apps.auto.json'), 'utf8')); } catch (e) {}

function storeInfoOf(app, storeDef) {
  const info = scanStore(storeDef);
  info.def = storeDef;
  info.running = !!(app.exe && app.exe.length && util.procRunning(app.exe, 0));
  return info;
}

async function run() {
  if (job.type === 'scan') {
    const knownPaths = [];
    for (const a of REG.apps) for (const s of a.stores) for (const rp of util.resolvePaths(s.path)) knownPaths.push(rp);
    const normS = x => x.toLowerCase().replace(/[\\/]+/g, '/').replace(/\/+$/, '');
    const regNorm = knownPaths.map(normS);
    const storeRegDup = sp => { const n = normS(sp); return regNorm.some(k => n === k || n.startsWith(k + '/') || k.startsWith(n + '/')); };
    const appsOut = [];
    for (const a of REG.apps.concat(EXTRA)) {
      const stores = a.stores.map(s => {
        const info = scanStore(s);
        const sum = info.sessions.reduce((x, y) => x + y.bytes, 0);
        const times = info.sessions.map(x => x.lastMs).filter(Boolean);
        return {
          kind: info.kind, path: info.label, rawPath: s.path, sessions: info.sessions.length,
          bytes: sum, firstMs: times.length ? Math.min(...times) : 0, lastMs: times.length ? Math.max(...times) : 0,
          dbBytes: info.dbBytes || 0, dbErr: info.err || null,
          exists: fs.existsSync(util.resolvePaths(s.path)[0] || 'x') || !!info.sessions.length,
          vacuum: !!s.vacuum, selfProtect: !!s.selfProtect, def: s,
          storeLabel: s.label || '', aux: !!s.aux,
          lockedBy: null,
        };
      });
      const running = !!(a.exe && a.exe.length && util.procRunning(a.exe, 0));
      appsOut.push({
        id: a.id, name: a.name, source: a.source || 'registered', exe: a.exe || [], running,
        stores, totalBytes: stores.reduce((x, s) => x + s.bytes, 0),
        locked: running || stores.some(s => s.selfProtect),
        lockedReason: running ? (a.exe && a.exe.join(',')) + ' 正在运行' : (stores.some(s => s.selfProtect) ? '工具自身活动库，禁止写' : null),
      });
    }
    let autoHits = [];
    if (!job.skipDiscover) {
      try { autoHits = discover([]); } catch (e) { S({ ev: 'progress', phase: 'discover', warn: e.message.slice(0, 120) }); }
      for (const a of autoHits) {
        if (appsOut.some(x => x.id === a.id)) continue;
        const fresh = a.stores.filter(s => !storeRegDup(s.path)); // 存储级去重：与注册库同路径的不重复展示
        if (!fresh.length) continue;
        const stores = fresh.map(s => {
          if (s.kind === 'file-sessions') s.sidecar = true;
          let info;
          try { info = scanStore(s); } catch (e) { info = { kind: s.kind, label: s.path, sessions: [] }; }
          const sum = info.sessions.reduce((x, y) => x + y.bytes, 0);
          const times = info.sessions.map(x => x.lastMs).filter(Boolean);
          return {
            kind: info.kind, path: info.label, rawPath: s.path, sessions: info.sessions.length, bytes: sum,
            firstMs: times.length ? Math.min(...times) : 0, lastMs: times.length ? Math.max(...times) : 0,
            dbBytes: info.dbBytes || s.probeBytes || 0, dbErr: info.err || null, exists: true,
            vacuum: info.kind === 'opencode-db', auto: true, def: s,
            storeLabel: s.label || '', aux: !!s.aux,
          };
        }).filter(s => s.sessions > 0 || s.dbBytes > 0);
        if (!stores.length) continue;
        appsOut.push({
          id: a.id, name: a.name, source: 'auto', exe: a.exe || [], running: !!a.running,
          stores, totalBytes: stores.reduce((x, s) => x + s.bytes, 0),
          locked: !!a.running, lockedReason: a.running ? '同名进程运行中' : null,
        });
      }
    }
    S({ ev: 'result', data: { home: util.HOME, ts: Date.now(), apps: appsOut } });
  } else if (job.type === 'sessions') {
    const app = job.app;
    const storeDef = app.stores[job.storeIndex].def || app.stores[job.storeIndex];
    const info = storeInfoOf(app, storeDef);
    const items = info.sessions.sort((a, b) => b.lastMs - a.lastMs).map(s => ({
      id: s.id, label: s.label, extra: s.extra || '', lastMs: s.lastMs, bytes: s.bytes, files: s.files || 0, sharedTarget: !!s.sharedTarget,
    }));
    S({ ev: 'result', data: { kind: info.kind, running: info.running, items, dbPath: info.dbPath || null, dbBytes: info.dbBytes || 0, storeLabel: storeDef.label || '', aux: !!storeDef.aux } });
  } else if (job.type === 'delete') {
    const app = job.app;
    const storeDef = app.stores[job.storeIndex].def || app.stores[job.storeIndex];
    // 纵深防御③：删除瞬间实时复查进程（不用 overview 缓存快照）
    const liveNow = (app.exe || []).length && util.procRunning(app.exe, 0);
    if (liveNow && !job.force) throw new Error('进程实时检测运行中: ' + app.exe.join(','));
    if (storeDef.selfProtect && !job.force) throw new Error('selfProtect 存储需 --force');
    const info = storeInfoOf(app, storeDef);
    const idset = new Set(job.ids);
    const drop = info.sessions.filter(s => idset.has(s.id));
    if (!drop.length) { S({ ev: 'result', data: { freed: 0, items: 0, rows: {}, note: '无匹配会话' } }); return; }
    let backupDir = null;
    if (job.backup) { backupDir = path.join(HERE, 'backups', new Date().toISOString().slice(0, 10)); fs.mkdirSync(backupDir, { recursive: true }); }
    let out;
    if (info.kind === 'opencode-db') {
      out = cleanOpencodeDb({ dbPath: info.dbPath, vacuum: storeDef.vacuum !== false }, drop, true, backupDir, m => S({ ev: 'progress', ...m }));
      out.items = drop.length;
    } else {
      out = cleanFiles(app, storeDef, drop, true, backupDir, m => S({ ev: 'progress', ...m }));
      if (out.metaRows) out.rows = { 'meta-sessions': out.metaRows };
    }
    S({ ev: 'result', data: out });
  } else if (job.type === 'export') {
    const app = job.app;
    const storeDef = app.stores[job.storeIndex].def || app.stores[job.storeIndex];
    const info = storeInfoOf(app, storeDef);
    const idset = new Set(job.ids);
    const drop = info.sessions.filter(s => idset.has(s.id));
    if (!drop.length) { S({ ev: 'result', data: { count: 0, bytes: 0, note: '无匹配会话' } }); return; }
    const { exportSessions } = require('./exporter.js');
    const baseDir = job.dest || path.join(HERE, 'exports');
    const r = exportSessions(info, drop, baseDir);
    S({ ev: 'result', data: { destDir: r.destDir, count: r.files.length, bytes: r.bytes, files: r.files.map(f => ({ id: f.id, file: path.relative(r.destDir, f.file) })) } });
  } else if (job.type === 'prune') {
    const days = Number(job.days || 7);
    const cutoff = Date.now() - days * 86400000;
    const results = [];
    for (const sub of ['backups', 'exports']) {
      const base = path.join(HERE, sub);
      if (!fs.existsSync(base)) continue;
      for (const d of fs.readdirSync(base)) {
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d); // 只认日期名目录，别的绝不碰
        if (!m) continue;
        const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
        const full = path.join(base, d);
        if (t < cutoff) {
          if (job.apply) fs.rmSync(full, { recursive: true, force: true });
          results.push({ dir: full, ageDays: Math.round((Date.now() - t) / 86400000), removed: !!job.apply });
        } else results.push({ dir: full, ageDays: Math.round((Date.now() - t) / 86400000), keep: true });
      }
    }
    S({ ev: 'result', data: { results } });
  } else if (job.type === 'peek') {
    const app = job.app;
    const storeDef = app.stores[job.storeIndex].def || app.stores[job.storeIndex];
    const info = storeInfoOf(app, storeDef);
    const sess = info.sessions.find(s => s.id === job.sessionId);
    if (!sess) { S({ ev: 'result', data: { items: [], err: '会话不存在（可能已被清理）' } }); return; }
    const { peekSession } = require('./peeker.js');
    const r = peekSession(info, sess);
    S({ ev: 'result', data: { items: r.items.slice(0, 80), err: r.err || null, label: sess.label } });
  } else if (job.type === 'shrink-estimate') {
    const app = job.app;
    const storeDef = app.stores[job.storeIndex].def || app.stores[job.storeIndex];
    const info = storeInfoOf(app, storeDef);
    const idset = new Set(job.ids);
    const drop = info.sessions.filter(s => idset.has(s.id));
    const { estimateShrink } = require('./shrinker.js');
    S({ ev: 'result', data: estimateShrink(info, drop) });
  } else if (job.type === 'search') {
    const list = [];
    for (const app of job.apps) {
      for (let si = 0; si < app.stores.length; si++) {
        const st = app.stores[si];
        if (!st.sessions) continue;
        const storeDef = st.def || st;
        let info;
        try { info = storeInfoOf(app, storeDef); } catch (e) { continue; }
        if (info.sessions.length) list.push({ app, storeIndex: si, info });
      }
    }
    const { searchAll } = require('./searcher.js');
    const t0 = Date.now();
    const r = searchAll(list, job.query, m => S({ ev: 'progress', ...m }));
    r.ms = Date.now() - t0;
    S({ ev: 'result', data: r });
  } else if (job.type === 'delete-multi') {
    // 跨应用批量删除：每组独立守卫（实时进程检查 / selfProtect / 可选先导出）
    const out = [];
    let backupDir = null;
    if (job.backup) { backupDir = path.join(HERE, 'backups', new Date().toISOString().slice(0, 10)); fs.mkdirSync(backupDir, { recursive: true }); }
    for (const g of job.groups) {
      const app = g.app;
      const stObj = app.stores[g.store] || {};
      const storeDef = stObj.def || stObj;
      const live = (app.exe || []).length && util.procRunning(app.exe, 0);
      if (live && !job.force) { out.push({ app: app.id, skipped: '进程运行中：' + app.exe.join(',') }); continue; }
      if (storeDef.selfProtect && !job.force) { out.push({ app: app.id, skipped: 'selfProtect 存储' }); continue; }
      let info;
      try { info = storeInfoOf(app, storeDef); } catch (e) { out.push({ app: app.id, skipped: '扫描失败 ' + e.message.slice(0, 60) }); continue; }
      // 存储形态漂移防护：UI 圈定时的 kind 与当前扫描结果不符（缓存已重建/索引变化）→ 拒绝本组
      if (g.kind && info.kind !== g.kind) { out.push({ app: app.id, appName: app.name, skipped: '存储已漂移（期望 ' + g.kind + '，现为 ' + info.kind + '），拒绝删除，请重新检索圈定' }); continue; }
      const idset = new Set(g.ids);
      const drop = info.sessions.filter(s => idset.has(s.id));
      if (!drop.length) { out.push({ app: app.id, items: 0, note: '无匹配会话（可能已删）' }); continue; }
      if (job.exportFirst) {
        try { const { exportSessions } = require('./exporter.js'); exportSessions(info, drop, path.join(HERE, 'exports')); } catch (e) { /* 导出失败不阻断，但记录 */ out.push({ app: app.id, exportWarn: e.message.slice(0, 80) }); }
      }
      let r;
      if (info.kind === 'opencode-db') r = cleanOpencodeDb({ dbPath: info.dbPath, vacuum: storeDef.vacuum !== false }, drop, true, backupDir, m => S({ ev: 'progress', app: app.id, ...m }));
      else r = cleanFiles(app, storeDef, drop, true, backupDir, m => S({ ev: 'progress', app: app.id, ...m }));
      out.push({ app: app.id, appName: app.name, items: drop.length, freed: r.freed || 0, rows: r.rows || null, vacuumed: !!r.vacuumed, vacuumSkip: r.vacuumSkip || null, vacuumErr: r.vacuumErr || null, swapErr: r.swapErr || null, backup: r.backup || null, skipped: r.skipped && r.skipped.length ? r.skipped.slice(0, 5) : null });
      S({ ev: 'progress', phase: 'group-done', app: app.id });
    }
    S({ ev: 'result', data: { groups: out } });
  } else S({ ev: 'error', message: 'unknown job ' + job.type });
}
run().catch(e => S({ ev: 'error', message: String(e && e.message || e).slice(0, 300) }));
