import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { resolveConfig } from "../lib/tasks.js";
import { AutoTaskPoller } from "../lib/poller.js";

async function makeEnv() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "auto-task-test-"));
  const handoff = path.join(root, "handoff");
  const watchDir = path.join(handoff, "d2w");
  await fs.mkdir(watchDir, { recursive: true });
  await fs.mkdir(path.join(handoff, "w2d"), { recursive: true });
  return { root, handoff, watchDir, stateFile: path.join(root, "state.json") };
}

function mockDeps({ failPromptTimes = 0 } = {}) {
  let next = 0;
  const calls = { create: [], prompt: [], rename: [] };
  let failuresLeft = failPromptTimes;
  const sessionController = {
    async create(request) {
      calls.create.push(request);
      next += 1;
      return { sessionId: `session-${next}`, agentPreset: "standard" };
    },
    async rename(request) {
      calls.rename.push(request);
      return { title: request.title, seq: 1 };
    },
    async prompt(request, signal) {
      if (failuresLeft > 0) {
        failuresLeft -= 1;
        throw new Error("simulated prompt failure");
      }
      calls.prompt.push({ request, aborted: signal.aborted });
      return { accepted: true };
    },
  };
  const workspaceRegistry = {
    async create(workspaceCwd) {
      calls.workspaceCreate = calls.workspaceCreate || [];
      calls.workspaceCreate.push(workspaceCwd);
      return { id: "workspace-1" };
    },
  };
  return { calls, sessionController, workspaceRegistry };
}

function makePoller(env, deps, overrides = {}) {
  const config = resolveConfig(
    {
      workspaceCwd: env.root,
      watchDir: env.watchDir,
      stateFile: env.stateFile,
      settleMs: 0,
      pollIntervalMs: 1000,
      ...overrides,
    },
    { DSH_HOME: env.root },
  );
  const logs = [];
  return new AutoTaskPoller({
    sessionController: deps.sessionController,
    resolveWorkspaceRegistry: () => deps.workspaceRegistry,
    logger: {
      info: (m) => logs.push(["info", m]),
      warn: (m) => logs.push(["warn", m]),
    },
    config,
    now: overrides.now,
  });
}

test("发现 pending 任务时创建一个会话并投递一次提示词", async () => {
  const env = await makeEnv();
  const deps = mockDeps();
  await fs.writeFile(
    path.join(env.watchDir, "TASK-001.md"),
    "# TASK-001 视频处理\n\n- 状态: pending\n\n请执行这个任务。\n",
  );
  await fs.writeFile(path.join(env.watchDir, "TASK-template.md"), "# 模板\n\n- 状态: pending\n");
  await fs.writeFile(path.join(env.watchDir, "TASK-002.md"), "# 已完成\n\n- 状态: done\n");
  const poller = makePoller(env, deps);

  await poller.scanOnce(); // 记录观察
  assert.equal(deps.calls.create.length, 0);
  await poller.scanOnce(); // 稳定后处理
  assert.equal(deps.calls.create.length, 1);
  assert.deepEqual(deps.calls.create[0], { workspaceId: "workspace-1" });
  assert.equal(deps.calls.prompt.length, 1);
  const promptCall = deps.calls.prompt[0];
  assert.equal(promptCall.request.sessionId, "session-1");
  assert.equal(promptCall.request.mode, "queue");
  assert.match(promptCall.request.content[0].text, /请执行这个任务。/);
  assert.equal(promptCall.aborted, false);
  assert.equal(deps.calls.rename[0].title, "TASK-001 视频处理");

  await poller.scanOnce();
  assert.equal(deps.calls.create.length, 1);
  assert.equal(deps.calls.prompt.length, 1);

  const state = JSON.parse(await fs.readFile(env.stateFile, "utf8"));
  assert.equal(state.tasks["TASK-001.md"].status, "running");
  assert.equal(state.tasks["TASK-001.md"].sessionId, "session-1");
  assert.equal(state.tasks["TASK-template.md"], undefined);
  assert.equal(state.tasks["TASK-002.md"], undefined);

  const receipt = JSON.parse(await fs.readFile(path.join(env.handoff, "w2d", "claims", "TASK-001.json"), "utf8"));
  assert.equal(receipt.status, "running");
  assert.equal(receipt.taskId, "001");
  assert.equal(receipt.taskFile, "TASK-001.md");
  assert.equal(receipt.sessionId, "session-1");
  assert.ok(receipt.claimedAt);
  assert.ok(receipt.submittedAt);
  await fs.rm(env.root, { recursive: true, force: true });
});

