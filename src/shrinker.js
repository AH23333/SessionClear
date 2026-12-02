'use strict';
// 字段级瘦身估算（cc-clean 思路）：只盘点冗余载荷，绝不写盘
const fs = require('fs');
const path = require('path');
const { DatabaseSync } = require('node:sqlite');

const B64_RX = /"(?:data|base64|imageData|content_base64)"\s*:\s*"[A-Za-z0-9+/=]{2000,}"/g;
const DATA_URI_RX = /data:[a-z0-9/+.-]*;base64,[A-Za-z0-9+/=]{2000,}/gi; // 文本内嵌 data URI（截图类载荷）

function scanTextForBase64(text) {
  let bytes = 0, hits = 0;
  let m;
  const rx = new RegExp(B64_RX.source, 'g');
  while ((m = rx.exec(text)) !== null) { bytes += m[0].length; hits++; }
  const rx2 = new RegExp(DATA_URI_RX.source, 'gi');
  while ((m = rx2.exec(text)) !== null) { bytes += m[0].length; hits++; }
  return { bytes, hits };
}

function estimateFileSessions(drop) {
  let bytes = 0, hits = 0, files = 0;
  for (const s of drop) {
    const f = s.targets[0];
    try {
      if (!fs.existsSync(f)) continue;
      const sz = fs.statSync(f).size;
      const fd = fs.openSync(f, 'r');
      const buf = Buffer.alloc(Math.min(sz, 32 * 1048576));
      fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const r = scanTextForBase64(buf.toString('utf8'));
      if (r.hits) files++;
      bytes += r.bytes; hits += r.hits;
    } catch (e) {}
  }
  return { bytes, hits, files };
}

function estimateOpencodeDb(dbPath, drop) {
  let bytes = 0, hits = 0, rows = 0;
  let db;
  try { db = new DatabaseSync(dbPath, { readOnly: true }); } catch (e) { return { bytes: 0, hits: 0, rows: 0, err: e.message.slice(0, 80) }; }
  try {
    const pc = db.prepare('pragma table_info(part)').all().map(c => c.name);
    const bySess = pc.includes('session_id');
    // 流式分块：巨型会话（数百 MB part）不得一次性 .all() 进内存
    const CHUNK = 2000, CAP = 100000;
    for (const s of drop) {
      let offset = 0, guard = 0;
      for (; ;) {
        if (guard++ > CAP / CHUNK) { rows = CAP; break; }
        let ps = [];
        try {
          ps = bySess
            ? db.prepare('select data from part where session_id=? order by id limit ? offset ?').all(s.id, CHUNK, offset)
            : db.prepare('select p.data as data from part p join message m on p.message_id=m.id where m.session_id=? order by p.id limit ? offset ?').all(s.id, CHUNK, offset);
        } catch (e) { break; }
        for (const p of ps) {
          const r = scanTextForBase64(String(p.data || ''));
          if (r.hits) rows++;
          bytes += r.bytes; hits += r.hits;
        }
        if (ps.length < CHUNK) break;
        offset += CHUNK;
      }
    }
  } finally { try { db.close(); } catch (e) {} }
  return { bytes, hits, rows };
}

// 入口：只估算，返回 {reclaimBytes, detail, note}
function estimateShrink(info, drop) {
  let d = {};
  switch (info.kind) {
    case 'file-sessions': d = estimateFileSessions(drop); break;
    case 'opencode-db': d = estimateOpencodeDb(info.dbPath, drop); break;
    default: return { reclaimBytes: 0, detail: null, note: '该存储形态暂无瘦身估算（v0.4 覆盖 ' + info.kind + '）' };
  }
  return {
    reclaimBytes: d.bytes,
    detail: d,
    note: '可回收≈base64 内联图片/大载荷字段；实际瘦身写操作未启用（需逐项确认后备份改写）',
  };
}

module.exports = { estimateShrink, scanTextForBase64 };
