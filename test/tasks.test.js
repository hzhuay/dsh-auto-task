import test from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  buildPrompt,
  isPendingStatus,
  listTaskFiles,
  parseTaskStatus,
  resolveConfig,
  taskIdFromFilename,
  taskTitle,
} from "../lib/tasks.js";

test("解析状态行与 front matter", () => {
  assert.equal(parseTaskStatus("# TASK-001 标题\n\n- 状态: pending\n"), "pending");
  assert.equal(parseTaskStatus("---\nstatus: done\n---\n# x\n"), "done");
  assert.equal(parseTaskStatus("**状态**：待处理"), "待处理");
  assert.equal(parseTaskStatus("# 无状态任务\n"), null);
});

test("仅 pending 或缺失状态视为待执行", () => {
  assert.equal(isPendingStatus("pending"), true);
  assert.equal(isPendingStatus("Pending"), true);
  assert.equal(isPendingStatus("待处理"), true);
  assert.equal(isPendingStatus(null), true);
  assert.equal(isPendingStatus("done"), false);
  assert.equal(isPendingStatus("running"), false);
});

test("任务标题与编号", () => {
  assert.equal(taskTitle("# TASK-001 视频处理\n\n正文", "TASK-001.md"), "TASK-001 视频处理");
  assert.equal(taskTitle("无标题", "TASK-002.md"), "TASK-002");
  assert.equal(taskIdFromFilename("TASK-003.md"), "003");
});

test("生成窗口提示词包含路径、任务内容和 PowerShell 7 要求", () => {
  const prompt = buildPrompt({
    filename: "TASK-001.md",
    filePath: "C:\\workspace\\handoff\\d2w\\TASK-001.md",
    watchDir: "C:\\workspace\\handoff\\d2w",
    text: "# TASK-001 测试\n\n- 状态: pending\n\n请执行。",
  });
  assert.match(prompt, /C:\\workspace\\handoff\\d2w\\TASK-001\.md/);
  assert.match(prompt, /C:\\workspace\\handoff\\w2d\\RESULT-001\.md/);
  assert.match(prompt, /C:\\workspace\\handoff\\w2d\\results\\TASK-001/);
  assert.match(prompt, /PowerShell 7（pwsh）/);
  assert.match(prompt, /请执行。/);
});

test("列出 TASK 文件时排除模板", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "auto-task-list-"));
  await fs.writeFile(path.join(dir, "TASK-001.md"), "a");
  await fs.writeFile(path.join(dir, "TASK-002.md"), "b");
  await fs.writeFile(path.join(dir, "TASK-template.md"), "c");
  await fs.writeFile(path.join(dir, "other.md"), "d");
  assert.deepEqual(await listTaskFiles(dir), ["TASK-001.md", "TASK-002.md"]);
  await fs.rm(dir, { recursive: true, force: true });
});

test("resolveConfig 推导默认 watchDir 和 stateFile", () => {
  const cfg = resolveConfig({ workspaceCwd: "/tmp/ws" }, { DSH_HOME: "/tmp/dsh-home" });
  assert.equal(cfg.watchDir, "/tmp/ws/handoff/d2w");
  assert.equal(cfg.stateFile, "/tmp/dsh-home/auto-task-state.json");
  assert.equal(cfg.pollIntervalMs, 5000);
  assert.equal(cfg.enabled, true);
});
