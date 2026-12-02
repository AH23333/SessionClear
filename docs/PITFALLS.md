# SessionClear 踩坑实录（随开发滚动更新）

> 规则：每个坑 =「症状 → 根因 → 处置」三段；新坑追加编号，旧坑不删（防回归参考）。本文件是防中断交接的**活文档**。

## A. 运行环境类

- **A1 `node -e` 内嵌脚本转义地狱**：PowerShell 里 node -e 含 `$`/引号/正则会被外壳吃掉，一次失败即改落盘 .js 脚本，绝不二次调引号重试。本项目所有探测逻辑均已脚本化。（标题侦察轮又双踩，当场改落盘 `_titles_probe.js`）
- **A2 PowerShell `>` 重定向输出 UTF-16LE**：`node script.js > out.txt` 的产物用 utf8 读是「Cannot read binary」。**处置**：统一 `| Out-File -Encoding utf8` 或脚本内 `fs.writeFileSync(...,'utf8')`。
- **A3 `Format-Table` 偶发吞输出**（重定向/长管道场景）：表格数据行整个消失。**处置**：程序化消费的场景一律 `Write-Output` 拼行或脚本产 JSON，不依赖渲染。
- **A4 Loomy 工具沙盒的 USERPROFILE 被重定向**（`C:\Users\Public\Loomy\...`）：工具内如果用 `os.homedir()`，从沙盒启动会把注册表/发现器全指错家。**处置**：`src/util.js` 增加 `SESSIONCLEAR_HOME` 环境变量 + `--home` 参数双重覆盖；**README 必须写**。用户自己终端跑不受影响。
- **A5 `node:sqlite` 是实验特性**：v24 可直用（仅 stderr 警告，需过滤 ExperimentalWarning 防混入 JSON 行协议）；警告不影响数据一致性（与 opencode/devco/loomy 同引擎互操作实测 OK）。
- **A6 读活动中的 SQLite**：DevEco/Loomy 的库正被写入时 `readOnly` 打开没问题，**写模式会被 busy**——`PRAGMA busy_timeout=15000` + 进程预判闸，仍失败即报告不重试硬抢。
- **A7 VACUUM 需要约 1 倍库大小的磁盘空闲**：deveco.db 26GB，C 盘只剩 14GB——直接跑会写爆盘。**处置**：`diskFreeMB() ≥ size*1.08+300MB` 闸，不满足「只删不压」并在 UI 明确提示原因（已生效，压实暂缓）。
- **A8 事件溯源库的体积陷阱**：`session/message/part` 全删干净文件也不缩，因为 `event` 表才是大头（devco：会话载荷仅 1 GB，库 26 GB，event 240 万行）。**删旧会话必须级联 event**（`aggregate_id` 直挂 session id，实测确认；opencode 系 event 还可能挂 message/part id，三路 IN 子查询都走）。
- **A9 tasklist 缓存**：进程态探测走 `tasklist /FO CSV` 缓存，**必须带 TTL**（旧版永久缓存导致运行态误判，现 4s）。
- **A10 级联删除顺序即正确性**：event 的三路删除里两路依赖 `message/part` 行**还在场**（子查询取 id）——先删正文再删 event 会留孤儿事件行。事务内顺序：event → event_sequence → part/message → session。

## B. 存储语义类（盘上逆向所得）

- **B16 WorkBuddy user 消息形制**（v0.4 预览轮实测）：content 数组元素 type 是 **`input_text`**（非 `text`）；真实用户输入常被**多段连续** `<system-reminder data-role="...">` 包裹，剥完第一段后面还有 `<user_query>` 包装层——三件套要连环处理（见 C15）。
- **B17 base64 载荷两形态**：① JSON 字段 `"data":"<2000+>"`；② 文本内嵌 `data:image/png;base64,<2000+>`（截图类）。实测 WorkBuddy 400MB 会话里几乎只有 344B 的 svg 小图标（不计入），**大载荷主要出现在带截图回传的 agent（Loomy/DevEco 的 image part）**——shrinker 两条正则都要有。

