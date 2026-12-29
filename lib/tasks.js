import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { createHash } from "node:crypto";

export const TASK_FILE_RE = /^TASK-.+\.md$/i;
export const TEMPLATE_FILE_RE = /^TASK-template\.md$/i;
export const PENDING_STATUSES = new Set(["pending", "待处理", "待执行", "待开始"]);

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

export function resolveConfig(raw = {}, env = process.env) {
  const cfg = raw ?? {};
  const workspaceCwd = path.resolve(typeof cfg.workspaceCwd === "string" ? cfg.workspaceCwd : process.cwd());
  const watchDir = path.resolve(
    typeof cfg.watchDir === "string" && cfg.watchDir.trim()
      ? cfg.watchDir
      : path.join(workspaceCwd, "handoff", "d2w"),
  );
  const handoffDir = path.dirname(watchDir);
  const dshHome = env.DSH_HOME && env.DSH_HOME.trim()
    ? env.DSH_HOME
    : path.join(os.homedir(), ".dsh");
  const stateFile = path.resolve(
    typeof cfg.stateFile === "string" && cfg.stateFile.trim()
      ? cfg.stateFile
      : path.join(dshHome, "auto-task-state.json"),
  );
  const claimsDir = path.resolve(
    typeof cfg.claimsDir === "string" && cfg.claimsDir.trim()
      ? cfg.claimsDir
      : path.join(handoffDir, "w2d", "claims"),
  );
  return {
    enabled: cfg.enabled !== false,
    workspaceCwd,
    watchDir,
    claimsDir,
    stateFile,
    machineName: typeof cfg.machineName === "string" && cfg.machineName.trim()
      ? cfg.machineName.trim()
      : os.hostname(),
    pollIntervalMs: clampInt(cfg.pollIntervalMs, 5000, 1000, 3_600_000),
    settleMs: clampInt(cfg.settleMs, 5000, 0, 3_600_000),
    maxTasksPerScan: clampInt(cfg.maxTasksPerScan, 5, 1, 100),
    promptTimeoutMs: clampInt(cfg.promptTimeoutMs, 60_000, 1000, 3_600_000),
    clientTimeZone: typeof cfg.clientTimeZone === "string" && cfg.clientTimeZone.trim()
      ? cfg.clientTimeZone.trim()
      : "Asia/Shanghai",
  };
}

function cleanStatus(raw) {
  return String(raw)
    .trim()
    .replace(/^["'`]+|["'`]+$/g, "")
    .replace(/\*\*/g, "")
    .trim();
}

export function normalizeStatus(status) {
  return status == null ? null : cleanStatus(status).toLowerCase();
}

/** Read 状态/status from YAML front matter or a bullet line like "- 状态: pending". */
export function parseTaskStatus(text) {
  const source = String(text ?? "");
  const front = source.match(/^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (front) {
    const m = front[1].match(/^\s*status\s*:\s*(.+?)\s*$/mi);
    if (m) return cleanStatus(m[1]);
  }
  const m = source.match(/^\s*(?:[-*]\s*)?(?:\*\*)?(?:状态|status)(?:\*\*)?\s*[:：]\s*(.+?)\s*$/mi);
  return m ? cleanStatus(m[1]) : null;
}

export function isPendingStatus(status) {
  const normalized = normalizeStatus(status);
  return normalized === null || PENDING_STATUSES.has(normalized);
}

export function taskTitle(text, filename) {
  const m = String(text ?? "").match(/^#\s+(.+?)\s*$/m);
  const title = m ? m[1].replace(/[*_`~]/g, "").trim() : "";
  const fallback = filename.replace(/\.md$/i, "");
  const result = (title || fallback).trim();
  return result.length > 120 ? `${result.slice(0, 117)}...` : result;
}

export function taskIdFromFilename(filename) {
  return filename.replace(/^TASK-/i, "").replace(/\.md$/i, "");
}

export function hashText(text) {
  return createHash("sha256").update(String(text)).digest("hex");
}

export async function listTaskFiles(watchDir) {
  const entries = await fs.readdir(watchDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => entry.name)
    .filter((name) => TASK_FILE_RE.test(name) && !TEMPLATE_FILE_RE.test(name) && name.toLowerCase() !== "task-template.md")
    .sort((a, b) => a.localeCompare(b));
}

function pathApiFor(value) {
  return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith("\\\\") ? path.win32 : path;
}

export function buildPrompt({ filename, filePath, watchDir, text }) {
  const api = pathApiFor(watchDir);
  const handoffDir = api.dirname(watchDir);
  const w2dDir = api.join(handoffDir, "w2d");
  const id = taskIdFromFilename(filename);
  const resultDir = api.join(w2dDir, "results", `TASK-${id}`);
  const receipt = api.join(w2dDir, `RESULT-${id}.md`);
  const logPath = api.join(w2dDir, "logs", `TASK-${id}.log`);
  return [
    `你收到了一个由 Debian 通过 handoff 自动派发的任务：${filename}。`,
    "",
    `- 任务文件：${filePath}`,
    `- 交接根目录：${handoffDir}`,
    `- 结果目录：${resultDir}`,
    `- 回执文件：${receipt}`,
    `- 日志文件：${logPath}`,
    "",
    "执行要求：",
    "1. 先完整阅读任务文件，按其中要求执行；任务文件内容附在下方。",
    "2. 不要修改 handoff 下 d2w 同步目录里的任何文件；新写的结果、脚本副本、日志和回执都放到 w2d 对应位置。",
    "3. 本机是 Windows 原生环境，命令行一律使用 PowerShell 7（pwsh），不要使用 Windows PowerShell 5（powershell.exe）。",
    "4. 需要用户输入或确认时直接在当前对话里问；完成后把回执写到上面的回执路径。",
    "",
    "===== 任务文件内容开始 =====",
    text,
    "===== 任务文件内容结束 =====",
  ].join("\n");
}

export function buildReceipt({ filename, record, machineName }) {
  return {
    schemaVersion: 1,
    taskId: taskIdFromFilename(filename),
    taskFile: filename,
    contentHash: record.hash ?? null,
    status: record.status ?? "unknown",
    host: machineName ?? os.hostname(),
    sessionId: record.sessionId ?? null,
    sessionTitle: record.title ?? null,
    requestId: record.requestId ?? null,
    attempts: record.attempts ?? 0,
    lastError: record.lastError ?? null,
    reasonKind: record.reasonKind ?? null,
    claimedAt: record.createdAt ?? null,
    submittedAt: record.submittedAt ?? null,
    finishedAt: record.finishedAt ?? null,
    updatedAt: record.updatedAt ?? null,
  };
}
