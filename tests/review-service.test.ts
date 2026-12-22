import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import { ReviewStore } from "../src/review/store.ts";
import { ReviewService, matchReview, parseReviewDecision } from "../src/review/service.ts";
import type { ReviewRecord } from "../src/review/types.ts";

const fakeLease = {
  assertOwned: async () => undefined,
} as unknown as GatewayLease;

test("通用审核回复解析支持通过、修改、取消和拒绝", () => {
  assert.deepEqual(parseReviewDecision("通过"), { decision: "approve" });
  assert.deepEqual(parseReviewDecision("修改: 第二条补充影响范围"), {
    decision: "request_changes",
    feedback: "第二条补充影响范围",
  });
  assert.deepEqual(parseReviewDecision("取消"), { decision: "cancel" });
  assert.deepEqual(parseReviewDecision("拒绝 原因"), { decision: "reject" });
  assert.equal(parseReviewDecision("继续排查") , undefined);
});

test("审核匹配优先按序号和标题, 多条歧义不猜测", () => {
  const records = [
    { reviewId: "1", title: "日报", category: "work-report" },
    { reviewId: "2", title: "发布计划", category: "release-plan" },
  ] as ReviewRecord[];
  assert.equal(matchReview(records, "通过 2")?.reviewId, "2");
  assert.equal(matchReview(records, "通过日报")?.reviewId, "1");
  assert.equal(matchReview(records, "通过"), undefined);
  assert.equal(matchReview(records.slice(0, 1), "通过日志查看日报"), undefined);
  assert.equal(matchReview(records.slice(0, 1), "通过 其他标题"), undefined);
  assert.equal(matchReview(records, "修改 2: 补充日报"), records[1]);
  assert.equal(parseReviewDecision("修改路由代码"), undefined);
});

test("ReviewStore 原子保存审核记录并递增版本", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-review-store-"));
  try {
    const store = new ReviewStore(directory, fakeLease);
    const record = await store.create({
      title: "日报",
      category: "work-report",
      content: "v1",
      sourceSessionId: "session-1",
      continuation: {},
    });
    assert.equal(record.version, 1);
    const updated = await store.updateRecord(record.reviewId, (current) => ({
      ...current,
      content: "v2",
      version: current.version + 1,
    }));
    assert.equal(updated.content, "v2");
    assert.equal((await store.read()).records[record.reviewId].content, "v2");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

/** 创建带真实 store 与隔离 worker facade 的审核服务。 */
async function createReviewService(
  t: TestContext,
  options: { failPrompt?: Error } = {},
): Promise<{ service: ReviewService; store: ReviewStore; prompts: string[] }> {
  const directory = await mkdtemp(join(tmpdir(), "pi-review-service-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const store = new ReviewStore(directory, fakeLease);
  const prompts: string[] = [];
  const notifications = { notifyInteractive: async () => ({ kind: "sent" }) } as never;
  const workerManager = {
    resume: async () => undefined,
    prompt: async (_sessionId: string, message: string) => {
      prompts.push(message);
      if (options.failPrompt) {
        throw options.failPrompt;
      }
      return "来源会话已续接";
    },
  } as never;
  return { service: new ReviewService(store, notifications, workerManager), store, prompts };
}

test("decide 在锁内原子认领, 并发不同操作只有一方续接一次", async (t) => {
  const { service, store, prompts } = await createReviewService(t);
  const record = await service.request({
    title: "日报",
    category: "work-report",
    content: "v1",
    sourceSessionId: "session-1",
    continuation: { onApprovePrompt: "执行发布", onChangesRequestedPrompt: "按意见修改" },
  });
  assert.equal(await service.hasPendingOrActiveContinuation(record.sourceSessionId), false);
  const [approve, changes] = await Promise.all([
    service.decide(record.reviewId, "approve", undefined, 1),
    service.decide(record.reviewId, "request_changes", "补充范围", 1),
  ]);
  assert.equal(prompts.length, 1, "并发决定只允许一次来源续接");
  const decisions = [approve.decision, changes.decision].filter(Boolean);
  assert.equal(new Set(decisions).size, 1, "只有一方决定生效");
  const saved = (await store.read()).records[record.reviewId];
  assert.equal(saved.decision, decisions[0]);
});

test("版本过期的审核决定被拒绝且不产生续接", async (t) => {
  const { service, prompts } = await createReviewService(t);
  const record = await service.request({
    title: "发布计划",
    category: "release-plan",
    content: "v1",
    sourceSessionId: "session-1",
    continuation: { onApprovePrompt: "执行发布" },
  });
  await service.update(record.reviewId, "v2", "新摘要");
  const stale = await service.decide(record.reviewId, "approve", undefined, 1);
  assert.equal(prompts.length, 0, "旧版本决定不应续接新版本内容");
  assert.equal(stale.status, "pending");
  assert.equal(stale.version, 2);
  const fresh = await service.decide(record.reviewId, "approve", undefined, 2);
  assert.equal(prompts.length, 1);
  assert.equal(fresh.status, "completed");
});

test("续接失败只记录脱敏原因, 不重投且不暴露原始异常文本", async (t) => {
  const { service, store, prompts } = await createReviewService(t, {
    failPrompt: new Error("Bearer sk-secret-token provider error"),
  });
  const record = await service.request({
    title: "发布计划",
    category: "release-plan",
    content: "v1",
    sourceSessionId: "session-1",
    continuation: { onApprovePrompt: "执行发布" },
  });
  const updated = await service.decide(record.reviewId, "approve", undefined, 1);
  assert.equal(prompts.length, 1);
  assert.match(updated.failureMessage ?? "", /不会自动重投/u);
  assert.doesNotMatch(updated.failureMessage ?? "", /sk-secret-token|Bearer/u);
  assert.equal((await store.read()).records[record.reviewId].status, "failed");
});
