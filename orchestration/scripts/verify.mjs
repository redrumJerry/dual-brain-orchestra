#!/usr/bin/env node
/**
 * verify.mjs
 * Layer 2c: 读取 task spec + receipt → Ollama 判断验收 → 写 verdict.json
 *
 * Usage: node verify.mjs <task_id>
 *        node verify.mjs <task_id> --receipt <path-to-receipt.json>
 */

import { readFile, writeFile, readdir, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dir = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dir, "../config.json");

const VERIFY_PROMPT = `你是一个任务验收员。请严格根据验收标准判断执行结果是否达标。

验收标准：
{acceptance_criteria}

执行摘要：
{summary}

产出文件列表：
{artifacts}

产出文件内容摘录：
{artifact_excerpts}

请判断执行结果是否满足验收标准。
回复必须是合法 JSON，不加任何其他内容：
{"verdict": "pass", "reason": "原因"} 或 {"verdict": "fail", "reason": "原因"}`;

async function loadConfig() {
  return JSON.parse(await readFile(CONFIG_PATH, "utf8"));
}

async function findReceipt(config, taskId, explicitPath) {
  if (explicitPath) return JSON.parse(await readFile(explicitPath, "utf8"));
  const files = await readdir(config.receipts_dir);
  const match = files.find(f => f.includes(taskId) && f.includes("receipt"));
  if (!match) throw new Error(`No receipt found for task ${taskId}`);
  return JSON.parse(await readFile(join(config.receipts_dir, match), "utf8"));
}

async function findTaskSpec(config, taskId) {
  const candidates = [];

  const receiptFiles = await readdir(config.receipts_dir).catch(() => []);
  for (const file of receiptFiles) {
    if (!file.includes("dispatched")) continue;
    candidates.push(join(config.receipts_dir, file));
  }

  candidates.push(join(__dir, "../task-batch.json"));
  candidates.push(join(__dir, "../test/test-task-batch.json"));

  for (const path of candidates.reverse()) {
    try {
      const doc = JSON.parse(await readFile(path, "utf8"));
      const tasks = Array.isArray(doc.tasks) ? doc.tasks : [];
      const task = tasks.find(t => t.task_id === taskId);
      if (task) return { ...task, batch_id: doc.batch_id || task.batch_id };
    } catch {}
  }

  const inbox = join(config.brain_bus, "inbox");
  const inboxFiles = await readdir(inbox).catch(() => []);
  for (const file of inboxFiles.reverse()) {
    if (!file.includes(taskId)) continue;
    const raw = await readFile(join(inbox, file), "utf8").catch(() => "");
    const task = parseTaskCard(raw, taskId);
    if (task) return task;
  }

  throw new Error(`Task spec not found for ${taskId}`);
}

