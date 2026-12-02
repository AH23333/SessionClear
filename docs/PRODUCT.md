# SessionClear 产品与技术文档

> 版本 0.2.0 · 2026-12-01 立项。本文是架构与接口的**设计正本**，随功能演进更新；施工日志见 `HANDOVER.md`，血泪教训见 `PITFALLS.md`。

## 1. 产品定位

**给用户自己用的 AI IDE / Agent 会话数据「档案馆 + 焚毁台」。**

- 动机：各类 agent 软件（Qoder / DevEco Code / Loomy / ZCode / WorkBuddy / Trae / Cursor / Claude 系 CLI …）把会话散落在用户主目录的各个隐藏角落，卸载不清理、越积越胖（本机实例：DevEco 单库 26GB）。
- 原则：**看得见 → 选得中 → 删不掉不该删的**。三态分离：扫描（只读）/ 计划（预览）/ 焚毁（执行 + 确认 token）。
- 硬约束：零第三方依赖（npm 装不动也算环境健壮）；Node ≥ 23（用内置 `node:sqlite`）；数据主权本地，不联网。

## 2. 存储模型（本项目最重要的领域知识）

agent 会话落盘只见到五种形态，全部来自盘上逆向实测：

| kind | 特征 | 实例 | 删除语义 |
|---|---|---|---|
| `file-sessions` | `projects/<ws>/<uuid>.jsonl` + `<uuid>/` sidecar 子目录 | Qoder、WorkBuddy | 删文件+同名目录；WorkBuddy 需级联 `workbuddy.db sessions` 行 |
| `opencode-db` | SQLite：`session/message/part/event…`，opencode 血统 | DevEco Code、Loomy、ZCode、OpenCode | SQL 级联删 + VACUUM；**event 表 `aggregate_id` 直指 session id，是体积大头** |
| `vscdb` | VSCode 式 `User/workspaceStorage/<hash>/state.vscdb` | Trae CN、Cursor、VS Code | 按工作区目录整体删（**仅列有聊天证据的工作区**，会话细粒度在云端/kv 不可靠） |
| `file-sessions-dir` | 每目录=一次会话/产物，mtime=时间；`unit:'file'` 时一个文件=一会话 | Trae History、ZCode artifacts、`.claude` 类、DSH(zstd) | 删目录/文件 |
| `json-array` | 单个 json 文件内数组=多会话 | MarsCode chat_histories | 显示按会话、**删除粒度=整文件**（sharedTarget 警告） |

```mermaid
flowchart LR
    subgraph 注册表
        AJ[apps.json<br>已知应用语义]
        AAJ[apps.auto.json<br>自动发现落盘]
    end
    subgraph core [src/ 核心库（CLI 与 UI 共用）]
        DISC[discover.js<br>签名探测]
        SCAN[scanner.js<br>四类适配器]
        CLN[cleaner.js<br>plan+分批事务删除]
    end
    subgraph 宿主
        CLI[bin/sessionclear.js]
        SRV[server/server.js<br>HTTP+任务队列]
        WRK[src/job-worker.js<br>每任务一子进程]
    end
    WEB[web/ 档案柜 UI] --> SRV --> WRK --> SCAN --> CLN
    CLI --> SCAN
    WRK --> DISC
    DISC --> SCAN
    SCAN --> AJ
    DISC --> AAJ
```

## 3. 安全模型（不可妥协项）

1. **默认只读**：`scan`/`list`/CLI plan/UI 预览都不写盘；执行必须 CLI `--yes` 或 UI「焚毁单」输入 `DELETE` 确认 token。
2. **进程守卫**：目标应用进程存活 → 拒绝写其 SQLite（`tasklist` CSV 探测，4s TTL）；`selfProtect` 存储（Loomy 自己的库）需 `--force`。
3. **备份闸门**：`--backup` 文件先复制 `backups/`；sqlite 整库快照（仅主文件，wal 存在会拒绝）。
4. **VACUUM 空间闸门**：压实前检查所在盘剩余空间 ≥ 库大小 ×1.08 + 300MB，不足只删不压，**绝不写爆磁盘**。
5. **注册路径白名单**：删除只发生在注册表/发现器给出的目标内；发现器有名称黑名单（Microsoft/Packages/Temp/系统目录）。
6. 云端同步型（豆包/Trae）在 UI 明示「本地删≠云端删」——不装能管云端。

## 4. 接口

### CLI（既有）
`scan | list | plan | clean | export | prune | search` + `--app --keep-last --keep-days --before --ids --days --query --backup --yes --force --verbose --home`

`export`：把选中会话（`--ids` 或 keep 过滤集）导出为可读档案到 `exports/<日期>/<kind-xxxx>/`——file-sessions 复制 jsonl+sidecar manifest，opencode-db 逐会话 dump session/message/part 行，json-array 抽选中条目，目录型整目录复制。只读源数据，**应用运行中也能导**。

