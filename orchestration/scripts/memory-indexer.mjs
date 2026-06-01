#!/usr/bin/env node
/**
 * memory-indexer.mjs
 * Phase 2 persistent learning bridge: receipt + verdict + task spec -> Ruflo memory.
 *
 * Usage:
 *   node memory-indexer.mjs <task_id>
 *   node memory-indexer.mjs <task_id> --dry-run
 *   node memory-indexer.mjs --search "query" [--top-k 5]
 */

import { execFile } from "node:child_process";
import { readFile, readdir, writeFile, mkdir, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);
const __dir = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dir, "../config.json");

function hasFlag(name) {
  return process.argv.includes(`--${name}`);
}

function readArg(name, fallback = "") {
  const flag = `--${name}`;
  const inline = process.argv.find((arg) => arg.startsWith(`${flag}=`));
  if (inline) return inline.slice(flag.length + 1);
  const index = process.argv.indexOf(flag);
  if (index >= 0 && process.argv[index + 1] && !process.argv[index + 1].startsWith("--")) return process.argv[index + 1];
  return fallback;
}

function parseFrontmatter(markdown) {
  if (!markdown.startsWith("---\n")) return {};
  const end = markdown.indexOf("\n---", 4);
  if (end === -1) return {};
  const meta = {};
  for (const line of markdown.slice(4, end).trim().split("\n")) {
    const match = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (match) meta[match[1]] = match[2].replace(/^"|"$/g, "").trim();
  }
  return meta;
}

async function loadConfig() {
  return JSON.parse(await readFile(CONFIG_PATH, "utf8"));
}

async function latestMatchingJson(dir, taskId, marker) {
  const files = await readdir(dir).catch(() => []);
  const candidates = [];
  for (const file of files) {
    if (!file.endsWith(".json") || !file.includes(taskId) || !file.includes(marker)) continue;
    const path = join(dir, file);
    const info = await stat(path).catch(() => null);
    candidates.push({ path, file, mtimeMs: info?.mtimeMs || 0 });
  }
  candidates.sort((a, b) => a.file.localeCompare(b.file) || a.mtimeMs - b.mtimeMs);
  return candidates.at(-1)?.path || "";
}

async function findReceipt(config, taskId) {
  const path = await latestMatchingJson(config.receipts_dir, taskId, "receipt");
  if (!path) throw new Error(`No receipt found for ${taskId}`);
  return { path, doc: JSON.parse(await readFile(path, "utf8")) };
}

async function findVerdict(config, taskId) {
  const path = await latestMatchingJson(config.receipts_dir, taskId, "verdict");
  if (!path) return { path: "", doc: {} };
  return { path, doc: JSON.parse(await readFile(path, "utf8")) };
}

async function findTaskSpec(config, taskId) {
  const receipts = await readdir(config.receipts_dir).catch(() => []);
  for (const file of receipts.sort().reverse()) {
    if (!file.includes("dispatched") || !file.endsWith(".json")) continue;
    try {
      const doc = JSON.parse(await readFile(join(config.receipts_dir, file), "utf8"));
      const task = (doc.tasks || []).find((item) => item.task_id === taskId);
      if (task) return { source: join(config.receipts_dir, file), spec: task };
    } catch {}
  }

  for (const dir of [join(config.brain_bus, "inbox"), join(config.brain_bus, "ledger", "archive"), join(config.brain_bus, "archive")]) {
    const names = await readdir(dir).catch(() => []);
    for (const name of names) {
      if (!name.endsWith(".md") || !name.includes(taskId)) continue;
      const path = join(dir, name);
      const meta = parseFrontmatter(await readFile(path, "utf8").catch(() => ""));
      if (meta.task_id === taskId || meta.id?.includes(taskId)) return { source: path, spec: meta };
    }
  }

  return { source: "", spec: {} };
}

function buildIndexText(taskId, receipt, verdict, spec) {
  const artifacts = (receipt.artifacts || []).join(", ");
  return [
    `${taskId} | ${receipt.output_type || spec.type || "unknown"} | ${spec.title || spec.id || receipt.summary || taskId}`,
    `summary: ${receipt.summary || "not provided"}`,
    `verdict: ${verdict.verdict || "not-reviewed"} ${verdict.reason ? `| reason: ${verdict.reason}` : ""}`,
    `executor: ${receipt.selected_executor || receipt.executor || "unknown"} ${receipt.selected_model ? `| model: ${receipt.selected_model}` : ""}`,
    `batch_id: ${receipt.batch_id || spec.batch_id || "unknown"}`,
    `artifacts: ${artifacts || "none"}`,
  ].join("\n");
}

