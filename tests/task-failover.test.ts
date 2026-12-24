import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ConfigurationStore } from "../src/config/store.ts";
import { ProjectService } from "../src/projects/project-service.ts";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import { ManagerRegistry } from "../src/registry/manager-registry.ts";
import { SessionModelStore } from "../src/router/model-store.ts";
import { SessionModelService } from "../src/router/session-model-service.ts";
import { SmartRouterService } from "../src/router/smart-router-service.ts";
import { BackgroundWorkerManager } from "../src/runtime/background-worker-manager.ts";
import { GatewayWorkerManager } from "../src/runtime/gateway-worker-manager.ts";
import { BackgroundPiWorker } from "../src/runtime/background-pi-worker.ts";
import { failureKind, TaskModelFailure } from "../src/runtime/model-failover.ts";

test("硬额度优先于 429, 临时故障有限重试, 非模型故障不切换", () => {
  for (const error of ["429: You have exceeded the weekly usage quota", "insufficient_quota", "余额不足"]) {
    assert.equal(failureKind(error), "quota");
  }
  for (const error of ["429 too many requests", "503", "connection timed out"]) {
    assert.equal(failureKind(error), "transient");
  }
  assert.equal(failureKind("404 model_not_found"), "unavailable");
  for (const error of ["permission denied", "401: quota exceeded", "aborted", "context length exceeded", "业务校验失败"]) {
    assert.equal(failureKind(error), undefined);
  }
});

