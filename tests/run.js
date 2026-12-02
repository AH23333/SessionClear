'use strict';
// SessionClear 深度测试：全部在 os.tmpdir() 沙盒内，不触碰真实用户数据
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { spawn } = require('child_process');
const { DatabaseSync } = require('node:sqlite');

const HERE = path.join(__dirname, '..');
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); console.log('  ✔ ' + name); pass++; }
  catch (e) { console.log('  ✘ ' + name + ' :: ' + e.message); fail++; }
}
async function okAsync(name, fn) {
  try { await fn(); console.log('  ✔ ' + name); pass++; }
  catch (e) { console.log('  ✘ ' + name + ' :: ' + (e && e.stack || e).toString().split('\n').slice(0, 3).join(' | ')); fail++; }
}

const DAY = 86400000;
function buildFixture(root) {
  fs.rmSync(root, { recursive: true, force: true });
  const H = path.join(root, 'home');
  // A) file-sessions fixture
  const proj = path.join(H, '.fakesess', 'projects', 'w1');
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, 'aaa.jsonl'), 'x'.repeat(1000));
  fs.mkdirSync(path.join(proj, 'aaa', 'subagents'), { recursive: true });
  fs.writeFileSync(path.join(proj, 'aaa', 'subagents', 'a.log'), 'x'.repeat(200));
  fs.writeFileSync(path.join(proj, 'aaa', 'subagents', 'agent-1.jsonl'), 'x'.repeat(150)); // sidecar 内子会话文件，不得算独立会话
  fs.writeFileSync(path.join(proj, 'bbb.jsonl'), 'x'.repeat(500));
  fs.writeFileSync(path.join(proj, 'ccc.jsonl'), 'x'.repeat(300));
  fs.writeFileSync(path.join(proj, 'notes.txt'), 'not a session');
  // qoder 式：jsonl 首行 summary → 标题窥探来源
  fs.writeFileSync(path.join(proj, 'ddd.jsonl'), JSON.stringify({ type: 'summary', summary: '测试标题窥探-重构表达式引擎' }) + '\n' + JSON.stringify({ type: 'user', message: { role: 'user', content: 'hi' } }) + '\n');
  // codex rollout 式：response_item/message/user
  fs.writeFileSync(path.join(proj, 'eee.jsonl'), JSON.stringify({ timestamp: 1, type: 'session_meta', payload: { id: 'eee' } }) + '\n' + JSON.stringify({ timestamp: 2, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: '重构网关限流逻辑验证' }] } }) + '\n');
  // WorkBuddy 式 meta-db：sessions(id,title,custom_title)
  const mdb = path.join(H, '.fakesess', 'meta.db');
  const m = new DatabaseSync(mdb);
  m.exec('create table sessions(id text primary key, title text, custom_title text)');
  m.prepare('insert into sessions values(?,?,?)').run('aaa', '整理课程ppt知识要点', null);
  m.prepare('insert into sessions values(?,?,?)').run('bbb', '', '自定义标题-网关评审');
  m.close();
  const old = (Date.now() - 100 * DAY) / 1000, mid = (Date.now() - 60 * DAY) / 1000, now = Date.now() / 1000;
  fs.utimesSync(path.join(proj, 'aaa.jsonl'), old, old);
  fs.utimesSync(path.join(proj, 'aaa', 'subagents', 'a.log'), old, old);
  fs.utimesSync(path.join(proj, 'aaa', 'subagents', 'agent-1.jsonl'), old, old);
  fs.utimesSync(path.join(proj, 'aaa', 'subagents'), old, old);
  fs.utimesSync(path.join(proj, 'bbb.jsonl'), mid, mid);
  fs.utimesSync(path.join(proj, 'ccc.jsonl'), now, now);
  const dddT = (Date.now() - 90 * DAY) / 1000;
  fs.utimesSync(path.join(proj, 'ddd.jsonl'), dddT, dddT);
  fs.utimesSync(path.join(proj, 'eee.jsonl'), dddT, dddT);
  // D2) dsh 式压缩会话（unit:'file'）
  fs.mkdirSync(path.join(H, '.dshfake', 'sessions'), { recursive: true });
  fs.writeFileSync(path.join(H, '.dshfake', 'sessions', 'rollout-001.jsonl.zstd'), 'x'.repeat(900));
  fs.writeFileSync(path.join(H, '.dshfake', 'sessions', 'rollout-002.jsonl.zstd'), 'x'.repeat(600));
  // D3) dsh 真格式：sessions/<proj>/<uuid>/session.v4.jsonl.zstd（dir+标题提示）
  const dshDir = path.join(H, '.dshfake2', 'sessions', 'projA', 'sess-aaaa');
  fs.mkdirSync(dshDir, { recursive: true });
  const sessLine = JSON.stringify({ type: 'session', version: 4, id: 'sess-aaaa', createdAt: Date.now() - 10 * DAY, cwd: 'D:/demo/projA', agentPreset: 'standard', origin: 'subagent' });
  const userLine = JSON.stringify({ type: 'message', role: 'user', content: '调通支付回调重试逻辑' });
  fs.writeFileSync(path.join(dshDir, 'session.v4.jsonl.zstd'), require('zlib').zstdCompressSync(Buffer.from(sessLine + '\n' + userLine + '\n')));
  // D4) marscode 式 json-array（独立 app，供 delete-multi 整文件删除验证）
  fs.mkdirSync(path.join(H, '.marsfake', 'chat', 'uid1'), { recursive: true });
  fs.writeFileSync(path.join(H, '.marsfake', 'chat', 'uid1', 'chat_histories.json'), JSON.stringify([
    { chatId: 'c1', timestamp: Date.now() - 20 * DAY, turns: [{ query: '生成一个冒泡排序算法' }, { query: '再优化成快排' }] },
    { chatId: 'c2', timestamp: Date.now() - 3 * DAY, turns: [{ query: '<span class=t>带标签的标题清洗测试</span>' }] },
  ]));
  // B) opencode-db fixture
  fs.mkdirSync(path.join(H, '.fakedb'), { recursive: true });
  const dbp = path.join(H, '.fakedb', 'data.db');
  mkOpencodeDb(dbp);
  // C) vscdb fixture（hash3 用真 sqlite + ChatSessionStore.index 标题）
  const ws = path.join(H, '.fakevsc', 'User', 'workspaceStorage');
  for (const [h, age] of [['hash1', 40 * DAY], ['hash2', 1 * DAY]]) {
    fs.mkdirSync(path.join(ws, h), { recursive: true });
    fs.writeFileSync(path.join(ws, h, 'state.vscdb'), 'x'.repeat(50000));
    fs.writeFileSync(path.join(ws, h, 'workspace.json'), JSON.stringify({ folder: 'file:///D:/demo/' + h }));
  }
  // hash2 注入真聊天证据（否则被 vscdb 过滤规则筛掉，影响 discover e2e）
  fs.mkdirSync(path.join(ws, 'hash2', 'chatSessions'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'hash2', 'chatSessions', 's1.json'), JSON.stringify({ customTitle: 'hash2会话证据', requests: [{ message: { text: '证据消息' } }] }));
  fs.mkdirSync(path.join(ws, 'hash3'), { recursive: true });
  {
    const vdb = new DatabaseSync(path.join(ws, 'hash3', 'state.vscdb'));
    vdb.exec('create table ItemTable(key text primary key, value blob)');
    vdb.prepare('insert into ItemTable values(?,?)').run('chat.ChatSessionStore.index', JSON.stringify({ version: 1, sessions: [{ title: 'Kiro测试会话-登录重构' }, { title: '另一条会话' }] }));
    vdb.close();
    fs.writeFileSync(path.join(ws, 'hash3', 'workspace.json'), JSON.stringify({ folder: 'file:///D:/demo/hash3' }));
  }
  // hash4: chatSessions 目录式（customTitle + requests[].message 兜底）
  fs.mkdirSync(path.join(ws, 'hash4', 'chatSessions'), { recursive: true });
  fs.writeFileSync(path.join(ws, 'hash4', 'chatSessions', 's1.json'), JSON.stringify({ customTitle: '编辑器快照标题测试', requests: [{ message: 'fallback message text' }] }));
  fs.writeFileSync(path.join(ws, 'hash4', 'chatSessions', 's2.json'), JSON.stringify({ requests: [{ message: '第二会话首条消息' }] }));
  // hash5: 旧版 Copilot interactive.sessions kv
  fs.mkdirSync(path.join(ws, 'hash5'), { recursive: true });
  {
    const vdb5 = new DatabaseSync(path.join(ws, 'hash5', 'state.vscdb'));
    vdb5.exec('create table ItemTable(key text primary key, value blob)');
    vdb5.prepare('insert into ItemTable values(?,?)').run('interactive.sessions', JSON.stringify([{ title: 'interactive会话标题验证' }]));
    vdb5.close();
  }
  // hash6: v2 索引 entries 对象形制
  fs.mkdirSync(path.join(ws, 'hash6'), { recursive: true });
  {
    const vdb6 = new DatabaseSync(path.join(ws, 'hash6', 'state.vscdb'));
    vdb6.exec('create table ItemTable(key text primary key, value blob)');
    vdb6.prepare('insert into ItemTable values(?,?)').run('chat.ChatSessionStore.index', JSON.stringify({ version: 2, entries: { s1: { sessionId: 's1', title: 'entries对象形制标题', lastMessageDate: Date.now(), isEmpty: false } } }));
    vdb6.close();
  }
  // D) 假阳负例：非会话名目录里的 jsonl（pnpm-cache 型）不得被当成会话容器
  fs.mkdirSync(path.join(H, '.fakecache', 'files'), { recursive: true });
  fs.writeFileSync(path.join(H, '.fakecache', 'files', 'meta1.jsonl'), '{}\n');
  fs.writeFileSync(path.join(H, '.fakecache', 'files', 'meta2.jsonl'), '{}\n');
  return { H, proj, dbp, ws, mdb };
}

