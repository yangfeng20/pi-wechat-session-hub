import { TaskModelFailure, failureKind, selectCandidate, type FailureKind } from "./model-failover.ts";
import { WorkerTurnAbortedError } from "./worker-turn.ts";
import { isRouterReceipt, parseRouterTurnId } from "../router/router-context.ts";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { PiCliInvocation } from "./pi-cli.ts";
import { PiRpcClient, PiRpcError } from "./pi-rpc-client.ts";
import {
  classifyModelError,
  modelsEqual,
  modelErrorFromText,
  toWorkerModel,
  WorkerModelError,
  type WorkerModel,
} from "./worker-model.ts";
import type { SessionIndexRecord, WorkerState } from "../registry/types.ts";
import { fileURLToPath } from "node:url";
import { detectsTextOnlyModel, markSkippedImages, IMAGES_SKIPPED_NOTICE, TEXT_ONLY_MODEL_NOTICE, toPiImageContent, type PromptMedia } from "../gateway/inbound-images.ts";

type TaskProfile = SessionIndexRecord["taskProfile"];

/** 启动和续接均核实实际配置, 不允许模糊匹配或降级. */
function verifyTaskProfile(profile: TaskProfile, state: unknown): void {
  if (!profile) return;
  const data = asRecord(state);
  const model = asRecord(data?.model);
  if (!model || ![profile.model, ...(profile.fallbackModels ?? [])].includes(model.provider + "/" + model.id) ||
      data?.thinkingLevel !== profile.thinking) {
    throw new PiRpcError("独立任务模型或思考等级不符, 已停止投递.");
  }
}
/** 只在尚未投递时挑选可用模型. RPC 断线或状态不明不重放任何请求. */
async function selectTaskModel(client: PiRpcClient, profile: NonNullable<TaskProfile>) {
  const commands = asRecord((await client.request({ type: "get_commands" })).data)?.commands;
  if (!Array.isArray(commands) || !commands.some(command =>
    command?.source === "extension" && command.name === "hub-task-model-status")) {
    throw new PiRpcError("任务故障转移扩展未就绪, 请核实 Pi 版本和扩展加载状态.");
  }
  const candidates = [profile.model, ...(profile.fallbackModels ?? [])];
  const catalogue = asRecord((await client.request({ type: "get_available_models" })).data)?.models;
  if (!Array.isArray(catalogue)) throw new PiRpcError("无法核实独立任务模型列表.");
  const available = catalogue.map(toWorkerModel);
  const chosen = await selectCandidate(candidates, 0, async name => {
    const target = available.find(m => m && m.provider + "/" + m.id === name);
    if (!target) return false;
    await client.request({ type: "set_model", provider: target.provider, modelId: target.id });
    await client.request({ type: "set_thinking_level", level: profile.thinking });
    const state = asRecord((await client.request({ type: "get_state" })).data);
    if (!modelsEqual(toWorkerModel(state?.model), target)) throw new WorkerModelError("model_verification_failed");
    return state?.thinkingLevel === profile.thinking;
  });
  if (chosen === undefined) throw new TaskModelFailure(candidates.map(() => "unavailable"));
}

export interface BackgroundPiWorkerOptions {
  taskProfile?: TaskProfile;
  invocation: PiCliInvocation;
  cwd: string;
  name?: string;
  sessionFile?: string;
  sessionDirectory?: string;
  env?: NodeJS.ProcessEnv;
  disableDiscoveredResources?: boolean;
  startupTimeoutMs?: number;
  turnTimeoutMs?: number;
  shutdownTimeoutMs?: number;
}

export interface BackgroundPiSessionInfo {
  taskProfile?: TaskProfile;
  instanceId: string;
  pid: number;
  processBirthId: string;
  sessionId: string;
  sessionFile: string;
  cwd: string;
  name?: string;
}

/** 通过 Pi RPC get_state 核实的运行时活动快照. */
export interface PiRuntimeActivitySnapshot {
  sessionId?: string;
  sessionFile?: string;
  isStreaming: boolean;
  isCompacting: boolean;
  pendingMessageCount: number;
}

