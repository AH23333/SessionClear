# SessionClear 踩坑实录（随开发滚动更新）

> 规则：每个坑 =「症状 → 根因 → 处置」三段；新坑追加编号，旧坑不删（防回归参考）。本文件是防中断交接的**活文档**。

## A. 运行环境类

- **A1 `node -e` 内嵌脚本转义地狱**：PowerShell 里 node -e 含 `$`/引号/正则会被外壳吃掉，一次失败即改落盘 .js 脚本，绝不二次调引号重试。本项目所有探测逻辑均已脚本化。
- **A2 PowerShell `>` 重定向输出 UTF-16LE**：`node script.js > out.txt` 的产物用 utf8 读是「Cannot read binary」。**处置**：统一 `| Out-File -Encoding utf8` 或脚本内 `fs.writeFileSync(...,'utf8')`。
- **A3 `Format-Table` 偶发吞输出**（重定向/长管道场景）：表格数据行整个消失。**处置**：程序化消费的场景一律 `Write-Output` 拼行或脚本产 JSON，不依赖渲染。
- **A4 Loomy 工具沙盒的 USERPROFILE 被重定向**（`C:\Users\Public\Loomy\...`）：工具内如果用 `os.homedir()`，从沙盒启动会把注册表/发现器全指错家。**处置**：`src/util.js` 增加 `SESSIONCLEAR_HOME` 环境变量 + `--home` 参数双重覆盖；**README 必须写**。用户自己终端跑不受影响。
- **A5 `node:sqlite` 是实验特性**：v24 可直用（仅 stderr 警告，需过滤 ExperimentalWarning 防混入 JSON 行协议）；警告不影响数据一致性（与 opencode/devco/loomy 同引擎互操作实测 OK）。
- **A6 读活动中的 SQLite**：DevEco/Loomy 的库正被写入时 `readOnly` 打开没问题，**写模式会被 busy**——`PRAGMA busy_timeout=15000` + 进程预判闸，仍失败即报告不重试硬抢。
- **A7 VACUUM 需要约 1 倍库大小的磁盘空闲**：deveco.db 26GB，C 盘只剩 14GB——直接跑会写爆盘。**处置**：`diskFreeMB() ≥ size*1.08+300MB` 闸，不满足「只删不压」并在 UI 明确提示原因（已生效，压实暂缓）。
- **A8 事件溯源库的体积陷阱**：`session/message/part` 全删干净文件也不缩，因为 `event` 表才是大头（devco：会话载荷仅 1 GB，库 26 GB，event 240 万行）。**删旧会话必须级联 event**（`aggregate_id` 直挂 session id，实测确认；opencode 系 event 还可能挂 message/part id，三路 IN 子查询都走）。
- **A9 tasklist 缓存**：进程态探测走 `tasklist /FO CSV` 一次全量缓存（旧版永久缓存导致运行态误判，加 4s TTL）。

## B. 存储语义类（盘上逆向所得）

- **B1 jsonl 会话 ≠ 单文件**：Qoder/WorkBuddy 有 `<uuid>.jsonl` + 同名 `<uuid>/` sidecar 目录（subagents 等）。只删文件会留尸；**targets 成对删**。
- **B2 WorkBuddy 是双轨制**：`projects/*.jsonl`（正文）+ `workbuddy.db sessions` 表（元数据，**id 与 jsonl 文件名一致**，实测 c1b58b87 对上）。只删文件 UI 会出幽灵条目 → 删除须级联（`metaRows`）。
- **B3 WorkBuddy `sessions/` 空壳**：顶层 `sessions/` 目录 0 文件，真会话在 `projects/` 和 `workspace/sessions/`（后者 24.5k 子文件，非会话语义，暂不入删除面）。
- **B4 Trae 系无本地会话正身**：聊天在云端 + `workspaceStorage/*/state.vscdb` 工作区级缓存；`ModularData/ai-agent` 有自己的 database.db。**vscdb kind 只支持按工作区目录整删**，产品文档明示。
- **B5 Trae 的 dot 目录群**：`.trae`/`.trae-cn`/`.trae-aicc` + Roaming 双目录（`Trae CN` 与 `TRAE SOLO CN`），漏一个显示不完整；实测注册表路径已覆盖。
- **B6 Loomy 会话库不在 AppData**：Roaming\Loomy 只是窗口缓存，**正身在 `C:/Users/Public/Loomy/*/share/opencode/opencode.db`**（多实例 `*` 通配）。且清理工具自身跑在 Loomy 里——**删自己的库=自杀**，`selfProtect` 硬闸。
- **B7 ZCode 主数据在 dot 目录不在 AppData**：`.zcode/cli/db/db.sqlite`；AppData\Roaming\ZCode\session 是 Electron 缓存。
- **B8 豆包是 Chromium 壳**：`AppData\Local\Doubao\User Data\Default` 结构完全 Chromium，会话真身在云端；本地只有 `Sessions/`（0.5MB）和沙盒缓存。**产品定位：展示但不提供会话删除按钮**，只清缓存目录。

## C. 工程实践类

- **C1 写活动大库前必备份**：node:sqlite 写 + VACUUM 失败会留 `.bak` 之外无退路——UI 侧备份选项默认勾选，CLI 侧 README 声明推荐 `--backup`。
- **C2 UI 确认用「抄写 DELETE」**：比倒计时按钮更能防误操——已在焚毁单原型采用。
- **C3 长任务别在 HTTP 请求里做**：扫描要半分钟（2.4 万个文件枚举+3 个 sqlite 聚合），必须后台 worker + 前端轮询 job，否则网关/用户双超时。
- **C4 发现器要限幅**：无 cap 的递归 jsonl 扫描会啃穿 `AppData\Local\Microsoft` 这类巨型树——`MAX_JSONL_SCAN` 采样帽 + SKIP_NAMES 黑名单 + dot 目录时效过滤。