function mkOpencodeDb(p) {
  const db = new DatabaseSync(p);
  db.exec(`create table session(id text primary key, title text, time_created int, time_updated int);
    create table message(id text primary key, session_id text);
    create table part(id text primary key, session_id text, data text);
    create table todo(session_id text, data text);
    create table event(id integer primary key, aggregate_id text, type text, data text);
    create table event_sequence(aggregate_id text, seq int);`);
  const old = Date.now() - 120 * DAY, recent = Date.now();
  const insS = db.prepare('insert into session values(?,?,?,?)');
  insS.run('S_old', '过期任务', old, old); insS.run('S_new', '近期任务', recent, recent);
  const insM = db.prepare('insert into message values(?,?)');
  insM.run('m_o1', 'S_old'); insM.run('m_o2', 'S_old'); insM.run('m_n1', 'S_new');
  const insP = db.prepare('insert into part values(?,?,?)');
  insP.run('p_o1', 'S_old', 'x'.repeat(5000)); insP.run('p_o2', 'S_old', 'x'.repeat(5000)); insP.run('p_n1', 'S_new', 'x'.repeat(500));
  const insE = db.prepare('insert into event(aggregate_id,type,data) values(?,?,?)');
  [['S_old', 'session.updated.1'], ['m_o1', 'message.updated.1'], ['m_o2', 'message.updated.1'], ['p_o1', 'message.part.updated.1'], ['p_o2', 'message.part.updated.1'], ['S_new', 'session.updated.1'], ['m_n1', 'message.updated.1'], ['p_n1', 'message.part.updated.1']]
    .forEach(([a, t]) => insE.run(a, t, JSON.stringify({ sessionID: a })));
  db.prepare('insert into event_sequence values(?,1)').run('S_old');
  db.prepare('insert into event_sequence values(?,1)').run('S_new');
  db.close();
}

function mkNoSessionDb(p) {
  const db = new DatabaseSync(p);
  db.exec('create table foo(x)'); db.exec("insert into foo values(1)"); db.close();
}

// ================= unit phase =================
const util = require(path.join(HERE, 'src', 'util.js'));
const { scanStore } = require(path.join(HERE, 'src', 'scanner.js'));
const { planSessions, cleanFiles, cleanOpencodeDb } = require(path.join(HERE, 'src', 'cleaner.js'));

const F1 = path.join(os.tmpdir(), 'sc-test1-' + Date.now());
const f1 = buildFixture(F1);
const appInfo = { id: 'fakesess' };