const cli = process.env.HUB_TEST_FAILOVER_CLI;
test("真实 Pi RPC 与本地故障注入: 工具后切换, 恢复, 耗尽, 不重投", { skip: !cli, timeout: 55000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), "hub-chain-"));
  const workers: BackgroundPiWorker[] = [];
  t.after(async () => {
    await Promise.allSettled(workers.map(worker => worker.shutdown({ abortRunning: true })));
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  const requests: string[] = [];
  const outcomes: string[] = [];
  const toolContexts: number[] = [];
  const server = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    const body = JSON.parse(input);
    requests.push(body.model);
    toolContexts.push(body.messages.filter((m: { role: string }) => m.role === "tool").length);
    const action = outcomes.shift() ?? "unexpected";
    if (action === "gone") {
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: { message: "model retired is not available" } }));
      return;
    }
    if (action === "quota" || action === "busy" || action === "unexpected") {
      res.writeHead(action === "unexpected" ? 400 : 429, { "Content-Type": "application/json", "x-should-retry": "false" });
      res.end(JSON.stringify({ error: { message: action === "quota" ? "You have exceeded the weekly usage quota" : action } }));
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    const delta = action === "tool" ? { role: "assistant", tool_calls: [{ index: 0, id: "read1",
      type: "function", function: { name: "read", arguments: JSON.stringify({ path: "sample.txt" }) } }] } :
      { role: "assistant", content: action };
    const frame = { id: "reply", object: "chat.completion.chunk", created: 123, model: body.model,
      choices: [{ index: 0, delta, finish_reason: action === "tool" ? "tool_calls" : "stop" }] };
    res.end("data: " + JSON.stringify(frame) + "\n\ndata: [DONE]\n\n");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const provider = (id: string) => ({
    baseUrl: "http://127.0.0.1:" + addr.port + "/v1", api: "openai-completions", apiKey: "test",
    models: [{ id, name: id, reasoning: true, thinkingLevelMap: { max: "high" } }],
  });
  await writeFile(join(root, "sample.txt"), "工具只执行一次");
  await writeFile(join(root, "models.json"), JSON.stringify({ providers: { first: provider("one"), second: provider("two") } }));
  await writeFile(join(root, "settings.json"), JSON.stringify({ defaultProvider: "first", defaultModel: "one",
    retry: { enabled: true, maxRetries: 2, baseDelayMs: 50 } }));
  const options = { invocation: { command: process.execPath, args: [cli!, "--offline", "--no-approve"] },
    cwd: root, sessionDirectory: join(root, "sessions"), disableDiscoveredResources: true, turnTimeoutMs: 17000,
    env: { ...process.env, PI_CODING_AGENT_DIR: root, PI_CODING_AGENT_SESSION_DIR: join(root, "sessions"), PI_OFFLINE: "1" },
    taskProfile: { model: "first/one", thinking: "max", fallbackModels: ["second/two"] } };
  const worker = await BackgroundPiWorker.start(options);
  workers.push(worker);
  outcomes.push("tool", "quota", "已恢复");
  assert.equal(await worker.prompt("读取示例"), "已恢复");
  assert.deepEqual(requests.splice(0), ["one", "one", "two"]);
  assert.deepEqual(toolContexts.splice(0), [0, 1, 1]);
  const entries = (await readFile(worker.info.sessionFile, "utf8")).trim().split("\n").map(line => JSON.parse(line));
  assert.equal(entries.filter(e => e.message?.role === "user").length, 1);
  assert.equal(entries.filter(e => e.message?.role === "toolResult" && !e.message.isError).length, 1);
  assert.equal(entries.filter(e => e.type === "context_edit" && e.replacement === null).length, 1);
  assert.equal(entries.filter(e => e.customType === "hub-task-model" && e.data.action === "switch").length, 1);
  assert.ok(entries.some(e => e.customType === "hub-task-model" && e.data.action === "finished" &&
    e.data.model === "second/two" && e.data.thinking === "max"));
  outcomes.push("继续");
  assert.equal(await worker.prompt("继续"), "继续");
  assert.deepEqual(requests.splice(0), ["two"]);
  await worker.shutdown();
  const next = await BackgroundPiWorker.start(options);
  workers.push(next);
  outcomes.push("busy", "busy", "quota");
  await assert.rejects(next.prompt("额度耗尽"), TaskModelFailure);
  assert.deepEqual(requests.splice(0), ["one", "one", "two"]);
  await next.shutdown();

  const legacy = await BackgroundPiWorker.start({ ...options, taskProfile: { model: "first/one", thinking: "max" } });
  workers.push(legacy);
  outcomes.push("busy", "原生恢复");
  assert.equal(await legacy.prompt("原生重试"), "原生恢复");
  assert.deepEqual(requests.splice(0), ["one", "one"]);
  await legacy.shutdown();

  const firstError = await BackgroundPiWorker.start({ ...options, taskProfile: {
    ...options.taskProfile, fallbackModels: ["missing/offline", "second/two"],
  } });
  workers.push(firstError);
  outcomes.push("quota", "首轮恢复");
  assert.equal(await firstError.prompt("首轮直接切换"), "首轮恢复");
  assert.deepEqual(requests.splice(0), ["one", "two"]);
  await firstError.shutdown();

  const directory = join(root, "state");
  const configStore = new ConfigurationStore(join(root, "config.json"));
  await mkdir(join(root, "demo"));
  await configStore.update(c => ({ ...c, allowedProjectRoots: [root], routing: {
    ...c.routing, mode: "smart", model: { provider: "first", id: "one" }, fallbackModels: ["second/two"],
  } }));
  const projectService = new ProjectService(configStore);
  await projectService.add("demo", "入口测试", join(root, "demo"));
  const lease = await GatewayLease.acquire(directory);
  const registry = new ManagerRegistry(directory, lease);
  const background = new BackgroundWorkerManager({ registry, projectService, invocation: options.invocation,
    sessionDirectory: options.sessionDirectory, env: options.env, disableDiscoveredResources: true });
  const workerManager = new GatewayWorkerManager(background, {} as never, registry);
  const store = new SessionModelStore(directory, lease);
  const service = new SessionModelService({ store, workerManager, registry, configStore });
  const router = new SmartRouterService(configStore, projectService, registry, workerManager, service);
  try {
    const { sessionId } = await background.startNew("demo");
    await registry.setRouterState({ mode: "smart", routerSessionId: sessionId, updatedAt: new Date().toISOString() });
    const query = "现在有哪些会话活跃";
    outcomes.push("gone", "已找到会话");
    const plan = await router.planRouterTurn(query, "direct-1", query);
    assert.ok(plan.kind === "meta" && plan.reply === "已找到会话");
    assert.deepEqual(requests.splice(0), ["one", "two"]);
    assert.equal((await store.get(sessionId))?.current?.id, "two");
    outcomes.push("tool", "gone");
    await assert.rejects(router.planRouterTurn(query, "direct-2", query), /未重投/);
    assert.deepEqual(requests.splice(0), ["one", "one"]);
  } finally {
    await background.stopAll();
    await lease.release();
  }
});
