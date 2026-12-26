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
    { reviewId: "1", number: 1, title: "日报", category: "work-report" },
    { reviewId: "2", number: 2, title: "发布计划", category: "release-plan" },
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
  options: { delivery?: string; failPrompt?: Error; sendImage?: () => Promise<{ messageId: string; sha256: string }> } = {},
): Promise<{ service: ReviewService; store: ReviewStore; prompts: string[] }> {
  const directory = await mkdtemp(join(tmpdir(), "pi-review-service-"));
  t.after(async () => {
    await rm(directory, { recursive: true, force: true });
  });
  const store = new ReviewStore(directory, fakeLease);
  const prompts: string[] = [];
  const notifications = { sendImage: options.sendImage, notifyInteractive: async () => ({ kind: options.delivery ?? "sent" }) } as never;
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

test("文字通知失败或积压不能决定, 修改续接未产生新版时不得重复批准", async t => {
  const input = { title: "通知", category: "test", sourceSessionId: "s", content: "原稿",
    continuation: { onChangesRequestedPrompt: "修改" } };
  for (const delivery of ["queued", "failed", "dropped", "sent"]) {
    const { service, store } = await createReviewService(t, { delivery });
    if (delivery === "failed" || delivery === "dropped") await assert.rejects(service.request(input));
    else await service.request(input);
    const [row] = Object.values((await store.read()).records);
    if (delivery === "sent") {
      const result = await service.decide(row.reviewId, "request_changes", "补充原文", 1);
      assert.equal(result.status, "revision_requested");
    } else assert.equal(row.status, delivery === "queued" ? "queued" : "failed");
    assert.deepEqual(await service.listPending(), []);
    assert.equal((await service.decideOnce(row.reviewId, "approve", undefined, 1)).claimed, false);
  }
});

test("积压仅开放完整补发的当前版本, 旧回执不覆盖新稿", async t => {
  const { service, store } = await createReviewService(t, { delivery: "queued" });
  const input = { title: "通知", category: "test", sourceSessionId: "s", content: "原稿", continuation: {} };
  const row = await service.request(input);
  const next = await service.update(row.reviewId, "新版", undefined, undefined, "s");
  await store.resolveQueued(row, true);
  assert.equal((await service.listPending()).length, 0);
  await store.resolveQueued(next, true);
  assert.equal((await service.listPending())[0].version, 2);
  const summary = await service.request(input);
  await store.resolveQueued(summary, false);
  assert.equal((await service.get(summary.reviewId)).status, "failed");
});

test("取消或更新均不复用旧的审核编号", async t => {
  const { service } = await createReviewService(t);
  const input = { title: "通知", category: "test", sourceSessionId: "s", content: "原稿", continuation: {} };
  const a = await service.request(input);
  const b = await service.request(input);
  await service.decide(b.reviewId, "cancel", undefined, 1);
  assert.equal(matchReview(await service.listPending(), "通过 " + b.number), undefined);
  assert.equal(matchReview(await service.listPending(), "通过 1"), undefined);
  const next = await service.update(a.reviewId, "新版", undefined, undefined, "s");
  assert.notEqual(next.number, a.number);
  assert.equal(matchReview(await service.listPending(), "通过 " + a.number), undefined);
  assert.equal(matchReview(await service.listPending(), "通过 " + next.number)?.version, 2);
});

test("图片后续审核绑定父版本, 截图失败不开放, 旧通过不能提交", async t => {
  let fail = true;
  const { service, prompts } = await createReviewService(t, { sendImage: async () => {
    if (fail) throw new Error("上传失败");
    return { messageId: "m", sha256: "digest" };
  } });
  const input = { title: "预览", category: "preview", sourceSessionId: "s", content: "稿件",
    continuation: { onApprovePrompt: "下一步", onChangesRequestedPrompt: "更新" } };
  const first = await service.request(input);
  const child = { ...input, imagePath: "/private/preview.png", confirmSubmit: true,
    parent: { reviewId: first.reviewId, version: 1 } };
  await assert.rejects(service.request(child), /上一阶段/);
  await service.decide(first.reviewId, "approve", undefined, 1);
  await assert.rejects(service.request({ ...child, sourceSessionId: "other" }), /上一阶段/);
  await assert.rejects(service.request(child), /上传失败/);
  assert.equal((await service.listPending()).length, 0);
  fail = false;
  const page = await service.request(child);
  assert.equal(page.image?.messageId, "m");
  assert.ok(!JSON.stringify(page).includes("private"));
  await assert.rejects(service.request(child), /上一阶段/);
  assert.equal((await service.decideOnce(page.reviewId, "approve", undefined, 1)).claimed, false);
  assert.equal(prompts.length, 1);
  await service.decide(page.reviewId, "request_changes", "改图", 1);
  await assert.rejects(service.update(page.reviewId, "无图"), /新版图片/);
  const next = await service.update(page.reviewId, "新图", undefined, "/new.png", "s");
  assert.equal(next.version, 2);
  assert.equal((await service.decideOnce(page.reviewId, "approve", undefined, 1, true)).claimed, false);
  assert.equal(matchReview([next], "确认提交")?.reviewId, page.reviewId);
  assert.equal(parseReviewDecision("确认提交")?.decision, "approve");
  assert.equal((await service.decideOnce(page.reviewId, "approve", undefined, 2, true)).claimed, true);
  assert.equal((await service.decideOnce(page.reviewId, "approve", undefined, 2, true)).claimed, false);
  assert.equal(prompts.length, 3);
});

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
  await assert.rejects(service.update(record.reviewId, "v2", "新摘要", undefined, "another"));
  await service.update(record.reviewId, "v2", "新摘要", undefined, "session-1");
  const stale = await service.decide(record.reviewId, "approve", undefined, 1);
  assert.equal(prompts.length, 0, "旧版本决定不应续接新版本内容");
  assert.equal(stale.status, "pending");
  assert.equal(stale.version, 2);
  const fresh = await service.decide(record.reviewId, "approve", undefined, 2);
  assert.equal(prompts.length, 1);
  assert.equal(fresh.status, "continued");
});

test("来源生成新版后旧轮次异常退出, 不得覆盖新版状态和时间", async t => {
  const { store } = await createReviewService(t);
  let updated: ReviewRecord | undefined;
  const service = new ReviewService(store, { notifyInteractive: async () => ({ kind: "sent" }) } as never,
    { resume: async () => undefined } as never, async () => {
      updated = await service.update(row.reviewId, "第二版", undefined, undefined, "s");
      throw new Error("旧轮次结束异常");
    });
  const row = await service.request({ title: "草稿", category: "test", sourceSessionId: "s", content: "第一版",
    continuation: { onChangesRequestedPrompt: "改稿" } });
  await service.decide(row.reviewId, "request_changes", "更新", 1);
  const latest = await service.get(row.reviewId);
  assert.equal(latest.status, "pending");
  assert.equal(latest.version, 2);
  assert.equal(latest.updatedAt, updated?.updatedAt);
  assert.equal(latest.failureMessage, undefined);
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