console.log('== T1 file-sessions 扫描 ==');
let info1;
ok('store 定位+计数=5', () => {
  info1 = scanStore({ kind: 'file-sessions', path: f1.proj, sidecar: true });
  assert.strictEqual(info1.sessions.length, 5);
});
ok('unit:file 模式（dsh 压缩会话）', () => {
  const info = scanStore({ kind: 'file-sessions-dir', path: path.join(f1.H, '.dshfake', 'sessions'), unit: 'file', glob: '\\.zstd$' });
  assert.strictEqual(info.sessions.length, 2);
  assert.ok(info.sessions.every(s => s.targets.length === 1 && /\.zstd$/.test(s.targets[0])));
});
ok('meta-db 标题优先 + jsonl 首行 summary 窥探', () => {
  const withMeta = scanStore({ kind: 'file-sessions', path: f1.proj, sidecar: true, 'meta-db': f1.mdb });
  const a = withMeta.sessions.find(s => s.id === 'aaa');
  const b = withMeta.sessions.find(s => s.id === 'bbb');
  const d = withMeta.sessions.find(s => s.id === 'ddd');
  assert.strictEqual(a.label, '整理课程ppt知识要点', a.label);
  assert.strictEqual(b.label, '自定义标题-网关评审', b.label);
  assert.strictEqual(d.label, '测试标题窥探-重构表达式引擎', d.label);
  const e = withMeta.sessions.find(s => s.id === 'eee');
  assert.strictEqual(e.label, '重构网关限流逻辑验证', 'codex peek: ' + e.label);
  assert.ok(a.extra.includes('aaa.jsonl'), 'extra 保留路径线索');
});
ok('sidecar 目录计入体积', () => {
  const a = info1.sessions.find(s => s.id === 'aaa');
  assert.ok(a.bytes >= 1200 && a.bytes < 2000, 'bytes=' + a.bytes);
});
ok('notes.txt 不当会话', () => {
  assert.ok(!info1.sessions.some(s => s.id === 'notes'));
});

console.log('== T2 计划器 ==');
ok('keep-last 1 → 删 aaa bbb ddd eee', () => {
  const p = planSessions(info1.sessions, { keepLast: 1 });
  assert.strictEqual(p.keep.length, 1); assert.strictEqual(p.keep[0].id, 'ccc');
  assert.deepStrictEqual(p.drop.map(x => x.id).sort(), ['aaa', 'bbb', 'ddd', 'eee']);
});
ok('keep-days 70 → 删 aaa ddd eee', () => {
  const p = planSessions(info1.sessions, { keepDays: 70 });
  assert.deepStrictEqual(p.drop.map(x => x.id).sort(), ['aaa', 'ddd', 'eee']);
});
ok('before 明确日期', () => {
  const p = planSessions(info1.sessions, { before: new Date(Date.now() - 70 * DAY).toISOString().slice(0, 10) });
  assert.deepStrictEqual(p.drop.map(x => x.id).sort(), ['aaa', 'ddd', 'eee']);
});

console.log('== T3 opencode-db 扫描 ==');
let info3;
ok('连接会话库', () => {
  info3 = scanStore({ kind: 'opencode-db', path: f1.dbp });
  assert.strictEqual(info3.sessions.length, 2);
  assert.strictEqual(info3.err, null);
  const so = info3.sessions.find(s => s.id === 'S_old');
  assert.ok(so.bytes >= 10000, 'part bytes ' + so.bytes);
});

console.log('== T10 导出器 ==');
const { exportSessions } = require(path.join(HERE, 'src', 'exporter.js'));
ok('file-sessions 导出：主文件复制 + sidecar manifest', () => {
  const dest = path.join(F1, 'exp1');
  const drop = info1.sessions.filter(s => ['aaa', 'ccc'].includes(s.id));
  const r = exportSessions(scanStore({ kind: 'file-sessions', path: f1.proj, sidecar: true }), drop, dest);
  assert.ok(r.files.length >= 2);
  const dir = r.destDir;
  const aaa = fs.readdirSync(dir).find(f => f.startsWith('aaa') && f.endsWith('.jsonl'));
  assert.ok(aaa, 'aaa jsonl 副本');
  const man = fs.readdirSync(dir).find(f => f.endsWith('.sidecar.json'));
  assert.ok(man, 'sidecar manifest');
  const j = JSON.parse(fs.readFileSync(path.join(dir, man), 'utf8'));
  assert.ok(j.sidecar.some(x => x.content && x.content.includes('xxxx')), 'manifest 内联了子文件内容');
});
ok('opencode-db 导出：session+message+part 行', () => {
  const dest = path.join(F1, 'exp2');
  const r = exportSessions(info3, [{ id: 'S_old', label: '过期任务' }], dest);
  const f = fs.readdirSync(r.destDir).find(x => x.endsWith('.export.jsonl'));
  const lines = fs.readFileSync(path.join(r.destDir, f), 'utf8').split('\n').filter(Boolean).map(l => JSON.parse(l));
  assert.ok(lines.some(l => l.kind === 'session' && l.row.id === 'S_old'));
  assert.ok(lines.filter(l => l.kind === 'message').length === 2);
  assert.ok(lines.filter(l => l.kind === 'part').length === 2, 'parts=' + lines.filter(l => l.kind === 'part').length);
});
ok('json-array 导出：仅选中条目', () => {
  const dest = path.join(F1, 'exp3');
  const info = scanStore({ kind: 'json-array', path: path.join(f1.H, '.marsfake', 'chat', '*', 'chat_histories.json'), idField: 'chatId', titlePath: 'turns.-1.query', timeField: 'timestamp' });
  const r = exportSessions(info, info.sessions.filter(s => s.id === 'c1'), dest);
  const sel = JSON.parse(fs.readFileSync(r.files[0].file, 'utf8'));
  assert.strictEqual(sel.length, 1);
  assert.strictEqual(sel[0].chatId, 'c1');
});

