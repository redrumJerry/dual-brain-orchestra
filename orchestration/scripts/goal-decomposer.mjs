#!/usr/bin/env node
/**
 * goal-decomposer.mjs
 * Phase 2 goal -> draft task-batch bridge.
 *
 * Usage:
 *   node goal-decomposer.mjs "用户输入的一句话目标"
 *   node goal-decomposer.mjs "goal" --dry-run
 *
 * This script writes a draft only. It never dispatches tasks automatically.
 */

import { execFile } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { readFile } from "node:fs/promises";

const exec = promisify(execFile);
const __dir = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dir, "../config.json");

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

async function loadConfig() {
  return JSON.parse(await readFile(CONFIG_PATH, "utf8"));
}

async function ensureModel(config, model) {
  if (!model) return;
  if (config.verify_model && model !== config.verify_model) {
    await exec("ollama", ["stop", config.verify_model], { timeout: 15000, maxBuffer: 1024 * 1024 }).catch(() => null);
  }
}

async function stopModel(model) {
  if (!model) return;
  await exec("ollama", ["stop", model], { timeout: 15000, maxBuffer: 1024 * 1024 }).catch(() => null);
}

async function searchHistory(config, goal) {
  try {
    const { stdout } = await exec("node", [join(__dir, "memory-indexer.mjs"), "--search", goal, "--top-k", "5"], {
      cwd: config.ai_chatroom_root,
      timeout: 180000,
      maxBuffer: 1024 * 1024 * 8,
    });
    return stdout.trim();
  } catch (error) {
    return `history_search_unavailable: ${error.message || String(error)}`;
  }
}

function buildPrompt(goal, history) {
  return [
    "你是 AI orchestra 的任务分解器。",
    "把用户的一句话目标拆成 3-5 个可执行子任务，输出必须是合法 JSON，不要 markdown，不要解释。",
    "",
    "约束：",
    "- 不要自动授权执行，只生成 draft task-batch。",
    "- 必须贴着用户目标分解，不要凭空扩展到模型推理、网络协议、数据库、部署等未被目标点名的方向。",
    "- 若目标是 UI/体验问题，优先拆成现状审计、交互逻辑修正、视觉布局改进、移动端验证。",
    "- output_path 不能为空；当前 ai-chatroom 主要文件是 app.js、approve.js、styles.css、server.mjs，报告类输出放 orchestration/outputs/。",
    "- 所有 task_id 用 P2G-001、P2G-002 这种稳定编号。",
    "- type 只能是 code、analysis、doc、research、ops。",
    "- complexity 只能是 low、medium、high、ops、architecture。",
    "- capabilities_required 必须是字符串数组。",
    "- dependencies 只能引用同一批次前面的 task_id。",
    "- 安全/账号/支付/外部安装/不可逆数据风险必须拆成 review 或 ops，并在 acceptance_criteria 写清楚需要人工安全确认。",
    "",
    "输出 JSON 结构：",
    JSON.stringify({
      _schema: "task-batch/v1",
      batch_id: "draft-generated-by-script",
      source: "goal-decomposer",
      created_at: "ISO timestamp",
      authorized_by: "pending-kerri-review",
      original_goal: goal,
      tasks: [
        {
          task_id: "P2G-001",
          title: "short title",
          type: "code",
          complexity: "medium",
          capabilities_required: ["read_existing_code"],
          description: "what to do and constraints",
          dependencies: [],
          acceptance_criteria: "machine-checkable acceptance criteria",
          output_path: "",
        },
      ],
    }, null, 2),
    "",
    "可参考的历史记忆：",
    history || "none",
    "",
    "用户目标：",
    goal,
  ].join("\n");
}

function extractJson(text) {
  const trimmed = String(text || "").trim();
  if (trimmed.startsWith("{")) return JSON.parse(trimmed);
  const start = trimmed.indexOf("{");
  const end = trimmed.lastIndexOf("}");
  if (start >= 0 && end > start) return JSON.parse(trimmed.slice(start, end + 1));
  throw new Error("model_output_missing_json");
}

function normalizeBatch(batch) {
  const typeMap = {
    design: "code",
    ui: "code",
    ux: "analysis",
    review: "analysis",
    test: "analysis",
    testing: "analysis",
  };
  for (const task of batch.tasks || []) {
    const type = String(task.type || "").toLowerCase();
    if (typeMap[type]) task.type = typeMap[type];
    const complexity = String(task.complexity || "").toLowerCase();
    if (complexity === "review") task.complexity = "medium";
    if (!Array.isArray(task.capabilities_required)) task.capabilities_required = [];
    if (!Array.isArray(task.dependencies)) task.dependencies = [];
    if (!Array.isArray(task.depends_on)) task.depends_on = task.dependencies;
    if (task.output_path === undefined) task.output_path = "";
  }
  return batch;
}

