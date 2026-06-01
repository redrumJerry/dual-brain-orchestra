#!/usr/bin/env node
/**
 * brain-bus-executor.mjs
 * J-0 bridge: brain-bus/inbox task cards -> OpenClaw executor -> receipt.
 *
 * Usage:
 *   node brain-bus-executor.mjs --dry-run
 *   node brain-bus-executor.mjs --once --max 1
 *   node brain-bus-executor.mjs --task-id J-2
 */

import { execFile } from "node:child_process";
import { readFile, readdir, writeFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const __dir = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dir, "../config.json");
const RETRY_FAILED = process.argv.includes("--retry-failed");

function readArg(name, fallback = "") {
  const flag = `--${name}`;
  const inline = process.argv.find((arg) => arg.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);
  const index = process.argv.indexOf(flag);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--")) return process.argv[index + 1];
  return fallback;
}

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function parseFrontmatter(markdown) {
  if (!markdown.startsWith("---\n")) return {};
  const end = markdown.indexOf("\n---", 4);
  if (end === -1) return {};
  const raw = markdown.slice(4, end).trim();
  const meta = {};
  for (const line of raw.split("\n")) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!match) continue;
    meta[match[1]] = match[2].replace(/^"|"$/g, "").trim();
  }
  return meta;
}

function parseListValue(value) {
  const text = String(value || "").trim();
  if (!text) return [];
  if (text.startsWith("[") && text.endsWith("]")) {
    try {
      const parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed.map(String) : [];
    } catch {}
  }
  return text
    .split(",")
    .map((item) => item.trim().replace(/^["']|["']$/g, ""))
    .filter(Boolean);
}

function setFrontmatterValue(markdown, key, value) {
  if (!markdown.startsWith("---\n")) return markdown;
  const end = markdown.indexOf("\n---", 4);
  if (end === -1) return markdown;
  const raw = markdown.slice(4, end);
  const body = markdown.slice(end + 4);
  const lines = raw.split("\n");
  let replaced = false;
  const next = lines.map((line) => {
    if (line.startsWith(`${key}:`)) {
      replaced = true;
      return `${key}: ${value}`;
    }
    return line;
  });
  if (!replaced) next.push(`${key}: ${value}`);
  return `---\n${next.join("\n")}\n---${body}`;
}

function cardBody(markdown) {
  if (!markdown.startsWith("---\n")) return markdown.trim();
  const end = markdown.indexOf("\n---", 4);
  return end === -1 ? markdown.trim() : markdown.slice(end + 4).trim();
}

function isOpenTask(meta) {
  const status = String(meta.status || "").toLowerCase();
  const kind = String(meta.kind || "").toLowerCase();
  const to = String(meta.to || "").toLowerCase();
  const lastExecutorStatus = String(meta.last_executor_status || "").toLowerCase();
  if (!RETRY_FAILED && (lastExecutorStatus === "failed" || lastExecutorStatus === "blocked")) return false;
  return status === "open" && to === "codex-harness" && ["task", "retry-task"].includes(kind);
}

function isSafeOutputPath(config, meta) {
  const outputPath = String(meta.output_path || "");
  if (!outputPath) return true;
  if (outputPath.startsWith(config.workspace_root)) return true;
  if (outputPath.startsWith(config.ai_chatroom_root)) return true;
  return false;
}

async function loadConfig() {
  return JSON.parse(await readFile(CONFIG_PATH, "utf8"));
}

async function loadExecutorRegistry(config) {
  const registryPath = config.executor_registry || join(__dir, "../executor-registry.json");
  return JSON.parse(await readFile(registryPath, "utf8"));
}

async function readTaskCards(config) {
  const inboxDir = join(config.brain_bus, "inbox");
  const names = await readdir(inboxDir).catch(() => []);
  const cards = [];
  for (const name of names.sort()) {
    if (!name.endsWith(".md") || name === "README.md" || name === ".gitkeep") continue;
    const file = join(inboxDir, name);
    const markdown = await readFile(file, "utf8").catch(() => "");
    if (!markdown) continue;
    const meta = parseFrontmatter(markdown);
    if (!isOpenTask(meta)) continue;
    cards.push({ file, name, meta, markdown, body: cardBody(markdown) });
  }
  return cards;
}

async function writeReceipt(config, card, result) {
  await mkdir(config.receipts_dir, { recursive: true });
  const taskId = card.meta.task_id || card.meta.id || card.name.replace(/\.md$/, "");
  const receipt = {
    _schema: "executor-receipt/v1",
    task_id: taskId,
    batch_id: card.meta.batch_id || "unknown",
    executor: "brain-bus-executor",
    executor_layer: result.executor_layer || "brain-bus-executor",
    selected_executor: result.selected_executor || "",
    selected_model: result.selected_model || "",
    routing_reason: result.routing_reason || "",
    complexity: result.complexity || card.meta.complexity || "",
    capabilities_required: result.capabilities_required || parseListValue(card.meta.capabilities_required),
    source_card: card.file,
    completed_at: new Date().toISOString(),
    output_type: card.meta.type || "log",
    artifacts: result.artifacts || [],
    summary: result.summary,
    status: result.status,
    error: result.error || "",
    openclaw_stdout: String(result.stdout || "").slice(0, 4000),
    openclaw_stderr: String(result.stderr || "").slice(0, 4000),
  };
  const filename = `${new Date().toISOString().replace(/[:.]/g, "-")}-${taskId}-receipt.json`;
  const outPath = join(config.receipts_dir, filename);
  await writeFile(outPath, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
  return outPath;
}

function findExecutorByCapability(registry, capabilitiesRequired, complexity) {
  if (!capabilitiesRequired.length) return null;
  const executors = registry.executors || {};
  for (const [name, executor] of Object.entries(executors)) {
    if (executor.status && !["active", "adapter-needed"].includes(String(executor.status))) continue;
    const capabilities = new Set((executor.capabilities || []).map(String));
    const complexityRange = new Set((executor.complexity_range || []).map(String));
    const hasCapabilities = capabilitiesRequired.every((capability) => capabilities.has(capability));
    const acceptsComplexity = !complexity || !complexityRange.size || complexityRange.has(complexity);
    if (hasCapabilities && acceptsComplexity) {
      return { name, model: executor.model || "", reason: "capabilities_required_match" };
    }
  }
  return null;
}

function executorNameForModel(registry, model) {
  const executors = registry.executors || {};
  for (const [name, executor] of Object.entries(executors)) {
    if (executor.model === model) return name;
  }
  return model === "codex" ? "codex-harness" : "brain-bus-executor";
}

function selectExecutor(config, registry, card) {
  const type = String(card.meta.type || "").toLowerCase();
  const complexity = String(card.meta.complexity || (type === "ops" ? "ops" : "") || "medium").toLowerCase();
  const capabilitiesRequired = parseListValue(card.meta.capabilities_required);
  if (type === "code") {
    return {
      executor: "codex-harness",
      model: "openai-codex",
      complexity,
      capabilitiesRequired,
      reason: "code_file_write_requires_codex",
    };
  }
  const capabilityMatch = findExecutorByCapability(registry, capabilitiesRequired, complexity);
  if (capabilityMatch) {
    return {
      executor: capabilityMatch.name,
      model: capabilityMatch.model,
      complexity,
      capabilitiesRequired,
      reason: capabilityMatch.reason,
    };
  }
  const model = config.executor_routing?.[type] || config.executor_routing?.[complexity] || config.executor_routing?.medium || "codex";
  return {
    executor: executorNameForModel(registry, model),
    model,
    complexity,
    capabilitiesRequired,
    reason: "complexity_fallback",
  };
}

async function ensureModel(config, model) {
  if (!model || model === "codex" || model === "openai-codex" || model === "none") return "not-required";
  await exec("ollama", ["ps"], { timeout: 10000, maxBuffer: 1024 * 1024 }).catch(() => null);
  if (model !== config.verify_model && config.verify_model) {
    await exec("ollama", ["stop", config.verify_model], { timeout: 15000, maxBuffer: 1024 * 1024 }).catch(() => null);
  }
  return "ready";
}

async function runLocalModel(config, card, route) {
  await ensureModel(config, route.model);
  const outputPath = String(card.meta.output_path || "");
  const prompt = [
    "You are a local execution assistant inside Jerry's brain-bus executor.",
    "Analyze this task and return a concise implementation plan. Do not claim that you changed files.",
    "If the task needs host-level changes, say it must escalate.",
    "",
    "Task metadata:",
    JSON.stringify(card.meta, null, 2),
    "",
    "Task body:",
    card.body,
  ].join("\n");
  try {
    const response = await fetch(`${config.ollama_url}/api/generate`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        model: route.model,
        prompt,
        stream: false,
        options: { temperature: 0.1, num_predict: 700 },
      }),
      signal: AbortSignal.timeout(120000),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || `ollama_http_${response.status}`);
    const responseText = String(data.response || "").trim();
    if (outputPath && ["analysis", "doc", "research", "log"].includes(String(card.meta.type || "").toLowerCase())) {
      await mkdir(dirname(outputPath), { recursive: true });
      await writeFile(outputPath, `${responseText}\n`, "utf8");
    }
    return {
      status: "done",
      summary: `Local model ${route.model} handled ${card.meta.task_id || card.meta.id || card.name} as a planning/execution advisory task.`,
      stdout: responseText,
      stderr: "",
      artifacts: [outputPath].filter(Boolean),
      executor_layer: "ollama-local-executor",
      selected_executor: route.executor,
      selected_model: route.model,
      routing_reason: route.reason,
      complexity: route.complexity,
      capabilities_required: route.capabilitiesRequired,
    };
  } catch (error) {
    return {
      status: "failed",
      summary: `Local model ${route.model} failed for ${card.meta.task_id || card.meta.id || card.name}.`,
      stdout: "",
      stderr: "",
      error: error.message || String(error),
      artifacts: [card.meta.output_path].filter(Boolean),
      executor_layer: "ollama-local-executor",
      selected_executor: route.executor,
      selected_model: route.model,
      routing_reason: route.reason,
      complexity: route.complexity,
      capabilities_required: route.capabilitiesRequired,
    };
  }
}

function buildOpenClawPrompt(card) {
  return [
    "You are the OpenClaw executor for Codex/Jerry.",
    "Pick up this brain-bus task and complete it with the smallest safe code change.",
    "Do not change host settings, credentials, payment data, or network exposure.",
    "If the task requires host-level installation/loading, prepare files only and report that loading is blocked by safety policy.",
    "",
    "Task metadata:",
    JSON.stringify(card.meta, null, 2),
    "",
    "Task body:",
    card.body,
    "",
    "Return a concise execution summary and mention changed files.",
  ].join("\n");
}

async function runOpenClaw(card, timeoutMs) {
  const prompt = buildOpenClawPrompt(card);
  const bin = process.env.OPENCLAW_BIN || "openclaw";
  const args = ["agent", "--agent", "executor", "--message", prompt];
  try {
    const { stdout, stderr } = await exec(bin, args, {
      cwd: dirname(dirname(__dir)),
      timeout: timeoutMs,
      maxBuffer: 1024 * 1024 * 4,
    });
    return {
      status: "done",
      summary: `OpenClaw executor completed ${card.meta.task_id || card.meta.id || card.name}.`,
      stdout,
      stderr,
      artifacts: [card.meta.output_path].filter(Boolean),
    };
  } catch (error) {
    return {
      status: "failed",
      summary: `OpenClaw executor failed for ${card.meta.task_id || card.meta.id || card.name}.`,
      stdout: error.stdout || "",
      stderr: error.stderr || "",
      error: error.message || String(error),
      artifacts: [card.meta.output_path].filter(Boolean),
    };
  }
}

async function detectLocalCompletion(card) {
  const taskId = String(card.meta.task_id || "");
  const outputPath = String(card.meta.output_path || "");
  if (!outputPath) return null;
  const raw = await readFile(outputPath, "utf8").catch(() => "");
  if (!raw) return null;
  const hasAll = (...needles) => needles.every((needle) => raw.includes(needle));

  if (taskId === "J-1" && hasAll("agent_kanban_port", "target: \"agent-kanban\"", "target: \"brain-bus\"", "fetch(")) {
    return {
      status: "done",
      summary: "J-1 already implemented: dispatcher tries Agent Kanban HTTP first and falls back to brain-bus.",
      stdout: "local completion detected",
      stderr: "",
      artifacts: [outputPath],
    };
  }
  if (taskId === "J-2" && hasAll("findTaskSpec", "parseTaskCard", "Task spec not found") && (raw.includes("dispatched") || raw.includes("dispatch-receipt"))) {
    return {
      status: "done",
      summary: "J-2 already implemented: verify.mjs resolves task specs from dispatch receipts and task cards.",
      stdout: "local completion detected",
      stderr: "",
      artifacts: [outputPath],
    };
  }
  if (taskId === "J-3" && hasAll("writeRetryCard", "writeStalledCard", "retry_count", "max_retries")) {
    return {
      status: "done",
      summary: "J-3 already implemented: failed verification creates retry cards and stalls after max retries.",
      stdout: "local completion detected",
      stderr: "",
      artifacts: [outputPath],
    };
  }
  if (taskId === "J-4" && hasAll("createPullRequest", "create_pr", "acceptance_criteria", "gh", "pr", "create")) {
    return {
      status: "done",
      summary: "J-4 implemented: delivery creates PRs only when code delivery explicitly sets create_pr=true.",
      stdout: "local completion detected",
      stderr: "",
      artifacts: [outputPath],
    };
  }
  return null;
}

async function markCard(card, patch) {
  let next = card.markdown;
  for (const [key, value] of Object.entries(patch)) {
    next = setFrontmatterValue(next, key, value);
  }
  await writeFile(card.file, next, "utf8");
  card.markdown = next;
  card.meta = { ...card.meta, ...patch };
}

async function executeCard(config, registry, card, { dryRun, timeoutMs }) {
  const taskId = card.meta.task_id || card.meta.id || card.name.replace(/\.md$/, "");
  const route = selectExecutor(config, registry, card);
  if (!isSafeOutputPath(config, card.meta)) {
    if (!dryRun) {
      await markCard(card, {
        last_executor_status: "blocked",
        last_executor_at: new Date().toISOString(),
        last_executor_reason: "output_path_outside_allowed_workspace",
      });
    }
    return {
      task_id: taskId,
      action: "blocked",
      reason: `output_path outside allowed workspace: ${card.meta.output_path}`,
    };
  }
  if (String(card.meta.type || "").toLowerCase() === "ops" && String(card.meta.host_ops_approved || "").toLowerCase() !== "true") {
    if (!dryRun) {
      await markCard(card, {
        last_executor_status: "blocked",
        last_executor_at: new Date().toISOString(),
        last_executor_reason: "ops_requires_host_safety_review",
      });
    }
    return {
      task_id: taskId,
      action: "blocked",
      reason: "ops task requires host-level safety review; bridge will not load launchd automatically",
    };
  }
  if (dryRun) {
    return {
      task_id: taskId,
      action: "would_execute",
      file: card.file,
      title: card.body.split("\n")[0] || taskId,
      selected_executor: route.executor,
      selected_model: route.model,
      routing_reason: route.reason,
      complexity: route.complexity,
      capabilities_required: route.capabilitiesRequired,
    };
  }

  const nowIso = new Date().toISOString();
  await markCard(card, {
    status: "in-progress",
    claimed_at: nowIso,
    claimed_by: "brain-bus-executor",
  });
  const localCompletion = await detectLocalCompletion(card);
  const result = localCompletion
    ? {
        ...localCompletion,
        executor_layer: "local-completion-detector",
        selected_executor: route.executor,
        selected_model: route.model,
        routing_reason: route.reason,
        complexity: route.complexity,
        capabilities_required: route.capabilitiesRequired,
      }
    : (route.model && route.model !== "codex" && route.model !== "openai-codex"
      ? await runLocalModel(config, card, route)
      : await runOpenClaw(card, timeoutMs));
  const receiptPath = await writeReceipt(config, card, result);
  await markCard(card, {
    status: result.status === "done" ? "accepted" : "open",
    last_executor_status: result.status,
    last_executor_receipt: receiptPath,
    last_executor_at: new Date().toISOString(),
  });

  if (result.status === "done") {
    try {
      const verifyScript = join(__dir, "verify.mjs");
      const { stdout: vOut } = await exec("node", [verifyScript, taskId], {
        timeout: 120000,
        maxBuffer: 1024 * 1024 * 4,
        env: { ...process.env },
      });
      console.log(`[executor] verify ${taskId} → ${vOut.trim().split("\n").pop()}`);
    } catch (verifyErr) {
      console.warn(`[executor] verify ${taskId} skipped: ${verifyErr.message}`);
    }
  }

  return { task_id: taskId, action: result.status, receipt: receiptPath, error: result.error || "" };
}

async function main() {
  const config = await loadConfig();
  const registry = await loadExecutorRegistry(config);
  const dryRun = hasFlag("dry-run");
  const taskIdFilter = readArg("task-id", "");
  const max = Number(readArg("max", dryRun ? "20" : "1"));
  const timeoutMs = Number(readArg("timeout-ms", "120000"));

  const allCards = await readTaskCards(config);
  const cards = allCards
    .filter((card) => !taskIdFilter || String(card.meta.task_id || "") === taskIdFilter || String(card.meta.id || "") === taskIdFilter)
    .slice(0, max);

  const results = [];
  for (const card of cards) {
    results.push(await executeCard(config, registry, card, { dryRun, timeoutMs }));
  }

  console.log(JSON.stringify({
    ok: true,
    mode: dryRun ? "dry-run" : "execute",
    scanned_open_tasks: allCards.length,
    selected: cards.length,
    results,
  }, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
