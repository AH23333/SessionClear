'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFileSync } = require('child_process');

const HOME = process.env.SESSIONCLEAR_HOME || process.env.USERPROFILE || os.homedir();

function expandTemplate(t) {
  return t.replace('{HOME}', HOME).replace(/\\/g, '/');
}
// {HOME}/.../Loomy/*/share/... -> glob one-level '*' expansion
function resolvePaths(pattern) {
  const p = expandTemplate(pattern);
  if (!p.includes('*')) return [p];
  const segs = p.split('/');
  let cur = ['', segs[0]]; // drive root e.g. 'C:'
  let root = p.startsWith('/') ? '/' : segs[0] + '/';
  let idx = p.startsWith('/') ? 0 : 1;
  let results = [root];
  for (; idx < segs.length; idx++) {
    const s = segs[idx];
    const next = [];
    for (const base of results) {
      if (s === '*') {
        let ents; try { ents = fs.readdirSync(base, { withFileTypes: true }); } catch (e) { continue; }
        for (const e of ents) if (e.isDirectory()) next.push(path.posix.join(base, e.name));
      } else {
        const cand = s ? path.posix.join(base, s) : base;
        if (idx === segs.length - 1 || fs.existsSync(cand)) next.push(cand); else { next.push(cand); } // last segment may not exist
      }
    }
    results = next;
  }
  return results;
}

function humanMB(b) { return (b / 1048576).toFixed(1) + ' MB'; }
function humanBytes(b) {
  if (b > 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
  if (b > 1048576) return humanMB(b);
  if (b > 1024) return (b / 1024).toFixed(1) + ' KB';
  return b + ' B';
}
function dirStat(dir) {
  let bytes = 0, files = 0, maxM = 0;
  (function walk(d, depth) {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const e of ents) {
      const fp = path.join(d, e.name);
      let st; try { st = fs.lstatSync(fp); } catch (err) { continue; }
      if (st.isDirectory()) { if (!st.isSymbolicLink()) walk(fp, depth + 1); }
      else { files++; bytes += st.size; if (st.mtimeMs > maxM) maxM = st.mtimeMs; }
    }
  })(dir, 0);
  return { bytes, files, maxM };
}
function fmtDate(ms) { return ms ? new Date(ms).toISOString().slice(0, 10) : '----------'; }

// ---- process guard: true=no live process, false=busy ----
let tasklistCache = null, tasklistAt = 0;
function procRunning(names, freshMs) {
  if (!names.length) return false;
  const ttl = freshMs === undefined ? 4000 : freshMs; // ms cache window
  const now = Date.now();
  if (tasklistCache === null || now - tasklistAt > ttl) {
    try {
      const out = execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
      tasklistCache = out.toLowerCase();
    } catch (e) { tasklistCache = tasklistCache || ''; }
    tasklistAt = now;
  }
  return names.some(n => tasklistCache.includes('"' + n.toLowerCase() + '"'));
}
function diskFreeMB(dir) {
  try { const s = fs.statfsSync(dir); return (s.bavail * s.bsize) / 1048576; } catch (e) { return -1; }
}

module.exports = { HOME, expandTemplate, resolvePaths, humanBytes, humanMB, dirStat, fmtDate, procRunning, diskFreeMB };