function validateBatch(batch) {
  if (!batch || batch._schema !== "task-batch/v1") throw new Error("invalid_schema");
  if (!Array.isArray(batch.tasks) || batch.tasks.length < 3 || batch.tasks.length > 5) {
    throw new Error("tasks_count_must_be_3_to_5");
  }
  const seen = new Set();
  const validTypes = new Set(["code", "analysis", "doc", "research", "ops"]);
  const validComplexity = new Set(["low", "medium", "high", "ops", "architecture"]);
  for (const task of batch.tasks) {
    for (const field of ["task_id", "title", "type", "complexity", "description", "acceptance_criteria", "output_path"]) {
      if (!task[field]) throw new Error(`task_${task.task_id || "unknown"}_missing_${field}`);
    }
    if (!validTypes.has(task.type)) throw new Error(`task_${task.task_id}_invalid_type_${task.type}`);
    if (!validComplexity.has(task.complexity)) throw new Error(`task_${task.task_id}_invalid_complexity_${task.complexity}`);
    if (!Array.isArray(task.capabilities_required)) throw new Error(`task_${task.task_id}_missing_capabilities_required_array`);
    if (!Array.isArray(task.dependencies)) throw new Error(`task_${task.task_id}_missing_dependencies_array`);
    for (const dep of task.dependencies) {
      if (!seen.has(dep)) throw new Error(`task_${task.task_id}_dependency_not_previous_${dep}`);
    }
    seen.add(task.task_id);
  }
}

async function callDeepseek(config, prompt) {
  const model = config.executor_model_reason || "deepseek-r1:14b";
  await ensureModel(config, model);
  const response = await fetch(`${config.ollama_url}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      model,
      prompt,
      stream: false,
      format: "json",
      options: { temperature: 0.1, num_predict: 1800 },
    }),
    signal: AbortSignal.timeout(240000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || `ollama_http_${response.status}`);
  return { model, raw: String(data.response || "") };
}

async function writeReviewCard(config, batch, draftPath, goal) {
  const now = new Date();
  const date = now.toISOString().slice(0, 10);
  const filename = `${date}-left-to-right-decomposition-review-${batch.batch_id}.md`;
  const cardPath = join(config.brain_bus, "inbox", filename);
  const content = `---
id: ${date}-left-to-right-decomposition-review-${batch.batch_id}
from: codex-harness
to: claude-ruflo
topic: four-layer-orchestra
kind: decomposition-review-request
status: open
created_at: ${now.toISOString()}
priority: high
draft_batch_path: ${draftPath}
---

# Decomposition review request

## User goal

${goal}

## Draft task-batch

${draftPath}

~~~json
${JSON.stringify(batch, null, 2)}
~~~

## Request

Kerri，请审查这个 goal decomposition。若接受，回复 accepted；若需要修改，请给出具体任务级修改。不要自动 dispatch。

confidence_level: medium
confidence_method: deepseek-r1:14b generated draft plus local schema validation
confidence_basis: Draft is syntactically valid task-batch JSON and awaits right-brain review before dispatch
unknowns: Whether task ordering matches Kerri's priority judgment
`;
  await writeFile(cardPath, content, "utf8");
  return cardPath;
}

async function main() {
  const goal = process.argv.slice(2).filter((arg) => !arg.startsWith("--")).join(" ").trim();
  if (!goal) {
    console.error('Usage: node goal-decomposer.mjs "user goal" [--dry-run]');
    process.exit(1);
  }

  const config = await loadConfig();
  const history = await searchHistory(config, goal);
  const prompt = buildPrompt(goal, history);
  if (hasFlag("dry-run")) {
    console.log(JSON.stringify({ ok: true, dry_run: true, prompt }, null, 2));
    return;
  }

  const { model, raw } = await callDeepseek(config, prompt);
  const batch = extractJson(raw);
  batch.batch_id = batch.batch_id === "draft-generated-by-script"
    ? `draft-${new Date().toISOString().replace(/[:.]/g, "-")}`
    : batch.batch_id;
  batch.created_at = new Date().toISOString();
  batch.source = "goal-decomposer";
  batch.authorized_by = "pending-kerri-review";
  batch.original_goal = goal;
  normalizeBatch(batch);
  validateBatch(batch);

  const tmpDir = join(config.ai_chatroom_root, "orchestration", "tmp");
  await mkdir(tmpDir, { recursive: true });
  const draftPath = join(tmpDir, `draft-task-batch-${batch.batch_id}.json`);
  await writeFile(draftPath, `${JSON.stringify(batch, null, 2)}\n`, "utf8");
  const reviewCard = await writeReviewCard(config, batch, draftPath, goal);
  await stopModel(model);

  console.log(JSON.stringify({ ok: true, model, draftPath, reviewCard, tasks: batch.tasks.length }, null, 2));
}

main().catch(async (error) => {
  console.error(error);
  process.exit(1);
});
