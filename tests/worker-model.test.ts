import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyModelError,
  isWorkerModelErrorCode,
  modelsEqual,
  modelErrorFromText,
  toWorkerModel,
  WorkerModelError,
} from "../src/runtime/worker-model.ts";

test("classifyModelError 按已知 provider 错误分类且返回稳定类别", () => {
  assert.equal(classifyModelError("404 model not found: vendor/x"), "model_not_found");
  assert.equal(classifyModelError("401 invalid api key sk-secret-value"), "model_unauthorized");
  assert.equal(classifyModelError("403 forbidden for this key"), "model_unauthorized");
  assert.equal(classifyModelError("429 rate limit exceeded, retry later"), "model_rate_limited");
  assert.equal(classifyModelError("ETIMEDOUT after 30000ms"), "model_timeout");
  assert.equal(classifyModelError("请求超时"), "model_timeout");
  assert.equal(classifyModelError("upstream internal error"), "model_error");
  assert.equal(classifyModelError(""), undefined);
  assert.equal(classifyModelError(undefined), undefined);
});

test("WorkerModelError 使用固定脱敏文案, 不携带原始错误文本或凭据", () => {
  const raw = "401 invalid api key sk-very-secret-token for provider openrouter";
  const error = modelErrorFromText(raw);
  assert.equal(error.code, "model_unauthorized");
  assert.equal(error.name, "WorkerModelError");
  assert.equal(error.message, "模型认证失败, 请检查 provider 的密钥或权限配置。");
  assert.equal(error.message.includes("sk-very-secret-token"), false);
  assert.equal(error.message.includes("openrouter"), false);
  assert.equal(new WorkerModelError("model_not_found").message.includes("404"), false);
});

test("toWorkerModel 原样保留 provider 与含斜杠的模型 ID", () => {
  const model = toWorkerModel({
    provider: "openrouter",
    id: "openai/gpt-4o-2024-08-06",
    name: "GPT-4o",
    baseUrl: "https://secret.example/key",
  });
  assert.deepEqual(model, {
    provider: "openrouter",
    id: "openai/gpt-4o-2024-08-06",
    name: "GPT-4o",
  });
  assert.equal(toWorkerModel({ provider: "x", id: 1 }), undefined);
  assert.equal(toWorkerModel({ provider: "", id: "y" }), undefined);
  assert.equal(toWorkerModel(null), undefined);
});

test("modelsEqual 与 isWorkerModelErrorCode 使用精确比较", () => {
  const left = { provider: "openrouter", id: "openai/gpt-4o" };
  assert.equal(modelsEqual(left, { provider: "openrouter", id: "openai/gpt-4o" }), true);
  assert.equal(modelsEqual(left, { provider: "openrouter", id: "openai/gpt-4o-mini" }), false);
  assert.equal(modelsEqual(left, { provider: "anthropic", id: "openai/gpt-4o" }), false);
  assert.equal(modelsEqual(undefined, left), false);
  assert.equal(isWorkerModelErrorCode("model_rate_limited"), true);
  assert.equal(isWorkerModelErrorCode("worker_busy"), false);
  assert.equal(isWorkerModelErrorCode(undefined), false);
});

test("modelErrorFromText 对未知文本使用默认类别", () => {
  const error = modelErrorFromText("something unexpected happened in provider");
  assert.equal(error.code, "model_error");
  assert.equal(modelErrorFromText("timeout", "model_not_found").code, "model_timeout");
});