/**
 * 表示后台 Pi worker 当前不可接受消息。
 */
export class BackgroundWorkerBusyError extends Error {
  /**
   * 创建 worker busy 错误。
   *
   * @param message 面向用户的中文错误信息。
   */
  constructor(message: string) {
    super(message);
    this.name = "BackgroundWorkerBusyError";
  }
}

/**
 * 通过 Pi RPC 管理一个原生持久化 session 的后台 runtime。
 */
export class BackgroundPiWorker extends EventEmitter {
  readonly info: BackgroundPiSessionInfo;
  readonly client: PiRpcClient;
  private currentState: WorkerState = "idle";
  private readonly turnTimeoutMs: number | undefined;
  private readonly shutdownTimeoutMs: number;
  private lastAgentActivityAtMs?: number;
  private activityVersion = 0;

  /** 同毫秒内开始并结束的原生任务也会改变活动代次. */
  get agentActivityVersion(): number {
    return this.activityVersion;
  }

  /**
   * 创建已完成 Pi RPC 握手的后台 worker。
   *
   * @param client Pi RPC 客户端。
   * @param info Pi 返回的 session 和进程信息。
   * @param turnTimeoutMs 单轮模型执行超时。
   * @param shutdownTimeoutMs 优雅退出等待时长。
   */
  private constructor(
    client: PiRpcClient,
    info: BackgroundPiSessionInfo,
    turnTimeoutMs: number | undefined,
    shutdownTimeoutMs: number,
  ) {
    super();
    this.client = client;
    this.info = info;
    this.turnTimeoutMs = turnTimeoutMs;
    this.shutdownTimeoutMs = shutdownTimeoutMs;
    this.currentState = client.isClosed ? "stale" : "idle";
    client.on("process_exit", () => this.setState("stale"));
    // 记录所有来源的 agent 生命周期活动, 包括非 Hub 发起的原生定时任务.
    const recordAgentActivity = (): void => {
      this.activityVersion++;
      this.lastAgentActivityAtMs = Date.now();
    };
    client.on("agent_start", recordAgentActivity);
    client.on("agent_end", recordAgentActivity);
    client.on("agent_settled", recordAgentActivity);
  }

