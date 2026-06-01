#!/usr/bin/env node
/**
 * task-dispatcher.mjs
 * Layer 2a: 读取 task-batch.json → 创建 Agent Kanban 卡片 → 写 dispatch receipt
 *
 * Usage: node task-dispatcher.mjs <path-to-task-batch.json>
 */

import { readFile, writeFile, mkdir, readdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dir = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dir, "../config.json");

async function loadConfig() {
  return JSON.parse(await readFile(CONFIG_PATH, "utf8"));
}

async function writeReceipt(config, batch, batchPath, results) {
  await mkdir(config.receipts_dir, { recursive: true });
  const filename = `${new Date().toISOString().replace(/[:.]/g, "-")}-${batch.batch_id}-dispatched.json`;
  const path = join(config.receipts_dir, filename);
  await writeFile(path, JSON.stringify({
    _schema: "dispatch-receipt/v1",
    batch_id: batch.batch_id,
    batch_path: batchPath,
    source: batch.source,
    authorized_by: batch.authorized_by,
    dispatched_at: new Date().toISOString(),
    tasks: batch.tasks,
    results,
  }, null, 2));
  console.log(`[dispatch] receipt written → ${path}`);
  return path;
}

async function tryAgentKanbanEndpoint(config, task) {
  if (!config.agent_kanban_port) return null;

  const base = `http://127.0.0.1:${config.agent_kanban_port}`;
  const payload = {
    title: task.title,
    description: task.description,
    task_id: task.task_id,
    batch_id: task.batch_id,
    type: task.type,
    complexity: task.complexity || "",
    capabilities_required: task.capabilities_required || [],
    dependencies: task.dependencies || task.depends_on || [],
    acceptance_criteria: task.acceptance_criteria,
    output_path: task.output_path || null,
    source: "four-layer-orchestra",
  };
  const endpoints = config.agent_kanban_endpoints || ["/api/tasks", "/api/cards", "/tasks", "/cards"];

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(`${base}${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(2500),
      });
      if (!res.ok) continue;
      const body = await res.text();
      return {
        task_id: task.task_id,
        status: "dispatched",
        target: "agent-kanban",
        endpoint: `${base}${endpoint}`,
        response: body.slice(0, 500),
      };
    } catch {}
  }

  return null;
}

async function createAgentKanbanCard(config, task) {
  const kanbanResult = await tryAgentKanbanEndpoint(config, task);
  if (kanbanResult) {
    console.log(`[dispatch] task ${task.task_id} → ${kanbanResult.endpoint}`);
    return kanbanResult;
  }

  const fallbackPath = join(config.brain_bus, "inbox", `${new Date().toISOString().slice(0, 10)}-task-${task.task_id}.md`);
  const content = `---
id: task-${task.task_id}
from: claude-ruflo
to: codex-harness
topic: four-layer-orchestra
kind: task
status: open
task_id: ${task.task_id}
batch_id: ${task.batch_id || "unknown"}
type: ${task.type}
output_path: ${task.output_path || ""}
created_at: ${new Date().toISOString()}
acceptance_criteria: "${task.acceptance_criteria}"
complexity: ${task.complexity || ""}
capabilities_required: ${JSON.stringify(task.capabilities_required || [])}
dependencies: ${JSON.stringify(task.dependencies || task.depends_on || [])}
depends_on: ${JSON.stringify(task.depends_on || task.dependencies || [])}
---

## ${task.title}

${task.description}

## 验收标准

${task.acceptance_criteria}

## 期望输出路径

${task.output_path || "未指定"}
`;
  await mkdir(dirname(fallbackPath), { recursive: true });
  await writeFile(fallbackPath, content);
  console.log(`[dispatch] task ${task.task_id} → ${fallbackPath}`);
  return { task_id: task.task_id, status: "dispatched", target: "brain-bus", path: fallbackPath };
}

async function taskHasActiveCard(config, taskId) {
  const dirs = [join(config.brain_bus, "inbox"), join(config.brain_bus, "stalled")];
  for (const dir of dirs) {
    const names = await readdir(dir).catch(() => []);
    for (const name of names) {
      if (!name.endsWith(".md")) continue;
      const raw = await readFile(join(dir, name), "utf8").catch(() => "");
      if (raw.includes(`task_id: ${taskId}`)) return true;
    }
  }
  return false;
}

async function taskIsDone(config, taskId) {
  const files = await readdir(config.receipts_dir).catch(() => []);
  for (const file of files) {
    if (!file.endsWith(".json") || !file.includes(taskId) || !file.includes("receipt")) continue;
    try {
      const receipt = JSON.parse(await readFile(join(config.receipts_dir, file), "utf8"));
      if (receipt.task_id === taskId && receipt.status === "done") return true;
    } catch {}
  }
  return false;
}

async function main() {
  const batchPath = process.argv[2];
  if (!batchPath) {
    console.error("Usage: node task-dispatcher.mjs <path-to-task-batch.json>");
    process.exit(1);
  }

  const config = await loadConfig();
  const batch = JSON.parse(await readFile(batchPath, "utf8"));

  console.log(`[dispatch] batch ${batch.batch_id} — ${batch.tasks.length} task(s)`);

  const results = [];
  for (const task of batch.tasks) {
    const dependencies = task.dependencies || task.depends_on || [];
    if (await taskIsDone(config, task.task_id)) {
      console.log(`[dispatch] task ${task.task_id} already done — skipping`);
      results.push({ task_id: task.task_id, status: "skipped", reason: "already_done" });
      continue;
    }
    if (await taskHasActiveCard(config, task.task_id)) {
      console.log(`[dispatch] task ${task.task_id} already has active card — skipping`);
      results.push({ task_id: task.task_id, status: "skipped", reason: "active_card_exists" });
      continue;
    }
    const unmet = [];
    for (const dep of dependencies) {
      if (!(await taskIsDone(config, dep))) unmet.push(dep);
    }
    if (unmet.length) {
      console.log(`[dispatch] task ${task.task_id} deferred — unmet dependencies: ${unmet.join(", ")}`);
      results.push({ task_id: task.task_id, status: "deferred", unmet_dependencies: unmet });
      continue;
    }
    try {
      const result = await createAgentKanbanCard(config, { ...task, batch_id: batch.batch_id });
      results.push(result);
    } catch (err) {
      console.error(`[dispatch] task ${task.task_id} failed: ${err.message}`);
      results.push({ task_id: task.task_id, status: "failed", error: err.message });
    }
  }

  await writeReceipt(config, batch, batchPath, results);
  const failed = results.filter(r => r.status === "failed").length;
  console.log(`[dispatch] done — ${results.length - failed} ok, ${failed} failed`);
}

main().catch(err => { console.error(err); process.exit(1); });