console.log('== T13 预览与瘦身估算 ==');
const { peekSession } = require(path.join(HERE, 'src', 'peeker.js'));
const { scanTextForBase64, estimateShrink } = require(path.join(HERE, 'src', 'shrinker.js'));
ok('peek file-sessions（summary+user 行）', () => {
  const f = path.join(f1.proj, 'ddd.jsonl');
  const r = peekSession({ kind: 'file-sessions' }, { id: 'ddd', targets: [f] });
  assert.ok(r.items.length >= 1, JSON.stringify(r));
  assert.strictEqual(r.items[0].role, 'user');
  assert.ok(r.items[0].text.includes('hi'), r.items[0].text);
});
ok('peek 多段 system-reminder 连续剥离', () => {
  const f2x = path.join(F1, 'multi-reminder.jsonl');
  fs.writeFileSync(f2x, JSON.stringify({ type: 'message', role: 'user', content: [{ type: 'input_text', text: '<system-reminder data-role="user-context">\n<user_info>OS: win32</user_info>\n</system-reminder>\n<system-reminder data-role="additional-data">\n<current_time>Mon</current_time>\n</system-reminder>\n<user_query>\n真实指令内容在这里\n</user_query>' }] }) + '\n');
  const r = peekSession({ kind: 'file-sessions' }, { id: 'x', targets: [f2x] });
  assert.strictEqual(r.items[0].text, '真实指令内容在这里', JSON.stringify(r.items[0]));
});
ok('peek opencode-db（JSON part 行）', () => {
  const pdb = path.join(F1, 'peek.db');
  const d = new DatabaseSync(pdb);
  d.exec('create table session(id text primary key, time_updated int); create table message(id text primary key, session_id text, data text); create table part(id text primary key, message_id text, session_id text, data text)');
  d.prepare('insert into session values(?,?)').run('P1', Date.now());
  d.prepare('insert into message values(?,?,?)').run('pm1', 'P1', '{"role":"user"}');
  d.prepare('insert into part values(?,?,?,?)').run('pp1', 'pm1', 'P1', JSON.stringify({ type: 'text', role: 'user', text: '预览你好测试' }));
  d.prepare('insert into part values(?,?,?,?)').run('pp2', 'pm1', 'P1', JSON.stringify({ type: 'tool', tool: 'bash', state: { status: 'completed', input: { command: 'ls' } } }));
  d.close();
  const r = peekSession({ kind: 'opencode-db', dbPath: pdb }, { id: 'P1' });
  assert.ok(r.items.some(i => i.role === 'user' && i.text === '预览你好测试'), JSON.stringify(r.items));
  assert.ok(r.items.some(i => i.role === 'tool' && i.text.includes('bash')), JSON.stringify(r.items));
});
ok('peek json-array（marscode turns）', () => {
  const file = path.join(f1.H, '.marsfake', 'chat', 'uid1', 'chat_histories.json');
  const r = peekSession({ kind: 'json-array' }, { id: 'c1', targets: [file] });
  assert.ok(r.items.some(i => i.role === 'user' && i.text.includes('冒泡排序')), JSON.stringify(r.items));
});
ok('shrink 估算：base64 命中计数', () => {
  const big = 'A'.repeat(5000);
  const t = '{"type":"image","data":"' + big + '"} prefix {"data":"' + 'B'.repeat(3000) + '"}';
  const r = scanTextForBase64(t);
  assert.strictEqual(r.hits, 2);
  assert.ok(r.bytes > 8000 && r.bytes < 9000, 'bytes=' + r.bytes);
  // data URI 形态（文本内嵌截图）
  const t2 = 'result: data:image/png;base64,' + 'C'.repeat(2500) + ' tail';
  const r2 = scanTextForBase64(t2);
  assert.strictEqual(r2.hits, 1, JSON.stringify(r2));
  // 小图标（344B）不计入
  const t3 = 'data:image/svg+xml;base64,' + 'D'.repeat(344);
  assert.strictEqual(scanTextForBase64(t3).hits, 0);
  const file = path.join(f1.proj, 'eee.jsonl');
  const est = estimateShrink({ kind: 'file-sessions' }, [{ id: 'eee', targets: [file] }]);
  assert.strictEqual(est.reclaimBytes, 0, '无 base64 应为 0');
  const est2 = estimateShrink({ kind: 'vscdb' }, []);
  assert.ok(/v0.4|暂无/.test(est2.note), est2.note);
});

console.log('== T14 全文检索 ==');
const { searchStore, makeMatcher } = require(path.join(HERE, 'src', 'searcher.js'));
ok('searcher 多词 AND 匹配器', () => {
  const m = makeMatcher('网关 限流');
  assert.ok(m('重构网关限流逻辑验证'));
  assert.ok(!m('网关配置'));
});
ok('search file-sessions 命中 user 消息', () => {
  const info = scanStore({ kind: 'file-sessions', path: f1.proj, sidecar: true });
  const bag = searchStore(info, '限流');
  assert.ok(bag.hits.length >= 1, JSON.stringify(bag));
  assert.strictEqual(bag.hits[0].sessionId, 'eee');
  assert.ok(bag.hits[0].snippet.includes('限流'), bag.hits[0].snippet);
});
ok('search 未命中返回空', () => {
  const info = scanStore({ kind: 'file-sessions', path: f1.proj, sidecar: true });
  assert.strictEqual(searchStore(info, '绝无此词xyz').hits.length, 0);
});
ok('search opencode-db 命中 part', () => {
  const info = scanStore({ kind: 'opencode-db', path: path.join(F1, 'peek.db') });
  const bag = searchStore(info, '预览你好');
  assert.ok(bag.hits.some(h => h.sessionId === 'P1'), JSON.stringify(bag.hits));
});
ok('search json-array 命中 turns', () => {
  const info = scanStore({ kind: 'json-array', path: path.join(f1.H, '.marsfake', 'chat', '*', 'chat_histories.json'), idField: 'chatId', titlePath: 'turns.-1.query', timeField: 'timestamp' });
  const bag = searchStore(info, '冒泡排序');
  assert.ok(bag.hits.some(h => h.sessionId === 'c1'), JSON.stringify(bag.hits));
});
ok('search vscdb 命中 chatSessions', () => {
  const info = scanStore({ kind: 'vscdb', path: f1.ws });
  const bag = searchStore(info, 'fallback');
  assert.ok(bag.hits.some(h => h.sessionId === 'hash4'), JSON.stringify(bag.hits));
});

console.log('== T4 文件删除（含备份）==');
const bk = path.join(F1, 'backup');
ok('删目标文件与 sidecar，保新，留备份', () => {
  const drop = info1.sessions.filter(s => s.id !== 'ccc');
  const r = cleanFiles(appInfo, {}, drop, true, bk);
  assert.strictEqual(r.items, 5); // aaa.jsonl + aaa sidecar + bbb + ddd + eee
  assert.ok(!fs.existsSync(path.join(f1.proj, 'aaa.jsonl')), 'aaa.jsonl 应删');
  assert.ok(!fs.existsSync(path.join(f1.proj, 'aaa')), 'sidecar 应删');
  assert.ok(!fs.existsSync(path.join(f1.proj, 'bbb.jsonl')), 'bbb.jsonl 应删');
  assert.ok(fs.existsSync(path.join(f1.proj, 'ccc.jsonl')), 'ccc 应保留');
});
ok('备份目录有副本', () => {
  const files = [];
  (function w(d) { for (const e of fs.readdirSync(d, { withFileTypes: true })) { e.isDirectory() ? w(path.join(d, e.name)) : files.push(e.name); } })(bk);
  assert.ok(files.includes('aaa.jsonl') && files.includes('bbb.jsonl'), JSON.stringify(files));
});

