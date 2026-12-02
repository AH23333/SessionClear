# SessionClear 交接文档（防断点 · 随时接手）

> 接手者请先读本文件 + `docs/PITFALLS.md`，再动代码。本文件每完成一个可验证单元就更新。

## 0. 项目坐标

- 路径：`<WORKSPACE>\SessionClear`（本机真实用户目录以 `C:\Users\<USER>` 代称；**若在工具/沙盒环境跑，必设 `SESSIONCLEAR_HOME` 或 `--home`**，测试另设 `SESSIONCLEAR_CACHE`）
- UI：`npm start` → http://127.0.0.1:53129 （当前有一个实例正在跑，`tasklist | findstr node` 现读为准）
- CLI：`node bin/sessionclear.js scan --home C:\Users\<USER>`
- 测试：`npm test`（node tests/run.js —— **fixture 隔离，不碰真实用户数据**，当前基线 **23/23 绿**）
- git：小步提交、作者身份 `-c user.name=AH -c user.email=ah@localhost` 注入（不改 git config）；提交信息 ASCII 单行内联（多行中文须落盘 -F，见 PITFALLS 惯例）。

## 1. 当前进度快照（2026-12-01）

| 单元 | 状态 | 验证证据 |
|---|---|---|
| CLI v0.1（scan/list/plan/clean + 4 适配器 + dry 默认 + 进程锁 + selfProtect + VACUUM 空间闸） | ✅ | 真实数据：devco 80 会话/25.57GB、wb 30、zcode 141、trae 39+779 |
| 自动发现 discover（jsonl/opencode-db/vscdb 三签名 + 名称启发 + 预算 + 存储级去重） | ✅ | 真机检出 Kiro/codearts×2/AutoClaw/opencode 独立版等；pnpm-cache 假阳已杀 |
| **注册表扩充：35 个主流 agent**（claude/codex/copilot-cli/gemini/qwen/iflow/kimi/pi/dsh/goose/continue/cline/roo/kilo/windsurf/cursor/vscode/kiro/zed/marscode/fittencode/jiuwenswarm/codearts×2/trae×2/qoder/codebuddy/opencode/devco/loomy/workbuddy/zcode/doubao） | ✅ | 真机 35 apps / 17 有数据；未装项自动隐藏 |
| **会话标题可读化**（meta-db / summary 窥探 / codex response_item / opencode 泛型兜底 / vscdb 三 kv+entries 对象形制+chatSessions customTitle / DSH zstd 头合成 / MarsCode json-array turns.query） | ✅ | 真机覆盖率：devco 80/80、loomy 95/95、opencode 201/201、zcode 141/141、workbuddy 30/30、dsh 27/27、marscode 8/8、vscode 过滤后 17/17 全有标题 |
| **vscdb 噪音过滤**（hasChatEvidence：无聊天数据的工作区不列，VS Code 116→17、Kiro 4→1） | ✅ | 真机重扫对比 |
| **附属数据语义化**（store label + aux 标记 + UI 虚线 chip + 非会话横幅 + 空占位目录过滤 + sharedTarget 整文件删除警告） | ✅ | History/traces/artifacts/memory/snapshot 均标 AUX，不再冒充会话 |
| server（REST + 任务队列 + worker 子进程 + 缓存隔离） | ✅ | e2e 全链路 |
| web UI | ✅ | 浏览器实测 |
| **删除安全专项审计**（rootGuard 危险根黑名单 / scope 逃逸校验 / WAL 备份 fail-closed / 进程实时复查 / 注入面盘点） | ✅ | PITFALLS E1-E5 + 测试 T9 四断言 |
| **v0.6 检索→圈定→处置闭环**（搜索结果按会话勾选/整组全选、待处置栏、跨应用批量焚毁单 `/api/delete-multi` 每组独立守卫、discover 新增 json-array 签名） | ✅ | e2e delete-multi：跨应用批量+假token 400+假app 404+json-array 整文件语义 |
| **v0.6 深挖轮（删除安全链专项）**：B18 老 schema part 孤儿修复（删除次序铁律）、C22 kind 防护字段全链路打通（server 路由曾丢字段=防线虚设）、C23 缓存作废改以"实际删除发生"为准（拒绝型任务不清缓存）、C24 探针取证纪律、searcher 纯符号查询拒全表扫、e2e 随机端口+taskkill 树杀僵尸治理 | ✅ | T5b/drift e2e/缓存存活共 3 条新回归断言钉死 |
| **v0.7 深挖轮 2（资源天花板链）**：shrink 分块（几百 MB 会话不再整表进内存）、export 流式写 + 老/新 schema 列自适应、stdin EPIPE 守卫（worker 早退不再掀翻 server）、jobs 封顶 60 防泄漏 | ✅ | T16 三断言：peek≤60 / shrink 3000/3000 全命中 / export 1+30+3000 行保真 |
| 测试基线 | **53/53** | `npm test` |
| GitHub | ✅ | https://github.com/AH23333/SessionClear main 分支（含脱敏提交） |
| **v0.3 删除前导出**（exporter 四型 + worker export job + CLI export + `/api/export` + UI「导出所选」按钮与焚毁单默认「先导出」） | ✅ | 真机 WorkBuddy 2 会话导出，首行与源字节一致；sidecar manifest 内联 |
| **v0.3 备份/导出区老化 prune**（只认 `YYYY-MM-DD` 名目录 + PRUNE token + 默认 dry） | ✅ | 真机 prune dry 正确保留当日 |
| **v0.3 VACUUM into-swap 异盘换轨**（原盘空间不足→VACUUM INTO 空闲盘临时文件→rename/copy/drop 崩溃安全换轨；`SESSIONCLEAR_VAC_TMP` 可指定） | ✅ | 测试 T12 mock 空间不足验证；T6 原"只删不压"路径仍绿 |
| **v0.4 会话内容预览抽屉**（peeker 五类提取；UI 点标题开侧滑气泡时间线；多段 system-reminder 循环剥离 + user_query 解套） | ✅ | 真机 WorkBuddy 会话预览 45 条消息；T13 断言 |
| **v0.4 定时自动扫描**（/api/settings 持久化 + UI 顶栏开关 15/30/60/180min） | ✅ | 真机开关读写回验 |
| **v0.4 瘦身估算（只算不删）**（JSON base64 字段 + data URI 双形态 ≥2000 阈值；实际瘦身写操作**未启用**，等用户拍板） | ✅ | 真机 WorkBuddy 400MB 普查判 0（仅 svg 小图标）；T13 阈值断言 |
| **v0.5 跨会话全文检索**（searcher 五类存储 + 扫描预算 8MB/文件、60万行/store、250 命中上限；`/api/search` detached 并行；CLI `search --query`；UI 顶栏搜索框+分组结果面板+关键字高亮+点击直达预览抽屉；job spec 改 stdin 传输修 ENAMETOOLONG） | ✅ | 真机全局搜 'StarMark'：36 应用 1950 会话 37.4s，9 组命中（ZCode39/Loomy32/DevEco27/WB12+9/OpenCode6/Trae1）片段准确 |

