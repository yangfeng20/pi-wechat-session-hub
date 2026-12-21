import assert from "node:assert/strict";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { PiRpcClient, PiRpcError } from "../src/runtime/pi-rpc-client.ts";
import { BackgroundPiWorker, BackgroundWorkerBusyError } from "../src/runtime/background-pi-worker.ts";
import { WorkerModelError } from "../src/runtime/worker-model.ts";

const fixturePath = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-pi-rpc.mjs");

/**
 * 内联 fake RPC 进程, 覆盖模型命令与 assistant error 事件, 不修改共享 fixture。
 */
const MODEL_RPC_SCRIPT = [
  'let buffer = "";',
  'let current = { provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet" };',
  'const mode = process.env.FAKE_RPC_MODE || "";',
  'function send(record) { process.stdout.write(JSON.stringify(record) + String.fromCharCode(10)); }',
  'function handle(command) {',
  '  if (command.type === "get_state") { send({ type: "response", id: command.id, command: command.type, success: true, data: { sessionId: "fake", sessionFile: "C:/fake.jsonl", model: current } }); return; }',
  '  if (command.type === "get_available_models") { send({ type: "response", id: command.id, command: command.type, success: true, data: { models: [current, { provider: "openrouter", id: "openai/gpt-4o", name: "GPT-4o" }] } }); return; }',
  '  if (command.type === "set_model") {',
  '    if (mode === "seterror") { send({ type: "response", id: command.id, command: command.type, success: false, error: "404 Model not found: bad/id" }); return; }',
  '    current = { provider: command.provider, id: command.modelId, name: "switched" };',
  '    send({ type: "response", id: command.id, command: command.type, success: true, data: current });',
  '    return;',
  '  }',
  '  if (command.type === "abort") { send({ type: "agent_settled" }); send({ type: "response", id: command.id, command: command.type, success: true, data: {} }); return; }',
  '  if (command.type === "prompt") {',
  '    send({ type: "response", id: command.id, command: command.type, success: true, data: { disposition: "started" } });',
  '    if (mode === "error") {',
  '      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial answer" }], stopReason: "error", errorMessage: "401 invalid api key sk-SECRET-PROBE" } });',
  '    } else {',
  '      send({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "normal reply" }] } });',
  '    }',
  '    if (mode === "busy") { return; }',
  '    send({ type: "agent_settled" });',
  '    return;',
  '  }',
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
 * 启动内联 fake RPC worker。
 *
 * @param mode fake 行为模式。
 * @returns 已完成握手的 worker。
 */
async function startModelWorker(
  mode: string,
  turnTimeoutMs?: number,
): Promise<BackgroundPiWorker> {
  return BackgroundPiWorker.start({
    invocation: { command: process.execPath, args: ["-e", MODEL_RPC_SCRIPT, "--"] },
    cwd: process.cwd(),
    env: { ...process.env, FAKE_RPC_MODE: mode },
    startupTimeoutMs: 2000,
    turnTimeoutMs,
  });
}

test("RPC 客户端按 LF 分帧, 并等待 agent_settled 后交付文本", async () => {
  const client = await PiRpcClient.start({
    invocation: {
      command: process.execPath,
      args: [fixturePath],
    },
    cwd: process.cwd(),
    requestTimeoutMs: 2000,
  });

  try {
    const state = await client.request({ type: "get_state" });
    assert.equal(state.success, true);
    const messageEnd = client.waitForEvent<{ type: string; message: { content: Array<{ text: string }> } }>(
      "message_end",
      2000,
    );
    const agentSettled = client.waitForEvent<{ type: string }>("agent_settled", 2000);
    await client.request({ type: "prompt", message: "测试输入" });

    const message = await messageEnd;
    await agentSettled;
    assert.equal(message.message.content[0].text, "第一段\u2028第二段");
    await assert.rejects(
      client.request({ type: "unknown_test_command" }),
      PiRpcError,
    );
  } finally {
    await client.shutdown();
  }
});

test("后台 worker 只提取最终 assistant 文本, 不包含 thinking", async () => {
  const worker = await BackgroundPiWorker.start({
    invocation: {
      command: process.execPath,
      args: [fixturePath],
    },
    cwd: process.cwd(),
  });
  try {
    const response = await worker.prompt("测试输入");
    assert.equal(response, "第一段\u2028第二段");
    assert.equal(worker.state, "idle");
  } finally {
    await worker.shutdown();
  }
});

test("后台 RPC 对未处理的 confirm dialog 自动拒绝", async () => {
  const client = await PiRpcClient.start({
    invocation: {
      command: process.execPath,
      args: [fixturePath],
    },
    cwd: process.cwd(),
    requestTimeoutMs: 2000,
  });

  try {
    const uiResponse = client.waitForEvent<{ type: string; confirmed: boolean }>(
      "ui_response_received",
      2000,
    );
    const command = await client.request({ type: "test_ui" });
    const response = await uiResponse;
    assert.equal(command.success, true);
    assert.equal(response.confirmed, false);
  } finally {
    await client.shutdown();
  }
});

test("模型读取保留 provider 与含斜杠 ID, 切换后回读核实实际模型", async () => {
  const worker = await startModelWorker("models");
  try {
    const before = await worker.inspectModels();
    assert.deepEqual(before.current, { provider: "anthropic", id: "claude-sonnet-4", name: "Sonnet" });
    assert.deepEqual(before.available[1], {
      provider: "openrouter",
      id: "openai/gpt-4o",
      name: "GPT-4o",
    });

    const target = { provider: "openrouter", id: "openai/gpt-4o", name: "GPT-4o" };
    const verified = await worker.setModel(target);
    assert.equal(verified.provider, "openrouter");
    assert.equal(verified.id, "openai/gpt-4o");
    const after = await worker.inspectModels();
    assert.equal(after.current?.provider, "openrouter");
    assert.equal(after.current?.id, "openai/gpt-4o");
  } finally {
    await worker.shutdown();
  }
});

test("assistant stopReason error 即使已有文本也抛脱敏错误, 不返回之前文本", async () => {
  const worker = await startModelWorker("error");
  try {
    await assert.rejects(
      worker.prompt("不会返回的部分文本"),
      (error: unknown) =>
        error instanceof WorkerModelError &&
        error.code === "model_unauthorized" &&
        !error.message.includes("sk-SECRET-PROBE") &&
        !error.message.includes("partial answer"),
    );
    assert.equal(worker.state, "idle");
  } finally {
    await worker.shutdown();
  }
});

test("turn 中拒绝模型操作, 且等待 agent_settled 超时归类为脱敏 model_timeout", async () => {
  const worker = await startModelWorker("busy", 400);
  try {
    const running = worker.prompt("占用中的输入").catch((error: unknown) => error);
    await assert.rejects(
      worker.inspectModels(),
      (error: unknown) => error instanceof BackgroundWorkerBusyError,
    );
    await assert.rejects(
      worker.setModel({ provider: "anthropic", id: "claude-sonnet-4" }),
      (error: unknown) => error instanceof BackgroundWorkerBusyError,
    );
    const timeoutError = await running;
    assert.ok(timeoutError instanceof WorkerModelError);
    assert.equal(timeoutError.code, "model_timeout");
  } finally {
    await worker.shutdown({ abortRunning: true }).catch(() => undefined);
  }
});

test("set_model 的 404 响应转成脱敏 model_not_found, 不暴露原始错误文本", async () => {
  const worker = await startModelWorker("seterror");
  try {
    await assert.rejects(
      worker.setModel({ provider: "bad", id: "bad/id" }),
      (error: unknown) =>
        error instanceof WorkerModelError &&
        error.code === "model_not_found" &&
        !error.message.includes("bad/id") &&
        !error.message.includes("404"),
    );
  } finally {
    await worker.shutdown();
  }
});