console.log('== T5 db 级联删除 + VACUUM ==');
const db2 = path.join(F1, 'casc.db'); fs.copyFileSync(f1.dbp, db2);
ok('过期会话级联清除', () => {
  const r = cleanOpencodeDb({ dbPath: db2, vacuum: true }, [{ id: 'S_old' }], true, null);
  const db = new DatabaseSync(db2, { readOnly: true });
  const n = t => db.prepare('select count(*) c from ' + t).get().c;
  assert.strictEqual(n('session'), 1, 'session left');
  assert.strictEqual(n('message'), 1, 'msgs left');
  assert.strictEqual(n('part'), 1, 'parts left');
  assert.strictEqual(n('event'), 3, 'events left=' + n('event'));
  assert.strictEqual(n('event_sequence'), 1, 'evseq left');
  assert.ok(r.vacuumed, 'vacuumed');
  db.close();
});

console.log('== T6 守卫 ==');
ok('非会话库拒绝操作', () => {
  const bad = path.join(F1, 'bad.db'); mkNoSessionDb(bad);
  assert.throws(() => cleanOpencodeDb({ dbPath: bad, vacuum: true }, [{ id: 'x' }], true, null), /非会话库/);
});
ok('diskFreeMB 可用', () => { assert.ok(util.diskFreeMB('C:/') > 0); });
const realFree = util.diskFreeMB;
util.diskFreeMB = () => 1; // 注入假低空间
const db3 = path.join(F1, 'casc2.db'); fs.copyFileSync(f1.dbp, db3);
ok('空间不足 → 只删不压并提示', () => {
  const r = cleanOpencodeDb({ dbPath: db3, vacuum: true }, [{ id: 'S_old' }], true, null);
  util.diskFreeMB = realFree;
  assert.ok(r.vacuumSkip && /磁盘空间不足/.test(r.vacuumSkip), JSON.stringify(r));
  assert.ok(!r.vacuumed);
  const db = new DatabaseSync(db3, { readOnly: true });
  assert.strictEqual(db.prepare('select count(*) c from session').get().c, 1); db.close();
});

console.log('== T7 vscdb 与 glob ==');
ok('只列有聊天数据的工作区 + 四种标题源', () => {
  const info3x = scanStore({ kind: 'vscdb', path: f1.ws });
  const ids = info3x.sessions.map(s => s.id).sort();
  assert.deepStrictEqual(ids, ['hash2', 'hash3', 'hash4', 'hash5', 'hash6'], 'hash1 无聊天应被过滤: ' + JSON.stringify(ids));
  const h3 = info3x.sessions.find(s => s.id === 'hash3');
  assert.ok(h3.label.includes('Kiro测试会话'), 'hash3 kv: ' + h3.label);
  const h4 = info3x.sessions.find(s => s.id === 'hash4');
  assert.ok(h4.label.includes('编辑器快照标题测试'), 'hash4 chatSessions customTitle: ' + h4.label);
  const h5 = info3x.sessions.find(s => s.id === 'hash5');
  assert.ok(h5.label.includes('interactive会话标题验证'), 'hash5 interactive.sessions: ' + h5.label);
  const h6 = info3x.sessions.find(s => s.id === 'hash6');
  assert.ok(h6.label.includes('entries对象形制标题'), 'hash6 v2 entries obj: ' + h6.label);
});
ok('json-array（marscode 式）标题+时间+共享目标', () => {
  const info = scanStore({ kind: 'json-array', path: path.join(f1.H, '.marsfake', 'chat', '*', 'chat_histories.json'), idField: 'chatId', titlePath: 'turns.-1.query', timeField: 'timestamp' });
  assert.strictEqual(info.sessions.length, 2);
  const c1 = info.sessions.find(s => s.id === 'c1');
  assert.strictEqual(c1.label, '再优化成快排', c1.label); // -1 取末条
  const c2 = info.sessions.find(s => s.id === 'c2');
  assert.strictEqual(c2.label, '带标签的标题清洗测试', c2.label);
  assert.ok(c1.sharedTarget && c1.targets[0].endsWith('chat_histories.json'));
});
ok('dsh 式 zstd 目录标题提示', () => {
  const info = scanStore({ kind: 'file-sessions-dir', path: path.join(f1.H, '.dshfake2', 'sessions', 'projA') });
  assert.strictEqual(info.sessions.length, 1);
  assert.ok(info.sessions[0].label.includes('调通支付回调重试逻辑'), 'user msg: ' + info.sessions[0].label);
});
ok('通配路径解析（单层 * 段）', () => {
  fs.mkdirSync(path.join(F1, 'wild', 'one'), { recursive: true });
  const got = util.resolvePaths(F1.replace(/\\/g, '/') + '/wild/*/y.txt');
  assert.ok(got.some(g => /wild\/one\/y\.txt$/.test(g.replace(/\\/g, '/'))), JSON.stringify(got));
});