  /**
   * 创建或恢复 Pi session, 并等待 Pi 报告 sessionId/sessionFile。
   *
   * @param options worker 启动参数。
   * @returns 已注册 session 信息的后台 worker。
   * @throws {PiRpcError} Pi 启动失败或未返回 session 元数据时抛出。
   */
  static async start(options: BackgroundPiWorkerOptions): Promise<BackgroundPiWorker> {
    const args: string[] = [];
    const chain = options.taskProfile?.fallbackModels?.length ? options.taskProfile : undefined;
    if (options.sessionDirectory) {
      args.push("--session-dir", options.sessionDirectory);
    }
    if (options.sessionFile) {
      args.push("--session", options.sessionFile);
    }
    if (options.name) {
      args.push("--name", options.name);
    }
    if (options.taskProfile) {
      const { model, thinking } = options.taskProfile;
      const split = model.indexOf("/");
      if (split <= 0 || split === model.length - 1) throw new PiRpcError("独立任务模型格式错误.");
      // 白名单加载, 避免新会话或审核续接接管项目共享调度.
      args.push("--no-extensions", "-e", fileURLToPath(new URL("../../extensions/wechat-session-hub.ts", import.meta.url)));
      if (chain) {
        args.push("-e", fileURLToPath(new URL("./task-failover.ts", import.meta.url)));
      } else {
        args.push("--provider", model.slice(0, split), "--model", model.slice(split + 1), "--thinking", thinking);
      }
      if (!options.disableDiscoveredResources) args.push("-e", "builtin:mcp");
    }
    if (options.disableDiscoveredResources) {
      args.push(
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
      );
    }

    const client = await PiRpcClient.start({
      invocation: options.invocation,
      args,
      cwd: options.cwd,
      env: chain ? { ...(options.env ?? process.env), PI_HUB_TASK_PROFILE: JSON.stringify(chain) } : options.env,
      requestTimeoutMs: options.startupTimeoutMs ?? 15000,
    });

    try {
      if (chain) await selectTaskModel(client, chain);
      const stateResponse = await client.request(
        { type: "get_state" },
        options.startupTimeoutMs ?? 15000,
      );
      if (options.name) {
        await client.request(
          { type: "set_session_name", name: options.name },
          options.startupTimeoutMs ?? 15000,
        );
      }
      const state = asRecord(stateResponse.data);
      verifyTaskProfile(options.taskProfile, state);
      if (options.taskProfile && !options.sessionFile && state?.messageCount !== 0) {
        throw new PiRpcError("独立任务未获得空白上下文.");
      }
      const sessionId = state?.sessionId;
      const sessionFile = state?.sessionFile;
      if (typeof sessionId !== "string" || !sessionId || typeof sessionFile !== "string" || !sessionFile) {
        throw new PiRpcError("Pi RPC 未返回持久化 sessionId/sessionFile。");
      }
      const pid = client.pid;
      if (typeof pid !== "number") {
        throw new PiRpcError("Pi RPC 子进程缺少 PID。");
      }
      if (client.isClosed) {
        throw new PiRpcError("Pi RPC 在完成启动握手后立即退出。");
      }
      const info: BackgroundPiSessionInfo = {
        ...(options.taskProfile ? { taskProfile: options.taskProfile } : {}),
        instanceId: randomUUID(),
        pid,
        processBirthId: `${pid}:${client.spawnedAt}`,
        sessionId,
        sessionFile,
        cwd: options.cwd,
        ...(options.name
          ? { name: options.name }
          : typeof state.sessionName === "string"
            ? { name: state.sessionName }
            : {}),
      };
      return new BackgroundPiWorker(
        client,
        info,
        options.turnTimeoutMs,
        options.shutdownTimeoutMs ?? 5000,
      );
    } catch (error) {
      await client.shutdown(2000).catch(() => undefined);
      throw error;
    }
  }

  /**
   * 获取 worker 当前运行状态。
   *
   * @returns worker 状态。
   */
  get state(): WorkerState {
    return this.currentState;
  }

  /**
   * 最近一次 Pi agent 生命周期活动时间, 包含非 Hub 发起的 turn.
   *
   * @returns 毫秒时间戳或 undefined.
   */
  get lastAgentActivityAt(): number | undefined {
    return this.lastAgentActivityAtMs;
  }

  /**
   * 通过 Pi RPC get_state 读取当前活动快照, 不向 session 写入消息.
   *
   * 字段缺失、类型异常或 RPC 失败时返回 undefined, 调用方必须按不确定处理.
   *
   * @param timeoutMs 单次查询超时毫秒数.
   * @returns 运行时活动快照或 undefined.
   */
  async getRuntimeActivity(timeoutMs = 3000): Promise<PiRuntimeActivitySnapshot | undefined> {
    if (this.currentState === "stale" || this.currentState === "stopping" || this.client.isClosed) {
      return undefined;
    }
    try {
      const response = await this.client.request({ type: "get_state" }, timeoutMs);
      const data = asRecord(response.data);
      if (!data) {
        return undefined;
      }
      if (
        typeof data.isStreaming !== "boolean" ||
        typeof data.isCompacting !== "boolean" ||
        typeof data.pendingMessageCount !== "number" ||
        !Number.isInteger(data.pendingMessageCount) ||
        data.pendingMessageCount < 0
      ) {
        return undefined;
      }
      return {
        ...(typeof data.sessionId === "string" ? { sessionId: data.sessionId } : {}),
        ...(typeof data.sessionFile === "string" ? { sessionFile: data.sessionFile } : {}),
        isStreaming: data.isStreaming,
        isCompacting: data.isCompacting,
        pendingMessageCount: data.pendingMessageCount,
      };
    } catch {
      return undefined;
    }
  }