- **B1 jsonl 会话 ≠ 单文件**：Qoder/WorkBuddy 有 `<uuid>.jsonl` + 同名 `<uuid>/` sidecar 目录（subagents 等）。只删文件会留尸；**targets 成对删**。
- **B2 WorkBuddy 是双轨制**：`projects/*.jsonl`（正文）+ `workbuddy.db sessions` 表（元数据，**id 与 jsonl 文件名一致**，实测 c1b58b87 对上）。只删文件 UI 会出幽灵条目 → 删除须级联（`metaRows`）。
- **B3 WorkBuddy `sessions/` 空壳**：顶层 `sessions/` 目录 0 文件，真会话在 `projects/` 和 `workspace/sessions/`（后者 24.5k 子文件，非会话语义，暂不入删除面）。
- **B4 Trae 系无本地会话正身**：聊天在云端 + `workspaceStorage/*/state.vscdb` 工作区级缓存；`ModularData/ai-agent` 有自己的 database.db。**vscdb kind 只支持按工作区目录整删**，产品文档明示。
- **B5 Trae 的 dot 目录群**：`.trae`/`.trae-cn`/`.trae-aicc` + Roaming 双目录（`Trae CN` 与 `TRAE SOLO CN`），漏一个显示不完整；实测注册表路径已覆盖。
- **B6 Loomy 会话库不在 AppData**：Roaming\Loomy 只是窗口缓存，**正身在 `C:/Users/Public/Loomy/*/share/opencode/opencode.db`**（多实例 `*` 通配）。且清理工具自身跑在 Loomy 里——**删自己的库=自杀**，`selfProtect` 硬闸。
- **B7 ZCode 主数据在 dot 目录不在 AppData**：`.zcode/cli/db/db.sqlite`；AppData\Roaming\ZCode\session 是 Electron 缓存。
- **B8 豆包是 Chromium 壳**：`AppData\Local\Doubao\User Data\Default` 结构完全 Chromium，会话真身在云端；本地只有 `Sessions/`（0.5MB）和沙盒缓存。**产品定位：展示但不提供会话删除按钮**，只清缓存目录。
- **B9 发现器签名判定的两处权衡**（2026-12-01 真机验证）：
  - 目录级 prefix skip 太粗：`.local` 因注册了 deveco.db 被整目录跳过 → 同根下**另一个真应用** opencode 被误杀。改**存储级路径过滤**（去重必须用 `{HOME}` 展开后的绝对路径，模板原文比较永远不相等）。
  - jsonl 签名不能见 jsonl 就当会话：`.pnpm-cache` 460 个元数据 jsonl 被误报成会话库。改为**目录名必须像会话容器**（projects/sessions/chats/history…）；`.jiuwenswarm/.agent_history` 存的是 `.json` 快照（非 jsonl 会话语义）被排除属正确权衡。
- **B10 会话标题来源各家不同**（2026-12-01 标题功能轮实测）：
  - WorkBuddy：标题在 `workbuddy.db sessions(title/custom_title)`，**不在 jsonl 文件名里**——custom_title 优先；
  - Qoder/Claude 系：jsonl **首行** `{"type":"summary","summary":...}`，无则取首条 user 文本（须跳过 `<system-reminder>` 开头行）；
  - opencode 家族（DevEco/OpenCode）：`session.title` 列**可能是泛用 agent 名**（如 201 条全叫 `vv-desktop`）——"同 title 占比>60% 判泛型"+ 首条 user text part 兜底（子查询 `message.data like '%"role":"user"%' and part.data like '%"type":"text"%'`）；
  - VSCode 系（Trae/Kiro/codearts）：`state.vscdb → ItemTable['chat.ChatSessionStore.index']` 的 sessions[].title；Trae 的 `ModularData/ai-agent/database.db` **不是明文 sqlite**（"file is not a database"，加密）此路不通；
  - 列自适应：查询 `directory` 等可选列前必须 pragma 检查，否则 fixture 库直接 SQL 抛错 → sessions 空 → 删除级联"nothing to drop"假成功。