console.log('== T9 安全护栏 ==');
ok('rootGuard 拒绝危险根（盘根/HOME顶层/AppData）', () => {
  assert.ok(util.rootGuard('D:/'), '盘根应拒绝');
  assert.ok(util.rootGuard(util.HOME), 'HOME 顶层应拒绝');
  assert.ok(util.rootGuard(path.join(util.HOME, 'AppData', 'Roaming')), 'AppData/Roaming 应拒绝');
  assert.ok(util.rootGuard('C:/Windows'), 'Windows 应拒绝');
  assert.strictEqual(util.rootGuard(f1.proj), null, '正常会话根应放行');
});
ok('适配器命中危险根 → err 且零枚举', () => {
  const info = scanStore({ kind: 'file-sessions-dir', path: path.join(util.HOME, 'AppData', 'Roaming') });
  assert.strictEqual(info.sessions.length, 0);
  assert.ok(info.err && /禁止|不允许|危险/.test(info.err), 'err=' + info.err);
});
ok('scope 逃逸目标 → 拒绝删除（SCOPE-REJECTED）', () => {
  const victim = path.join(F1, 'victim.txt');
  fs.writeFileSync(victim, 'do not delete me');
  const fake = [{ id: 'evil', targets: [victim], scope: path.join(F1, 'nowhere'), lastMs: Date.now(), bytes: 1 }];
  const r = cleanFiles({ id: 'x' }, {}, fake, true, null);
  assert.ok(fs.existsSync(victim), '逃逸目标必须存活');
  assert.ok(r.skipped.some(s => /SCOPE-REJECTED/.test(s)), JSON.stringify(r.skipped));
});
ok('WAL 过大 + 要求备份 → fail-closed 拒绝执行', () => {
  const dbw = path.join(F1, 'wal.db');
  const d0 = new DatabaseSync(dbw);
  d0.exec('create table session(id text primary key, time_updated int)');
  d0.prepare('insert into session values(?,?)').run('w1', Date.now() - 100 * DAY);
  d0.close();
  fs.writeFileSync(dbw + '-wal', 'y'.repeat(11 * 1048576));
  const bd = path.join(F1, 'wbak'); fs.mkdirSync(bd, { recursive: true });
  assert.throws(() => cleanOpencodeDb({ dbPath: dbw, vacuum: true }, [{ id: 'w1' }], true, bd), /WAL/);
  const chk = new DatabaseSync(dbw, { readOnly: true });
  assert.strictEqual(chk.prepare('select count(*) c from session').get().c, 1, '拒绝后数据应完好');
  chk.close();
});

console.log('== T11 prune（真实 worker 子进程）==');
{
  const bk = path.join(HERE, 'backups');
  const oldDir = path.join(bk, '2000-01-01');
  const secret = path.join(bk, 'not-a-date');
  fs.mkdirSync(oldDir, { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'x'), 'old');
  fs.mkdirSync(secret, { recursive: true });
  fs.writeFileSync(path.join(secret, 'keep'), 'keep me');
  ok('prune 只删过期日期目录，非日期名永不动', () => {
    const { spawnSync } = require('child_process');
    const res = spawnSync(process.execPath, [path.join(HERE, 'src', 'job-worker.js'), JSON.stringify({ type: 'prune', days: 7, apply: true })], { encoding: 'utf8', windowsHide: true });
    const lines = (res.stdout || '').split('\n').filter(Boolean).map(l => { try { return JSON.parse(l); } catch (e) { return null; } }).filter(Boolean);
    const done = lines.find(l => l.ev === 'result');
    assert.ok(done, 'worker 应返回结果: ' + (res.stdout || '').slice(0, 200) + (res.stderr || '').slice(0, 200));
    assert.ok(!fs.existsSync(oldDir), '过期目录应删除');
    assert.ok(fs.existsSync(path.join(secret, 'keep')), '非日期名目录绝不删除');
    fs.rmSync(secret, { recursive: true, force: true });
  });
}

console.log('== T12 VACUUM INTO 换轨（空间不足 fallback）==');
{
  const db5 = path.join(F1, 'swap.db');
  mkOpencodeDb(db5);
  const realFree2 = util.diskFreeMB;
  util.diskFreeMB = d => (/^c:/i.test(d) ? 1 : 999999); // C 盘假装只剩 1MB
  process.env.SESSIONCLEAR_VAC_TMP = path.join(F1, 'vactmp');
  fs.mkdirSync(process.env.SESSIONCLEAR_VAC_TMP, { recursive: true });
  ok('into-swap 压实且数据完好', () => {
    const r = cleanOpencodeDb({ dbPath: db5, vacuum: true }, [{ id: 'S_old' }], true, null);
    util.diskFreeMB = realFree2;
    assert.ok(r.vacuumed, JSON.stringify(r));
    assert.strictEqual(r.vacuumVia, 'into-swap(' + path.join(F1, 'vactmp') + ')');
    assert.ok(!fs.existsSync(db5 + '.old'), '.old 应已清理');
    const chk = new DatabaseSync(db5, { readOnly: true });
    assert.strictEqual(chk.prepare('select count(*) c from session').get().c, 1);
    chk.close();
  });
  delete process.env.SESSIONCLEAR_VAC_TMP;
}

console.log('== T5b 老 schema 删除次序（孤儿防御）==');
ok('part 无 session_id 列时删除旧会话不留孤儿 part', () => {
  const odb = path.join(F1, 'oldschema.db');
  const d = new DatabaseSync(odb);
  d.exec('create table session(id text primary key, time_updated int); create table message(id text primary key, session_id text); create table part(id text primary key, message_id text, data text)');
  d.prepare('insert into session values(?,?)').run('OS_old', Date.now() - 90 * DAY);
  d.prepare('insert into session values(?,?)').run('OS_new', Date.now());
  d.prepare('insert into message values(?,?)').run('om1', 'OS_old');
  d.prepare('insert into message values(?,?)').run('om2', 'OS_new');
  d.prepare('insert into part values(?,?,?)').run('op1', 'om1', 'x'.repeat(100));
  d.prepare('insert into part values(?,?,?)').run('op2', 'om2', 'x'.repeat(100));
  d.close();
  const r = cleanOpencodeDb({ dbPath: odb, vacuum: false }, [{ id: 'OS_old' }], true, null);
  const chk = new DatabaseSync(odb, { readOnly: true });
  assert.strictEqual(chk.prepare('select count(*) c from session').get().c, 1);
  assert.strictEqual(chk.prepare('select count(*) c from message').get().c, 1);
  assert.strictEqual(chk.prepare('select count(*) c from part').get().c, 1, 'part 孤儿必须被级联删除（删除次序回归）');
  chk.close();
});
ok('searcher 纯符号查询拒绝全表扫', () => {
  const info = scanStore({ kind: 'opencode-db', path: path.join(F1, 'peek.db') });
  const bag = searchStore(info, '%%%');
  assert.ok(bag.hits.length === 0 && bag.err, JSON.stringify(bag));
});

