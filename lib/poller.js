import { promises as fs } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import {
  listTaskFiles,
  parseTaskStatus,
  isPendingStatus,
  taskTitle,
  hashText,
  buildPrompt,
  buildReceipt,
} from "./tasks.js";
import { loadState, saveState, writeClaimReceipt } from "./state.js";

/** Local record statuses that mean "don't scan this task again". */
const SKIP_SCAN_STATUSES = new Set(["running", "done", "failed", "submitted"]);

function formatError(error) {
  return error instanceof Error ? error.message : String(error);
}

function describeTurnReason(reason) {
  if (reason?.kind === "error") {
    return reason.error?.message ?? reason.error?.code ?? "error";
  }
  if (reason?.kind === "aborted") {
    return `aborted (${reason.reason?.kind ?? "unknown"})`;
  }
  return typeof reason?.kind === "string" ? reason.kind : "unknown";
}

export class AutoTaskPoller {
  constructor({ sessionController, resolveWorkspaceRegistry, logger, config, now = () => Date.now() }) {
    this.sessionController = sessionController;
    this.resolveWorkspaceRegistry = resolveWorkspaceRegistry;
    this.logger = logger;
    this.config = config;
    this.now = now;
    this.state = null;
    this.fatal = false;
    this.started = false;
    this.stopped = false;
    this.timer = null;
    this.scanning = false;
    this.observations = new Map();
    this.sessionToFile = new Map();
    this.persistChain = Promise.resolve();
    this.missingWarned = false;
  }

  log(level, message) {
    const fn = this.logger?.[level] ?? this.logger?.info ?? this.logger?.warn;
    if (typeof fn === "function") fn(`[auto-task] ${message}`);
  }

  start() {
    if (this.started || this.stopped) return;
    this.started = true;
    const run = () => {
      void this.scanOnce().catch((error) => this.log("warn", `扫描异常：${formatError(error)}`));
    };
    run();
    this.timer = setInterval(run, this.config.pollIntervalMs);
    if (typeof this.timer.unref === "function") this.timer.unref();
  }

  stop() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async ensureState() {
    if (this.state) return true;
    try {
      this.state = await loadState(this.config.stateFile);
      this.migrateState();
      return true;
    } catch (error) {
      this.fatal = true;
      this.log("warn", `状态文件读取失败，已停止自动派发以免重复创建会话：${formatError(error)}`);
      return false;
    }
  }

  migrateState() {
    for (const [filename, record] of Object.entries(this.state.tasks)) {
      if (record.status === "created") record.status = "claimed";
      else if (record.status === "submitted") record.status = "running";
      if (record.status === "running" && !record.submittedAt) {
        record.submittedAt = record.updatedAt ?? record.createdAt ?? null;
      }
      if (record.status === "claimed" && !record.requestId) {
        record.requestId = randomUUID();
      }
      if (record.sessionId) this.sessionToFile.set(record.sessionId, filename);
    }
  }

  async persist() {
    const task = this.persistChain.then(() => saveState(this.config.stateFile, this.state));
    this.persistChain = task.catch(() => {});
    return task;
  }

  /**
   * Persist local state and the cross-machine claim receipt (w2d/claims/TASK-xxx.json).
   * Receipt failure is only logged; it must not block local task tracking.
   */
  async persistTask(filename) {
    const record = this.state?.tasks?.[filename];
    const receipt = record ? buildReceipt({ filename, record, machineName: this.config.machineName }) : null;
    const task = this.persistChain.then(async () => {
      await saveState(this.config.stateFile, this.state);
      if (receipt) {
        try {
          await writeClaimReceipt(this.config.claimsDir, filename, receipt);
        } catch (error) {
          this.log("warn", `写入领取回执失败（${filename}）：${formatError(error)}`);
        }
      }
    });
    this.persistChain = task.catch(() => {});
    return task;
  }

  async scanOnce() {
    if (this.scanning || this.stopped || this.fatal) return;
    this.scanning = true;
    try {
      if (!(await this.ensureState())) return;
      let files;
      try {
        files = await listTaskFiles(this.config.watchDir);
      } catch (error) {
        if (error?.code === "ENOENT") {
          if (!this.missingWarned) {
            this.missingWarned = true;
            this.log("warn", `同步目录不存在，跳过扫描：${this.config.watchDir}`);
          }
          return;
        }
        this.log("warn", `读取同步目录失败：${formatError(error)}`);
        return;
      }
      this.missingWarned = false;
      const present = new Set(files);
      for (const name of [...this.observations.keys()]) {
        if (!present.has(name)) this.observations.delete(name);
      }

      let processed = 0;
      for (const filename of files) {
        if (this.stopped) break;
        if (processed >= this.config.maxTasksPerScan) break;
        try {
          if (await this.handleFile(filename)) processed += 1;
        } catch (error) {
          this.log("warn", `处理 ${filename} 失败：${formatError(error)}`);
        }
      }
    } finally {
      this.scanning = false;
    }
  }

