#!/usr/bin/env node
/**
 * delivery.mjs
 * Layer 4: 读取 verdict.json (pass) → 按 output_type 路由文件 → git commit
 *
 * Usage: node delivery.mjs <task_id>
 */

import { readFile, writeFile, readdir, mkdir, copyFile } from "node:fs/promises";
import { join, dirname, basename } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);
const __dir = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dir, "../config.json");

const ROUTES = {
  code:     { dir: null,             commit: true,  pr: true  },
  analysis: { dir: "analysis",       commit: true,  pr: false },
  decision: { dir: "brain-bus/ledger", commit: true, pr: false },
  doc:      { dir: "knowledge-base", commit: true,  pr: false },
  log:      { dir: null,             commit: false, pr: false },
};

async function loadConfig() {
  return JSON.parse(await readFile(CONFIG_PATH, "utf8"));
}

async function findVerdict(config, taskId) {
  const files = await readdir(config.receipts_dir);
  const match = files.filter(f => f.includes(taskId) && f.includes("verdict")).pop();
  if (!match) throw new Error(`No verdict found for task ${taskId}`);
  return JSON.parse(await readFile(join(config.receipts_dir, match), "utf8"));
}

async function findReceipt(config, taskId) {
  const files = await readdir(config.receipts_dir);
  const match = files.filter(f => f.includes(taskId) && f.includes("receipt")).pop();
  if (!match) throw new Error(`No receipt found for task ${taskId}`);
  return JSON.parse(await readFile(join(config.receipts_dir, match), "utf8"));
}

async function findTaskSpec(config, taskId) {
  const files = await readdir(config.receipts_dir).catch(() => []);
  for (const file of files.reverse()) {
    if (!file.includes("dispatched")) continue;
    try {
      const doc = JSON.parse(await readFile(join(config.receipts_dir, file), "utf8"));
      const task = (doc.tasks || []).find((item) => item.task_id === taskId);
      if (task) return task;
    } catch {}
  }
  return {};
}

function safePathCheck(config, targetPath) {
  if (!targetPath.startsWith(config.workspace_root)) {
    throw new Error(`[delivery] SAFETY: target path outside workspace: ${targetPath}`);
  }
}

async function routeArtifacts(config, receipt) {
  const outputType = receipt.output_type;
  const route = ROUTES[outputType] || ROUTES.log;
  const routed = [];

  for (const artifact of receipt.artifacts || []) {
    safePathCheck(config, artifact);

    if (outputType === "code" || outputType === "log" || !route.dir) {
      routed.push(artifact);
      continue;
    }

    const now = new Date();
    const monthDir = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

    let destDir;
    if (outputType === "analysis") {
      destDir = join(config.analysis_dir, monthDir);
    } else if (outputType === "decision") {
      destDir = join(config.brain_bus, "ledger");
    } else if (outputType === "doc") {
      destDir = config.knowledge_base_dir;
    } else {
      destDir = config.receipts_dir;
    }

    safePathCheck(config, destDir);
    await mkdir(destDir, { recursive: true });
    const dest = join(destDir, basename(artifact));
    await copyFile(artifact, dest);
    console.log(`[delivery] routed ${artifact} → ${dest}`);
    routed.push(dest);
  }

  return routed;
}

async function gitCommit(config, paths, receipt, verdict) {
  const msg = `[orchestra] ${receipt.output_type}: ${receipt.summary}\n\ntask_id: ${receipt.task_id}\nbatch_id: ${receipt.batch_id}\nverified_by: ${verdict.reviewer_model}`;
  try {
    await exec("git", ["-C", config.workspace_root, "add", ...paths]);
    await exec("git", ["-C", config.workspace_root, "commit", "-m", msg]);
    console.log(`[delivery] committed ${paths.length} file(s)`);
  } catch (err) {
    console.error(`[delivery] git commit failed: ${err.message}`);
    throw err;
  }
}

async function createPullRequest(config, receipt, spec) {
  const title = `[orchestra] ${receipt.summary}`;
  const body = [
    `task_id: ${receipt.task_id}`,
    `batch_id: ${receipt.batch_id}`,
    `output_type: ${receipt.output_type}`,
    "",
    "acceptance_criteria:",
    spec.acceptance_criteria || receipt.acceptance_criteria || "not provided",
  ].join("\n");
  try {
    const { stdout } = await exec("gh", [
      "pr",
      "create",
      "--title",
      title,
      "--body",
      body,
    ], { cwd: config.workspace_root });
    const url = stdout.trim();
    console.log(`[delivery] pull request created → ${url}`);
    // write PR URL back into receipt
    try {
      const files = await readdir(config.receipts_dir);
      const rFile = files.filter(f => f.includes(receipt.task_id) && f.includes("receipt")).pop();
      if (rFile) {
        const rPath = join(config.receipts_dir, rFile);
        const rData = JSON.parse(await readFile(rPath, "utf8"));
        rData.pr_url = url;
        await writeFile(rPath, JSON.stringify(rData, null, 2) + "\n", "utf8");
      }
    } catch {}
    return url;
  } catch (err) {
    throw new Error(`[delivery] gh pr create failed: ${err.message}`);
  }
}

async function indexDeliveredMemory(taskId) {
  try {
    const { stdout } = await exec("node", [join(__dir, "memory-indexer.mjs"), taskId], {
      timeout: 180000,
      maxBuffer: 1024 * 1024 * 8,
    });
    console.log(`[delivery] memory indexed → ${stdout.trim()}`);
  } catch (err) {
    console.error(`[delivery] memory index pending: ${err.message}`);
  }
}

async function main() {
  const taskId = process.argv[2];
  if (!taskId) { console.error("Usage: node delivery.mjs <task_id>"); process.exit(1); }

  const config = await loadConfig();
  const verdict = await findVerdict(config, taskId);

  if (verdict.verdict !== "pass") {
    console.error(`[delivery] task ${taskId} verdict is ${verdict.verdict}, not delivering`);
    process.exit(1);
  }

  const receipt = await findReceipt(config, taskId);
  const spec = await findTaskSpec(config, taskId);
  const route = ROUTES[receipt.output_type] || ROUTES.log;

  const routed = await routeArtifacts(config, receipt);

  if (route.commit && routed.length > 0) {
    await gitCommit(config, routed, receipt, verdict);
  }

  let prUrl = null;
  const createPr = receipt.create_pr === true || receipt.create_pr === "true" || spec.create_pr === true || spec.create_pr === "true";
  if (route.pr && createPr) {
    prUrl = await createPullRequest(config, receipt, spec);
  }

  if (route.commit) {
    await indexDeliveredMemory(taskId);
  }

  console.log(`[delivery] task ${taskId} delivered — ${routed.length} artifact(s), commit: ${route.commit}, pr: ${prUrl || "none"}`);
}

main().catch(err => { console.error(err); process.exit(1); });