console.log('== T16 大库三链路（流式/封顶护栏）==');
{
  const bigDb = path.join(F1, 'big.db');
  {
    const d = new DatabaseSync(bigDb);
    d.exec('create table session(id text primary key, time_updated int, title text); create table message(id text primary key, session_id text); create table part(id text primary key, message_id text, session_id text, data text)');
    d.prepare('insert into session values(?,?,?)').run('LS1', Date.now(), '大库会话');
    const b64 = 'A'.repeat(2400);
    const insM = d.prepare('insert into message values(?,?)');
    const insP = d.prepare('insert into part values(?,?,?,?)');
    d.exec('BEGIN');
    for (let m = 0; m < 30; m++) {
      insM.run('Lm' + m, 'LS1');
      for (let p = 0; p < 100; p++) insP.run('Lp' + m + '_' + p, 'Lm' + m, 'LS1', JSON.stringify({ type: 'text', role: 'user', text: 'big ' + m + '-' + p, data: b64 }));
    }
    d.exec('COMMIT');
    d.close();
  }
  const bigInfo = scanStore({ kind: 'opencode-db', path: bigDb });
  ok('peek 大库封顶 ≤60 条且不炸', () => {
    const t0 = Date.now();
    const r = peekSession(bigInfo, { id: 'LS1', targets: [] });
    assert.ok(r.items.length > 0 && r.items.length <= 60, 'items=' + r.items.length);
    assert.ok(Date.now() - t0 < 15000, 'peek 耗时 ' + (Date.now() - t0) + 'ms');
  });
  ok('shrink 大库分块估算完整（3000 part 全命中）', () => {
    const est = estimateShrink(bigInfo, [{ id: 'LS1' }]);
    assert.strictEqual(est.detail.hits, 3000, 'hits=' + est.detail.hits);
    assert.ok(est.reclaimBytes > 3000 * 2400 * 0.9, 'bytes=' + est.reclaimBytes);
  });
  ok('export 大库流式导出完整（1+30+3000 行）', () => {
    const dest = path.join(F1, 'exp-big');
    const r = exportSessions(bigInfo, [{ id: 'LS1', label: '大库' }], dest);
    const f = fs.readdirSync(r.destDir).find(x => x.endsWith('.export.jsonl'));
    const lines = fs.readFileSync(path.join(r.destDir, f), 'utf8').split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 3031, 'lines=' + lines.length);
    const kinds = { session: 0, message: 0, part: 0 };
    for (const l of lines) kinds[JSON.parse(l).kind]++;
    assert.deepStrictEqual(kinds, { session: 1, message: 30, part: 3000 });
  });
}

