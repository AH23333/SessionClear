# SessionClear

AI agent 编码工具的**会话数据清理工具**——零第三方依赖，Node ≥ 23（内置 `node:sqlite`）。

**双入口**：Web UI（档案柜 × 焚毁台）+ CLI。设计正本见 `docs/PRODUCT.md`，坑清单见 `docs/PITFALLS.md`，接手状态见 `docs/HANDOVER.md`。

## UI 快速开始

```powershell
npm start            # → http://127.0.0.1:53129
# 沙盒/非常规 home 环境先设：$env:SESSIONCLEAR_HOME='C:\Users\<你>'
```

- **自动识别**本机 agent 软件：注册表 `apps.json`（已知语义）+ 通用签名发现器（jsonl / opencode-db / vscdb 三形态）双轨，显示每款软件的会话数、占用、时间跨度
- 点开卷宗查看会话明细：**标题可读化**（元数据库 title / jsonl 首行 summary / 事件库首条用户消息 / vscdb 会话索引四路提取），搜索 + 快选（>30/60/90 天、空会话、全选）
- 多勾选 → 「开具焚毁单」→ 抄写 `DELETE` 双重确认 → 可选先备份到 `backups/`
- **护栏**：运行中的应用拒写其库；5 分钟内活跃会话 ⚡ 警告；工具自身（Loomy `selfProtect`）需 `--force`；VACUUM 前查磁盘空间，不足则"只删不压"
- opencode 事件溯源大库（如 DevEco 26GB，大头在 `event` 表）删除走 SQL 三路级联 + VACUUM 真收缩

## CLI

```bash
node bin/sessionclear.js scan  --home C:\Users\you     # 全景
node bin/sessionclear.js list  --app devco             # 明细
node bin/sessionclear.js plan  --app devco --keep-days 14
node bin/sessionclear.js clean --app devco --keep-days 14 --yes --backup
```

保留条件：`--keep-last N` / `--keep-days N` / `--before YYYY-MM-DD`（可叠加）。
不带 `--yes` 永远只是预览。

## 注册新软件

往 `apps.json` 的 `apps[]` 加条目即可：

```json
{
  "id": "mytool", "name": "MyTool", "exe": ["MyTool.exe"],
  "stores": [
    { "kind": "file-sessions", "path": "{HOME}/.mytool/projects", "sidecar": true, "meta-db": "{HOME}/.mytool/app.db" },
    { "kind": "opencode-db", "path": "{HOME}/.mytool/db/db.sqlite", "vacuum": true }
  ]
}
```

`path` 支持 `{HOME}` 与单层 `*` 通配；未注册的新 agent 也会被发现器以 `AUTO` 标出现。

## 测试

```bash
npm test   # 23 项断言：4 适配器 + 计划器 + 守卫 + VACUUM 空间闸 + server e2e（fixture 全隔离，不碰真实数据）
```

## 文件结构

```
SessionClear/
├─ apps.json              # 应用注册表（本机实测落点）
├─ bin/sessionclear.js    # CLI 入口
├─ src/                   # util/scanner/cleaner/discover/job-worker/cli
├─ server/server.js       # 零依赖 HTTP + 任务队列（重活走子进程 worker）
├─ web/                   # 档案柜 UI（index/style/app 三件套）
├─ tests/run.js           # fixture 深度测试
└─ docs/                  # PRODUCT / PITFALLS / HANDOVER
```

## 边界说明

- 豆包等云端型：本地只是缓存，删本地 ≠ 删云端（UI 已标注）
- Trae/Cursor 系 vscdb：会话细粒度在 kv/云端，按**工作区目录**整体删
- WorkBuddy `workspace/sessions`（2.4 万小文件 kv）暂未建模为可删会话单元