function rufloCommand(config) {
  const raw = String(config.ruflo_memory_cli || "npx ruflo@latest").trim();
  const [bin, ...args] = raw.split(/\s+/);
  return { bin, args };
}

async function storeMemory(config, { key, value, tags }) {
  const { bin, args } = rufloCommand(config);
  const namespace = config.ruflo_memory_namespace || "ai-chatroom-orchestra";
  const commandArgs = [
    ...args,
    "memory",
    "store",
    "-k",
    key,
    "--value",
    value,
    "--namespace",
    namespace,
    "--tags",
    tags.join(","),
    "--vector",
    "--upsert",
  ];
  const result = await exec(bin, commandArgs, {
    cwd: config.ai_chatroom_root,
    timeout: 180000,
    maxBuffer: 1024 * 1024 * 8,
  });
  return { namespace, stdout: result.stdout, stderr: result.stderr };
}

async function searchMemory(config, query, topK) {
  const { bin, args } = rufloCommand(config);
  const namespace = config.ruflo_memory_namespace || "ai-chatroom-orchestra";
  const commandArgs = [
    ...args,
    "memory",
    "search",
    "--query",
    query,
    "--namespace",
    namespace,
    "--limit",
    String(topK),
    "--smart",
  ];
  const result = await exec(bin, commandArgs, {
    cwd: config.ai_chatroom_root,
    timeout: 180000,
    maxBuffer: 1024 * 1024 * 8,
  });
  return { namespace, stdout: result.stdout, stderr: result.stderr };
}

async function appendPending(config, entry) {
  const pendingPath = join(config.brain_bus, "ledger", "receipts", "memory-index-pending.jsonl");
  await mkdir(dirname(pendingPath), { recursive: true });
  await writeFile(pendingPath, `${JSON.stringify(entry)}\n`, { encoding: "utf8", flag: "a" });
  return pendingPath;
}

async function markReceiptIndexed(receiptPath, patch) {
  const doc = JSON.parse(await readFile(receiptPath, "utf8"));
  await writeFile(receiptPath, `${JSON.stringify({ ...doc, ...patch }, null, 2)}\n`, "utf8");
}

async function indexTask(config, taskId, { dryRun }) {
  const { path: receiptPath, doc: receipt } = await findReceipt(config, taskId);
  const { path: verdictPath, doc: verdict } = await findVerdict(config, taskId);
  const { source: specSource, spec } = await findTaskSpec(config, taskId);
  const key = taskId;
  const value = buildIndexText(taskId, receipt, verdict, spec);
  const tags = [
    "orchestra",
    String(receipt.output_type || spec.type || "unknown"),
    String(receipt.status || "unknown"),
    String(verdict.verdict || "not-reviewed"),
    String(receipt.selected_executor || receipt.executor || "unknown"),
  ].filter(Boolean);

  if (dryRun) {
    return { ok: true, dry_run: true, key, value, tags, receiptPath, verdictPath, specSource };
  }

  try {
    const stored = await storeMemory(config, { key, value, tags });
    await markReceiptIndexed(receiptPath, {
      memory_indexed: true,
      memory_index_pending: false,
      memory_indexed_at: new Date().toISOString(),
      memory_key: key,
      memory_namespace: stored.namespace,
      memory_adapter: "ruflo-cli",
    });
    return { ok: true, key, namespace: stored.namespace, receiptPath, verdictPath, specSource, stdout: stored.stdout.slice(0, 1000) };
  } catch (error) {
    const pendingPath = await appendPending(config, {
      created_at: new Date().toISOString(),
      task_id: taskId,
      key,
      value,
      tags,
      receipt_path: receiptPath,
      verdict_path: verdictPath,
      spec_source: specSource,
      error: error.message || String(error),
    });
    await markReceiptIndexed(receiptPath, {
      memory_indexed: false,
      memory_index_pending: true,
      memory_index_pending_at: new Date().toISOString(),
      memory_index_pending_file: pendingPath,
      memory_adapter: "ruflo-cli",
    });
    return { ok: false, key, pendingPath, error: error.message || String(error) };
  }
}

async function main() {
  const config = await loadConfig();
  const searchQuery = readArg("search", "");
  if (searchQuery) {
    const topK = Number(readArg("top-k", "5"));
    console.log(JSON.stringify(await searchMemory(config, searchQuery, topK), null, 2));
    return;
  }

  const taskId = process.argv.slice(2).find((arg) => !arg.startsWith("--"));
  if (!taskId) {
    console.error("Usage: node memory-indexer.mjs <task_id> [--dry-run]");
    process.exit(1);
  }
  console.log(JSON.stringify(await indexTask(config, taskId, { dryRun: hasFlag("dry-run") }), null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
