import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import test from "node:test";
import { ConfigurationStore } from "../src/config/store.ts";
import { GatewayCommandRouter } from "../src/gateway/command-router.ts";
import { DurableMessageQueue } from "../src/gateway/durable-message-queue.ts";
import { registerUiWorkerBridgeHooks, UiWorkerExtensionBridge } from "../src/gateway/ui-worker-extension-bridge.ts";
import { createStableNamedPipe, readUiWorkerLaunchRecord, UiWorkerIpcServer } from "../src/gateway/ui-worker-ipc.ts";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import { ManagerRegistry } from "../src/registry/manager-registry.ts";
import { ProjectService } from "../src/projects/project-service.ts";
import { BackgroundWorkerManager, BackgroundWorkerManagerError } from "../src/runtime/background-worker-manager.ts";
import { GatewayWorkerManager } from "../src/runtime/gateway-worker-manager.ts";
import { UiWorkerManager, UiWorkerManagerError } from "../src/runtime/ui-worker-manager.ts";
import { WorkerModelError } from "../src/runtime/worker-model.ts";
import { InboundAttachmentService } from "../src/gateway/inbound-attachments.ts";
import { TEST_PNG, TEST_PNG_BASE64 } from "./fixtures/test-png.ts";

interface FakeUiWorker {
  instanceId: string;
  state: {
    sessionId: string;
    sessionFile: string;
    cwd: string;
    idle: boolean;
    sessionName?: string;
  };
  modelState: {
    current?: { provider: string; id: string; name?: string };
    available: Array<{ provider: string; id: string; name?: string }>;
    setModelResult: boolean;
    nextAssistantError?: string;
    deferSettle?: boolean;
    settle?: () => void;
  };
  pi: ExtensionAPI;
  context: ExtensionContext;
  bridge: UiWorkerExtensionBridge;
}

/**
 * 创建使用真实 IPC bridge 但不启动 Pi CLI 的 fake UI worker。
 *
 * @param launch 经 IPC server 认证的 launch record。
 * @param cwd 已授权项目目录。
 * @param sessionId Pi session ID。
 * @param sessionFile Pi transcript 路径。
 * @param projectService 项目路径校验服务。
 * @returns 可在测试中模拟 agent_start/message_end/agent_settled 的 worker。
 */
