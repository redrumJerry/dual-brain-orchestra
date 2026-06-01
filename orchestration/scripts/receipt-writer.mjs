#!/usr/bin/env node
/**
 * receipt-writer.mjs
 * 辅助工具：手动写入 receipt.json（供 smoke test 和 Hermes 执行完成后调用）
 *
 * Usage:
 *   node receipt-writer.mjs <task_id> <output_type> <summary> <artifact_path> [--status done|partial|failed] [--batch <batch_id>]
 *   node receipt-writer.mjs SMOKE-001 doc "生成了四层架构概览文档" /path/to/output.md
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dir = dirname(fileURLToPath(import.meta.url));
const CONFIG_PATH = join(__dir, "../config.json");

async function main() {
  const [taskId, outputType, summary, artifactPath] = process.argv.slice(2);
  if (!taskId || !outputType || !summary) {
    console.error("Usage: node receipt-writer.mjs <task_id> <output_type> <summary> [artifact_path]");
    process.exit(1);
  }

  const statusFlag = process.argv.indexOf("--status");
  const status = statusFlag !== -1 ? process.argv[statusFlag + 1] : "done";
  const batchFlag = process.argv.indexOf("--batch");
  const batchId = batchFlag !== -1 ? process.argv[batchFlag + 1] : "unknown";

  const config = JSON.parse(await readFile(CONFIG_PATH, "utf8"));

  const receipt = {
    _schema: "receipt/v1",
    task_id: taskId,
    batch_id: batchId,
    executor: "manual",
    completed_at: new Date().toISOString(),
    output_type: outputType,
    artifacts: artifactPath ? [artifactPath] : [],
    summary,
    status,
    error: "",
  };

  await mkdir(config.receipts_dir, { recursive: true });
  const filename = `${new Date().toISOString().replace(/[:.]/g, "-")}-${taskId}-receipt.json`;
  const outPath = join(config.receipts_dir, filename);
  await writeFile(outPath, JSON.stringify(receipt, null, 2));
  console.log(`[receipt] written → ${outPath}`);
}

main().catch(err => { console.error(err); process.exit(1); });