提交历史（`git log --oneline` 现读为准，共 19+）：骨架→CLI→发现器→worker+server→UI→修复批→标题一轮→注册表 35 款→vscdb 过滤/dsh/marscode 二轮。

## 2. 下一步（按序）

1. **真实删除首战**（等用户拍板）：建议先 `plan --app devco --keep-days 14` 预览 → 用户确认 → 关闭 DevEco 后 `clean --yes --backup`（v0.3 起焚毁单默认先导出，双保险）。VACUUM 26GB 预计数分钟且需 ~28GB 空闲（当前 C 盘 12GB **不够**！见 PITFALLS A7——先清别的或只删不压，VACUUM 待空间富余再做）。
2. 剩余 roadmap：字段级无损瘦身（cc-clean 式）、定时扫描、VACUUM 分批引导。
3. 已知小瑕疵未修：overview 缓存里注册的 0 会话应用仍占位（前端已隐藏）；`sessions job` 对 workbuddy `workspace/sessions` 未建模（B3）。

## 3. 关键设计决定（别推翻）

- 删除语义按 kind 分发，**vscdb 只整工作区删**（B4）；Loomy `selfProtect`（B6）
- 单并发任务队列（VACUUM 独占），worker 独立进程（C3），行协议 stdout JSON + stderr 过滤 ExperimentalWarning
- event 删除三路级联且**先于正文删**（A10）
- 默认不碰非注册路径；UI 删除永远走「抄写 DELETE」双重确认；⚡5 分钟活跃警告

## 4. 真实数据参考读数（本机）

| app | 读数 |
|---|---|
| devco | db 25.57GB / 80 会话 / event≈247万行（**C 盘空间大户**） |
| loomy | 95 会话 / 263MB（selfProtect） |
| zcode | 201 会话（141 db + 60 artifacts） |
| workbuddy | 72 会话 535MB + fh 22 + traces 86 |
| trae | 39 工作区 217MB + History 779 目录 115MB |
| opencode(独立) | 201 会话 252MB（标题泛型 vv-desktop → 已走首消息兜底） |
| 合计检出 | 13 应用 / 1710 会话 / 28.73 GB |
