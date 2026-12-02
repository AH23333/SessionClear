'use strict';
// 导出器：删除前把选中会话原文导出为可读档案（只读源数据，不需要进程守卫）
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

function safeName(s) { return String(s).replace(/[<>:"|?*\\/]/g, '_').slice(0, 60); }

// file-sessions：复制主 jsonl + sidecar 打包成 manifest
function exportFileSessions(drop, dest) {
  const out = [];
  for (const s of drop) {
    const main = s.targets[0];
    if (!fs.existsSync(main)) continue;
    const dst = path.join(dest, safeName(s.id) + '.jsonl');
    fs.copyFileSync(main, dst);
    let sideFile = null;
    const side = s.targets[1];
    if (side && fs.existsSync(side) && fs.statSync(side).isDirectory()) {
      const manifest = { id: s.id, label: s.label, sidecar: [] };
      (function walk(d) {
        for (const e of fs.readdirSync(d, { withFileTypes: true })) {
          const fp = path.join(d, e.name);
          if (e.isDirectory()) walk(fp);
          else {
            try {
              const sz = fs.statSync(fp).size;
              if (sz < 2 * 1048576) manifest.sidecar.push({ name: path.relative(side, fp).replace(/\\/g, '/'), content: fs.readFileSync(fp, 'utf8') });
              else manifest.sidecar.push({ name: path.relative(side, fp).replace(/\\/g, '/'), content: null, note: '过大未内联 ' + sz });
            } catch (err) {}
          }
        }
      })(side);
      sideFile = path.join(dest, safeName(s.id) + '.sidecar.json');
      fs.writeFileSync(sideFile, JSON.stringify(manifest, null, 1));
    }
    out.push({ id: s.id, label: s.label, file: dst, sidecar: sideFile });
  }
  return out;
}

// opencode-db：每会话导出 session 头 + message + part 行（按 part id 去重）
// 流式分块写：巨型会话（数十万 part、数百 MB）不得整表 .all() 进内存
function exportOpencodeDb(storeInfo, drop, dest) {
  const db = new DatabaseSync(storeInfo.dbPath, { readOnly: true });
  const out = [];
  const CHUNK = 1000;
  try {
    const has = n => db.prepare("select name from sqlite_master where type='table' and name=?").get(n);
    const hasPart = has('part');
    const partCols = hasPart ? db.prepare('pragma table_info(part)').all().map(c => c.name) : [];
    for (const s of drop) {
      const dst = path.join(dest, safeName(s.id) + '.export.jsonl');
      const fd = fs.openSync(dst, 'w');
      let count = 0;
      const W = obj => { fs.writeSync(fd, JSON.stringify(obj) + '\n'); count++; };
      try {
        try { const r = db.prepare('select * from session where id=?').get(s.id); if (r) W({ kind: 'session', row: r }); } catch (e) {}
        const seenPart = new Set(); // 只存 id 字符串，内存量级远小于 data
        if (has('message')) {
          let off = 0;
          for (; ;) {
            const ms = db.prepare('select * from message where session_id=? order by id limit ? offset ?').all(s.id, CHUNK, off);
            for (const m of ms) {
              W({ kind: 'message', row: m });
              if (hasPart && partCols.includes('message_id')) {
                let po = 0;
                for (; ;) {
                  const ps = db.prepare('select * from part where message_id=? order by id limit ? offset ?').all(m.id, CHUNK, po);
                  for (const p of ps) if (!seenPart.has(p.id)) { seenPart.add(p.id); W({ kind: 'part', row: p }); }
                  if (ps.length < CHUNK) break;
                  po += CHUNK;
                }
              }
            }
            if (ms.length < CHUNK) break;
            off += CHUNK;
          }
        }
        if (hasPart && partCols.includes('session_id')) {
          let po = 0;
          for (; ;) {
            const ps = db.prepare('select * from part where session_id=? order by id limit ? offset ?').all(s.id, CHUNK, po);
            for (const p of ps) if (!seenPart.has(p.id)) { seenPart.add(p.id); W({ kind: 'part', row: p }); }
            if (ps.length < CHUNK) break;
            po += CHUNK;
          }
        }
      } finally { fs.closeSync(fd); }
      out.push({ id: s.id, label: s.label, file: dst, rows: count });
    }
  } finally { try { db.close(); } catch (e) {} }
  return out;
}

// json-array：抽取选中条目成新 json
function exportJsonArray(drop, dest) {
  const byFile = new Map();
  for (const s of drop) {
    const f = s.targets[0];
    if (!fs.existsSync(f)) continue;
    if (!byFile.has(f)) byFile.set(f, []);
    byFile.get(f).push(s.id);
  }
  const out = [];
  for (const [f, ids] of byFile.entries()) {
    let arr; try { arr = JSON.parse(fs.readFileSync(f, 'utf8')); } catch (e) { continue; }
    if (!Array.isArray(arr)) continue;
    const sel = arr.filter(it => ids.includes(String(it.chatId || it.id || '')));
    const dst = path.join(dest, safeName(path.basename(f, '.json')) + '.selected.json');
    fs.writeFileSync(dst, JSON.stringify(sel, null, 1));
    for (const id of ids) out.push({ id, label: id, file: dst, entries: sel.length });
  }
  return out;
}

// vscdb / file-sessions-dir：整目录复制（浅导出，保留原件结构）
function exportDirs(drop, dest) {
  const out = [];
  for (const s of drop) {
    const t = s.targets[0];
    if (!fs.existsSync(t)) continue;
    const dst = path.join(dest, safeName(s.id));
    fs.cpSync(t, dst, { recursive: true, force: true });
    out.push({ id: s.id, label: s.label, file: dst });
  }
  return out;
}

// 入口：kind 分发；返回 {destDir, files, bytes}
function exportSessions(info, drop, baseDir) {
  const dest = path.join(baseDir, new Date().toISOString().slice(0, 10), (info.kind + '-' + Math.random().toString(36).slice(2, 6)));
  fs.mkdirSync(dest, { recursive: true });
  let files = [];
  switch (info.kind) {
    case 'file-sessions': files = exportFileSessions(drop, dest); break;
    case 'opencode-db': files = exportOpencodeDb(info, drop, dest); break;
    case 'json-array': files = exportJsonArray(drop, dest); break;
    default: files = exportDirs(drop, dest);
  }
  let bytes = 0;
  for (const f of files) { try { const p = f.file; bytes += fs.statSync(p).isDirectory() ? walkBytes(p) : fs.statSync(p).size; } catch (e) {} }
  fs.writeFileSync(path.join(dest, 'INDEX.json'), JSON.stringify({ exportedAt: new Date().toISOString(), kind: info.kind, count: files.length }, null, 1));
  return { destDir: dest, files, bytes };
}
function walkBytes(d) {
  let b = 0;
  for (const e of fs.readdirSync(d, { withFileTypes: true })) {
    const fp = path.join(d, e.name);
    b += e.isDirectory() ? walkBytes(fp) : fs.statSync(fp).size;
  }
  return b;
}

module.exports = { exportSessions };