function createFakeUiWorker(
  launch: Awaited<ReturnType<typeof readUiWorkerLaunchRecord>>,
  cwd: string,
  sessionId: string,
  sessionFile: string,
  projectService: ProjectService,
): FakeUiWorker {
  const state: FakeUiWorker["state"] = {
    sessionId,
    sessionFile,
    cwd,
    idle: true,
    sessionName: launch.sessionName,
  };
  const modelState: FakeUiWorker["modelState"] = {
    current: { provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet" },
    available: [
      { provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet" },
      { provider: "openrouter", id: "openai/gpt-4o", name: "GPT-4o" },
    ],
    setModelResult: true,
  };
  let bridge: UiWorkerExtensionBridge;
  const settleTurn = (input: Parameters<ExtensionAPI["sendUserMessage"]>[0]): void => {
    const parts = typeof input === "string" ? [{ type: "text" as const, text: input }] : input;
    const content = parts.find(part => part.type === "text")?.text ?? "";
    const imageNotice = parts.some(part => part.type === "image" &&
      part.data === TEST_PNG_BASE64 && part.mimeType === "image/png") ? " [收到 PNG]" : "";
    const errorMessage = modelState.nextAssistantError;
    modelState.nextAssistantError = undefined;
    bridge.onMessageEnd({
      message: { role: "user", content: parts },
    });
    bridge.onMessageEnd({
      message: errorMessage
        ? {
            role: "assistant",
            content: [{ type: "text", text: `UI fake partial: ${content}` }],
            stopReason: "error",
            errorMessage,
          }
        : { role: "assistant", content: [{ type: "text", text: `UI fake reply: ${content}${imageNotice}` }] },
    });
    state.idle = true;
    bridge.onAgentSettled();
  };
  const pi = {
    setSessionName(name: string) {
      state.sessionName = name;
    },
    setModel(model: { provider: string; id: string; name?: string }) {
      if (!modelState.setModelResult) {
        return false;
      }
      modelState.current = {
        provider: model.provider,
        id: model.id,
        ...(model.name ? { name: model.name } : {}),
      };
      return true;
    },
    sendUserMessage(content: Parameters<ExtensionAPI["sendUserMessage"]>[0]) {
      state.idle = false;
      setImmediate(() => {
        bridge.onAgentStart();
        if (modelState.deferSettle) {
          modelState.settle = () => settleTurn(content);
          return;
        }
        settleTurn(content);
      });
    },
  } as unknown as ExtensionAPI;
  const context = {
    mode: "tui",
    cwd,
    get model() {
      return modelState.current;
    },
    modelRegistry: {
      getAvailable: () => modelState.available,
      find: (provider: string, id: string) =>
        modelState.available.find((model) => model.provider === provider && model.id === id),
    },
    sessionManager: {
      getSessionId: () => state.sessionId,
      getSessionFile: () => state.sessionFile,
      getCwd: () => state.cwd,
      getSessionName: () => state.sessionName,
    },
    isIdle: () => state.idle,
    abort: () => {
      bridge.onMessageEnd({ message: { role: "assistant", stopReason: "aborted", content: [] } });
      state.idle = true;
      bridge.onAgentSettled();
    },
    shutdown: () => {
      void bridge.onSessionShutdown({ reason: "quit" });
    },
  } as unknown as ExtensionContext;
  bridge = new UiWorkerExtensionBridge(launch, projectService);
  return { instanceId: launch.instanceId, state, modelState, pi, context, bridge };
}

test("已启动 UI worker 在 /reload 后复用已消费的一次性启动记录", { timeout: 20000 }, () => verifyReload(false));

test("重载注册遇到持续写锁后自动恢复同一实例的 IPC 连接", { timeout: 29000 }, () => verifyReload(true));

async function verifyReload(blockConfig: boolean): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-ui-reload-"));
  const agentDirectory = join(temporaryDirectory, "pi-agent");
  const managerDirectory = join(agentDirectory, "wechat-session-manager");
  const projectRoot = join(temporaryDirectory, "projects");
  const projectPath = join(projectRoot, "demo");
  const sessionFile = join(temporaryDirectory, "sessions", "ui-reload-session.jsonl");
  await mkdir(projectPath, { recursive: true });
  await mkdir(join(temporaryDirectory, "sessions"), { recursive: true });
  const configStore = new ConfigurationStore(join(agentDirectory, "wechat-session-manager.json"));
  await configStore.update((config) => ({
    ...config,
    allowedProjectRoots: [projectRoot],
    projects: {
      ...config.projects,
      demo: { displayName: "测试项目", path: projectPath },
    },
  }));
  const projectService = new ProjectService(configStore);
  const lease = await GatewayLease.acquire(managerDirectory);
  const registry = new ManagerRegistry(managerDirectory, lease);
  const endpoint = createStableNamedPipe(managerDirectory);
  const server = new UiWorkerIpcServer(managerDirectory, registry, lease, { endpoint });
  const sessionId = randomUUID();
  const notices: string[] = [];
  let currentSessionName: string | undefined;
  let launchIdForTest: string | undefined;
  let firstHooks: Map<string, (...args: unknown[]) => unknown> | undefined;
  let reloadHooks: Map<string, (...args: unknown[]) => unknown> | undefined;
  const previousEnvironment = {
    directory: process.env.PI_WECHAT_MANAGER_DIR,
    launchId: process.env.PI_WECHAT_MANAGER_LAUNCH_ID,
    pipe: process.env.PI_WECHAT_MANAGER_PIPE,
  };
  const sessionContext = {
    mode: "tui",
    cwd: projectPath,
    ui: {
      setStatus: () => undefined,
      setFooter: () => undefined,
      notify: (message: string) => notices.push(message),
    },
    sessionManager: {
      getSessionId: () => sessionId,
      getSessionFile: () => sessionFile,
      getCwd: () => projectPath,
      getSessionName: () => currentSessionName,
    },
    isIdle: () => true,
    abort: () => undefined,
    shutdown: () => undefined,
  } as unknown as ExtensionContext;
  const createHooks = (): Map<string, (...args: unknown[]) => unknown> => {
    const hooks = new Map<string, (...args: unknown[]) => unknown>();
    const api = {
      on: (event: string, handler: unknown) => {
        hooks.set(event, handler as (...args: unknown[]) => unknown);
      },
      setSessionName: (name: string) => {
        currentSessionName = name;
      },
    } as unknown as ExtensionAPI;
    registerUiWorkerBridgeHooks(api, projectService, managerDirectory);
    return hooks;
  };
  const uiManager = new UiWorkerManager({
    managerDirectory,
    projectService,
    registry,
    ipcServer: server,
    launcher: {
      launch: async (_directory, _cwd, launchId) => {
        await writeFile(sessionFile, `${JSON.stringify({ id: sessionId })}\n`, "utf8");
        process.env.PI_WECHAT_MANAGER_DIR = managerDirectory;
        process.env.PI_WECHAT_MANAGER_LAUNCH_ID = launchId;
        process.env.PI_WECHAT_MANAGER_PIPE = endpoint;
        launchIdForTest = launchId;
        firstHooks = createHooks();
        const sessionStart = firstHooks.get("session_start");
        assert.ok(sessionStart);
        await sessionStart({ reason: "new" }, sessionContext);
      },
    },
    invocation: { command: process.execPath, args: [process.execPath] },
    extensionPath: join(process.cwd(), "extensions", "wechat-session-hub.ts"),
    registrationTimeoutMs: 5000,
    shutdownTimeoutMs: 5000,
    platform: "win32",
    probeCapability: async () => ({ supported: true, executable: "C:/WindowsApps/wt.exe" }),
  });

  try {
    await server.listen();
    const created = await uiManager.startNew("demo", "测试字数");
    assert.equal(created.name, "测试字数");
    assert.equal(created.sessionId, sessionId);
    const createdOwner = Object.values((await registry.readSnapshot()).instances).find((instance) =>
      instance.sessionId === sessionId,
    );
    assert.ok(createdOwner);
    const createdLaunchId = launchIdForTest;
    assert.ok(createdLaunchId);
    await assert.rejects(
      readFile(join(managerDirectory, "launches", `${createdLaunchId}.json`)),
      { code: "ENOENT" },
    );
    await assert.rejects(
      readUiWorkerLaunchRecord(managerDirectory, createdLaunchId),
      { code: "launch_record_invalid" },
    );

    assert.equal(process.env.PI_WECHAT_MANAGER_DIR, managerDirectory);
    assert.equal(process.env.PI_WECHAT_MANAGER_LAUNCH_ID, createdLaunchId);
    assert.equal(process.env.PI_WECHAT_MANAGER_PIPE, endpoint);

    const state = process as NodeJS.Process & { piWechatUiWorkerBridge?: UiWorkerExtensionBridge };
    const original = state.piWechatUiWorkerBridge;
    assert.ok(original);
    // 模拟升级前仅从模块闭包读取进程出生标识的旧实现.
    Object.defineProperty(original, "createRegistration", {
      value: async () => ({ processBirthId: createdOwner.processBirthId }),
    });
    Reflect.deleteProperty(original, "processBirthId");
    const initialShutdown = firstHooks?.get("session_shutdown");
    assert.ok(initialShutdown);
    await initialShutdown({ reason: "reload" }, sessionContext);

    const reconnected = new Promise<string>((resolveReconnected) => {
      server.once(
        "worker_registered",
        (connection: { registration: { instanceId: string } }) => resolveReconnected(connection.registration.instanceId),
      );
    });
    reloadHooks = createHooks();
    const reloadStart = reloadHooks.get("session_start");
    assert.ok(reloadStart);
    const lock = configStore.filePath + ".lock";
    if (blockConfig) {
      await configStore.update(config => {
        delete config.defaultProject;
        return config;
      });
      await writeFile(lock, JSON.stringify({ pid: process.pid, token: "external" }), { flag: "wx" });
    }
    await reloadStart({ reason: "reload" }, sessionContext);
    if (blockConfig) {
      assert.ok(notices.some(notice => notice.includes("自动重试")), notices.join(" | "));
      assert.equal(state.piWechatUiWorkerBridge?.getDiagnostics().state, "disconnected");
      await rm(lock);
    }

    assert.equal(
      notices.some((notice) => notice.includes("无法安全读取 UI worker launch record")),
      false,
      `reload 不应再次读取已经消费的一次性 launch record; notices: ${notices.join(" | ")}`,
    );
    await reconnected.then((instanceId) => assert.equal(instanceId, createdOwner.instanceId));
    assert.notEqual(state.piWechatUiWorkerBridge, original);
    assert.equal(state.piWechatUiWorkerBridge?.getDiagnostics().instanceId, createdOwner.instanceId);
    assert.equal((await registry.readSnapshot()).instances[createdOwner.instanceId].processBirthId, createdOwner.processBirthId);
    assert.equal(Reflect.get(original, "closing"), true);
    assert.equal(Reflect.get(original, "recoveryTimer"), undefined);
  } finally {
    const shutdown = (reloadHooks ?? firstHooks)?.get("session_shutdown");
    if (shutdown) {
      await Promise.resolve(shutdown({ reason: "quit" }, sessionContext)).catch(() => undefined);
    }
    await uiManager.detachGateway().catch(() => undefined);
    await lease.release();
    await rm(temporaryDirectory, { recursive: true, force: true });
    restoreEnvironment("PI_WECHAT_MANAGER_DIR", previousEnvironment.directory);
    restoreEnvironment("PI_WECHAT_MANAGER_LAUNCH_ID", previousEnvironment.launchId);
    restoreEnvironment("PI_WECHAT_MANAGER_PIPE", previousEnvironment.pipe);
  }
}

test("没有授权时停止注册, 切换与退出都取消等待中的恢复", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pi-registration-"));
  const store = new ConfigurationStore(join(dir, "config.json"));
  const bridge = new UiWorkerExtensionBridge(undefined, new ProjectService(store), dir);
  const context = {
    sessionManager: {
      getSessionId: () => "local",
      getSessionFile: () => join(dir, "local.jsonl"),
      getCwd: () => dir,
    },
    isIdle: () => true,
  } as unknown as ExtensionContext;
  const attach = () => bridge.attach({} as ExtensionAPI, context);
  try {
    await assert.rejects(attach(), { code: "project_not_registered" });
    assert.equal(Reflect.get(bridge, "recoveryTimer"), undefined);
    await store.update(config => ({ ...config, allowedProjectRoots: [dir] }));
    await writeFile(store.filePath + ".lock", JSON.stringify({ pid: process.pid, token: "other" }));
    for (const reason of ["resume", "quit"] as const) {
      await assert.rejects(attach(), { name: "ConfigurationBusyError" });
      assert.ok(Reflect.get(bridge, "recoveryTimer"));
      await bridge.onSessionShutdown({ reason });
      assert.equal(Reflect.get(bridge, "recoveryTimer"), undefined);
      assert.equal(bridge.getDiagnostics().sessionId, undefined);
    }
  } finally {
    await bridge.onSessionShutdown({ reason: "quit" });
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * 恢复单个 manager 环境变量的原值。
 *
 * @param key 环境变量名。
 * @param value 测试前的环境变量值。
 * @returns 环境变量恢复后正常结束。
 */
function restoreEnvironment(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

test("UI worker 握手、Pi 原生会话切换和微信 route 目标选择", { timeout: 20000 }, async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-ui-worker-"));
  const agentDirectory = join(temporaryDirectory, "pi-agent");
  const managerDirectory = join(agentDirectory, "wechat-session-manager");
  const projectRoot = join(temporaryDirectory, "projects");
  const projectPath = join(projectRoot, "ui-demo");
  const sessionsDirectory = join(temporaryDirectory, "pi-sessions");
  await mkdir(projectPath, { recursive: true });
  await mkdir(sessionsDirectory, { recursive: true });
  const configStore = new ConfigurationStore(join(agentDirectory, "wechat-session-manager.json"));
  await configStore.update((config) => ({
    ...config,
    allowedProjectRoots: [projectRoot],
    projects: {
      ...config.projects,
      demo: { displayName: "UI 测试项目", path: projectPath },
    },
    wechat: {
      ...config.wechat,
      authorizedUserId: "wx-ui-route",
    },
  }));
  const projectService = new ProjectService(configStore);
  const lease = await GatewayLease.acquire(managerDirectory);
  const registry = new ManagerRegistry(managerDirectory, lease);
  const endpoint = createStableNamedPipe(managerDirectory);
  const server = new UiWorkerIpcServer(managerDirectory, registry, lease, { endpoint });
  const workers: FakeUiWorker[] = [];
  let forkBridge: UiWorkerExtensionBridge | undefined;
  const launcher = {
    launch: async (directory: string, cwd: string, launchId: string): Promise<void> => {
      const launch = await readUiWorkerLaunchRecord(directory, launchId);
      const sessionId = launch.mode === "resume" ? launch.sessionId! : "fake-ui-session";
      const sessionFile = launch.mode === "resume"
        ? launch.sessionFile!
        : join(sessionsDirectory, `${sessionId}.jsonl`);
      if (launch.mode === "new") {
        await writeFile(sessionFile, `${JSON.stringify({ id: sessionId })}\n`, "utf8");
      }
      const worker = createFakeUiWorker(launch, cwd, sessionId, sessionFile, projectService);
      workers.push(worker);
      await worker.bridge.attach(worker.pi, worker.context);
    },
  };
  const uiManager = new UiWorkerManager({
    managerDirectory,
    projectService,
    registry,
    ipcServer: server,
    launcher,
    invocation: { command: process.execPath, args: [process.execPath] },
    extensionPath: join(process.cwd(), "extensions", "wechat-session-hub.ts"),
    registrationTimeoutMs: 5000,
    shutdownTimeoutMs: 5000,
    platform: "win32",
    probeCapability: async () => ({ supported: true, executable: "C:/WindowsApps/wt.exe" }),
  });
  const backgroundManager = new BackgroundWorkerManager({
    projectService,
    registry,
    invocation: {
      command: process.execPath,
      args: [join(process.cwd(), "tests", "fixtures", "fake-pi-session-manager.mjs")],
    },
  });
  const gatewayWorkerManager = new GatewayWorkerManager(backgroundManager, uiManager, registry);
  const queue = new DurableMessageQueue(managerDirectory, lease);
  const replies: Array<{ messageId: string; text: string }> = [];
  const router = new GatewayCommandRouter({
    configStore,
    projectService,
    workerManager: gatewayWorkerManager,
    registry,
    queue,
    lease,
    replySink: async (_routeId, messageId, text) => {
      replies.push({ messageId, text });
    },
  });

  try {
    await server.listen();
    await uiManager.startNew("demo", "Fake TUI session");
    const firstSnapshot = await registry.readSnapshot();
    const created = firstSnapshot.sessions["fake-ui-session"];
    assert.ok(created);
    const firstOwner = Object.values(firstSnapshot.instances).find((instance) =>
      instance.sessionId === created.sessionId,
    );
    assert.ok(firstOwner);
    await registry.setRoute("wx-ui-route", {
      sessionId: created.sessionId,
      workerInstanceId: firstOwner.instanceId,
      generation: 1,
      updatedAt: new Date().toISOString(),
    });
    assert.equal(created.mode, "ui");
    assert.equal(created.state, "active");
    assert.equal(replies.length, 0);
    const promptResult = await router.receive({
      messageId: "ui-prompt-message",
      senderId: "wx-ui-route",
      text: "hello",
    });
    assert.equal(promptResult.state, "completed");
    assert.equal(replies[0].text, "UI fake reply: hello");
    const service = new InboundAttachmentService(managerDirectory, async () => TEST_PNG);
    const imagePrompt = (withVoice = false) => service.run("请看图", [
      { kind: "image", media: { query: "probe" } },
      ...(withVoice ? [{ kind: "voice" as const, transcript: "语音测试" }] : []),
    ], (message, media) => {
      assert.equal(message.match(/微信图片 × 1/gu)?.length, 1, "旧版前台收到的正文也必须包含图片标识");
      return gatewayWorkerManager.prompt(created.sessionId, message, firstOwner.instanceId, media);
    });
    assert.equal(await imagePrompt(), "UI fake reply: 请看图\n\n📎 [微信图片 × 1] [收到 PNG]");
    assert.deepEqual(await readdir(join(managerDirectory, "ui-inbound-images")), []);
    Object.assign(workers[0].modelState.current!, { input: ["text"] });
    assert.match(await imagePrompt(), /模型不支持图片输入/);
    const fallbackReply = await imagePrompt(true);
    assert.match(fallbackReply, /仅处理了文字和其他可用附件。\n\nUI fake reply: 请看图\n\n📎 \[微信图片已跳过\] \[语音\]/);
    assert.doesNotMatch(fallbackReply, /微信图片 ×/);
    assert.deepEqual(await readdir(join(managerDirectory, "ui-inbound-images")), []);

    const switchedSessionId = "fake-ui-session-switched";
    const switchedSessionFile = join(sessionsDirectory, `${switchedSessionId}.jsonl`);
    await writeFile(switchedSessionFile, `${JSON.stringify({ id: switchedSessionId })}\n`, "utf8");
    let notifyReattached!: () => void;
    const reattached = new Promise<void>((resolveReattached) => {
      notifyReattached = resolveReattached;
    });
    const onRegistered = (connection: { registration: { instanceId: string; sessionId: string } }): void => {
      if (
        connection.registration.instanceId === firstOwner.instanceId &&
        connection.registration.sessionId === switchedSessionId
      ) {
        server.off("worker_registered", onRegistered);
        notifyReattached();
      }
    };
    server.on("worker_registered", onRegistered);
    const workerState = workers[0].state;
    await workers[0].bridge.onSessionShutdown({ reason: "new" });
    workerState.sessionId = switchedSessionId;
    workerState.sessionFile = switchedSessionFile;
    workerState.sessionName = "切换后的 session";
    await workers[0].bridge.attach(workers[0].pi, workers[0].context);
    await reattached;

    const switched = await registry.readSnapshot();
    assert.equal(switched.sessions[created.sessionId].state, "saved");
    assert.equal(switched.sessions[switchedSessionId].state, "active");
    assert.equal(switched.routes["wx-ui-route"].sessionId, switchedSessionId);
    assert.equal(switched.routes["wx-ui-route"].generation, 2);
    const switchedIndex = switched.sessions[switchedSessionId].publicIndex;
    assert.ok(switchedIndex);
    const switchedPrompt = await router.receive({
      messageId: "ui-switched-prompt",
      senderId: "wx-ui-route",
      text: "after switch",
    });
    assert.equal(switchedPrompt.state, "completed");
    assert.equal(replies[1].text, "UI fake reply: after switch");

    const stopResult = await router.receive({
      messageId: "ui-stop-message",
      senderId: "wx-ui-route",
      text: `/stop ${switchedIndex}`,
    });
    assert.equal(stopResult.state, "completed");
    const stopped = await registry.readSnapshot();
    assert.equal(stopped.sessions[switchedSessionId].state, "saved");
    assert.equal(stopped.routes["wx-ui-route"], undefined);
    assert.equal(Object.values(stopped.instances).some((instance) => instance.sessionId === switchedSessionId), false);

    const resumeResult = await router.receive({
      messageId: "ui-resume-message",
      senderId: "wx-ui-route",
      text: `/resume ${switchedIndex}`,
    });
    assert.equal(resumeResult.state, "completed");
    const resumed = (await registry.readSnapshot()).sessions[switchedSessionId];
    assert.equal(resumed.sessionId, switchedSessionId);
    assert.equal(resumed.mode, "ui");
    await assert.rejects(gatewayWorkerManager.stop(switchedSessionId, true, "stale-instance"), /没有可停止/);
    await assert.rejects(gatewayWorkerManager.abort(switchedSessionId, "stale-instance"), /没有可中断/);
    assert.equal((await gatewayWorkerManager.getAvailableOwner(switchedSessionId))?.mode, "ui");
    assert.equal(resumed.state, "active");
    const stopResumedResult = await router.receive({
      messageId: "ui-stop-resumed-message",
      senderId: "wx-ui-route",
      text: `/stop ${switchedIndex}`,
    });
    assert.equal(stopResumedResult.state, "completed");
    assert.equal((await registry.readSnapshot()).sessions[switchedSessionId].state, "saved");

    const resumedUiSession = await uiManager.resume(switchedSessionId);
    const beforeSecondAttach = await registry.readSnapshot();
    const firstRouteOwner = Object.values(beforeSecondAttach.instances).find((instance) =>
      instance.sessionId === switchedSessionId && instance.mode === "ui",
    );
    assert.ok(firstRouteOwner);
    await registry.setRoute("wx-ui-route", {
      sessionId: switchedSessionId,
      workerInstanceId: firstRouteOwner.instanceId,
      generation: 1,
      updatedAt: new Date().toISOString(),
    });

    const forkState = {
      sessionId: switchedSessionId,
      sessionFile: resumedUiSession.sessionFile,
      cwd: projectPath,
      sessionName: "分叉前",
    };
    forkBridge = new UiWorkerExtensionBridge(undefined, projectService, managerDirectory);
    const forkPi = {
      sendUserMessage(content: string) {
        setImmediate(() => {
          forkBridge?.onAgentStart();
          forkBridge?.onMessageEnd({ message: { role: "user", content: [{ type: "text", text: content }] } });
          forkBridge?.onMessageEnd({ message: { role: "assistant", content: [{ type: "text", text: `分叉 UI 回复: ${content}` }] } });
          forkBridge?.onAgentSettled();
        });
      },
    } as unknown as ExtensionAPI;
    const forkContext = {
      mode: "tui",
      cwd: projectPath,
      sessionManager: {
        getSessionId: () => forkState.sessionId,
        getSessionFile: () => forkState.sessionFile,
        getCwd: () => forkState.cwd,
        getSessionName: () => forkState.sessionName,
      },
      isIdle: () => true,
      abort: () => undefined,
      shutdown: () => undefined,
    } as unknown as ExtensionContext;
    const secondRegistered = new Promise<void>((resolveRegistered) => {
      const listener = (connection: { registration: { instanceId: string } }): void => {
        if (connection.registration.instanceId === forkBridge?.getDiagnostics().instanceId) {
          server.off("worker_registered", listener);
          resolveRegistered();
        }
      };
      server.on("worker_registered", listener);
    });
    await forkBridge.attach(forkPi, forkContext);
    await secondRegistered;
    const multiRuntime = await registry.readSnapshot();
    const sessionOwners = Object.values(multiRuntime.instances).filter((instance) =>
      instance.sessionId === switchedSessionId && instance.state !== "stale" && instance.state !== "stopping",
    );
    assert.equal(sessionOwners.length, 2);
    assert.equal(multiRuntime.routes["wx-ui-route"].workerInstanceId, forkBridge.getDiagnostics().instanceId);
    const selectedRuntimePrompt = await router.receive({
      messageId: "ui-selected-runtime-prompt",
      senderId: "wx-ui-route",
      text: "发给选中的 TUI",
    });
    assert.equal(selectedRuntimePrompt.state, "completed");
    assert.equal(replies.at(-1)?.text, "分叉 UI 回复: 发给选中的 TUI");

    const childSessionId = "fake-ui-session-child";
    const childSessionFile = join(sessionsDirectory, `${childSessionId}.jsonl`);
    await writeFile(childSessionFile, `${JSON.stringify({ id: childSessionId })}\n`, "utf8");
    await forkBridge.onSessionShutdown({ reason: "fork" });
    forkState.sessionId = childSessionId;
    forkState.sessionFile = childSessionFile;
    forkState.sessionName = "分叉后";
    const childRegistered = new Promise<void>((resolveRegistered) => {
      const listener = (connection: { registration: { instanceId: string; sessionId: string } }): void => {
        if (
          connection.registration.instanceId === forkBridge?.getDiagnostics().instanceId &&
          connection.registration.sessionId === childSessionId
        ) {
          server.off("worker_registered", listener);
          resolveRegistered();
        }
      };
      server.on("worker_registered", listener);
    });
    await forkBridge.attach(forkPi, forkContext);
    await childRegistered;
    const afterFork = await registry.readSnapshot();
    assert.equal(afterFork.routes["wx-ui-route"].sessionId, childSessionId);
    assert.equal(afterFork.sessions[switchedSessionId].state, "active");
    assert.equal(afterFork.instances[firstRouteOwner.instanceId].sessionId, switchedSessionId);
    assert.equal(afterFork.routes["wx-ui-route"].workerInstanceId, forkBridge.getDiagnostics().instanceId);
  } finally {
    await forkBridge?.onSessionShutdown({ reason: "quit" }).catch(() => undefined);
    for (const worker of workers) {
      await worker.bridge.onSessionShutdown({ reason: "quit" }).catch(() => undefined);
    }
    await uiManager.detachGateway().catch(() => undefined);
    await lease.release();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("非 Windows 平台在创建或恢复可见 UI 会话前阻塞并给出平台原因", async () => {
  const manager = createBlockingManager({ platform: "darwin" });
  const blockedError = (error: unknown): boolean =>
    error instanceof UiWorkerManagerError &&
    error.code === "unsupported_platform" &&
    /仅支持 Windows|依赖 Windows Terminal/.test(error.message);

  await assert.rejects(manager.startNew("demo"), blockedError);
  await assert.rejects(manager.resume("any-session"), blockedError);
});

test("缺少 Windows Terminal 时阻塞可见 UI 会话并在提示中说明 wt.exe 缺失", async () => {
  const manager = createBlockingManager({
    platform: "win32",
    probeCapability: async () => ({
      supported: false,
      reason: "未找到 Windows Terminal (wt.exe), 请先安装 Windows Terminal 或将其加入应用执行别名",
    }),
  });
  await assert.rejects(
    manager.startNew("demo"),
    (error: unknown) =>
      error instanceof UiWorkerManagerError &&
      error.code === "wt_not_found" &&
      /wt\.exe/.test(error.message) &&
      /background/.test(error.message),
  );
});

test("可见 UI 能力失败结果不缓存 安装 Windows Terminal 后无需重启即可恢复", async () => {
  let probeCount = 0;
  const manager = createBlockingManager({
    platform: "win32",
    probeCapability: async () => {
      probeCount += 1;
      return probeCount === 1
        ? { supported: false, reason: "未找到 Windows Terminal (wt.exe)" }
        : { supported: true, executable: "C:/WindowsApps/wt.exe" };
    },
  });
  await assert.rejects(manager.startNew("demo"), (error: unknown) =>
    error instanceof UiWorkerManagerError && error.code === "wt_not_found");
  const capability = await manager.describeUiModeCapability();
  assert.equal(capability.supported, true);
  assert.equal(probeCount, 2);
});

/**
 * 创建只验证 UI 模式前置阻塞的 UiWorkerManager。
 *
 * @param options 平台和可选能力探测器。
 * @returns 依赖被最小化替身填充的 manager。
 */
function createBlockingManager(options: {
  platform: NodeJS.Platform;
  probeCapability?: () => Promise<import("../src/gateway/windows-terminal-launcher.ts").WindowsTerminalCapability>;
}): UiWorkerManager {
  const ipcServer = {
    setHandlers: () => undefined,
    listen: async () => undefined,
  } as unknown as UiWorkerIpcServer;
  return new UiWorkerManager({
    managerDirectory: join(tmpdir(), "pi-wechat-blocking-manager"),
    projectService: {
      resolve: async () => {
        throw new Error("不应在阻塞校验通过前解析项目");
      },
    } as unknown as ProjectService,
    registry: {
      readSnapshot: async () => {
        throw new Error("不应在阻塞校验通过前读取 registry");
      },
    } as unknown as ManagerRegistry,
    ipcServer,
    invocation: { command: process.execPath, args: [process.execPath] },
    extensionPath: join(process.cwd(), "extensions", "wechat-session-hub.ts"),
    platform: options.platform,
    ...(options.probeCapability ? { probeCapability: options.probeCapability } : {}),
  });
}

test("UI 路由检查模型、切换回读, 忙碌拒绝且 assistant 错误脱敏透传", { timeout: 20000 }, async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-ui-model-"));
  const agentDirectory = join(temporaryDirectory, "pi-agent");
  const managerDirectory = join(agentDirectory, "wechat-session-manager");
  const projectRoot = join(temporaryDirectory, "projects");
  const projectPath = join(projectRoot, "model-demo");
  const sessionsDirectory = join(temporaryDirectory, "pi-sessions");
  await mkdir(projectPath, { recursive: true });
  await mkdir(sessionsDirectory, { recursive: true });
  const configStore = new ConfigurationStore(join(agentDirectory, "wechat-session-manager.json"));
  await configStore.update((config) => ({
    ...config,
    allowedProjectRoots: [projectRoot],
    projects: {
      ...config.projects,
      demo: { displayName: "UI 模型测试项目", path: projectPath },
    },
  }));
  const projectService = new ProjectService(configStore);
  const lease = await GatewayLease.acquire(managerDirectory);
  const registry = new ManagerRegistry(managerDirectory, lease);
  const endpoint = createStableNamedPipe(managerDirectory);
  const server = new UiWorkerIpcServer(managerDirectory, registry, lease, { endpoint });
  const workers: FakeUiWorker[] = [];
  const launcher = {
    launch: async (directory: string, cwd: string, launchId: string): Promise<void> => {
      const launch = await readUiWorkerLaunchRecord(directory, launchId);
      const sessionId = launch.sessionId ?? "fake-ui-model-session";
      const sessionFile = launch.sessionFile ?? join(sessionsDirectory, `${sessionId}.jsonl`);
      await writeFile(sessionFile, `${JSON.stringify({ id: sessionId })}\n`, "utf8");
      const worker = createFakeUiWorker(launch, cwd, sessionId, sessionFile, projectService);
      workers.push(worker);
      await worker.bridge.attach(worker.pi, worker.context);
    },
  };
  const uiManager = new UiWorkerManager({
    managerDirectory,
    projectService,
    registry,
    ipcServer: server,
    launcher,
    invocation: { command: process.execPath, args: [process.execPath] },
    extensionPath: join(process.cwd(), "extensions", "wechat-session-hub.ts"),
    registrationTimeoutMs: 5000,
    shutdownTimeoutMs: 5000,
    platform: "win32",
    probeCapability: async () => ({ supported: true, executable: "C:/WindowsApps/wt.exe" }),
  });
  const gatewayWorkerManager = new GatewayWorkerManager(
    {} as BackgroundWorkerManager,
    uiManager,
    registry,
  );

  try {
    await server.listen();
    const created = await uiManager.startNew("demo", "UI 模型测试");
    const sessionId = created.sessionId;
    const inspected = await gatewayWorkerManager.inspectModels!(sessionId);
    assert.deepEqual(inspected.current, {
      provider: "anthropic",
      id: "claude-sonnet-4",
      name: "Sonnet",
    });
    assert.deepEqual(inspected.available[1], {
      provider: "openrouter",
      id: "openai/gpt-4o",
      name: "GPT-4o",
    });

    const switched = await gatewayWorkerManager.setSessionModel!(sessionId, {
      provider: "openrouter",
      id: "openai/gpt-4o",
      name: "GPT-4o",
    });
    assert.equal(switched.provider, "openrouter");
    assert.equal(switched.id, "openai/gpt-4o");
    assert.equal((await uiManager.inspectModels(sessionId)).current?.id, "openai/gpt-4o");
    await assert.rejects(
      gatewayWorkerManager.inspectModels!("other-ui-session"),
      (error: unknown) =>
        error instanceof BackgroundWorkerManagerError && error.code === "worker_not_found",
    );

    workers[0].modelState.nextAssistantError = "401 invalid api key sk-SECRET-UI";
    await assert.rejects(
      gatewayWorkerManager.prompt(sessionId, "会失败的输入"),
      (error: unknown) =>
        error instanceof WorkerModelError &&
        error.code === "model_unauthorized" &&
        !error.message.includes("sk-SECRET-UI") &&
        !error.message.includes("UI fake partial"),
    );

    workers[0].modelState.deferSettle = true;
    const runningPrompt = uiManager.prompt(sessionId, "占用中的输入");
    await new Promise<void>((resolveTick) => setImmediate(resolveTick));
    await assert.rejects(
      uiManager.inspectModels(sessionId),
      (error: unknown) => error instanceof UiWorkerManagerError && error.code === "worker_busy",
    );
    await assert.rejects(
      uiManager.setSessionModel(sessionId, { provider: "anthropic", id: "claude-sonnet-4" }),
      (error: unknown) => error instanceof UiWorkerManagerError && error.code === "worker_busy",
    );
    workers[0].modelState.settle?.();
    await runningPrompt;
  } finally {
    for (const worker of workers) {
      await worker.bridge.onSessionShutdown({ reason: "quit" }).catch(() => undefined);
    }
    await uiManager.detachGateway().catch(() => undefined);
    await lease.release();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("UI worker 中断只结束当前任务并保留 tab 连接活跃", { timeout: 20000 }, async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-ui-abort-"));
  const agentDirectory = join(temporaryDirectory, "pi-agent");
  const managerDirectory = join(agentDirectory, "wechat-session-manager");
  const projectRoot = join(temporaryDirectory, "projects");
  const projectPath = join(projectRoot, "ui-abort");
  const sessionsDirectory = join(temporaryDirectory, "pi-sessions");
  await mkdir(projectPath, { recursive: true });
  await mkdir(sessionsDirectory, { recursive: true });
  const configStore = new ConfigurationStore(join(agentDirectory, "wechat-session-manager.json"));
  await configStore.update((config) => ({
    ...config,
    allowedProjectRoots: [projectRoot],
    projects: {
      ...config.projects,
      demo: { displayName: "UI 中断测试", path: projectPath },
    },
  }));
  const projectService = new ProjectService(configStore);
  const lease = await GatewayLease.acquire(managerDirectory);
  const registry = new ManagerRegistry(managerDirectory, lease);
  const endpoint = createStableNamedPipe(managerDirectory);
  const server = new UiWorkerIpcServer(managerDirectory, registry, lease, { endpoint });
  const workers: FakeUiWorker[] = [];
  const launcher = {
    launch: async (directory: string, cwd: string, launchId: string): Promise<void> => {
      const launch = await readUiWorkerLaunchRecord(directory, launchId);
      const sessionId = launch.mode === "resume" ? launch.sessionId! : "fake-ui-abort-session";
      const sessionFile = launch.mode === "resume"
        ? launch.sessionFile!
        : join(sessionsDirectory, `${sessionId}.jsonl`);
      if (launch.mode === "new") {
        await writeFile(sessionFile, `${JSON.stringify({ id: sessionId })}\n`, "utf8");
      }
      const worker = createFakeUiWorker(launch, cwd, sessionId, sessionFile, projectService);
      workers.push(worker);
      await worker.bridge.attach(worker.pi, worker.context);
    },
  };
  const uiManager = new UiWorkerManager({
    managerDirectory,
    projectService,
    registry,
    ipcServer: server,
    launcher,
    invocation: { command: process.execPath, args: [process.execPath] },
    extensionPath: join(process.cwd(), "extensions", "wechat-session-hub.ts"),
    registrationTimeoutMs: 5000,
    shutdownTimeoutMs: 5000,
    platform: "win32",
    probeCapability: async () => ({ supported: true, executable: "C:/WindowsApps/wt.exe" }),
  });
  try {
    await server.listen();
    const created = await uiManager.startNew("demo", "UI 中断");
    const worker = workers[0];
    assert.ok(worker);
    worker.modelState.deferSettle = true;
    const pending = uiManager.prompt(created.sessionId, "长任务");
    const pendingRejected = assert.rejects(pending, /本轮任务已中断/);
    const deadline = Date.now() + 3000;
    let running = false;
    while (Date.now() < deadline) {
      const snapshot = await registry.readSnapshot();
      if (snapshot.instances[worker.instanceId]?.state === "running") {
        running = true;
        break;
      }
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
    }
    assert.equal(running, true);
    assert.equal(await uiManager.abort(created.sessionId), true);
    await pendingRejected;
    assert.equal(worker.state.idle, true);
    assert.equal(uiManager.hasConnection(worker.instanceId), true);
    const afterAbort = await registry.readSnapshot();
    assert.ok(afterAbort.instances[worker.instanceId]);
    assert.equal(afterAbort.instances[worker.instanceId].state, "idle");
    assert.equal(afterAbort.sessions[created.sessionId].state, "active");
    worker.modelState.deferSettle = false;
    assert.equal(await uiManager.prompt(created.sessionId, "继续"), "UI fake reply: 继续");
  } finally {
    for (const worker of workers) {
      await worker.bridge.onSessionShutdown({ reason: "quit" }).catch(() => undefined);
    }
    await uiManager.detachGateway().catch(() => undefined);
    await lease.release();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
