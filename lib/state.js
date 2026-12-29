import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const STATE_VERSION = 1;

export function emptyState() {
  return { version: STATE_VERSION, tasks: {} };
}

export async function loadState(stateFile) {
  let raw;
  try {
    raw = await fs.readFile(stateFile, "utf8");
  } catch (error) {
    if (error && error.code === "ENOENT") return emptyState();
    throw error;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new Error(`auto-task state file is not valid JSON: ${stateFile}`, { cause: error });
  }
  if (!data || data.version !== STATE_VERSION || typeof data.tasks !== "object" || data.tasks === null || Array.isArray(data.tasks)) {
    throw new Error(`auto-task state file has unsupported shape/version: ${stateFile}`);
  }
  return data;
}

export async function saveState(stateFile, state) {
  await fs.mkdir(path.dirname(stateFile), { recursive: true });
  const tmp = `${stateFile}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(state, null, 2) + "\n", "utf8");
  await fs.rename(tmp, stateFile);
}

export function receiptFileName(filename) {
  return `${filename.replace(/\.md$/i, "")}.json`;
}

export async function writeClaimReceipt(claimsDir, filename, receipt) {
  await fs.mkdir(claimsDir, { recursive: true });
  const file = path.join(claimsDir, receiptFileName(filename));
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(receipt, null, 2) + "\n", "utf8");
  await fs.rename(tmp, file);
  return file;
}
