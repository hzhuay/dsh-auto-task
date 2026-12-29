/**
 * 自动任务派发器 · 宿主半
 *
 * 轮询 handoff/d2w 下的 TASK-*.md；发现状态为 pending（或未写状态）的新任务后：
 * 1. 在指定工作区创建一个新的 DSH 会话，并在 w2d/claims/ 写入领取回执；
 * 2. 把任务文件内容作为提示词发送给该会话，状态转为 running；
 * 3. 监听会话 turn/end，把任务状态更新为 done / failed；
 * 4. 在本地 state 文件记录已提交的任务，避免重启后重复创建会话。
 */
import { AutoTaskPoller } from "./poller.js";
import { resolveConfig } from "./tasks.js";

export const name = "auto-task";
export const inject = ["sessionController"];

function makeLogger(ctx) {
  return {
    info: (...args) => {
      if (ctx.logger && typeof ctx.logger.info === "function") ctx.logger.info(...args);
      else console.log(...args);
    },
    warn: (...args) => {
      if (ctx.logger && typeof ctx.logger.warn === "function") ctx.logger.warn(...args);
      else console.warn(...args);
    },
  };
}

export function createPoller(ctx, rawConfig, options = {}) {
  const config = resolveConfig(rawConfig ?? {});
  return new AutoTaskPoller({
    sessionController: options.sessionController ?? ctx.sessionController,
    resolveWorkspaceRegistry: options.resolveWorkspaceRegistry ?? (() => ctx.get?.("workspaceRegistry")),
    logger: options.logger ?? makeLogger(ctx),
    config: options.config ?? config,
    now: options.now,
  });
}

export function apply(ctx, rawConfig) {
  const config = resolveConfig(rawConfig ?? {});
  if (!config.enabled) {
    if (ctx.logger && typeof ctx.logger.info === "function") {
      ctx.logger.info("[auto-task] 已在配置中禁用（enabled=false），不启动轮询");
    }
    return;
  }
  const poller = createPoller(ctx, rawConfig, { config });

  if (typeof ctx.on === "function") {
    ctx.on("session/event", (session, event) => {
      void poller
        .handleSessionEvent(session, event)
        .catch((error) => poller.log("warn", `处理会话事件失败：${error instanceof Error ? error.message : String(error)}`));
    });
  }

  ctx.effect(() => {
    poller.start();
    if (ctx.logger && typeof ctx.logger.info === "function") {
      ctx.logger.info(
        `[auto-task] 已启动：watchDir=${config.watchDir}, claimsDir=${config.claimsDir}, workspace=${config.workspaceCwd}, poll=${config.pollIntervalMs}ms, settle=${config.settleMs}ms`,
      );
    }
    return () => {
      poller.stop();
    };
  }, "auto-task: poller");
}