### HTTP（`node server/server.js`，默认 http://127.0.0.1:53129）
| 方法/路径 | 语义 |
|---|---|
| `GET /api/overview` | 缓存的检出结果；无缓存时自动触发扫描并返回 202 pending |
| `POST /api/scan[?quick=1]` | 强制重扫（quick=跳过全量发现器） |
| `GET /api/sessions?app=&store=` | 异步 job → 轮询取明细 |
| `POST /api/delete` `{app,store,ids[],backup,force,confirm:"DELETE"}` | 确认 token 不符直接 400 |
| `POST /api/delete-multi` `{groups:[{appId,store,ids[]}],backup,exportFirst,force,confirm:"DELETE"}` | 跨应用批量删除（搜索圈定→处置闭环的后端；每组独立进程守卫） |
| `POST /api/export` `{app,store,ids[]}` | 只读导出到 exports/，无需 token |
| `POST /api/peek` `{app,store,id}` | 会话内容时间线预览（只读，detached 不占 busy 闸，可与扫描并行） |
| `POST /api/search` `{query, app?}` | 跨会话全文检索（只读，detached；多词 AND，命中=会话×角色×片段，上限 250 处/每会话 3 处，带扫描进度回调） |
| `POST /api/shrink` `{app,store,ids[]}` | base64/data-URI 冗余载荷估算（只算不写；实际瘦身未启用） |
| `GET/POST /api/settings` | `{autoScan, intervalMin}` 持久化 `.cache/settings.json`，驱动定时扫描调度 |
| `POST /api/prune` `{days,apply,confirm:"PRUNE"}` | 备份/导出区日期目录老化（只认 `YYYY-MM-DD` 名） |
| `GET /api/jobs/:id` | 进度/结果（phase: backup→rows/files→vacuum） |

单任务串行（VACUUM 26GB 可能数分钟），重活全部丢子进程 worker，HTTP 服务不阻塞。

## 5. 会话标题可读化（v0.2 特性）

「看不见内容就不敢删」——四类来源统一收敛到 `label`（标题）+ `extra`（路径/工作区副行）：

| 存储 | 标题来源 | 兜底链 |
|---|---|---|
| file-sessions | 元数据库 `sessions.title/custom_title`（WorkBuddy） | jsonl 首行 `summary` → 首条 user 文本（含 Codex `response_item` 形制）→ `工作区/文件名` |
| opencode-db | `session.title` | 泛型名检测（同 title>60%）→ 首条 user text part → id |
| vscdb | kv 三源轮询：`chat.ChatSessionStore.index` / `interactive.sessions` / `memento/interactive-session` | `chatSessions/*.json`（customTitle→末条 request message）→ **解码后的工作区路径** |
| file-sessions-dir | —（目录名即语义；unit:'file' 时文件名+store 语义前缀） | 目录名 |

## 6. 同类项目对照（详见 PITFALLS F 节）

cc-clean（字段瘦身）/ chc（活跃警告已吸收）/ ai-data-extractor（导出）/ Skiff（重壳）。
**差异化**：零依赖、四类存储统一建模、中文生态 agent 覆盖（WorkBuddy/ZCode/CodeArts/DevEco/OpenCode 独立版）、删除三重护栏（dry 默认 + 抄写 DELETE + 进程/selfProtect 闸）。

## 7. 自动发现（discover.js）

对 HOME、AppData 三处、`.local/share`、ProgramData、Documents 的第一层候选目录探三种签名：
A `**/*.jsonl`≥2 → file-sessions（限制采样上限防爆走）；B `*.db` 只读打开含 `session`+时间列 → opencode-db；C `User/workspaceStorage/*/state.vscdb` → vscdb。
命中者带 `auto:` 前缀 id 与「自动发现」标；命中注册表路径前缀的跳过（防重复）。

## 8. 已知边界 / Roadmap

- workbuddy `workspace/sessions`（2.4 万小文件 kv）未建模为会话，只暴露 projects——待逆向其会话树语义。
- vscdb 无法单会话删除（会话在 sqlite kv + 云端）；UI 标「按工作区整删」。
- 未做定时自动清理（建议先观察一段时间误伤率）。
- Roadmap（调研驱动）：字段级无损瘦身（cc-clean 式，处理单条大会话内图片/输出）——未做；~~删除前导出 JSONL 归档~~ **✅ v0.3 已上线（exporter.js + UI 焚毁单默认勾选先导出）**；~~`backups/`+`exports/` 7 天自动老化~~ **✅ v0.3 prune（日期名目录闸 + PRUNE token）**；~~DevEco 26GB 库的 VACUUM 磁盘不足时引导分批~~ **✅ v0.3 into-swap 异盘换轨（rename→copy→drop 崩溃安全窗口）**。
