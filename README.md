# SessionClear

**AI 编码助手会话数据清理工具** —— 自动识别本机 agent 软件，账本式查看每个会话，安全焚毁过期数据。

零第三方依赖 · Node ≥ 23（内置 `node:sqlite`）· Windows 实测（Linux/macOS 路径规则已兼容，未实机验证）

本项目**涉及不可逆的文件删除**，因此安全模型是第一设计目标，见下方[安全模型](#-安全模型七层纵深防御)。

---

## ✨ 特性

- 🔍 **自动识别 35+ 主流 agent 软件**：注册表语义（apps.json）+ 通用签名发现器双轨，装了就能发现，没注册也能识别
- 📚 **会话可读化**：标题四路提取（元数据库 / jsonl 摘要行 / 事件库首条用户消息 / vscdb 会话索引），拒绝只给你看哈希
- 💬 **会话内容预览**：点击任意会话标题打开侧滑抽屉，直接看对话气泡时间线（用户/助手/工具分色，五类存储统一支持，纯只读）
- 🔎 **跨会话全文检索**：顶栏搜索框回车，关键字搜**全部软件会话正文**（多词 AND、片段高亮、按应用分组、点击直达预览）——真机实测 36 应用 1950 会话全量检索约 37 秒
- 🔥 **检索→圈定→处置闭环**：搜索结果按会话勾选（支持整组全选），待处置栏汇总跨应用体积，批量焚毁单逐组列明并一次确认执行（每组独立进程守卫）
- ⏱ **定时自动扫描**：顶栏开关（15/30/60/180 分钟），服务存活期间周期刷新
- 🧪 **瘦身估算**：cc-clean 式盘点会话内 base64 图片/截图冗余载荷（当前只算不删，写操作需逐项确认）
- 🗄️ **五种存储形态统一建模**：文件会话、事件溯源 SQLite、VSCode 工作区缓存、目录会话、json 数组
- 🖥️ **Web UI**（档案柜 × 焚毁台）+ **CLI** 双入口
- 🛡️ **八层纵深防御**（见下）
- 🧪 **47 项 fixture 深度测试**，不碰真实数据即可全链路验证

## 🚀 快速开始

```powershell
git clone https://github.com/AH23333/SessionClear.git
cd SessionClear

# Web UI
npm start                    # → http://127.0.0.1:53129

# CLI
node bin/sessionclear.js scan                       # 全景扫描
node bin/sessionclear.js list --app devco           # 会话明细
node bin/sessionclear.js plan --app devco --keep-days 14   # 预览保留计划
node bin/sessionclear.js clean --app devco --keep-days 14 --yes --backup   # 执行
node bin/sessionclear.js export --app workbuddy --keep-days 30  # 只导出归档，不删除
node bin/sessionclear.js search --query "关键词"               # 跨会话全文检索（可 --app 缩小）
node bin/sessionclear.js prune --days 7                       # 备份/导出区老化预览（--yes 执行）

# 测试（沙盒 fixture，安全）
npm test
```

非默认用户目录 / 沙盒环境：`--home <路径>` 或环境变量 `SESSIONCLEAR_HOME`；测试缓存隔离用 `SESSIONCLEAR_CACHE`。

## 🛡️ 安全模型：八层纵深防御

| # | 防线 | 机制 |
|---|---|---|
| 1 | **默认只读** | `scan`/`list`/`plan` 与 UI 浏览永不写盘；执行必须 CLI `--yes` 或 UI 焚毁单**抄写 `DELETE`** 双重确认 |
| 2 | **注册路径白名单** | 删除只发生在 `apps.json` 注册或发现器签名的路径内；UI 的 id 提交后端后仍会重新扫描过滤，**任意伪造 id 不生效** |
| 3 | **危险根黑名单（rootGuard）** | 注册表被误配成盘根 / 用户主目录顶层 / `AppData` / `Windows` 等灾难性目标时，枚举直接拒绝（有测试断言） |
| 4 | **scope 逃逸校验** | 每个删除目标必须解析到该会话登记的根之内（`SCOPE-REJECTED` 拒绝越界删除，防符号链接/篡改） |
| 5 | **进程守卫（实时复查）** | 删除瞬间重查目标应用进程（不用缓存快照）：运行中 → 拒绝写其 SQLite（SQLite 文件锁 + `busy_timeout` 兜底）；工具自身库 `selfProtect` 需显式 `--force` |
| 6 | **备份 fail-closed** | `--backup` 时 WAL 有 >10MB 未合并写入 → **拒绝执行**（避免不完整备份假安全感）；备份前查磁盘空间，不足即拒绝 |
| 7 | **VACUUM 空间闸 + 异盘换轨** | 压实前要求原盘空闲 ≥ 库大小×1.08+300MB；不足时自动 `VACUUM INTO` 空闲异盘临时文件，再以 rename→copy→drop 换轨（任一时点崩盘都留有完整库），可用 `SESSIONCLEAR_VAC_TMP` 指定临时盘；两处都不满足才"只删不压" |
| 8 | **删除前导出归档** | 焚毁单默认勾选「先导出」：会话原文（jsonl 复制/sidecar manifest/SQLite dump/json 抽取）先落到 `exports/<日期>/` 可读档案再执行删除；导出失败会显示在焚毁日志中（只读源，应用运行中也能导） |

另有：5 分钟内活跃会话 ⚡ 焚毁单警告 · json-array 型"删一条=删整文件"的 `sharedTarget` 显式警告 · 云端同步型软件（豆包/Trae）UI 明示"本地删≠云端删" · 备份保留在 `backups/` 可人工找回 · 全程本地运行不联网。

## 🗂️ 存储模型（盘上逆向实测）

| kind | 特征 | 实例 | 删除语义 |
|---|---|---|---|
| `file-sessions` | `<uuid>.jsonl` + 同名 sidecar 目录 | Qoder、WorkBuddy、Claude Code、Codex | 文件+目录成对删；可级联元数据库行 |
| `opencode-db` | SQLite `session/message/part/event…` 事件溯源 | DevEco Code、Loomy、ZCode、OpenCode | SQL 级联删（event 三路先行）+ VACUUM |
| `vscdb` | VSCode 式 `workspaceStorage/<hash>` | Trae、Cursor、VS Code、Kiro、codearts | 按工作区整删，**仅列有聊天证据的工作区** |
| `file-sessions-dir` | 每目录/文件=一个会话 | DSH(zstd)、Copilot CLI、Cline tasks | 按目录/文件删 |
| `json-array` | 单个 json 内数组=多会话 | MarsCode chat_histories | 显示按会话、删除粒度=整文件（强警告） |

## 📦 已适配软件

**中国生态**：Qoder · WorkBuddy/CodeBuddy · Trae CN/SOLO · ZCode · DevEco Code · Loomy · 豆包 · MarsCode(京东) · FitCode(飞书) · JiuwenSwarm(华为) · CodeArts Doer/Agent(华为) · AutoClaw · DeepSeek Harness(dsh) · Kimi CLI · Qwen Code · iFlow
**国际主流**：Claude Code · Codex CLI · GitHub Copilot(CLI/VS Code) · Gemini CLI · Cursor(+CLI) · Windsurf · Cline · Roo Code · Kilo Code · Continue · Goose · OpenCode · Zed · Kiro(AWS) · Pi
**未注册的新 agent**：通用签名发现器自动兜底（以 AUTO 标显示）。

## 🔧 注册新软件

往 `apps.json` 的 `apps[]` 加条目：

```json
{
  "id": "mytool", "name": "MyTool", "exe": ["MyTool.exe"],
  "stores": [
    { "kind": "file-sessions", "path": "{HOME}/.mytool/projects", "sidecar": true, "meta-db": "{HOME}/.mytool/app.db", "label": "会话正文" },
    { "kind": "opencode-db", "path": "{HOME}/.mytool/db.sqlite", "vacuum": true, "label": "事件溯源会话库" },
    { "kind": "file-sessions-dir", "path": "{HOME}/.mytool/logs", "label": "日志", "aux": true }
  ]
}
```

- `path` 支持 `{HOME}` 与单层 `*` 通配
- `aux: true` = 附属数据（日志/快照/缓存），UI 灰标 + 非会话横幅
- `selfProtect: true` = 工具自身活动库，非 `--force` 拒动
- 根路径会过 `rootGuard` 黑名单，误配灾难路径不会造成事故

## 🧪 测试

```bash
npm test   # 34 项：五类适配器 × 标题四路 × 计划器 × 级联删除 × VACUUM 空间闸 × rootGuard/scope逃逸/WAL fail-closed × 导出三型 × prune worker × server e2e
```

全部在 `os.tmpdir()` fixture 内运行，**不触碰真实用户数据**。

## ⚠️ 已知边界与免责

- Trae/豆包等云端型：聊天正文在云端，本地只有工作区缓存与索引；本工具**不管理云端记录**，UI 已明示
- Trae 的 `ai-agent/database.db` 为加密库，无法读取（该路标题降级为工作区路径）
- vscdb 无法单会话删除（kv/云端粒度），整工作区删除
- WorkBuddy `workspace/sessions`（kv 碎片）未建模为会话
- 使用本工具删除数据前请自行确认内容，**误删的会话数据除勾选备份外不可恢复**；本项目按 MIT 提供，无担保

## 📖 文档

- `docs/PRODUCT.md` —— 架构与接口设计正本（含 Mermaid 图）
- `docs/PITFALLS.md` —— 30+ 条真实踩坑（环境类/存储语义类/工程类/竞品调研）
- `docs/HANDOVER.md` —— 项目状态与接手指南

## 📄 License

MIT
