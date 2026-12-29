# dsh-auto-task

Windows 侧 DSH 的自动任务派发插件：轮询 `handoff/d2w/`，发现新的 `TASK-*.md` 后自动创建一个新会话，并把任务文件内容作为提示词发送给该会话执行。

## 工作方式

1. 轮询 `watchDir`（默认 `<workspaceCwd>/handoff/d2w`）顶层的 `TASK-*.md`；`TASK-template.md` 永远忽略。
2. 读取文件里的状态行（`- 状态: pending`、`status: pending`、front matter 都支持）。状态为 `pending`、`待处理`、`待执行`、`待开始`，或没有写状态的文件，视为待执行；`done` / `running` 等其他状态跳过。
3. 文件内容在同一哈希上稳定 `settleMs`（默认 5 秒）后才处理，避免 Syncthing 还没同步完就读取到半截文件。
4. 为任务创建新的 DSH 会话（属于 `workspaceCwd` 对应的工作区），标题取任务文件的一级标题；领取成功后在 `w2d/claims/TASK-<编号>.json` 写入领取回执（状态 `claimed`），然后发送提示词并更新为 `running`。
5. 提示词包含路径信息、执行约束（不改 `d2w`、结果写 `w2d`、Windows 上用 PowerShell 7）以及任务文件全文。
6. 已提交记录保存在本地状态文件（默认 `%USERPROFILE%\.dsh\auto-task-state.json` 或 `$DSH_HOME/auto-task-state.json`），DSH 重启后不会重复创建会话。
7. 如果创建会话后提示词投递失败，会复用同一个会话和同一个 `requestId` 按退避时间重试，不会重复新建会话；回执保留 `claimed` 和 `lastError`。
8. 监听会话的 `turn/end`：正常结束把状态和回执更新为 `done`；错误、取消、超限等更新为 `failed` 并记录 `reasonKind` / `lastError`。

## 任务状态与领取回执

每个被领取的任务都会在 Windows 的 `w2d/claims/` 生成一份回执（同步回 Debian），文件名与任务文件对应：

- 任务：`TASK-001.md`
- 领取回执：`w2d/claims/TASK-001.json`

回执字段：

```json
{
  "schemaVersion": 1,
  "taskId": "001",
  "taskFile": "TASK-001.md",
  "contentHash": "sha256...",
  "status": "claimed | running | done | failed",
  "host": "windows-hostname",
  "sessionId": "session-...",
  "sessionTitle": "TASK-001 标题",
  "requestId": "...",
  "attempts": 0,
  "lastError": null,
  "reasonKind": "completed",
  "claimedAt": "...",
  "submittedAt": "...",
  "finishedAt": "...",
  "updatedAt": "..."
}
```

状态流转：`claimed`（已建会话）→ `running`（提示词已入队）→ `done` / `failed`（会话 turn/end）。
如果提示词投递失败，状态停在 `claimed` 并记录 `attempts` / `lastError`，稍后用同一会话重试。

## 任务文件约定

- 位置：`<harness>/handoff/d2w/TASK-<编号>.md`（只扫描顶层，不递归子目录）。
- 状态：建议保留 `- 状态: pending`；执行完成后由人/Debian 改掉或移到 `d2w/archives/`。
- 每个任务文件最多自动处理一次。已提交后再修改同名文件不会再次执行；需要重跑请换新文件名（如 `TASK-002.md`）。
- 任务文件内容会被完整发给会话；通常按现有 `TASK-template.md` 的格式写即可。
- 结果与回执按提示词里的路径写到 `w2d`，不要写 `d2w`（它在 Windows 是只读接收目录）。
- 插件写出的领取回执在 `w2d/claims/TASK-<编号>.json`；Debian 侧可直接查看它确认领取与完成状态。
- 任务完成后（`done` / `failed`），同名任务文件不会再自动创建会话；重跑需要新的文件名。

## 配置

可在 profile 的 `cordis.patch.yml` 中用 `id: auto-task` 覆盖：

```yaml
- id: auto-task
  name: dsh-auto-task
  config:
    workspaceCwd: C:\workspace
    watchDir: C:\workspace\handoff\d2w
```

其他字段：

| 字段 | 默认值 | 说明 |
|---|---|---|
| `enabled` | `true` | 设为 `false` 可关闭轮询 |
| `workspaceCwd` | `process.cwd()` | 会话所属工作区/目录；Windows 上建议显式写 `C:\workspace` |
| `watchDir` | `<workspaceCwd>/handoff/d2w` | 任务文件扫描目录 |
| `stateFile` | `<DSH_HOME 或 ~/.dsh>/auto-task-state.json` | 去重状态文件 |
| `claimsDir` | `<handoff>/w2d/claims` | 领取回执输出目录 |
| `machineName` | 主机名 | 写入回执的机器名 |
| `pollIntervalMs` | `5000` | 扫描间隔（最小 1000） |
| `settleMs` | `5000` | 文件内容稳定等待时间 |
| `maxTasksPerScan` | `5` | 单次扫描最多处理的待执行任务数 |
| `promptTimeoutMs` | `60000` | 提示词入队超时 |
| `clientTimeZone` | `Asia/Shanghai` | 随提示词发送的时区 |

## 安装

在 Windows DSH 中把本插件源码目录（例如 `C:\src\dsh-auto-task`）以链接方式安装（`link:`），并在 profile patch 里加上上面的 `auto-task` 配置条目；如果 `cordis.patch.windows.yml` 已包含该条目，合并进去即可。

依赖：

- DSH ≥ 0.3.0-rc.2 且 < 0.5.0
- Host 服务 `sessionController`（DSH Web / Desktop 标准组合均提供）

## 本地测试

```bash
cd dsh-auto-task
node --test
```

## 已知限制

- 没有独立 UI 卡片；通过配置和 DSH 日志观察运行情况（日志前缀 `[auto-task]`）。
- 状态文件损坏时插件会停止自动派发（避免重复创建会话），需要修复或删除状态文件后重启。
- 只支持新建会话；不会向已有会话追加任务。
- 受 DSH 的 `sessionController.create` 默认 preset 影响：如果默认 preset 权限较低，自动会话可能需要手动批准。
