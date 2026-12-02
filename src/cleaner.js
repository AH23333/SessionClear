'use strict';
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');
const { procRunning, resolvePaths, humanBytes } = require('./util');

// ---- plan ----
// opts: { keepDays, keepLast, before }
function planSessions(sessions, opts) {
  const sorted = [...sessions].sort((a, b) => b.lastMs - a.lastMs);
  const keep = new Set();
  if (opts.keepLast) sorted.slice(0, opts.keepLast).forEach(s => keep.add(s.id));
  if (opts.keepDays) {
    const cutoff = Date.now() - opts.keepDays * 86400000;
    sorted.forEach(s => { if (s.lastMs >= cutoff) keep.add(s.id); });
  }
  if (opts.before) {
    const cutoff2 = new Date(opts.before + 'T23:59:59').getTime();
    sorted.forEach(s => { if (s.lastMs >= cutoff2) keep.add(s.id); });
  }
  if (!opts.keepLast && !opts.keepDays && !opts.before) return { keep: [], drop: [] };
  return { keep: sorted.filter(s => keep.has(s.id)), drop: sorted.filter(s => !keep.has(s.id)) };
}

// ---- file deletion ----
function rmTarget(target) {
  const st = fs.lstatSync(target);
  if (st.isDirectory()) fs.rmSync(target, { recursive: true, force: true });
  else fs.rmSync(target, { force: true });
  return st.size;
}
function cleanFiles(appInfo, storeInfo, drop, apply, backupDir, cb) {
  let freed = 0, items = 0, skipped = [];
  const total = drop.reduce((x, s) => x + s.targets.length, 0);
  let doneNow = 0;
  // 纵深防御①：删除目标必须解析到该会话的注册 scope 内，否则拒绝
  const normCmp = s => s.toLowerCase().replace(/[\\/]/g, '/').replace(/\/+$/, '');
  const inside = (t, base) => {
    const rt = normCmp(path.resolve(t)), rb = normCmp(path.resolve(base));
    return rt === rb || rt.startsWith(rb + '/');
  };
  for (const s of drop) {
    for (const t of s.targets) {
      try {
        if (s.scope && !inside(t, s.scope)) { skipped.push('SCOPE-REJECTED(outside registered root): ' + t); continue; }
        if (!fs.existsSync(t)) { doneNow++; continue; }
        if (apply && backupDir) {
          cb && cb({ phase: 'backup', label: path.basename(t), done: doneNow, total });
          const rel = path.relative(path.parse(t).root, t).replace(/[<>:"|?*]/g, '_');
          const dst = path.join(backupDir, appInfo.id, rel);
          fs.mkdirSync(path.dirname(dst), { recursive: true });
          fs.cpSync(t, dst, { recursive: true, force: true });
        }
        if (apply) freed += rmTarget(t);
        items++;
      } catch (e) { skipped.push(t + ' :: ' + e.message.slice(0, 60)); }
      doneNow++; cb && cb({ phase: 'files', label: path.basename(t), done: doneNow, total });
    }
  }
  // meta-db cascade (e.g. WorkBuddy workbuddy.db sessions.id == jsonl basename)
  let metaRows = 0;
  if (apply && storeInfo['meta-db']) {
    try {
      const mp = path.resolve(storeInfo['meta-db'].replace('{HOME}', process.env.SESSIONCLEAR_HOME || process.env.USERPROFILE || ''));
      if (fs.existsSync(mp)) {
        const { DatabaseSync } = require('node:sqlite');
        const db = new DatabaseSync(mp);
        try {
          db.exec('PRAGMA busy_timeout = 8000;');
          const has = db.prepare("select name from sqlite_master where type='table' and name='sessions'").get();
          if (has) for (const s of drop) { try { const r = db.prepare('delete from sessions where id=?').run(s.id); metaRows += r.changes; } catch (e) {} }
        } finally { db.close(); }
      }
    } catch (e) { skipped.push('meta-db :: ' + e.message.slice(0, 60)); }
  }
  return { freed, items, skipped, metaRows };
}

// ---- opencode db cleanup ----
// opencode-style tables: session(id,...), message(id, session_id,...), part(id, message_id, session_id?, data), todo, session_share, event?...
function cleanOpencodeDb(storeInfo, drop, apply, backupDir, cb) {
  const p = storeInfo.dbPath;
  const ids = drop.map(s => s.id).filter(Boolean);
  if (!ids.length) return { ok: true, rows: {}, note: 'nothing to drop' };
  const res = { rows: {}, before: 0, after: 0 };
  res.before = fs.statSync(p).size;
  if (!apply) return res;
  if (backupDir) {
    cb && cb({ phase: 'backup', bytes: res.before });
    // 纵深防御②：备份完整性 fail-closed——WAL 有未合并写入且过大时，仅拷主文件无法恢复，拒绝执行
    const wal = p + '-wal';
    const walSize = fs.existsSync(wal) ? fs.statSync(wal).size : 0;
    if (walSize > 10 * 1048576) throw new Error('WAL 有 ' + Math.round(walSize / 1048576) + 'MB 未落盘写入——备份不完整，拒绝执行。请先关闭该应用（让 SQLite 完成 checkpoint）再重试');
    const { diskFreeMB } = require('./util');
    const needMB = (res.before + walSize) / 1048576 + 50;
    const free = diskFreeMB(backupDir);
    if (free !== -1 && free < needMB) throw new Error('备份空间不足：需 ' + Math.round(needMB) + 'MB，剩 ' + Math.round(free) + 'MB。去掉 --backup 或清理磁盘后重试');
    for (const ext of ['', '-wal', '-shm']) {
      const src = p + ext;
      if (!fs.existsSync(src) || fs.statSync(src).size === 0) continue;
      const dst = path.join(backupDir, path.basename(src) + '.' + Date.now() + '.bak');
      fs.copyFileSync(src, dst);
      res.backup = dst;
    }
  }
  const db = new DatabaseSync(p);
  let pendingSwap = null;
  try {
    db.exec('PRAGMA busy_timeout = 15000;');
    const has = name => db.prepare("select name from sqlite_master where type='table' and name=?").get(name);
    const sessCols = has('session') ? db.prepare('pragma table_info(session)').all().map(c => c.name) : [];
    if (!has('session') || !(sessCols.includes('time_updated') || sessCols.includes('time_created')))
      throw new Error('非会话库结构：缺少 session 表或时间列，拒绝操作');
    // 预取每个会话的关联 message/part id（分块删）
    const CH = 120; let done = 0;
    const tables = [];
    for (const tb of ['session_share', 'session_input', 'session_entry', 'session_message', 'session_context_epoch', 'todo', 'task', 'permission', 'message', 'part']) {
      if (!has(tb)) continue;
      const cols = db.prepare('pragma table_info("' + tb + '")').all().map(c => c.name);
      if (cols.includes('session_id')) tables.push({ tb, bySession: true });
      else if (cols.includes('message_id')) tables.push({ tb, bySession: false });
    }
    // 删除次序铁律：靠 message_id 反查的表（老 schema 的 part）必须先于 message 删，
    // 否则其兜底子查询在 message 已空时落空，留下永久孤儿行
    tables.sort((a, b) => (a.bySession === b.bySession) ? 0 : (a.bySession ? 1 : -1));
    const hasEv = has('event');
    let evCols = hasEv ? db.prepare('pragma table_info(event)').all().map(c => c.name) : [];
    const evBy = evCols.includes('aggregate_id') ? 'aggregate_id' : evCols.includes('session_id') ? 'session_id' : null;
    for (let i = 0; i < ids.length; i += CH) {
      const chunk = ids.slice(i, i + CH);
      const ph = chunk.map(() => '?').join(',');
      db.exec('BEGIN IMMEDIATE');
      try {
        if (evBy) { // event 必须先于 part/message 删（其子查询依赖正文行在场）
          try {
            const q1 = 'delete from event where ' + evBy + ' in (' + ph + ')';
            const r1 = db.prepare(q1).run(...chunk);
            let r2 = { changes: 0 };
            try { r2 = db.prepare('delete from event where ' + evBy + ' in (select id from message where session_id in (' + ph + '))').run(...chunk); } catch (e) {}
            let r3 = { changes: 0 };
            try { r3 = db.prepare('delete from event where ' + evBy + ' in (select id from part where session_id in (' + ph + '))').run(...chunk); } catch (e) {}
            res.rows.event = (res.rows.event || 0) + r1.changes + r2.changes + r3.changes;
          } catch (e) { res.eventErr = e.message.slice(0, 120); }
        }
        if (has('event_sequence')) {
          try {
            const ec = db.prepare('pragma table_info(event_sequence)').all().map(c => c.name);
            const ek = ec.includes('aggregate_id') ? 'aggregate_id' : ec.includes('session_id') ? 'session_id' : null;
            if (ek) db.prepare('delete from event_sequence where ' + ek + ' in (' + ph + ') or ' + ek + ' in (select id from message where session_id in (' + ph + '))').run(...chunk);
          } catch (e) {}
        }
        for (const t of tables) {
          if (t.tb === 'session') continue;
          if (t.bySession) {
            const r = db.prepare('delete from "' + t.tb + '" where session_id in (' + ph + ')').run(...chunk);
            res.rows[t.tb] = (res.rows[t.tb] || 0) + (r.changes || 0);
            if (t.tb === 'part') {
              try { const r2 = db.prepare('delete from part where message_id in (select id from message where session_id in (' + ph + '))').run(...chunk); res.rows.part = (res.rows.part || 0) + (r2.changes || 0); } catch (e) { /* 该库 part 无 message_id 列：by-session 删除已覆盖 */ }
            }
          } else {
            const r = db.prepare('delete from "' + t.tb + '" where message_id in (select id from message where session_id in (' + ph + '))').run(...chunk);
            res.rows[t.tb] = (res.rows[t.tb] || 0) + (r.changes || 0);
          }
        }
        // message / session 本体
        if (has('message')) { const r = db.prepare('delete from message where session_id in (' + ph + ')').run(...chunk); res.rows.message = (res.rows.message || 0) + r.changes; }
        if (has('session')) { const r = db.prepare('delete from session where id in (' + ph + ')').run(...chunk); res.rows.session = (res.rows.session || 0) + r.changes; }
        db.exec('COMMIT');
      } catch (e) { try { db.exec('ROLLBACK'); } catch (e2) {} throw e; }
      done += chunk.length;
      cb && cb({ phase: 'rows', done, total: ids.length });
    }
    if (storeInfo.vacuum) {
      const { diskFreeMB } = require('./util');
      const drive = path.parse(p).root;
      const free = diskFreeMB(drive);
      const need = res.before / 1048576 * 1.08 + 300;
      if (free === -1 || free >= need) {
        cb && cb({ phase: 'vacuum' });
        try { db.exec('VACUUM'); res.vacuumed = true; } catch (e) { res.vacuumErr = e.message.slice(0, 120); }
      } else {
        // 空间不足 fallback：VACUUM INTO 异盘临时文件，连接关闭后安全换轨
        let tmpDir = process.env.SESSIONCLEAR_VAC_TMP || '';
        if (!tmpDir) {
          let best = null, bestFree = need;
          for (const dv of ['C:\\', 'D:\\', 'E:\\', 'F:\\']) {
            if (dv.toLowerCase() === drive.toLowerCase()) continue;
            const f2 = diskFreeMB(dv);
            if (f2 > bestFree) { bestFree = f2; best = dv; }
          }
          tmpDir = best || '';
        }
        if (!tmpDir) { res.vacuumSkip = '磁盘空间不足：原盘需约 ' + Math.round(need) + 'MB，无可用异盘。删除已生效，压实暂缓'; }
        else {
          try {
            const tmp = path.join(tmpDir, 'sc-vac-' + Date.now() + '.db');
            cb && cb({ phase: 'vacuum-into', tmp });
            db.exec("VACUUM INTO '" + tmp.replace(/'/g, "''") + "'");
            pendingSwap = { tmp, p };
            res.vacuumVia = 'into-swap(' + tmpDir + ')';
          } catch (e) { res.vacuumErr = e.message.slice(0, 120); }
        }
      }
    }
  } finally {
    try { db.close(); } catch (e) {}
  }
  if (pendingSwap) {
    // 换轨窗口安全：rename 原文件(.old 同盘瞬时) → copy 新文件 → 清临时与旧件；任一时点崩盘都留有完整库
    try {
      fs.renameSync(pendingSwap.p, pendingSwap.p + '.old');
      fs.copyFileSync(pendingSwap.tmp, pendingSwap.p);
      for (const aux of ['-wal', '-shm']) { try { if (fs.existsSync(pendingSwap.p + aux)) fs.rmSync(pendingSwap.p + aux); } catch (e) {} }
      fs.rmSync(pendingSwap.tmp, { force: true });
      fs.rmSync(pendingSwap.p + '.old', { force: true });
      res.vacuumed = true;
    } catch (e) {
      res.swapErr = e.message.slice(0, 120);
      try { if (fs.existsSync(pendingSwap.p + '.old') && !fs.existsSync(pendingSwap.p)) fs.renameSync(pendingSwap.p + '.old', pendingSwap.p); } catch (e2) {}
    }
  }
  res.after = fs.statSync(p).size;
  res.freed = Math.max(0, res.before - res.after);
  return res;
}

module.exports = { planSessions, cleanFiles, cleanOpencodeDb, procRunning, resolvePaths, humanBytes };
