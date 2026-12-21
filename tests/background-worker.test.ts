import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigurationStore } from "../src/config/store.ts";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import { ManagerRegistry } from "../src/registry/manager-registry.ts";
import { ProjectService } from "../src/projects/project-service.ts";
import {
  BackgroundWorkerManager,
  BackgroundWorkerManagerError,
} from "../src/runtime/background-worker-manager.ts";
import { GatewayWorkerManager } from "../src/runtime/gateway-worker-manager.ts";
import type { PiCliInvocation } from "../src/runtime/pi-cli.ts";

/**
 * 内联 fake RPC 进程, 只实现模型命令与会话元数据, 不调用真实模型。
 */
const MODEL_RPC_SCRIPT = [
  'let buffer = "";',
  'let current = { provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet" };',
  'function send(record) { process.stdout.write(JSON.stringify(record) + String.fromCharCode(10)); }',
  'function handle(command) {',
  '  if (command.type === "get_state") { send({ type: "response", id: command.id, command: command.type, success: true, data: { sessionId: "fake-model-session", sessionFile: "C:/fake-model-session.jsonl", model: current } }); return; }',
  '  if (command.type === "get_available_models") { send({ type: "response", id: command.id, command: command.type, success: true, data: { models: [current, { provider: "openrouter", id: "openai/gpt-4o", name: "GPT-4o" }] } }); return; }',
  '  if (command.type === "set_model") { current = { provider: command.provider, id: command.modelId, name: "switched" }; send({ type: "response", id: command.id, command: command.type, success: true, data: current }); return; }',
  '  send({ type: "response", id: command.id, command: command.type, success: false, error: "unknown" });',
  '}',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", function (chunk) {',
  '  buffer += chunk;',
  '  let index = buffer.indexOf(String.fromCharCode(10));',
  '  while (index >= 0) {',
  '    const line = buffer.slice(0, index);',
  '    buffer = buffer.slice(index + 1);',
  '    if (line) { void handle(JSON.parse(line)); }',
  '    index = buffer.indexOf(String.fromCharCode(10));',
  '  }',
  '});',
  'process.stdin.on("end", function () { process.exit(0); });',
].join(String.fromCharCode(10));

/**
 * 创建 Pi CLI 调用描述, 指向当前 matrix 安装的 npm 包版本。
 *
 * @returns 当前 Pi package 的 Node CLI 调用参数。
 */
async function resolveLocalPiInvocation(): Promise<PiCliInvocation> {
  const packageDirectory = join(
    process.cwd(),
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
  );
  const packageManifest = JSON.parse(
    await readFile(join(packageDirectory, "package.json"), "utf8"),
  ) as { bin?: { pi?: string } };
  const cliEntry = packageManifest.bin?.pi;
  if (typeof cliEntry !== "string") {
    throw new Error("Pi package 未声明 CLI 入口。");
  }
  return {
    command: process.execPath,
    args: [join(packageDirectory, cliEntry)],
  };
}

