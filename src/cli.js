#!/usr/bin/env node
'use strict';
// SessionClear — AI agent 会话数据清理工具
// 零依赖，Node >= 23（内置 node:sqlite）
const fs = require('fs');
const path = require('path');
// HOME 需在 util 加载前定好：先解析 --home 再 require
const _earlyHomeIdx = process.argv.indexOf('--home');
if (_earlyHomeIdx > 0 && process.argv[_earlyHomeIdx + 1] && !process.argv[_earlyHomeIdx + 1].startsWith('--')) {
  process.env.SESSIONCLEAR_HOME = process.argv[_earlyHomeIdx + 1].replace(/\\+$/, '');
}
const { HOME, resolvePaths, humanBytes, fmtDate, procRunning } = require('./util');
const { scanStore } = require('./scanner');
const { planSessions, cleanFiles, cleanOpencodeDb } = require('./cleaner');

const REG = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'apps.json'), 'utf8'));
const HERE = path.join(__dirname, '..');
const BACKUPS = path.join(HERE, 'backups');

function arg(argv, name, dflt) {
  const i = argv.indexOf('--' + name);
  if (i === -1) return dflt;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith('--')) return true;
  return v;
}

function pickApps(filter) {
  if (!filter || filter === 'all') return REG.apps;
  const ids = filter.split(',');
  return REG.apps.filter(a => ids.includes(a.id));
}

function table(rows) {
  return rows.join('\n');
}

// ============ scan ============
function cmdScan(apps, filter) {
  console.log(table(['== SessionClear 扫描 ==', 'home: ' + HOME, '']));
  for (const a of apps) {
    const anyExists = a.stores.some(s => resolvePaths(s.path).some(p => fs.existsSync(p)));
    const running = a.exe && a.exe.length ? procRunning(a.exe) : false;
    console.log('[' + a.id + '] ' + a.name + (anyExists ? '' : '  (盘上无数据)') + (running ? '  (进程运行中)' : ''));
    for (const s of a.stores) {
      const info = scanStore(s);
      const cnt = info.sessions.length;
      const sum = info.sessions.reduce((x, y) => x + y.bytes, 0);
      const range = cnt ? fmtDate(Math.min(...info.sessions.map(x => x.lastMs))) + ' ~ ' + fmtDate(Math.max(...info.sessions.map(x => x.lastMs))) : '';
      const extra = info.kind === 'opencode-db' ? ' db=' + humanBytes(info.dbBytes || 0) + (info.err ? ' ERR:' + info.err : '') : '';
      console.log('   - ' + info.kind.padEnd(17) + String(s.path).replace(HOME, '~').padEnd(55) + ' 会话=' + String(cnt).padStart(4) + '  ' + (sum ? humanBytes(sum) : (info.dbBytes ? '' : '-')) + (info.dbBytes && sum ? ' 载荷=' + humanBytes(sum) : '') + '  ' + range + extra);
      if (info.kind === 'opencode-db' && info.err && cnt === 0) console.log('     (读库失败或库被占用)');
    }
  }
  console.log('\n提示: plan/clean 使用 --app <id> --keep-last <N> 或 --keep-days <N> 或 --before <YYYY-MM-DD>');
}

// ============ detail ============
function cmdList(apps, opt) {
  if (!opt.app) { console.log('请指定 --app'); process.exit(1); }
  for (const a of pickApps(opt.app)) {
    for (const s of a.stores) {
      const info = scanStore(s);
      if (!info.sessions.length) continue;
      console.log('\n== ' + a.name + ' :: ' + info.kind + ' ==');
      const sorted = [...info.sessions].sort((x, y) => y.lastMs - x.lastMs);
      for (const x of sorted.slice(0, opt.limit || 100))
        console.log('  ' + fmtDate(x.lastMs) + '  ' + humanBytes(x.bytes).padStart(10) + '  ' + String(x.label).slice(0, 70));
    }
  }
}

// ============ plan ============
function makePlan(apps, opt) {
  const plans = [];
  for (const a of apps) {
    for (const s of a.stores) {
      const info = scanStore(s);
      if (!info.sessions.length) continue;
      const { keep, drop } = planSessions(info.sessions, opt);
      const dropBytes = drop.reduce((x, s) => x + s.bytes, 0);
      const dropFiles = drop.reduce((x, s) => x + (s.files || 0), 0);
      plans.push({ app: a, store: s, info, keep: keep.length, drop, dropBytes, dropFiles });
    }
  }
  return plans;
}