- **B11 vscdb 工作区目录的 workspace.json folder 是 URI 编码**（`file:///d%3A/Visual%20Studio...`），直接显示是乱码路径，必须 decodeURIComponent。
- **B12 VS Code 系工作区噪音**（标题二轮）：workspaceStorage 下大多数目录只是"打开过的项目"，**没有聊天数据**（实测 VS Code 116 个工作区仅 17 个有 chatSessions/kv 证据）。vscdb 枚举必须先过 `hasChatEvidence`（chatSessions 含非空会话 或 chat kv 非空且含 title 类字段），否则列表全是无意义路径。
- **B13 DSH 会话 = zstd 压缩 jsonl 目录**：`sessions/<工作区>/<uuid>/session.v4.jsonl.zstd`，Node ≥ 23.8 的 `zlib.zstdDecompressSync` 可直接解（实测 OK）。主会话文件可能只有 session 头一行（正文在云端/父会话）→ 标题合成 `DSH会话 · <cwd末段> · <preset>（子代理）`。
- **B14 MarsCode 是"一个文件装多会话"**：`chat/<uid>/chat_histories.json` 数组（chatId/turns[].query/timestamp）→ 新增 `json-array` kind。**删除粒度=整文件**（删一条=全历史没了），条目带 `sharedTarget` 标记，焚毁单必须显式警告。
- **B15 v2 会话索引 entries 是对象形制**：新版 VS Code 系 `chat.ChatSessionStore.index` 的 value 为 `{version:2, entries:{id:{title,lastMessageDate,isEmpty}}}`（v1 是 `sessions` 数组）——`Array.isArray` 之后还要 `Object.values`；`isEmpty:true` 条目跳过。另注意 hasChatEvidence 的 kv 长度阈值别设太高（interactive.sessions 短标题串 ~31 字符，阈值 40 会误杀）。
- **B18 opencode 家族存在两代 part 形制**：新 schema part 同时有 `session_id`+`message_id`，**老 schema 只有 `message_id`**。级联删除若按"message → part"顺序，老库的 part 兜底子查询（`message_id in (select id from message where session_id...)`）在 message 已删空后落空 → **part 永久孤儿**（占体积且删不掉）。铁律：**靠 message_id 反查的表必须先于 message 删**（cleaner 已按 bySession 分组排序强制此序）。

## C. 工程实践类