test("后台 worker 创建、复用和停止原生 session, 空 session 不伪装成可恢复历史", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-worker-"));
  const projectRoot = join(temporaryDirectory, "projects");
  const projectPath = join(projectRoot, "demo");
  const configPath = join(temporaryDirectory, "manager.json");
  const managerDirectory = join(temporaryDirectory, "manager-data");
  const sessionDirectory = join(temporaryDirectory, "pi-sessions");
  const agentDirectory = join(temporaryDirectory, "pi-agent");
  await mkdir(projectPath, { recursive: true });

  const configurationStore = new ConfigurationStore(configPath);
  await configurationStore.update((config) => ({
    ...config,
    allowedProjectRoots: [projectRoot],
  }));
  const projectService = new ProjectService(configurationStore);
  await projectService.add("demo", "测试项目", projectPath);
  const lease = await GatewayLease.acquire(managerDirectory);
  const registry = new ManagerRegistry(managerDirectory, lease);
  const invocation = await resolveLocalPiInvocation();
  const workerManager = new BackgroundWorkerManager({
    projectService,
    registry,
    invocation,
    maxBackgroundWorkers: 2,
    sessionDirectory,
    env: {
      ...process.env,
      PI_CODING_AGENT_DIR: agentDirectory,
      PI_OFFLINE: "1",
      PI_SKIP_VERSION_CHECK: "1",
      PI_PACKAGE_DIR: undefined,
      PI_SUBAGENTS_PI_CODING_AGENT_PACKAGE_ROOT: undefined,
      PI_CODING_AGENT: undefined,
      PI_MODEL: undefined,
      PI_PROVIDER: undefined,
      PI_SESSION_FILE: undefined,
      PI_SESSION_ID: undefined,
    },
    disableDiscoveredResources: true,
  });

  let sessionId: string | undefined;
  try {
    const created = await workerManager.startNew("demo", "兼容性测试 session");
    sessionId = created.sessionId;
    assert.ok(sessionId);
    assert.equal(created.state, "pending");
    assert.equal(created.projectAlias, "demo");
    await assert.rejects(stat(created.sessionFile), { code: "ENOENT" });

    const reused = await workerManager.resume(sessionId);
    assert.equal(reused.sessionId, sessionId);
    assert.equal(Object.keys((await registry.readSnapshot()).instances).length, 1);

    await workerManager.stop(sessionId);
    const saved = await registry.readSnapshot();
    assert.equal(saved.sessions[sessionId].state, "pending");
    assert.equal(Object.keys(saved.instances).length, 0);
    await assert.rejects(
      workerManager.resume(sessionId),
      (error: unknown) => error instanceof BackgroundWorkerManagerError && error.code === "session_not_saved",
    );
  } finally {
    if (sessionId) {
      await workerManager.stop(sessionId).catch(() => undefined);
    }
    await lease.release();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

test("后台路由按指定 session 检查模型、切换并回读, 拒绝其他 session", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-model-"));
  const projectRoot = join(temporaryDirectory, "projects");
  const projectPath = join(projectRoot, "demo");
  const configPath = join(temporaryDirectory, "manager.json");
  const managerDirectory = join(temporaryDirectory, "manager-data");
  await mkdir(projectPath, { recursive: true });

  const configurationStore = new ConfigurationStore(configPath);
  await configurationStore.update((config) => ({
    ...config,
    allowedProjectRoots: [projectRoot],
  }));
  const projectService = new ProjectService(configurationStore);
  await projectService.add("demo", "模型测试项目", projectPath);
  const lease = await GatewayLease.acquire(managerDirectory);
  const registry = new ManagerRegistry(managerDirectory, lease);
  const invocation: PiCliInvocation = {
    command: process.execPath,
    args: ["-e", MODEL_RPC_SCRIPT, "--"],
  };
  const backgroundManager = new BackgroundWorkerManager({
    projectService,
    registry,
    invocation,
  });
  const gatewayWorkerManager = new GatewayWorkerManager(
    backgroundManager,
    {} as never,
    registry,
  );

  try {
    const created = await backgroundManager.startNew("demo");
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
    const after = await backgroundManager.inspectModels(sessionId);
    assert.equal(after.current?.provider, "openrouter");
    assert.equal(after.current?.id, "openai/gpt-4o");

    await assert.rejects(
      gatewayWorkerManager.inspectModels!("other-session"),
      (error: unknown) =>
        error instanceof BackgroundWorkerManagerError && error.code === "worker_not_found",
    );
    await assert.rejects(
      backgroundManager.setSessionModel("other-session", { provider: "x", id: "y" }, created.sessionId),
      (error: unknown) =>
        error instanceof BackgroundWorkerManagerError && error.code === "worker_not_found",
    );
  } finally {
    await backgroundManager.stopAll();
    await lease.release();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});

/**
 * 可中断 fake RPC 进程: prompt 为 hang 时保持 running 直到 abort, 随后仍可继续使用。
 */
const ABORTABLE_RPC_SCRIPT = [
  'let buffer = "";',
  'let hanging = undefined;',
  'function send(record) { process.stdout.write(JSON.stringify(record) + String.fromCharCode(10)); }',
  'function handle(command) {',
  '  if (command.type === "get_state") { send({ type: "response", id: command.id, command: command.type, success: true, data: { sessionId: "fake-abort-session", sessionFile: "C:/fake-abort-session.jsonl" } }); return; }',
  '  if (command.type === "set_session_name") { send({ type: "response", id: command.id, command: command.type, success: true }); return; }',
  '  if (command.type === "prompt") { send({ type: "response", id: command.id, command: command.type, success: true, data: { disposition: "started" } }); if (command.message === "hang") { hanging = command.id; return; } send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "回复: " + command.message }] } }); send({ type: "agent_settled" }); return; }',
  '  if (command.type === "abort") { send({ type: "response", id: command.id, command: command.type, success: true }); if (hanging) { hanging = undefined; send({ type: "message_end", message: { role: "assistant", stopReason: "aborted", content: [] } }); send({ type: "agent_settled" }); } return; }',
  '  send({ type: "response", id: command.id, command: command.type, success: false, error: "unknown" });',
  '}',
  'process.stdin.setEncoding("utf8");',
  'process.stdin.on("data", function (chunk) {',
  '  buffer += chunk;',
  '  let index = buffer.indexOf(String.fromCharCode(10));',
  '  while (index >= 0) {',
  '    const line = buffer.slice(0, index);',
  '    buffer = buffer.slice(index + 1);',
  '    if (line) { void handle(JSON.parse(line)); }',
  '    index = buffer.indexOf(String.fromCharCode(10));',
  '  }',
  '});',
  'process.stdin.on("end", function () { process.exit(0); });',
].join(String.fromCharCode(10));

test("后台 worker 可仅中断运行中的 turn 并保持活跃可继续对话", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "pi-wechat-abort-"));
  const projectRoot = join(temporaryDirectory, "projects");
  const projectPath = join(projectRoot, "demo");
  const configPath = join(temporaryDirectory, "manager.json");
  const managerDirectory = join(temporaryDirectory, "manager-data");
  await mkdir(projectPath, { recursive: true });
  const configurationStore = new ConfigurationStore(configPath);
  await configurationStore.update((config) => ({
    ...config,
    allowedProjectRoots: [projectRoot],
  }));
  const projectService = new ProjectService(configurationStore);
  await projectService.add("demo", "中断测试项目", projectPath);
  const lease = await GatewayLease.acquire(managerDirectory);
  const registry = new ManagerRegistry(managerDirectory, lease);
  const workerManager = new BackgroundWorkerManager({
    projectService,
    registry,
    invocation: {
      command: process.execPath,
      args: ["-e", ABORTABLE_RPC_SCRIPT, "--"],
    },
  });
  let sessionId: string | undefined;
  try {
    const created = await workerManager.startNew("demo", "中断测试");
    sessionId = created.sessionId;
    const pending = workerManager.prompt(sessionId, "hang");
    const deadline = Date.now() + 3000;
    let running = false;
    while (Date.now() < deadline) {
      const snapshot = await registry.readSnapshot();
      if (Object.values(snapshot.instances).some((instance) =>
        instance.sessionId === sessionId && instance.state === "running")) {
        running = true;
        break;
      }
      await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
    }
    assert.equal(running, true);
    const aborted = await workerManager.abort(sessionId);
    assert.equal(aborted, true);
    await assert.rejects(pending, /本轮任务已中断/);
    assert.equal(workerManager.hasWorker(sessionId), true);
    assert.ok((await registry.readSnapshot()).sessions[sessionId]);
    const nextReply = await workerManager.prompt(sessionId, "hello");
    assert.equal(nextReply, "回复: hello");
    assert.equal(await workerManager.abort(sessionId), false);
  } finally {
    if (sessionId) {
      await workerManager.stop(sessionId).catch(() => undefined);
    }
    await lease.release();
    await rm(temporaryDirectory, { recursive: true, force: true });
  }
});