  /**
   * 向后台 Pi session 发送一条用户消息并等待本轮最终文本。
   *
   * @param message 用户消息正文。
   * @returns Pi 最终 assistant 文本。
   * @throws {BackgroundWorkerBusyError} worker 正在执行其他 turn 时抛出。
   * @throws {PiRpcError} prompt 被拒绝、超时或没有最终文本时抛出。
   */
  async prompt(message: string, media?: PromptMedia): Promise<string> {
    if (this.currentState !== "idle") {
      throw new BackgroundWorkerBusyError("后台 Pi session 当前不可接受新消息。");
    }
    if (!message.trim()) {
      throw new PiRpcError("不能发送空消息。");
    }

    this.setState("running");
    if (this.info.taskProfile) {
      try {
        verifyTaskProfile(this.info.taskProfile, (await this.client.request({ type: "get_state" })).data);
      } catch (error) {
        this.setState("idle");
        throw error;
      }
    }
    let images = media?.images;
    let skippedImages = false;
    if (images?.length) {
      try {
        const state = await this.client.request({ type: "get_state" });
        if (detectsTextOnlyModel(asRecord(state.data)?.model)) {
          if (!media?.allowTextFallback) {
            this.setState("idle");
            return TEXT_ONLY_MODEL_NOTICE;
          }
          images = undefined;
          skippedImages = true;
        }
      } catch (error) {
        if (this.state !== "stale") this.setState("idle");
        throw error;
      }
    }
    let accepted = false;
    let settled = false;
    let interrupted = false;
    let assistantModelError: WorkerModelError | undefined;
    const profile = this.info.taskProfile;
    const chain = profile?.fallbackModels?.length ? [profile.model, ...profile.fallbackModels] : [];
    const failures: FailureKind[] = chain.map(() => "unavailable");
    const router = !profile && Boolean(parseRouterTurnId(message));
    let routerRetry: FailureKind | undefined;
    let hasOutput = false;
    let managedFailure = false;
    let finalTaskText = "";
    const abortController = new AbortController();
    const assistantMessages: string[] = [];
    const onMessageEnd = (event: Record<string, unknown>): void => {
      const agentMessage = asRecord(event.message);
      if (router && agentMessage?.role === "toolResult") hasOutput = true;
      if (agentMessage && isRouterReceipt(message, agentMessage)) {
        if (router) assistantModelError = undefined;
        assistantMessages.push("路由决策已记录");
        return;
      }
      if (agentMessage?.role !== "assistant") {
        return;
      }
      if (agentMessage.stopReason === "aborted") {
        interrupted = true;
        return;
      }
      const text = extractAssistantText(agentMessage.content);
      if (router) {
        if (agentMessage.stopReason !== "error" || !Array.isArray(agentMessage.content) || agentMessage.content.length) hasOutput = true;
        routerRetry = !hasOutput ? failureKind(String(agentMessage.errorMessage ?? "")) : undefined;
        if (agentMessage.stopReason === "stop" && text) assistantModelError = undefined;
      }
      if (profile) {
        finalTaskText = agentMessage.stopReason === "stop" ? text : "";
        const kind = /^hub-task:(quota|unavailable|transient)$/.exec(String(agentMessage.errorMessage))?.[1];
        const index = chain.indexOf(agentMessage.provider + "/" + agentMessage.model);
        managedFailure = agentMessage.stopReason === "error" && !!kind && index >= 0;
        if (managedFailure) failures[index] = kind as FailureKind;
        if (finalTaskText) assistantModelError = undefined;
      }
      if (agentMessage.stopReason === "error") {
        assistantModelError = modelErrorFromText(agentMessage.errorMessage);
      }
      if (text) {
        assistantMessages.push(text);
      }
    };
    this.client.on("message_end", onMessageEnd);
    const settledPromise = this.client.waitForEvent(
      "agent_settled",
      this.turnTimeoutMs,
      abortController.signal,
    );

    try {
      const response = await this.client.request({
        type: "prompt",
        message: skippedImages ? markSkippedImages(message) : message,
        ...(images?.length ? { images: images.map(toPiImageContent) } : {}),
      });
      const responseData = asRecord(response.data);
      if (responseData?.disposition === "handled") {
        throw new PiRpcError("Pi extension 已处理该消息, 没有启动模型 turn。", "prompt");
      }
      accepted = true;
      const end = await settledPromise;
      settled = true;
      if (interrupted || ((profile || router) && end.aborted === true)) throw new WorkerTurnAbortedError();
      if (managedFailure) throw new TaskModelFailure(failures);
      if (routerRetry && assistantModelError) {
        assistantModelError = new WorkerModelError(assistantModelError.code, routerRetry);
      }
      if (assistantModelError) {
        throw assistantModelError;
      }
      const finalText = profile ? finalTaskText : assistantMessages.at(-1);
      if (!finalText) {
        throw new PiRpcError("Pi session 已结束本轮, 但没有可返回的 assistant 文本。");
      }
      return skippedImages ? `${IMAGES_SKIPPED_NOTICE}\n\n${finalText}` : finalText;
    } catch (error) {
      abortController.abort();
      await settledPromise.catch(() => undefined);
      if (error instanceof WorkerTurnAbortedError || error instanceof TaskModelFailure) throw error;
      if (assistantModelError) {
        throw assistantModelError;
      }
      if (
        error instanceof PiRpcError &&
        classifyModelError(error.message) === "model_timeout"
      ) {
        throw new WorkerModelError("model_timeout");
      }
      throw error;
    } finally {
      this.client.off("message_end", onMessageEnd);
      if ((settled || !accepted) && this.state !== "stale") {
        this.setState("idle");
      }
    }
  }