test("重启后读取 state 不会重复创建会话", async () => {
  const env = await makeEnv();
  const deps = mockDeps();
  await fs.writeFile(path.join(env.watchDir, "TASK-001.md"), "# TASK-001\n\n- 状态: pending\n\n做点事\n");
  const p1 = makePoller(env, deps);
  await p1.scanOnce();
  await p1.scanOnce();
  assert.equal(deps.calls.create.length, 1);
  assert.equal(deps.calls.prompt.length, 1);

  const p2 = makePoller(env, deps);
  await p2.scanOnce();
  await p2.scanOnce();
  assert.equal(deps.calls.create.length, 1);
  assert.equal(deps.calls.prompt.length, 1);
  await fs.rm(env.root, { recursive: true, force: true });
});

test("提示词投递失败会复用同一会话和 requestId 重试", async () => {
  const env = await makeEnv();
  const deps = mockDeps({ failPromptTimes: 1 });
  let now = 0;
  await fs.writeFile(path.join(env.watchDir, "TASK-001.md"), "# TASK-001\n\n- 状态: pending\n\n重试测试\n");
  const poller = makePoller(env, deps, { now: () => now });
  await poller.scanOnce();
  await poller.scanOnce(); // 创建会话，prompt 失败
  assert.equal(deps.calls.create.length, 1);
  assert.equal(deps.calls.prompt.length, 0);
  let state = JSON.parse(await fs.readFile(env.stateFile, "utf8"));
  const rec = state.tasks["TASK-001.md"];
  assert.equal(rec.status, "claimed");
  assert.equal(rec.attempts, 1);
  assert.ok(rec.requestId);
  const firstRequestId = rec.requestId;

  now += 10_000;
  await poller.scanOnce(); // 超过 retryAt 后重试
  assert.equal(deps.calls.create.length, 1);
  assert.equal(deps.calls.prompt.length, 1);
  assert.equal(deps.calls.prompt[0].request.sessionId, "session-1");
  assert.equal(deps.calls.prompt[0].request.requestId, firstRequestId);
  state = JSON.parse(await fs.readFile(env.stateFile, "utf8"));
  assert.equal(state.tasks["TASK-001.md"].status, "running");
  const receipt = JSON.parse(await fs.readFile(path.join(env.handoff, "w2d", "claims", "TASK-001.json"), "utf8"));
  assert.equal(receipt.status, "running");
  assert.equal(receipt.lastError, null);
  await fs.rm(env.root, { recursive: true, force: true });
});

test("多个 pending 任务各自创建会话，且单次扫描数量受限", async () => {
  const env = await makeEnv();
  const deps = mockDeps();
  await fs.writeFile(path.join(env.watchDir, "TASK-001.md"), "# TASK-001\n\n- 状态: pending\n\naa\n");
  await fs.writeFile(path.join(env.watchDir, "TASK-002.md"), "# TASK-002\n\n- 状态: pending\n\nbb\n");
  await fs.writeFile(path.join(env.watchDir, "TASK-003.md"), "# TASK-003\n\n- 状态: pending\n\ncc\n");
  const poller = makePoller(env, deps, { maxTasksPerScan: 2 });
  await poller.scanOnce(); // 记录观察，不创建
  await poller.scanOnce(); // 处理前 2 个
  assert.equal(deps.calls.create.length, 2);
  assert.equal(deps.calls.prompt.length, 2);
  await poller.scanOnce(); // 处理第 3 个
  assert.equal(deps.calls.create.length, 3);
  await fs.rm(env.root, { recursive: true, force: true });
});

test("状态文件损坏时停止自动派发，不创建会话", async () => {
  const env = await makeEnv();
  const deps = mockDeps();
  await fs.writeFile(env.stateFile, "{ not json");
  await fs.writeFile(path.join(env.watchDir, "TASK-001.md"), "# TASK-001\n\n- 状态: pending\n\naa\n");
  const poller = makePoller(env, deps);
  await poller.scanOnce();
  await poller.scanOnce();
  assert.equal(poller.fatal, true);
  assert.equal(deps.calls.create.length, 0);
  await fs.rm(env.root, { recursive: true, force: true });
});


