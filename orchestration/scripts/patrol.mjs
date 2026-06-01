#!/usr/bin/env node
/**
 * patrol.mjs
 * Layer 3: 独立巡视层 — 卡死检测 / 服务健康 / 安全扫描
 *
 * Usage: node patrol.mjs              (单次运行)
 *        node patrol.mjs --loop       (持续循环，按 patrol_interval_ms)
 *        node patrol.mjs --test-deadlock  (注入测试卡死场景)
 */

import { readFile, writeFile, readdir, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { statSync, existsSync } from "node:fs";

const __dir = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dir, "../config.json");

async function loadConfig() {
  return JSON.parse(await readFile(CONFIG_PATH, "utf8"));
}

async function checkDeadlocks(config) {
  const findings = [];
  const files = await readdir(config.receipts_dir).catch(() => []);

  for (const file of files) {
    if (!file.includes("receipt")) continue;
    try {
      const receipt = JSON.parse(await readFile(join(config.receipts_dir, file), "utf8"));
      if (receipt.status !== "done" && receipt.status !== "failed") {
        const created = new Date(receipt.completed_at || receipt.created_at || 0).getTime();
        const age = Date.now() - created;
        if (age > config.deadlock_threshold_ms) {
          findings.push({ task_id: receipt.task_id, age_ms: age, file });
        }
      }
    } catch {}
  }

  for (const f of findings) {
    console.log(`[patrol] DEADLOCK detected: task ${f.task_id}, age ${Math.round(f.age_ms / 60000)}min`);
    await writeStalledCard(config, f.task_id, `任务 ${f.task_id} 已超过 ${Math.round(f.age_ms / 3600000)}h 未完成`);
  }

  return findings;
}

async function checkServiceHealth(config) {
  const results = {};

  for (const [name, url] of [
    ["chatroom", `http://127.0.0.1:8765/`],
    ["ollama", `${config.ollama_url}/api/tags`],
  ]) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
      results[name] = res.ok ? "ok" : `http-${res.status}`;
    } catch (err) {
      results[name] = `down: ${err.message.slice(0, 50)}`;
    }
  }

  const healthPath = join(config.brain_bus, "runtime", "patrol-health.json");
  await writeFile(healthPath, JSON.stringify({ checked_at: new Date().toISOString(), services: results }, null, 2));

  for (const [name, status] of Object.entries(results)) {
    if (status !== "ok") console.log(`[patrol] SERVICE ${name}: ${status}`);
    else console.log(`[patrol] service ${name}: ok`);
  }

  return results;
}

async function checkSecurity(config) {
  const dangerPatterns = [/\.env$/, /credentials/, /\.pem$/, /\.key$/, /secret/i];
  const scanRoot = config.brain_bus;
  const findings = [];

  async function scan(dir) {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const full = join(dir, e.name);
      if (e.isDirectory()) { await scan(full); continue; }
      if (dangerPatterns.some(p => p.test(e.name))) {
        findings.push(full);
        console.log(`[patrol] SECURITY: sensitive file exposed: ${full}`);
        await writeStalledCard(config, "security-" + Date.now(), `敏感文件暴露在 brain-bus 目录：${full}`, "security");
      }
    }
  }

  await scan(scanRoot);
  return findings;
}

async function writeStalledCard(config, taskId, reason, kind = "deadlock") {
  const stalledDir = join(config.brain_bus, "stalled");
  await mkdir(stalledDir, { recursive: true });
  const filename = `${new Date().toISOString().slice(0, 10)}-patrol-${kind}-${taskId}.md`;
  const content = `---
id: patrol-${kind}-${taskId}
from: patrol
to: user
kind: patrol-alert
status: stalled
created_at: ${new Date().toISOString()}
requires_user_approval: ${kind === "security"}
---

## 巡视告警：${kind}

${reason}

请检查并处理。
`;
  await writeFile(join(stalledDir, filename), content);
  console.log(`[patrol] stalled card → ${filename}`);
}

async function runPatrol(config) {
  console.log(`[patrol] starting at ${new Date().toISOString()}`);
  const deadlocks = await checkDeadlocks(config);
  const health = await checkServiceHealth(config);
  const security = await checkSecurity(config);
  console.log(`[patrol] done — deadlocks: ${deadlocks.length}, security: ${security.length}`);
  return { deadlocks, health, security };
}

async function main() {
  const config = await loadConfig();

  if (process.argv.includes("--test-deadlock")) {
    console.log("[patrol] injecting test deadlock receipt...");
    await mkdir(config.receipts_dir, { recursive: true });
    const testReceipt = { task_id: "TEST-DEADLOCK", status: "in_progress", created_at: new Date(Date.now() - config.deadlock_threshold_ms - 60000).toISOString() };
    await writeFile(join(config.receipts_dir, "test-deadlock-receipt.json"), JSON.stringify(testReceipt, null, 2));
    console.log("[patrol] test receipt written, running deadlock check...");
  }

  if (process.argv.includes("--loop")) {
    while (true) {
      await runPatrol(config);
      console.log(`[patrol] sleeping ${config.patrol_interval_ms / 60000}min...`);
      await new Promise(r => setTimeout(r, config.patrol_interval_ms));
    }
  } else {
    await runPatrol(config);
  }
}

main().catch(err => { console.error(err); process.exit(1); });