  async handleFile(filename) {
    const existing = this.state.tasks[filename];
    if (existing && SKIP_SCAN_STATUSES.has(existing.status)) {
      this.observations.delete(filename);
      return false;
    }
    if (existing && existing.status !== "claimed") {
      // Unknown/legacy status: refuse to auto-run again.
      this.observations.delete(filename);
      return false;
    }

    const filePath = path.join(this.config.watchDir, filename);
    let text;
    try {
      text = await fs.readFile(filePath, "utf8");
    } catch (error) {
      if (error?.code === "ENOENT") this.observations.delete(filename);
      else this.log("warn", `读取 ${filename} 失败：${formatError(error)}`);
      return false;
    }

    if (!isPendingStatus(parseTaskStatus(text))) {
      this.observations.delete(filename);
      return false;
    }

    const hash = hashText(text);
    const now = this.now();
    const obs = this.observations.get(filename);
    if (!obs || obs.hash !== hash) {
      this.observations.set(filename, { hash, since: now });
      return false;
    }
    if (now - obs.since < this.config.settleMs) return false;

    if (existing?.status === "claimed" && existing.retryAt) {
      const retryAt = Date.parse(existing.retryAt);
      if (Number.isFinite(retryAt) && now < retryAt) return false;
    }

    let record = existing;
    if (!record) {
      const title = taskTitle(text, filename);
      let sessionId;
      try {
        sessionId = await this.createSession();
      } catch (error) {
        this.log("warn", `为 ${filename} 创建会话失败：${formatError(error)}`);
        return false;
      }
      record = {
        status: "claimed",
        sessionId,
        title,
        hash,
        requestId: randomUUID(),
        attempts: 0,
        createdAt: new Date(now).toISOString(),
        updatedAt: new Date(now).toISOString(),
        submittedAt: null,
        finishedAt: null,
        reasonKind: null,
        lastError: null,
      };
      this.state.tasks[filename] = record;
      this.sessionToFile.set(sessionId, filename);
      await this.persistTask(filename);
      await this.renameSession(sessionId, title);
      this.log("info", `已领取任务 ${filename}，会话 ${sessionId}（${title}）`);
    }

    return await this.submitPrompt(filename, filePath, text, hash, record);
  }

  async createSession() {
    let request = { cwd: this.config.workspaceCwd };
    const registry = this.resolveWorkspaceRegistry?.();
    if (registry) {
      try {
        const ws = await registry.create(this.config.workspaceCwd, "workspace");
        if (ws?.id) request = { workspaceId: ws.id };
      } catch (error) {
        this.log("warn", `按工作区创建会话失败，退回 cwd 创建：${formatError(error)}`);
      }
    }
    const created = await this.sessionController.create(request);
    if (!created?.sessionId) throw new Error("sessionController.create 未返回 sessionId");
    return created.sessionId;
  }

  async renameSession(sessionId, title) {
    if (typeof this.sessionController.rename !== "function") return;
    try {
      await this.sessionController.rename({ sessionId, title });
    } catch (error) {
      this.log("warn", `会话重命名失败（不影响执行）：${formatError(error)}`);
    }
  }

  async submitPrompt(filename, filePath, text, hash, record) {
    if (!record.requestId) {
      record.requestId = randomUUID();
      await this.persistTask(filename);
    }
    const prompt = buildPrompt({ filename, filePath, watchDir: this.config.watchDir, text });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.promptTimeoutMs);
    if (typeof timeout.unref === "function") timeout.unref();
    try {
      await this.sessionController.prompt(
        {
          requestId: record.requestId,
          sessionId: record.sessionId,
          mode: "queue",
          content: [{ type: "text", text: prompt }],
          clientTimeZone: this.config.clientTimeZone,
        },
        controller.signal,
      );
      record.status = "running";
      record.submittedAt = new Date(this.now()).toISOString();
      record.updatedAt = record.submittedAt;
      record.hash = hash;
      delete record.lastError;
      delete record.retryAt;
      await this.persistTask(filename);
      this.log("info", `已向会话 ${record.sessionId} 投递 ${filename}`);
      return true;
    } catch (error) {
      record.attempts = (record.attempts || 0) + 1;
      record.lastError = formatError(error);
      record.updatedAt = new Date(this.now()).toISOString();
      const backoff = Math.min(300_000, this.config.pollIntervalMs * 2 ** Math.min(record.attempts, 6));
      record.retryAt = new Date(this.now() + backoff).toISOString();
      await this.persistTask(filename).catch((err) => this.log("warn", `写入状态失败：${formatError(err)}`));
      this.log("warn", `向会话 ${record.sessionId} 投递 ${filename} 失败（第${record.attempts}次）：${record.lastError}`);
      return false;
    } finally {
      clearTimeout(timeout);
    }
  }

  /**
   * Observe a session turn boundary for a task created by this plugin and update
   * w2d/claims/TASK-xxx.json to done/failed.
   */
  async handleSessionEvent(session, event) {
    if (!event || event.type !== "turn/end") return false;
    const sessionId = session?.id;
    if (!sessionId) return false;
    if (!this.state && !(await this.ensureState())) return false;
    const filename = this.sessionToFile.get(sessionId);
    if (!filename) return false;
    const record = this.state.tasks[filename];
    if (!record || record.sessionId !== sessionId) return false;
    if (record.status === "done" || record.status === "failed") return false;

    const reason = event.data?.reason ?? {};
    const kind = typeof reason.kind === "string" ? reason.kind : "unknown";
    record.status = kind === "completed" ? "done" : "failed";
    record.reasonKind = kind;
    record.finishedAt = new Date(this.now()).toISOString();
    record.updatedAt = record.finishedAt;
    if (kind !== "completed") record.lastError = describeTurnReason(reason);
    await this.persistTask(filename);
    this.log("info", `任务 ${filename} 会话结束：${kind} → ${record.status}`);
    return true;
  }
}