test("投递失败时领取回执写入 claimed 与错误信息", async () => {
  const env = await makeEnv();
  const deps = mockDeps({ failPromptTimes: 1 });
  await fs.writeFile(path.join(env.watchDir, "TASK-001.md"), "# TASK-001\n\n- 状态: pending\n\n失败测试\n");
  const poller = makePoller(env, deps);
  await poller.scanOnce();
  await poller.scanOnce();
  const receipt = JSON.parse(await fs.readFile(path.join(env.handoff, "w2d", "claims", "TASK-001.json"), "utf8"));
  assert.equal(receipt.status, "claimed");
  assert.equal(receipt.sessionId, "session-1");
  assert.equal(receipt.attempts, 1);
  assert.match(receipt.lastError, /simulated prompt failure/);
  assert.equal(receipt.submittedAt, null);
  await fs.rm(env.root, { recursive: true, force: true });
});

test("会话 turn/end 会把任务状态和领取回执更新为 done 或 failed", async () => {
  const env = await makeEnv();
  const deps = mockDeps();
  await fs.writeFile(path.join(env.watchDir, "TASK-001.md"), "# TASK-001\n\n- 状态: pending\n\naa\n");
  await fs.writeFile(path.join(env.watchDir, "TASK-002.md"), "# TASK-002\n\n- 状态: pending\n\nbb\n");
  const poller = makePoller(env, deps);
  await poller.scanOnce();
  await poller.scanOnce();
  await poller.scanOnce(); // 两个任务全部提交
  assert.equal(deps.calls.create.length, 2);

  const changed1 = await poller.handleSessionEvent(
    { id: "session-1" },
    { type: "turn/end", data: { turn: 1, reason: { kind: "completed" } } },
  );
  assert.equal(changed1, true);
  let state = JSON.parse(await fs.readFile(env.stateFile, "utf8"));
  assert.equal(state.tasks["TASK-001.md"].status, "done");
  assert.equal(state.tasks["TASK-001.md"].reasonKind, "completed");
  let receipt = JSON.parse(await fs.readFile(path.join(env.handoff, "w2d", "claims", "TASK-001.json"), "utf8"));
  assert.equal(receipt.status, "done");
  assert.ok(receipt.finishedAt);

  const changed2 = await poller.handleSessionEvent(
    { id: "session-2" },
    { type: "turn/end", data: { turn: 1, reason: { kind: "error", error: { code: "SERVER", message: "boom" } } } },
  );
  assert.equal(changed2, true);
  state = JSON.parse(await fs.readFile(env.stateFile, "utf8"));
  assert.equal(state.tasks["TASK-002.md"].status, "failed");
  assert.equal(state.tasks["TASK-002.md"].reasonKind, "error");
  receipt = JSON.parse(await fs.readFile(path.join(env.handoff, "w2d", "claims", "TASK-002.json"), "utf8"));
  assert.equal(receipt.status, "failed");
  assert.equal(receipt.lastError, "boom");

  // 已完成/失败任务不会再被扫描或重建
  await poller.scanOnce();
  assert.equal(deps.calls.create.length, 2);
  assert.equal(deps.calls.prompt.length, 2);
  await fs.rm(env.root, { recursive: true, force: true });
});

test("旧版状态 created/submitted 会迁移为 claimed/running", async () => {
  const env = await makeEnv();
  const deps = mockDeps();
  await fs.writeFile(
    env.stateFile,
    JSON.stringify({
      version: 1,
      tasks: {
        "TASK-001.md": { status: "submitted", sessionId: "session-1", hash: "x", requestId: "r1", updatedAt: "2026-01-01T00:00:00.000Z" },
      },
    }),
  );
  await fs.writeFile(path.join(env.watchDir, "TASK-001.md"), "# TASK-001\n\n- 状态: pending\n\nx\n");
  const poller = makePoller(env, deps);
  await poller.scanOnce();
  assert.equal(poller.state.tasks["TASK-001.md"].status, "running");
  assert.equal(deps.calls.create.length, 0);
  assert.equal(deps.calls.prompt.length, 0);
  await fs.rm(env.root, { recursive: true, force: true });
});
