# SessionClear

AI agent 编码工具的**会话数据清理工具**（零依赖，Node ≥ 23 内置 sqlite）。

覆盖三类真实落盘形态（均为盘上逆向实测得出）：

| 存储 kind | 例子 | 会话形态 | 清理方式 |
|---|---|---|---|
| `file-sessions` | WorkBuddy `~/.workbuddy/projects/`、Qoder `~/.qoder/projects/` | `<uuid>.jsonl` (+同名 sidecar 目录) | 按文件删 |
| `opencode-db` | DevEco Code、Loomy(`share/opencode`)、ZCode | SQLite `session/message/part/event`，事件溯源 | SQL 级联删 + **VACUUM 收回文件**（dev 库 26GB 的元凶是 `event` 表 240 万行，`aggregate_id` 直挂 session） |
| `vscdb` | Trae/Cursor `User/workspaceStorage/` | 每工作区一目录（会话在云端/内嵌 kv） | 按工作区目录整体删 |
| `file-sessions-dir` | Trae `User/History`、ZCode `artifacts` | 每目录一个会话/产物 | 按目录删 |

## 用法

```bash
node bin/sessionclear.js scan                        # 全景扫描：每个 app 每种存储的会话数/体积/时间范围
node bin/sessionclear.js list --app deveco           # 列会话明细（按最近使用倒序）
node bin/sessionclear.js plan --app deveco --keep-days 14            # 预览：只保留最近14天
node bin/sessionclear.js plan --app workbuddy --keep-last 20
node bin/sessionclear.js clean --app deveco --keep-days 14 --yes     # 真删（默认 dry）
node bin/sessionclear.js clean --app zcode --before 2026-10-01 --yes --backup
```

保留条件三选一/可叠加：`--keep-last N`（最近N个）、`--keep-days N`、`--before YYYY-MM-DD`。

## 安全护栏

1. **默认 dry-run**，`clean` 不带 `--yes` 只打印计划；
2. `--backup`：删除前整树拷贝到 `SessionClear/backups/<日期>/`，SQLite 先 `.bak` 快照；
3. **进程守卫**：目标应用进程在跑时拒写其 SQLite（`selfProtect` 库需 `--force`——如 Loomy 自己的 opencode.db，别把自己聊死了）；
4. 只删 `apps.json` 注册过的路径，不做全盘模糊匹配；
5. 豆包/WorkBuddy 等云端同步型：本地删了登录态还在≠云端删了，README 明说。

## 注册新软件

往 `apps.json` 的 `apps[]` 加条目即可：

```json
{
  "id": "mytool", "name": "MyTool", "exe": ["MyTool.exe"],
  "stores": [
    { "kind": "file-sessions", "path": "{HOME}/.mytool/sessions", "sidecar": true },
    { "kind": "opencode-db", "path": "{HOME}/.mytool/db.sqlite", "vacuum": true }
  ]
}
```

`path` 支持 `{HOME}` 与单层 `*` 通配（如 Loomy 的 `C:/Users/Public/Loomy/*/share/opencode/opencode.db`）。

## 文件结构

```
SessionClear/
├─ apps.json          # 应用注册表（含本机实测的全部真实落点）
├─ bin/sessionclear.js
└─ src/
   ├─ cli.js          # 命令入口 scan/list/plan/clean
   ├─ scanner.js      # 4 种 kind 的会话盘点
   ├─ cleaner.js      # 计划器 + 文件删除 + opencode-db 级联删除/VACUUM
   └─ util.js         # 模板解析/目录计量/tasklist 进程守卫
```
