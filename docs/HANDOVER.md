# SessionClear 交接文档（防断点 · 随时接手）

> 接手者请先读本文件 + `docs/PITFALLS.md`，再动代码。本文件每完成一个可验证单元就更新。

## 0. 项目坐标

- 路径：`D:\Visual Studio Code\Something\SessionClear`（本机真实用户目录 `C:\Users\34697`；**若在工具/沙盒环境跑，必设 `SESSIONCLEAR_HOME` 或 `--home`**）
- 运行：`npm start` → http://127.0.0.1:53129；CLI：`node bin/sessionclear.js scan --home C:\Users\34697`
- 测试：`npm test`（node tests/run.js —— **fixture 隔离测试，不碰真实用户数据**）
- 数据主权：所有删除默认预览模式；`apps.json` 是注册表设计正本。

## 1. 当前进度快照（2026-12-01 · 提交历史以 `git log --oneline` 现读为准）

| 单元 | 状态 |
|---|---|
| CLI v0.1（scan/list/plan/clean + 4 适配器 + dry 默认 + 进程锁 + selfProtect） | ✅ 已用真实数据验收（deveco 79 会话 / zcode 141 / workbuddy 72 / trae 39+779） |
| cleaner 加固：opencode-db 分批事务/进度回调/VACUUM 空间闸/event 三路级联/meta-db 级联 | ✅ 代码就位，⏳ 待 fixture 测试证明 |
| discover.js 自动发现（三签名 + 黑名单/限幅） | ✅ 代码就位，⏳ 冒烟未跑 |
| job-worker 行协议 + server.js（REST + 任务队列 + overview 缓存） | ✅ 代码就位，⏳ e2e 未测 |
| web/ 档案柜 UI（index/style/app 三件已写） | ⏳ 未启动实测（截图/交互验证在下一步） |
| docs：PRODUCT / PITFALLS（本文配套） | ✅ 首版 |

## 2. 下一步（按序）

1. **UI 实测**：设 `SESSIONCLEAR_HOME=C:\Users\34697` 起服务，Playwright 开 http://127.0.0.1:53129 截图验收（boot-scan→rail→ledger→焚毁单全流程走一遍，只删 fixture 不删真数据）。
2. 语法全检 `node --check` → `npm test`（fixture 全流程）→ 修到全绿。
3. README 改写为 v0.2（UI 用法），同步更新本文件与 PITFALLS（新坑随时追加编号）。
5. roadmap（未排期）：删除历史页、定时扫描、豆包类缓存的一键清理细分项、发现器对 `~/.claude projects` 变体的适配。

## 3. 测试基线（npm test 应有断言）

- T1 file-sessions：fixture jsonl+sidecar 计数/字节，`plan --keep-last 1` 保留最新
- T2 opencode-db：fixture sqlite（session1/2/3 不同时间 + event 三路 aggregate）删除后残留会话完好，event 级联归零对应行，小库 vacuum 生效
- T3 selfProtect：Loomy 库带 force=false 拒删；running 进程守卫 mock（名字不存在即放行）
- T4 VACUUM 空间闸：注入假 diskFree=1MB → 只删不压 + vacuumSkip 提示
- T5 server：/api/overview→202→scan job→apps 含 fixture；/api/delete 无 confirm token → 400；带 token → 文件真删 + 缓存作废
- T6 discover：fixture 目录三签名各命中一次，黑名单目录不误报

## 4. 关键设计决定（别推翻）

- 删除语义按 kind 分发，**vscdb 只整工作区删**（B4）；Loomy `selfProtect`（B6）
- 单并发任务队列（VACUUM 独占），worker 独立进程（C3），行协议 stdout JSON + stderr 过滤 ExperimentalWarning
- 默认不碰非注册路径；UI 的删除永远走「焚毁单」双重确认

## 5. 本机已知的真实目标（验收参照）

| app | 关键读数值 |
|---|---|
| devco | db ≈25.5GB / 79 会话 / event≈247万行 |
| loomy | 95 会话 / 263MB（当前会话在里面，只读演示） |
| zcode | 141 会话 + artifacts 60 dir |
| workbuddy | projects 72 jsonl + file-history/traces |
| trae | workspaceStorage 39 目录 + History 779 目录 |
| doubao | 展示型（Sessions 4 文件） |