- **C1 写活动大库前必备份**：node:sqlite 写 + VACUUM 失败会留 `.bak` 之外无退路——UI 侧备份选项默认勾选，CLI 侧 README 声明推荐 `--backup`。
- **C2 UI 确认用「抄写 DELETE」**：比倒计时按钮更能防误操——已在焚毁单采用。
- **C3 长任务别在 HTTP 请求里做**：扫描要半分钟（2.4 万个文件枚举+3 个 sqlite 聚合），必须后台 worker + 前端轮询 job，否则网关/用户双超时。
- **C4 发现器要限幅**：无 cap 的递归 jsonl 扫描会啃穿 `AppData\Local\Microsoft` 这类巨型树——`MAX_JSONL_SCAN` 采样帽 + SKIP_NAMES 黑名单 + BUDGET 遍历预算。
- **C5 e2e 被陈旧扫描缓存污染**：server 启动加载 `.cache/scan.json`（6h TTL），上一轮**真实 home** 的缓存让 fixture 测试拿到真实机器列表。处置：`SESSIONCLEAR_CACHE` 环境变量隔离测试缓存目录（测试必设）。
- **C6 fixture 的 sidecar mtime 要逐文件 utimes**：只设目录 mtime 不够——dirStat 取**内部文件**最大 mtime，新写入的子文件会把旧会话顶成"最新"，计划器排序全错。
- **C8 删除后 overview 缓存必须作废**：delete job done → `scanCache=null`，且 GET overview 在无缓存时自动触发重扫返回 202——前端统一 `overviewReady()` 轮询到 200 再取数。
- **C9 断言 API 返回体先看路由包装**：`/api/sessions` 的 `{jobId}` 在 `body` 里，写成 `res.jobId` 得 undefined → poll 死循环假超时。
- **C10 `j.sessions || j.entries || ...` 的数组原型遮蔽**：value 解析出**数组**时，`j.entries` 命中的是 `Array.prototype.entries` 方法（truthy！），`.slice` 当场炸且被 catch 静默吞——**必须先 `Array.isArray(j)` 分支**，再摸属性。
- **C11 层级结构用通配展开而不是加深枚举**：dsh 是 `sessions/<工作区>/<会话uuid>/`、marscode 是 `chat/<uid>/*.json`——两层结构若让 dir 适配器加深递归会把工作区当成会话；正确姿势=注册路径写单层 `*`（`{HOME}/.dsh/sessions/*`），resolvePaths 展开后每根仍按一层枚举。
- **C12 空占位目录不算会话**：`sessions/v1` 这类版本壳目录 files=0，dir 枚举须过滤否则 UI 出无意义条目。
- **C13 测试顺序耦合**：导出断言（T10）排在删除断言（T4）之后必红——T4 已把 fixture 会话删了。**处置**：只读/导出类断言必须放在破坏性删除断言之前（或独立重建 fixture）。
- **C14 CJS 测试文件里写 top-level await**：spawn worker 的 prune 测试最初用 `await okAsync(...)` 直接 SyntaxError（tests 是 CommonJS）。**处置**：spawnSync 同步断言即可；异步项统一收进 awaitMain。
- **C15 `^` 锚定正则 + g 修饰符只剥第一段**：多段连续注入块用 `s.replace(/^<tag[\s\S]*?<\/tag>/gi,'')` 只会剥掉开头一段（后续段不在 `^` 位）。**处置**：循环 match-slice 直到不再以注入块开头；段间换行要 `^\s*<` 容忍；测试断言用**双段+包装**真实形制（首次修复就栽在漏了前导 \n）。
- **C16 try 块内 const 出块不可见**：`try{ const buf=... }catch{}; for(buf...)` 报 buf is not defined——peeker 首版踩中。**处置**：跨块使用的变量一律在 try 外 `let` 声明；断言测试覆盖"文件存在且正常读取"主路径才能暴露这类问题。
- **C17 spawn 子进程 argv 传大 JSON 撞 ENAMETOOLONG**：全局搜索把 36 个 app 的元数据（含 def）`JSON.stringify` 塞进 `spawn` 参数，超 Windows 32K 命令行上限——且 spawn 无 error 监听时故障静默、job 假 done。**处置**：spec 一律走 **stdin**（worker `fs.readFileSync(0)`，argv 保留兼容手调）；server 加 `child.on('error')` 显式置错。
- **C18 SQL 别名连写非法**：`select '' as title ttl` 在缺列分支报 `near "ttl": syntax error`——`expr AS 别名` 只能一个别名。缺列兜底直接写 `'' as ttl`，有列写 `title as ttl`。单测必须覆盖"列不存在"分支才暴露。
- **C19 测试里 fetch 解构 `{ body }` 拿到的是流**：`const { body } = await fetch(...)` 中 body 是 ReadableStream 不是 JSON，`body.jobId` undefined → 断言消息 `JSON.stringify(stream)` 打成 `{}` 极具迷惑性（看起来像服务端返回空对象）。**处置**：API 调用统一走带 `.json()` 的 jget/jpost 助手。
- **C20 长文件 edit 吞块（本项目已第 5 次）**：多轮插入式 edit 的 oldString 尾部跨到下一条目时，会静默吞掉被选中替换的旧行——本轮 buildFixture 的 B/C/D 三段（opencode/vscdb/假阳负例）整块消失，症状是 ReferenceError: dbp is not defined；此前 C12/C16/C19 行都先后被顶掉过（包括写本条时又吞了 C19 一次）。**处置**：追加条目时 oldString 只用"上一条目整行"，newString 必须原样包含它；对同一文件的多轮修订每轮后现读区域行数；测试套件是最终防线——fixture 崩溃当场暴露。
- **C21 `String.replace` 的 `$1` 陷阱**：把 discover 的 json-array 路径模板写成 `replace(/\/[^/]+\/[^/]+$/, '/*/$1')`，$1 指向第一个捕获组（文件名）而非预期段，产出错误路径。正则替换里的 `$1` 语义要逐对检查捕获组。
- **C22 防线字段要全链路断言（本轮最重教训）**：delete-multi 的 kind 漂移防护——worker 校验逻辑正确、UI 传了 kind，但 **server 路由组装 spec 时把 kind 丢了** → worker 读 undefined → 校验整体失效且单测全绿（单测直调 worker 绕过了路由）。**处置**：任何"防护字段"必须有 e2e 断言（从入口打到守卫生效点）；本轮的 drift e2e 就是这条断言，它同时揪出了 C23。
- **C23 缓存失效以"实际发生删除"为准，不以 job 类型为准**：delete-multi done 一律清 scanCache → 但**全组被守卫拒绝**的任务（漂移/进程/selfProtect）没删任何东西也清缓存 → 后续请求 appById 全 404，症状是"守卫生效后功能反而坏"，且排查时被误判成僵尸进程/顺序问题绕了一大圈。**处置**：exit handler 检查 result 里 items/freed>0 才作废。
- **C24 推理两轮自相矛盾就停手取证**：404 之谜先后怀疑断言顺序、端口僵尸、事件循环竞态，每种理论都只能解释部分证据（GET 200 与 POST NULL 并存）。突破点是**同刻双探针**（背靠背 GET+POST 打同一状态）一次定位"drift 成功、normal 才 404"→ 顺藤摸到 C23。**纪律**：静态推理最多两轮，矛盾即埋探针，让运行时说话；调试用探针取证后当场拆除。
- **C25 大库读路径的内存纪律三分法**：对数百 MB 会话库（486k part 行）排查发现三类读法必须分开处置——**展示类**（peek）封顶 `limit`（仅取前 N 条）；**估算类**（shrink）分块 `limit/offset` 流式累计；**导出类**（export）必须完整，但用 `openSync('w')`+逐行 `writeSync` 流式落盘，**严禁整表 `.all()` 再 join**（326MB 会话会翻出 600MB+ 峰值）。另：导出查询必须做 part 列自适应（老 schema 只有 message_id、新 schema 有 session_id），单测用新 schema fixture 时老列查询直接报错——列探测要在 query 前，不能事后 catch。
- **C26 长驻 server 的两个静默杀手**：① `child.stdin` 无 error 监听——worker 早退（语法错/瞬时崩溃）时管道 EPIPE 会**掀翻整个 server**（UI 全挂），必须 `child.stdin.on('error',()=>{})`；② jobs Map 无上限——定时扫描每 30 分钟叠一条，运行数日内存缓涨，封顶 60 条 FIFO。

