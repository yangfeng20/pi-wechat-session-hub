import { setTimeout as delay } from "node:timers/promises";
import { VERSION, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { SessionIndexRecord } from "../registry/types.ts";
import { failureKind, selectCandidate, type FailureKind } from "./model-failover.ts";

/** 仅该任务的 Pi 子进程显式加载. 旧版 SDK 的类型尚未声明结算前边界. */
interface Boundary {
  outcome: string;
  entries: unknown[];
  continue: boolean;
  context: { pendingMessages: unknown[] };
}

type Profile = NonNullable<SessionIndexRecord["taskProfile"]>;

export default function taskFailover(pi: ExtensionAPI) {
  const raw = process.env.PI_HUB_TASK_PROFILE;
  delete process.env.PI_HUB_TASK_PROFILE;
  if (!raw) return;
  const [major, minor] = VERSION.split(".").map(Number);
  if (!(major >= 1 || (major === 0 && minor >= 87))) return;
  const profile: Profile = JSON.parse(raw);
  if (!profile.fallbackModels?.length) return;
  const chain = [profile.model, ...profile.fallbackModels];
  const thinking = profile.thinking as ReturnType<ExtensionAPI["getThinkingLevel"]>;
  let attempt: { kind: FailureKind; index: number; id?: string } | undefined;
  let retried = false;

  // 仅在任务会话记录脱敏轨迹, 不向模型上下文插入提示或工具消息.
  pi.on("before_agent_start", (_event, ctx) => {
    retried = false;
    attempt = undefined;
    const model = ctx.model?.provider + "/" + ctx.model?.id;
    pi.appendEntry("hub-task-model", { action: "start", model, thinking, skipped: chain.slice(0, chain.indexOf(model)) });
  });

  // 把策略接管的错误改为不触发 Pi 二次退避的分类标记, 不修改全局重试配置.
  pi.on("message_end", ({ message }, ctx) => {
    if (message.role !== "assistant") return;
    attempt = undefined;
    if (message.stopReason !== "error") {
      retried = false;
      return;
    }
    const kind = failureKind(message.errorMessage ?? "");
    const index = chain.indexOf(ctx.model?.provider + "/" + ctx.model?.id);
    if (!kind || index < 0 || ctx.signal?.aborted || message.content.length) return;
    attempt = { kind, index };
    return { message: { ...message, errorMessage: "hub-task:" + kind } };
  });

  pi.on("turn_end", event => {
    if (event.message.role === "assistant" && event.message.stopReason === "stop") {
      const { provider, model } = event.message;
      pi.appendEntry("hub-task-model", { action: "finished", model: provider + "/" + model, thinking: pi.getThinkingLevel() });
    }
    if (attempt && "messageEntryId" in event && typeof event.messageEntryId === "string" &&
        event.message.role === "assistant" && event.message.stopReason === "error" &&
        event.message.errorMessage === "hub-task:" + attempt.kind) {
      attempt.id = event.messageEntryId;
    }
  });

  const boundary = pi as unknown as {
    on(name: "agent_before_settle", handler: (event: Boundary, ctx: ExtensionContext) => Promise<unknown>): void;
  };
  boundary.on("agent_before_settle", async (event, ctx) => {
    const failed = attempt;
    attempt = undefined;
    if (!failed?.id || event.outcome !== "error" || event.continue || event.entries.length ||
        event.context.pendingMessages.length || ctx.signal?.aborted) return;
    const { kind, index, id } = failed;
    const audit = (action: string, target: number) => pi.appendEntry("hub-task-model", {
      action, kind, from: chain[index], to: chain[target], thinking,
    });
    const resume = () => ({
      entries: [{ type: "context_edit", targetId: id, replacement: null }],
      continue: true,
    });
    if (ctx.model?.provider + "/" + ctx.model?.id !== chain[index] || pi.getThinkingLevel() !== thinking) return;
    if (kind === "transient" && !retried) {
      retried = true;
      await delay(1000, undefined, { signal: ctx.signal }).catch(() => undefined);
      if (ctx.signal?.aborted) return;
      audit("retry", index);
      return resume();
    }
    retried = false;
    const chosen = await selectCandidate(chain, index + 1, async (name, next) => {
      if (ctx.signal?.aborted) return false;
      const split = name.indexOf("/");
      const model = ctx.modelRegistry.find(name.slice(0, split), name.slice(split + 1));
      const selected = model && await pi.setModel(model).catch(() => false);
      if (selected) {
        pi.setThinkingLevel(thinking);
        if (ctx.model?.provider + "/" + ctx.model?.id === name && pi.getThinkingLevel() === thinking && !ctx.signal?.aborted) {
          audit("switch", next);
          return true;
        }
      }
      audit("skip", next);
      return false;
    });
    if (chosen !== undefined) return resume();
    if (!ctx.signal?.aborted) audit("exhausted", index);
  });

  // 注册完成后才暴露握手标志. 仅独立任务的隔离 RPC 进程可见.
  pi.registerCommand("hub-task-model-status", {
    description: "检查任务模型链是否启用",
    handler: async (_args, ctx) => {
      const current = ctx.model?.provider + "/" + ctx.model?.id;
      ctx.ui.notify("任务模型序号: " + (chain.indexOf(current) + 1) + "/" + chain.length, "info");
    },
  });
}