  /**
   * 读取当前模型和可用模型列表, 不向 session 注入任何 user message。
   *
   * @returns 当前模型与可用模型列表; 当前模型未知时省略 current。
   * @throws {BackgroundWorkerBusyError} worker 正在执行 turn 时抛出。
   * @throws {WorkerModelError} Pi 返回可识别的模型错误时抛出脱敏错误。
   */
  async inspectModels(): Promise<{ current?: WorkerModel; available: WorkerModel[] }> {
    this.assertModelControlIdle();
    const state = await this.requestModelData({ type: "get_state" });
    const catalogue = await this.requestModelData({ type: "get_available_models" });
    const current = toWorkerModel(state.model);
    const available = Array.isArray(catalogue.models)
      ? catalogue.models
          .map((entry: unknown) => toWorkerModel(entry))
          .filter((entry: WorkerModel | undefined): entry is WorkerModel => entry !== undefined)
      : [];
    return { ...(current ? { current } : {}), available };
  }

  /**
   * 通过 Pi RPC 切换模型, 并在切换后回读 get_state 核实实际模型。
   *
   * @param model 目标模型, provider 与 id 原样下发。
   * @returns 回读核实后的实际模型。
   * @throws {BackgroundWorkerBusyError} worker 正在执行 turn 时抛出。
   * @throws {WorkerModelError} 模型不存在、无权限、限流、超时或回读不一致时抛出脱敏错误。
   */
  async setModel(model: WorkerModel): Promise<WorkerModel> {
    this.assertModelControlIdle();
    await this.requestModelData({
      type: "set_model",
      provider: model.provider,
      modelId: model.id,
    });
    const after = await this.requestModelData({ type: "get_state" });
    const verified = toWorkerModel(after.model);
    if (!verified || !modelsEqual(verified, model)) {
      throw new WorkerModelError("model_verification_failed");
    }
    return verified;
  }

  /**
   * 在模型读取或切换前拒绝忙碌或失效的 worker。
   *
   * @returns 空闲时正常结束。
   * @throws {BackgroundWorkerBusyError} 正在执行 turn 时抛出。
   * @throws {PiRpcError} worker 已停止或正在停止时抛出。
   */
  private assertModelControlIdle(): void {
    if (this.currentState === "running") {
      throw new BackgroundWorkerBusyError(
        "后台 Pi session 正在执行; 拒绝在 turn 中读取或切换模型。",
      );
    }
    if (this.currentState !== "idle") {
      throw new PiRpcError("后台 Pi session 不可用; 拒绝模型操作。");
    }
  }