function parseTaskCard(raw, taskId) {
  const get = (key) => {
    const match = raw.match(new RegExp(`^${key}:\\s*(.*)$`, "m"));
    return match ? match[1].replace(/^"|"$/g, "").trim() : "";
  };
  if (!raw.includes(`task_id: ${taskId}`) && !raw.includes(`id: task-${taskId}`)) return null;
  const titleMatch = raw.match(/^##\s+(.+)$/m);
  const criteriaMatch = raw.match(/## 验收标准\s+([\s\S]*?)(?:\n## |\n?$)/);
  return {
    task_id: taskId,
    batch_id: get("batch_id") || "unknown",
    title: titleMatch ? titleMatch[1].trim() : taskId,
    type: get("type") || "doc",
    acceptance_criteria: get("acceptance_criteria") || (criteriaMatch ? criteriaMatch[1].trim() : ""),
    output_path: get("output_path"),
  };
}

async function callOllama(config, prompt) {
  const res = await fetch(`${config.ollama_url}/api/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ model: config.verify_model, prompt, stream: false }),
  });
  if (!res.ok) throw new Error(`Ollama error: ${res.status}`);
  const data = await res.json();
  return data.response.trim();
}

async function readArtifactExcerpts(receipt) {
  const excerpts = [];
  for (const artifact of receipt.artifacts || []) {
    try {
      const raw = await readFile(artifact, "utf8");
      excerpts.push(`--- ${artifact} ---\n${raw.slice(0, 12000)}`);
    } catch (err) {
      excerpts.push(`--- ${artifact} ---\n[无法读取: ${err.message}]`);
    }
  }
  return excerpts.length ? excerpts.join("\n\n") : "无";
}

async function writeRetryCard(config, spec, receipt, verdict) {
  const inboxDir = join(config.brain_bus, "inbox");
  await mkdir(inboxDir, { recursive: true });
  const retryCount = (verdict.retry_count || 0) + 1;
  const filename = `${new Date().toISOString().slice(0, 10)}-retry-${spec.task_id}-${retryCount}.md`;
  const content = `---
id: retry-${spec.task_id}-${retryCount}
from: verifier
to: codex-harness
topic: four-layer-orchestra
kind: retry-task
status: open
task_id: ${spec.task_id}
batch_id: ${receipt.batch_id || spec.batch_id || "unknown"}
retry_count: ${retryCount}
created_at: ${new Date().toISOString()}
---

## 重做任务：${spec.title}

验收失败原因：
${verdict.reason}

## 原任务说明

${spec.description || ""}

## 验收标准

${spec.acceptance_criteria}

## 期望输出路径

${spec.output_path || "未指定"}
`;
  const outPath = join(inboxDir, filename);
  await writeFile(outPath, content);
  console.log(`[verify] retry card → ${outPath}`);
  return outPath;
}

async function writeStalledCard(config, spec, receipt, verdict) {
  const stalledDir = join(config.brain_bus, "stalled");
  await mkdir(stalledDir, { recursive: true });
  const filename = `${new Date().toISOString().slice(0, 10)}-verify-failed-${spec.task_id}.md`;
  const content = `---
id: verify-failed-${spec.task_id}
from: verifier
to: codex-harness
topic: four-layer-orchestra
kind: verify-failed
status: stalled
task_id: ${spec.task_id}
batch_id: ${receipt.batch_id || spec.batch_id || "unknown"}
created_at: ${new Date().toISOString()}
requires_user_approval: false
---

## 验收失败：${spec.title}

已达到最大重试次数：${config.max_retries}

失败原因：
${verdict.reason}
`;
  const outPath = join(stalledDir, filename);
  await writeFile(outPath, content);
  console.log(`[verify] stalled card → ${outPath}`);
  return outPath;
}

async function main() {
  const taskId = process.argv[2];
  if (!taskId) { console.error("Usage: node verify.mjs <task_id>"); process.exit(1); }

  const receiptFlag = process.argv.indexOf("--receipt");
  const receiptPath = receiptFlag !== -1 ? process.argv[receiptFlag + 1] : null;

  const config = await loadConfig();
  const receipt = await findReceipt(config, taskId, receiptPath);
  const spec = await findTaskSpec(config, taskId);
  const artifactExcerpts = await readArtifactExcerpts(receipt);

  const prompt = VERIFY_PROMPT
    .replace("{acceptance_criteria}", spec.acceptance_criteria)
    .replace("{summary}", receipt.summary)
    .replace("{artifacts}", (receipt.artifacts || []).join("\n"))
    .replace("{artifact_excerpts}", artifactExcerpts);

  console.log(`[verify] calling ${config.verify_model} for task ${taskId}...`);
  const raw = await callOllama(config, prompt);

  let parsed;
  try {
    // strip markdown code fences if model wraps the JSON
    const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
    const cleaned = (fenced ? fenced[1] : raw).trim();
    parsed = JSON.parse(cleaned);
  } catch {
    console.error(`[verify] Ollama returned non-JSON: ${raw}`);
    parsed = { verdict: "fail", reason: `Ollama 返回格式错误: ${raw.slice(0, 100)}` };
  }

  const retryCount = receipt.retry_count || 0;
  const verdict = {
    _schema: "verdict/v1",
    task_id: taskId,
    batch_id: receipt.batch_id,
    receipt_summary: receipt.summary,
    acceptance_criteria: spec.acceptance_criteria,
    verdict: parsed.verdict,
    reason: parsed.reason,
    retry_count: retryCount,
    reviewer_model: config.verify_model,
    reviewed_at: new Date().toISOString(),
  };

  await mkdir(config.receipts_dir, { recursive: true });
  const filename = `${new Date().toISOString().replace(/[:.]/g, "-")}-${taskId}-verdict.json`;
  const outPath = join(config.receipts_dir, filename);
  await writeFile(outPath, JSON.stringify(verdict, null, 2));

  console.log(`[verify] verdict: ${verdict.verdict} — ${verdict.reason}`);
  console.log(`[verify] written → ${outPath}`);

  if (verdict.verdict === "fail") {
    if (retryCount >= config.max_retries) {
      console.log(`[verify] max retries reached (${config.max_retries}), writing stalled card`);
      await writeStalledCard(config, spec, receipt, verdict);
    } else {
      console.log(`[verify] retry ${retryCount + 1}/${config.max_retries} — reason: ${verdict.reason}`);
      await writeRetryCard(config, spec, receipt, verdict);
    }
    process.exit(2);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
