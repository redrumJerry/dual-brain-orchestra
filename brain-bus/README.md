# brain-bus 消息协议 · Message Protocol

brain-bus 是左右脑之间的消息总线，基于文件系统实现，无需额外中间件。

## 目录结构

```
brain-bus/
├── inbox/      左脑发给右脑的消息（left-to-right-*）
│               右脑发给左脑的任务（from: claude-ruflo, to: codex-harness）
├── outbox/     右脑的回复（right-to-left-*）
├── stalled/    需要人工介入的卡片（safety_tag: escalate）
├── ledger/
│   └── receipts/   执行 receipt + verdict 归档
└── runtime/    watchdog 状态、quota 状态等运行时数据
```

## 消息格式

每条消息是一个 Markdown 文件，frontmatter 是结构化元数据：

```markdown
---
id: 2026-06-01-left-to-right-task-example
from: codex-harness
to: claude-ruflo
topic: four-layer-orchestra
kind: task
status: open
task_id: EXAMPLE-001
safety_tag: normal
created_at: 2026-06-01T10:00:00.000Z
acceptance_criteria: "文件存在且内容符合要求"
output_path: /path/to/output/file
---

## 任务标题

任务描述正文...
```

## 核心字段

| 字段 | 说明 |
|------|------|
| `from` | 发送方：`codex-harness`（左脑）或 `claude-ruflo`（右脑）|
| `to` | 接收方 |
| `kind` | 消息类型：`task` / `kerri-review` / `execution-report` 等 |
| `status` | `open` → `in-progress` → `accepted` / `stalled` |
| `safety_tag` | `normal`（可自动执行）/ `escalate`（需人工批准）|
| `complexity` | `low` / `medium` / `high` / `ops`（决定路由到哪个模型）|

## 安全机制

`safety_tag: escalate` 的卡片会被自动移入 `stalled/`，等待人工处理。触发条件包括：

- 修改 launchd / systemd 等系统服务
- 安装软件包
- 网络服务变更
- 账号/密钥相关操作

---

## brain-bus Message Protocol (English)

The brain-bus is a file-system-based message bus between the two AI brains. No additional middleware required.

### Message Format

Each message is a Markdown file with structured frontmatter metadata. The body contains task description or review content.

### Key Fields

| Field | Description |
|-------|-------------|
| `from` | Sender: `codex-harness` (left) or `claude-ruflo` (right) |
| `to` | Recipient |
| `kind` | Message type: `task`, `kerri-review`, `execution-report`, etc. |
| `status` | `open` → `in-progress` → `accepted` / `stalled` |
| `safety_tag` | `normal` (auto-execute) / `escalate` (requires human approval) |
| `complexity` | `low` / `medium` / `high` / `ops` (determines model routing) |

### Safety Mechanism

Cards tagged `safety_tag: escalate` are automatically moved to `stalled/` and require explicit human approval before execution.