function cmdPlan(apps, opt) {
  if (!opt.app) { console.log('请指定 --app；先看 scan 输出的 [id]'); process.exit(1); }
  if (!opt.keepLast && !opt.keepDays && !opt.before) { console.log('必须给保留条件: --keep-last N | --keep-days N | --before YYYY-MM-DD'); process.exit(1); }
  const plans = makePlan(pickApps(opt.app), opt);
  let total = 0, totalSessions = 0;
  for (const p of plans) {
    if (!p.drop.length) { console.log('[' + p.app.id + '] ' + String(p.store.path).replace(HOME, '~').slice(0, 70) + ' -> 保留 ' + p.keep + '，无过期会话'); continue; }
    total += p.dropBytes; totalSessions += p.drop.length;
    console.log('[' + p.app.id + '] ' + p.info.kind + ' ' + String(p.store.path).replace(HOME, '~').slice(0, 60) + '  保留' + p.keep + ' / 删' + p.drop.length + '  ' + (p.dropBytes ? '≈' + humanBytes(p.dropBytes) : '(字节级见 db)'));
    for (const d of p.drop.slice(0, opt.verbose ? 500 : 8)) console.log('   - ' + fmtDate(d.lastMs) + ' ' + humanBytes(d.bytes).padStart(9) + ' ' + String(d.label).slice(0, 72));
    if (!opt.verbose && p.drop.length > 8) console.log('   ... 其余 ' + (p.drop.length - 8) + ' 条（--verbose 查看全部）');
  }
  console.log('\n预计清理会话 ' + totalSessions + ' 个, ' + (total ? '≈' + humanBytes(total) : '(sqlite 载荷见上)'));
  console.log('确认无误后: clean --app ' + opt.app + ' [相同保留参数] --yes' + (pNeedLock(plans) ? ' [注意: 需先关闭运行中的对应应用]' : ''));
}

function pNeedLock(plans) {
  const exe = new Set();
  for (const p of plans) if (p.info.kind === 'opencode-db') (p.app.exe || []).forEach(x => exe.add(x));
  return [...exe].some(x => procRunning([x]));
}

// ============ clean ============
function cmdClean(apps, opt) {
  if (!opt.app) { console.log('请指定 --app'); process.exit(1); }
  if (!opt.yes) { console.log('未加 --yes，仅预览模式（等同 plan）。\n真正删除请重跑并追加 --yes' + (opt.backup ? '' : '，可另加 --backup 先备份')); return cmdPlan(apps, opt); }
  const plans = makePlan(pickApps(opt.app), opt);
  let backupDir = null;
  if (opt.backup) { backupDir = path.join(BACKUPS, new Date().toISOString().slice(0, 10)); fs.mkdirSync(backupDir, { recursive: true }); console.log('备份目录: ' + backupDir); }
  const done = [];
  for (const p of plans) {
    if (!p.drop.length) continue;
    // 纵深防御：删除瞬间实时复查进程（与 worker 同口径）
    if (p.app.exe && p.app.exe.length && procRunning(p.app.exe, 0) && !opt.force) {
      console.log('!! 跳过 ' + p.app.name + '：进程实时检测运行中（' + p.app.exe.join(',') + '）。请关闭后再来，或 --force 强行');
      continue;
    }
    // safety: opencode-db 需要目标应用未运行 + selfProtect 需 --force
    if (p.info.kind === 'opencode-db') {
      if (p.store.selfProtect && !opt.force) { console.log('!! 跳过 ' + p.app.name + ' 的库：selfProtect（当前正在被使用的应用）。需要请加 --force'); continue; }
      const r = cleanOpencodeDb(p.info, p.drop, true, backupDir);
      const freed = r.freed || 0;
      done.push([p.app.id + '/' + p.info.kind, p.drop.length, freed, r.vacuumed ? 'VACUUM' : '']);
      console.log('db 删除结果: ' + JSON.stringify(r.rows) + (r.backup ? '\n  备份: ' + r.backup : '') + (r.vacuumed ? '\n  db: ' + humanBytes(r.before) + ' -> ' + humanBytes(r.after) + ' (回收 ' + humanBytes(freed) + ')' : ''));
    } else {
      const r = cleanFiles(p.app, p.info, p.drop, true, backupDir);
      done.push([p.app.id + '/' + p.info.kind, r.items, r.freed, r.skipped.length + ' skipped']);
      if (r.skipped.length) console.log('  跳过: ' + r.skipped.slice(0, 5).join(' | '));
    }
  }
  console.log('\n已清理条目:');
  for (const d of done) console.log('  ' + String(d[0]).padEnd(38) + ' 会话/项=' + d[1] + '  回收=' + humanBytes(d[2]) + (d[3] ? '  ' + d[3] : ''));
}