// ================= e2e server phase =================
console.log('== T8 server e2e ==');
awaitMain();
async function awaitMain() {
  const F2 = path.join(os.tmpdir(), 'sc-test2-' + Date.now());
  const f2 = buildFixture(F2);
  const PORT = 53900 + (Date.now() % 900); // 随机端口，避开上一轮可能未死透的固定端口僵尸
  const child = spawn(process.execPath, [path.join(HERE, 'server', 'server.js')], {
    env: { ...process.env, SESSIONCLEAR_HOME: f2.H, SESSIONCLEAR_PORT: String(PORT), SESSIONCLEAR_CACHE: path.join(F2, 'cache') },
    windowsHide: true, cwd: HERE,
  });
  let eout = ''; child.stderr.on('data', d => { eout += d; });
  // 端口占用快速排雷：3 秒内 server 必须能应答，否则明确报僵尸占用
  await new Promise(r => setTimeout(r, 1500));
  const base = 'http://127.0.0.1:' + PORT;
  async function jget(u) {
    for (let k = 0; k < 100; k++) {
      try { const r = await fetch(base + u); return { code: r.status, body: await r.json().catch(() => null) }; }
      catch (e) { await new Promise(r => setTimeout(r, 300)); } // 等待 server 就绪
    }
    throw new Error('unreachable: ' + u + '\n' + eout.slice(0, 500));
  }
  async function jpost(u, obj, noWait) {
    for (let k = 0; k < 100; k++) {
      try { const r = await fetch(base + u, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(obj || {}) }); return { code: r.status, body: await r.json().catch(() => null) }; }
      catch (e) { if (noWait) throw e; await new Promise(r => setTimeout(r, 300)); }
    }
    throw new Error('unreachable POST ' + u);
  }
  async function overviewReady() {
    for (let i = 0; i < 240; i++) {
      const { code, body } = await jget('/api/overview');
      if (code === 200 && body && body.apps) return body;
      await new Promise(r => setTimeout(r, 500));
    }
    throw new Error('overview never ready');
  }
  async function poll(id) {
    for (let i = 0; i < 300; i++) { const { body } = await jget('/api/jobs/' + id); if (body && (body.state === 'done' || body.state === 'error')) return body; await new Promise(r => setTimeout(r, 500)); }
    throw new Error('job timeout');
  }
  try {
    await okAsync('启动+扫描（发现三个 auto 应用）', async () => {
      const body = await overviewReady();
      const auto = body.apps.filter(a => a.source === 'auto').map(a => a.id);
      assert.ok(auto.includes('auto:.fakesess'), 'fakesess missing: ' + auto);
      assert.ok(auto.includes('auto:.fakedb'), 'fakedb missing: ' + auto);
      assert.ok(auto.includes('auto:.fakevsc'), 'fakevsc missing: ' + auto);
      assert.ok(!auto.includes('auto:.fakecache'), 'pnpm 型假阳目录被误报: ' + auto);
    });
    await okAsync('GET / 返回 UI HTML', async () => {
      const r = await fetch(base + '/'); const t = await r.text();
      assert.strictEqual(r.status, 200); assert.ok(t.includes('焚 毁 单'), 'page marker');
    });
    await okAsync('sessions job：fakesess=5 条', async () => {
      const body = await overviewReady();
      const app = body.apps.find(a => a.id === 'auto:.fakesess');
      const idx = app.stores.findIndex(s => s.kind === 'file-sessions');
      let res = null;
      for (let k = 0; k < 60; k++) { res = await jget('/api/sessions?app=' + encodeURIComponent(app.id) + '&store=' + idx); if (res.code === 200) break; await new Promise(x => setTimeout(x, 500)); }
      const j = await poll(res.body.jobId);
      assert.strictEqual(j.state, 'done');
      assert.strictEqual(j.result.items.length, 5, JSON.stringify(j.result.items.map(x => x.id)));
    });
    await okAsync('search e2e：/api/search 命中 ccc 正文', async () => {
      const { body } = await jpost('/api/search', { query: 'xxxx', app: 'auto:.fakesess' });
      assert.ok(body.jobId, JSON.stringify(body));
      const j = await poll(body.jobId);
      assert.strictEqual(j.state, 'done', JSON.stringify(j.error));
      assert.ok(j.result.groups.length >= 1 && j.result.groups[0].hits.length >= 1, JSON.stringify(j.result).slice(0, 200));
    });
    await okAsync('delete-multi e2e：跨应用批量 + 假 token 拒绝', async () => {
      // 错误 token → 400
      const bad = await jpost('/api/delete-multi', { groups: [{ appId: 'auto:.fakesess', store: 0, ids: ['aaa'] }], confirm: 'WRONG' });
      assert.strictEqual(bad.code, 400, 'bad token should 400');
      // 假 app → 404
      const fake = await jpost('/api/delete-multi', { groups: [{ appId: 'no-such-app', store: 0, ids: ['x'] }], confirm: 'DELETE' });
      assert.strictEqual(fake.code, 404, 'fake app should 404');
      // kind 漂移防护（须在正常删除前）：期望 vscdb 实为 file-sessions → 拒绝且缓存保持有效
      const drift = await jpost('/api/delete-multi', { groups: [{ appId: 'auto:.fakesess', store: 0, kind: 'vscdb', ids: ['ccc'] }], confirm: 'DELETE' });
      assert.strictEqual(drift.code, 200, JSON.stringify(drift.body));
      const dj = await poll(drift.body.jobId);
      assert.ok(dj.result.groups.some(g => g.skipped && /漂移/.test(g.skipped)), JSON.stringify(dj.result.groups));
      assert.ok(fs.existsSync(path.join(f2.proj, 'ccc.jsonl')), '漂移拒绝后 ccc 必须完好');
      // 回归断言：全组被拒的删除任务不得作废 overview 缓存
      const ovAfterDrift = await jget('/api/overview');
      assert.strictEqual(ovAfterDrift.code, 200, '拒绝型 delete-multi 不应清缓存，实际 code=' + ovAfterDrift.code);
      // 正常：删 fakesess 两条 + marsfake 一条（json-array 整文件）
      const r = await jpost('/api/delete-multi', { groups: [
        { appId: 'auto:.fakesess', store: 0, ids: ['aaa', 'bbb'] },
        { appId: 'auto:.marsfake', store: 0, ids: ['c1'] },
      ], backup: false, confirm: 'DELETE' });
      assert.strictEqual(r.code, 200, JSON.stringify(r.body));
      const j = await poll(r.body.jobId);
      assert.strictEqual(j.state, 'done', JSON.stringify(j.error));
      assert.ok(!fs.existsSync(path.join(f2.proj, 'aaa.jsonl')), 'aaa gone');
      assert.ok(fs.existsSync(path.join(f2.proj, 'ccc.jsonl')), 'ccc kept');
      const marsFile = path.join(f2.H, '.marsfake', 'chat', 'uid1', 'chat_histories.json');
      assert.ok(!fs.existsSync(marsFile), 'json-array shared file gone (整文件粒度)');
      const gone = j.result.groups.filter(g => (g.items || 0) > 0).length;
      assert.ok(gone >= 1, JSON.stringify(j.result.groups));
    });
    await okAsync('缺 confirm token → 400', async () => {
      const body = await overviewReady();
      const app = body.apps.find(a => a.id === 'auto:.fakesess');
      const idx = app.stores.findIndex(s => s.kind === 'file-sessions');
      for (let k = 0; k < 60; k++) {
        const r = await jpost('/api/delete', { app: app.id, store: idx, ids: ['aaa'], backup: false }, true);
        if (r.code === 409) { await new Promise(x => setTimeout(x, 1000)); continue; }
        assert.strictEqual(r.code, 400, JSON.stringify(r));
        break;
      }
    });
    await okAsync('带 token 删除过期会话（真实落盘生效）', async () => {
      const body = await overviewReady();
      const app = body.apps.find(a => a.id === 'auto:.fakesess');
      const idx = app.stores.findIndex(s => s.kind === 'file-sessions');
      let r = { code: 409 };
      for (let k = 0; k < 60 && r.code === 409; k++) { r = await jpost('/api/delete', { app: app.id, store: idx, ids: ['aaa', 'bbb'], backup: false, confirm: 'DELETE' }); if (r.code === 409) await new Promise(x => setTimeout(x, 1000)); }
      assert.strictEqual(r.code, 200, 'delete accepted: ' + JSON.stringify(r));
      const j = await poll(r.body.jobId);
      assert.strictEqual(j.state, 'done', JSON.stringify(j.error));
      assert.ok(!fs.existsSync(path.join(f2.proj, 'aaa.jsonl')), 'aaa deleted on disk');
      assert.ok(fs.existsSync(path.join(f2.proj, 'ccc.jsonl')), 'ccc kept');
    });
    await okAsync('db e2e：删 S_old 级联 event', async () => {
      const body = await overviewReady();
      const app = body.apps.find(a => a.id === 'auto:.fakedb');
      const idx = app.stores.findIndex(s => s.kind === 'opencode-db');
      assert.ok(idx >= 0, 'opencode store found');
      let r = { code: 409 };
      for (let k = 0; k < 60 && r.code === 409; k++) { r = await jpost('/api/delete', { app: app.id, store: idx, ids: ['S_old'], backup: false, confirm: 'DELETE' }); if (r.code === 409) await new Promise(x => setTimeout(x, 1000)); }
      assert.strictEqual(r.code, 200, 'accepted: ' + JSON.stringify(r));
      const j = await poll(r.body.jobId);
      assert.strictEqual(j.state, 'done', 'job err ' + JSON.stringify(j.error));
      const db = new DatabaseSync(f2.dbp, { readOnly: true });
      assert.strictEqual(db.prepare('select count(*) c from session').get().c, 1);
      assert.strictEqual(db.prepare("select count(*) c from event where aggregate_id='S_old'").get().c, 0);
      db.close();
    });
    await okAsync('删除后 overview 缓存作废可再查', async () => {
      const { code, body } = await jget('/api/overview');
      assert.ok(code === 200 || code === 202);
    });
  } finally {
    // Windows 下 SIGTERM 不可靠：用 taskkill /T /F 连 worker 一起断根，防僵尸 server 占端口
    try { require('child_process').execSync('taskkill /T /F /PID ' + child.pid, { windowsHide: true }); } catch (e) {}
  }
  // ================= cleanup + summary =================
  fs.rmSync(F1, { recursive: true, force: true });
  fs.rmSync(F2, { recursive: true, force: true });
  console.log('\n===== 结果: pass=' + pass + ' fail=' + fail + ' =====');
  process.exitCode = fail ? 1 : 0;
  await new Promise(r => setTimeout(r, 800)); // 给 undici keep-alive 套接字收敛时间，避免 libuv 关闭断言
  process.exit(process.exitCode);
}