  /**
   * 发送模型控制 RPC 并将可识别的 Pi 错误转成脱敏错误。
   *
   * @param command RPC 命令。
   * @returns data 对象; 非对象时返回空对象。
   * @throws {WorkerModelError} Pi 错误文本可识别时抛出脱敏错误。
   */
  private async requestModelData(
    command: Record<string, unknown> & { type: string },
  ): Promise<Record<string, unknown>> {
    try {
      const response = await this.client.request(command);
      return asRecord(response.data) ?? {};
    } catch (error) {
      if (error instanceof PiRpcError) {
        const code = classifyModelError(error.message);
        if (code) {
          throw new WorkerModelError(code);
        }
      }
      throw error;
    }
  }

  /**
   * 仅中断正在执行的 turn 并保持后台 worker 活跃。
   *
   * @returns 实际中断了运行中的 turn 时返回 true; 当前空闲时返回 false。
   * @throws {PiRpcError} Pi 未确认 abort 或未在期限内回到空闲时抛出。
   */
  async abort(): Promise<boolean> {
    if (this.currentState !== "running") {
      return false;
    }
    await this.client.request({ type: "abort" }, this.turnTimeoutMs ?? 10000);
    await this.waitForIdleAfterAbort(10000);
    return true;
  }

  /**
   * 等待 abort 后 worker 离开 running 状态, 不关闭进程。
   *
   * @param timeoutMs 最长等待毫秒数。
   * @returns 已离开 running 状态时正常结束。
   * @throws {PiRpcError} 超时后仍处于 running 时抛出。
   */
  private waitForIdleAfterAbort(timeoutMs: number): Promise<void> {
    if (this.currentState !== "running") {
      return Promise.resolve();
    }
    return new Promise<void>((resolveIdle, rejectIdle) => {
      const cleanup = (): void => {
        clearTimeout(timer);
        this.off("state_change", onStateChange);
      };
      const onStateChange = (state: WorkerState): void => {
        if (state === "running") {
          return;
        }
        cleanup();
        resolveIdle();
      };
      const timer = setTimeout(() => {
        cleanup();
        rejectIdle(new PiRpcError("后台 Pi session 未在期限内确认中断。"));
      }, timeoutMs);
      timer.unref();
      this.on("state_change", onStateChange);
    });
  }

  /**
   * 优雅关闭 worker; 正在运行时需显式指定允许 abort。
   *
   * @param options 关闭策略。
   * @returns 无返回值。
   * @throws {BackgroundWorkerBusyError} 正在运行且未授权 abort 时抛出。
   * @throws {PiRpcError} Pi 未能在超时内退出时抛出, 不会自动强杀。
   */
  async shutdown(options: { abortRunning?: boolean } = {}): Promise<void> {
    if (this.currentState === "stale") {
      return;
    }
    if (this.currentState === "running") {
      if (!options.abortRunning) {
        throw new BackgroundWorkerBusyError(
          "后台 Pi session 正在执行; 请等待结束或显式确认 abort 后再关闭。",
        );
      }
      await this.client.request({ type: "abort" }, this.turnTimeoutMs);
    }
    this.setState("stopping");
    await this.client.shutdown(this.shutdownTimeoutMs);
    this.setState("stale");
  }

  /**
   * 更新 worker 状态并通知监听者。
   *
   * @param state 新状态。
   * @returns 无返回值。
   */
  private setState(state: WorkerState): void {
    if (this.currentState === state) {
      return;
    }
    this.currentState = state;
    this.emit("state_change", state);
  }
}

/**
 * 将未知 RPC payload 转换为对象。
 *
 * @param value 待检查值。
 * @returns 普通对象或 undefined。
 */
function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

/**
 * 提取 assistant 消息中的普通文本, 不暴露 thinking 或工具参数。
 *
 * @param content Pi message content。
 * @returns 拼接后的普通文本。
 */
function extractAssistantText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .map((block) => asRecord(block))
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block?.text as string)
    .join("");
}
