# 双脑自主协作系统 · Dual-Brain AI Orchestration

**中文** | [English](#english)

---

## 中文

### 这是什么

一个让两个 AI 大脑像真实团队一样协作、自主完成任务的编排框架。

- **左脑（Jerry / Codex）**：执行者。写代码、修文件、跑脚本。
- **右脑（Kerri / Claude）**：审查者。校准决策、验收成果、把控边界。

两脑之间通过 **brain-bus** 传递任务卡片，互相不能越权，每个动作都有可审计的 receipt 记录。

```
你说一句话目标
      ↓
右脑分解成任务包 (task-batch.json)
      ↓
任务进入 brain-bus/inbox
      ↓
左脑认领 → 执行 → 写 receipt
      ↓
本地模型验收 (verify.mjs)
      ↓
交付：git commit / PR / 文档
      ↓
记忆索引，下次规划参考
```

### 四层架构

```
┌─────────────────────────────────────┐
│  Layer 1  脑子层                     │
│  左脑 ↔ 右脑  交叉校准、授权任务包    │
└────────────────┬────────────────────┘
                 │ task-batch.json
┌────────────────▼────────────────────┐
│  Layer 2  Agent 自动化层             │
│  2a 任务分发  task-dispatcher.mjs    │
│  2b 执行层    brain-bus-executor     │
│              → 本地模型 / Codex      │
│  2c 验收层    verify.mjs            │
│              → Ollama 本地判断       │
└────────────────┬────────────────────┘
                 │
┌────────────────▼────────────────────┐
│  Layer 3  巡视层（独立工作链）        │
│  patrol.mjs → 健康/死锁/安全扫描     │
└────────────────┬────────────────────┘
                 │ verdict: pass
┌────────────────▼────────────────────┐
│  Layer 4  交付层                     │
│  delivery.mjs → git commit / PR     │
│  memory-indexer.mjs → 向量记忆       │
└─────────────────────────────────────┘
```

### 核心特点

**安全边界优先**
任何触碰宿主机设置、安装包、网络服务的操作都会被标记 `safety_tag: escalate`，自动 stall，等待人工批准。不会有"AI 自己把系统改坏"的情况。

**可审计的完整链路**
每个任务都有：dispatch receipt → executor receipt → verdict → delivery commit。出了问题精确定位到哪一步。

**本地 + 云端混合执行**
- 低复杂度任务 → `qwen3:14b`（本地，快）
- 中等复杂度 → `deepseek-r1:14b`（本地，推理强）
- 高复杂度 → Codex（云端，最强）
- 验收判断 → `gemma4:26b`（本地）

**持久记忆**
完成的任务自动写入向量数据库，下次分解目标时检索历史，避免重复工作。

### 快速开始

```bash
git clone https://github.com/redrumJerry/dual-brain-orchestra
cd dual-brain-orchestra
npm install

# 配置
cp orchestration/config.example.json orchestration/config.json
# 编辑 config.json，填入 Ollama URL 和工作目录

# 启动 brain-bus watchdog
node watchdog.mjs

# 分解一个目标（自然语言输入）
node orchestration/scripts/goal-decomposer.mjs "帮我写一个每天抓取 GitHub trending 并发送摘要的脚本"
```

### 目录结构

```
dual-brain-orchestra/
├── orchestration/
│   ├── scripts/
│   │   ├── task-dispatcher.mjs     # Layer 2a：任务分发
│   │   ├── brain-bus-executor.mjs  # Layer 2b：执行引擎
│   │   ├── verify.mjs              # Layer 2c：本地模型验收
│   │   ├── delivery.mjs            # Layer 4：交付（git/PR）
│   │   ├── patrol.mjs              # Layer 3：健康巡视
│   │   ├── goal-decomposer.mjs     # 目标→任务包分解
│   │   └── memory-indexer.mjs      # 执行历史向量化
│   ├── schemas/                    # task-batch / receipt / verdict schema
│   └── config.example.json
├── brain-bus/
│   └── README.md                   # brain-bus 消息协议说明
├── docs/
│   └── architecture.md
└── README.md
```

### 依赖

- [Ollama](https://ollama.ai) — 本地模型运行时（需要 `gemma4:26b`, `qwen3:14b`, `deepseek-r1:14b`）
- [OpenAI Codex](https://openai.com/codex) — 左脑执行核心
- Node.js 20+

---

## English

### What is this

A framework that lets two AI agents collaborate like a real team — autonomously planning, executing, verifying, and delivering tasks.

- **Left Brain (Jerry / Codex)**: The executor. Writes code, edits files, runs scripts.
- **Right Brain (Kerri / Claude)**: The reviewer. Validates decisions, verifies results, enforces safety boundaries.

The two brains communicate through a **brain-bus** message protocol. Neither can override the other's domain. Every action produces an auditable receipt.

```
You give a one-line goal
        ↓
Right brain decomposes it → task-batch.json
        ↓
Tasks enter brain-bus/inbox
        ↓
Left brain claims → executes → writes receipt
        ↓
Local model verifies (verify.mjs)
        ↓
Delivery: git commit / PR / docs
        ↓
Memory indexed for future planning
```

### Four-Layer Architecture

```
┌─────────────────────────────────────┐
│  Layer 1  Brain Layer               │
│  Left ↔ Right  cross-validate,      │
│  authorize task batches             │
└────────────────┬────────────────────┘
                 │ task-batch.json
┌────────────────▼────────────────────┐
│  Layer 2  Agent Automation          │
│  2a Dispatch   task-dispatcher.mjs  │
│  2b Execute    brain-bus-executor   │
│               → local model / Codex │
│  2c Verify     verify.mjs           │
│               → Ollama local judge  │
└────────────────┬────────────────────┘
                 │
┌────────────────▼────────────────────┐
│  Layer 3  Patrol (independent)      │
│  patrol.mjs → health/deadlock/sec   │
└────────────────┬────────────────────┘
                 │ verdict: pass
┌────────────────▼────────────────────┐
│  Layer 4  Delivery                  │
│  delivery.mjs → git commit / PR     │
│  memory-indexer.mjs → vector DB     │
└─────────────────────────────────────┘
```

### Key Design Principles

**Safety boundaries first**
Any operation touching host settings, package installs, or system services is tagged `safety_tag: escalate` and automatically stalled for human approval. The system cannot break itself.

**Full audit trail**
Every task produces: dispatch receipt → executor receipt → verdict → delivery commit. When something goes wrong, you know exactly which step failed.

**Local + cloud hybrid execution**
- Low complexity → `qwen3:14b` (local, fast)
- Medium complexity → `deepseek-r1:14b` (local, strong reasoning)
- High complexity → Codex (cloud, most capable)
- Verification → `gemma4:26b` (local)

**Persistent memory**
Completed tasks are automatically indexed into a vector database. Future goal decomposition retrieves similar past work, avoiding repeated effort.

### Motivation

Most AI agent frameworks are single-model loops. They plan and execute with the same model, creating confirmation bias and no accountability. This project explores what happens when two models with different strengths and explicit role boundaries work together — more like a human team than a single assistant.

The dual-brain design also enables a natural safety model: the executor cannot approve its own work, and the reviewer cannot execute code. Neither brain can override the other's domain without explicit human authorization.

### Quick Start

```bash
git clone https://github.com/redrumJerry/dual-brain-orchestra
cd dual-brain-orchestra
npm install

# Configure
cp orchestration/config.example.json orchestration/config.json
# Edit config.json with your Ollama URL and workspace path

# Start the brain-bus watchdog
node watchdog.mjs

# Decompose a goal (natural language)
node orchestration/scripts/goal-decomposer.mjs "Build a daily GitHub trending digest script"
```

### Requirements

- [Ollama](https://ollama.ai) — local model runtime (needs `gemma4:26b`, `qwen3:14b`, `deepseek-r1:14b`)
- [OpenAI Codex](https://openai.com/codex) — left-brain executor
- Node.js 20+

### Roadmap

- [ ] Plugin system for custom executors
- [ ] Web UI for task monitoring and approval
- [ ] Multi-workspace support
- [ ] Community executor templates

### License

MIT