## E. 删除操作安全审计（2026-12-01 专项，用户要求"极其谨慎"）

穷举生产代码全部写/删原语（`rmSync/cpSync/copyFileSync/delete from`）后的发现与加固：

- **E1 注册表单点故障**：apps.json 若被误配成 HOME/AppData/盘根，`file-sessions-dir` 会把其下所有子目录当会话递归删——灾难。**处置**：`util.rootGuard` 危险根黑名单（盘根/HOME 顶层/主目录直接子级/系统目录名/leaf 名），五个适配器入口全部接线；测试 T9 断言"误配不生效"。
- **E2 备份假安全感**：原实现 WAL >4GB 时**静默跳过**——只拷主文件的备份在 WAL 未 checkpoint 时根本不可恢复。**处置**：fail-closed——WAL >10MB 直接拒绝执行（提示先关应用）；备份前查目标盘空闲，不足即拒绝。
- **E3 运行态陈旧**：worker delete 分支原用 overview 缓存的 `app.running` 判断——扫描后应用才启动就漏网。**处置**：删除瞬间 `procRunning(exe, 0)` 实时复查（CLI 同步对齐，文件型存储也纳入守卫）。
- **E4 目标逃逸**：纵深防御——cleanFiles 删除前校验每个 target `path.resolve` 后仍在该会话 `scope`（注册根）之内，越界 `SCOPE-REJECTED` 跳过不删（scanner 各适配器为每条会话注入 scope）。
- **E5 注入面盘点（结论=干净）**：所有 DELETE/参数走 `?` 占位符；表名来自 `pragma table_info` 枚举非用户输入；UI 传入的 ids 在 worker 内先与实扫会话求交集，伪造 id 无匹配即 no-op；唯一递归删除原语 `rmTarget` 被 E1-E4 四层闸住。

## F. 同类项目调研（2026-12-01，指导取舍）

- **cc-clean**（moonrailgun）：会话**字段级无损瘦身**（内嵌 base64 图片、命令输出、冗余快照，16 项清理，不破坏 resume）。与本项目"整会话删除"互补，列入 roadmap 高级功能。
- **chc / Claude History Cleaner**：LAST ACTIVE 列、**5 分钟内活跃会话删除警告**、空会话自动检测、按项目分组——前两者已吸收进本 UI（⚡ 标记+焚毁单警示、「空会话」快选）。
- **ai-data-extractor**（844★）：10 家工具会话归一化导出 JSONL——"删除前导出"列入 roadmap。
- **Skiff**（Tauri+Rust）：通用磁盘清理+AI 会话规则，重依赖；本项目零依赖+中文生态覆盖（WorkBuddy/ZCode/CodeArts/DevEco 均不在其列）是差异化。
- **cccleaner/bobby-sweeper**：确认 `.claude`/`.codex` 附属目录（todos/shell-snapshots/debug/plans）分级清理思路与本项目 sidecar 成对删除一致。