// ============ export ============
function cmdExport(apps, opt) {
  if (!opt.app) { console.log('请指定 --app'); process.exit(1); }
  if (!opt.keepLast && !opt.keepDays && !opt.before && !opt.ids) { console.log('导出需要选择集: --ids a,b 或 keep 过滤条件（等同 plan 的删除集）'); process.exit(1); }
  const { exportSessions } = require('./exporter.js');
  const baseDir = path.join(HERE, 'exports');
  if (opt.ids) {
    const idset = new Set(String(opt.ids).split(','));
    for (const a of apps) for (let si = 0; si < a.stores.length; si++) {
      const info = scanStore(a.stores[si].path ? a.stores[si] : a.stores[si]);
      const drop = info.sessions.filter(s => idset.has(s.id));
      if (drop.length) { const r = exportSessions(info, drop, baseDir); console.log('导出 ' + r.files.length + ' 会话 -> ' + r.destDir); }
    }
    return;
  }
  const plans = makePlan(apps, opt);
  for (const p of plans) {
    if (!p.drop.length) continue;
    const r = exportSessions(p.info, p.drop, baseDir);
    console.log('[' + p.app.id + '] ' + p.store.kind + ' 导出 ' + r.files.length + ' 会话（' + humanBytes(r.bytes) + '）-> ' + r.destDir);
  }
}

// ============ prune ============
function cmdPrune(opt) {
  const days = Number(opt.days || 7);
  const cutoff = Date.now() - days * 86400000;
  let n = 0;
  for (const sub of ['backups', 'exports']) {
    const base = path.join(HERE, sub);
    if (!fs.existsSync(base)) { console.log('无 ' + sub + ' 目录'); continue; }
    for (const d of fs.readdirSync(base)) {
      const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d);
      if (!m) { console.log('  跳过非日期名目录: ' + d); continue; }
      const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
      const full = path.join(base, d);
      if (t < cutoff) {
        const age = Math.round((Date.now() - t) / 86400000);
        if (opt.yes) { fs.rmSync(full, { recursive: true, force: true }); console.log('  已清理: ' + full + ' (' + age + ' 天前)'); }
        else console.log('  待清理: ' + full + ' (' + age + ' 天前) —— 加 --yes 执行');
        n++;
      } else console.log('  保留: ' + full + ' (' + Math.round((Date.now() - t) / 86400000) + ' 天内)');
    }
  }
  if (!opt.yes && n) console.log('\n预览 ' + n + ' 个过期目录，确认后追加 --yes');
}

// ============ search ============
function cmdSearch(apps, opt) {
  const q = String(opt.query || '').trim();
  if (!q) { console.log('用法: search --query "关键词" [--app X]'); process.exit(1); }
  const { searchStore } = require('./searcher.js');
  let n = 0;
  for (const a of apps) {
    for (let si = 0; si < a.stores.length; si++) {
      let info;
      try { info = scanStore(a.stores[si]); } catch (e) { continue; }
      if (!info.sessions.length) continue;
      const bag = searchStore(info, q);
      if (!bag.hits.length) continue;
      console.log('[' + a.name + '] ' + a.stores[si].kind);
      for (const h of bag.hits) {
        n++;
        console.log('   ' + fmtDate(h.lastMs) + ' [' + h.role + '] ' + String(h.label).slice(0, 40) + ' :: ' + h.snippet.slice(0, 110));
      }
    }
  }
  console.log('\n命中 ' + n + ' 处（关键词: ' + q + '）' + (n >= 250 ? '（已达上限，可 --app 缩小范围）' : ''));
}

// ============ main ============
function main() {
  const argv = process.argv.slice(2);
  const cmd = argv[0] || 'scan';
  const opt = {
    app: arg(argv, 'app'),
    keepLast: Number(arg(argv, 'keep-last', 0)) || 0,
    keepDays: Number(arg(argv, 'keep-days', 0)) || 0,
    before: arg(argv, 'before'),
    yes: !!arg(argv, 'yes'),
    backup: !!arg(argv, 'backup'),
    force: !!arg(argv, 'force'),
    verbose: !!arg(argv, 'verbose') || !!arg(argv, 'v'),
    limit: Number(arg(argv, 'limit', 0)) || 0,
    ids: arg(argv, 'ids'),
    days: arg(argv, 'days'),
    query: arg(argv, 'query'),
  };
  const apps = pickApps(opt.app) || [];
  if (!apps.length && cmd !== 'scan' && cmd !== 'prune') { console.log('未知 --app: ' + opt.app + '（用 scan 查看可用 id）'); process.exit(1); }
  switch (cmd) {
    case 'scan': cmdScan(REG.apps, opt); break;
    case 'list': cmdList(REG.apps, opt); break;
    case 'plan': cmdPlan(pickApps(opt.app) || REG.apps, opt); break;
    case 'clean': cmdClean(pickApps(opt.app) || REG.apps, opt); break;
    case 'export': cmdExport(pickApps(opt.app) || REG.apps, opt); break;
    case 'prune': cmdPrune(opt); break;
    case 'search': cmdSearch(pickApps(opt.app) || REG.apps, opt); break;
    default:
      console.log('SessionClear — AI agent 会话清理\n命令: scan | list | plan | clean\n常用参数: --app <id> --keep-last <N> --keep-days <N> --before <YYYY-MM-DD> [--backup] [--yes] [--force] [--verbose]\n注册表: apps.json');
  }
}
main();
