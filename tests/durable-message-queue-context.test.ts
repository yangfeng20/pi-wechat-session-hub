import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { GatewayLease } from "../src/registry/gateway-lease.ts";
import { DurableMessageQueue } from "../src/gateway/durable-message-queue.ts";

test("微信拆包图文只认领一次, 锁外等图, 重放每个消息 ID 都去重, 使用最后的回复凭证", async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-wx-merge-"));
  const lease = await GatewayLease.acquire(directory);
  t.after(async () => { await lease.release(); await rm(directory, { recursive: true, force: true }); });
  const queue = new DurableMessageQueue(directory, lease);
  const add = (id: string, image = false) => queue.enqueue("wx", id, image ? "请查看这张图片。" : "这个呢", 1,
    { recipientId: "wx", contextToken: "token-" + id },
    image ? [{ kind: "image", media: { query: id } }] : undefined, { ms: 800, scope: "session1" });
  const seen: string[] = [];
  await add("text");
  queue.drainPending("wx", async item => {
    seen.push([item.text, item.attachments?.length, item.replyContext?.contextToken].join(":"));
    return "好";
  });
  await new Promise(resolve => setTimeout(resolve, 171));
  await add("img1", true);
  assert.equal((await add("img1", true)).duplicate, true);
  await add("img2", true);
  await queue.waitForIdle();
  assert.deepEqual(seen, ["这个呢:2:token-img2"]);
  for (const id of ["text", "img1", "img2"]) assert.equal((await add(id, id !== "text")).duplicate, true);
  assert.equal((await queue.list("wx")).length, 0);
  const files = await readdir(join(directory, "queue"));
  assert.ok(files.every(name => !name.endsWith(".jsonl")));
  assert.doesNotMatch(await readFile(join(directory, "queue", files[0]), "utf8"), /这个呢|token-|img1|img2/);
});

test("图片先到也能组合, 恢复后整体失败、重试和去重, 不能跨路由、窗口、命令或会话", async t => {
  const directory = await mkdtemp(join(tmpdir(), "pi-wx-merge-recover-"));
  const lease = await GatewayLease.acquire(directory);
  t.after(async () => { await lease.release(); await rm(directory, { recursive: true, force: true }); });
  let queue = new DurableMessageQueue(directory, lease);
  const add = (id: string, text?: string, scope = "one", route = "wx") => queue.enqueue(route, id,
    text ?? "请查看这张图片。", 20, undefined, text ? undefined : [{ kind: "image", media: { query: id } }],
    text?.startsWith("/") ? undefined : { ms: 800, scope });
  await add("a");
  await add("b");
  await add("c", "看看这两张");
  queue.closeMergeWindow("wx");
  queue = new DurableMessageQueue(directory, lease);
  const first = await queue.claimNext("wx");
  assert.ok(first.kind === "claimed");
  assert.equal(first.item.text, "看看这两张");
  assert.equal(first.item.attachments?.length, 2);
  await queue.fail("wx", first.item.id, "test_failure");
  assert.equal((await add("b")).duplicate, true);
  await queue.retry("wx", "a");
  const retried = await queue.claimNext("wx");
  assert.ok(retried.kind === "claimed");
  assert.equal(retried.item.attachments?.length, 2);
  await queue.complete("wx", first.item.id);
  assert.equal((await add("c", "看看这两张")).duplicate, true);
  await add("d", "第一段");
  await add("e", "第二段");
  await add("f", undefined, "two");
  await add("g", "/status");
  await add("h");
  await add("i");
  await add("j");
  await add("k");
  await add("l", "另一用户", "one", "other");
  queue.closeMergeWindow("wx");
  queue.closeMergeWindow("other");
  const rows = await queue.list("wx");
  assert.deepEqual(rows.map(item => [item.messageId, item.attachments?.length ?? 0]),
    [["d", 0], ["e", 0], ["f", 1], ["g", 0], ["h", 3], ["k", 1]]);
  assert.equal((await queue.list("other")).length, 1);
  await queue.enqueue("late", "t", "文字", 4, undefined, undefined, { scope: "one", ms: 1 });
  await new Promise(resolve => setTimeout(resolve, 20));
  await add("u", undefined, "one", "late");
  queue.closeMergeWindow("late");
  assert.equal((await queue.list("late")).length, 2);
});

test("iLink reply context 仅与 pending payload 同存, 完成后从磁盘移除", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-wechat-context-"));
  const lease = await GatewayLease.acquire(directory);
  const queue = new DurableMessageQueue(directory, lease);
  const replyContext = {
    recipientId: "user@im.wechat",
    contextToken: "context-token-sensitive-value",
  };

  try {
    const enqueued = await queue.enqueue(
      "route-1",
      "message-1",
      "私人消息正文",
      5,
      replyContext,
    );
    const pending = await queue.list("route-1");
    assert.deepEqual(pending[0].replyContext, replyContext);

    const claim = await queue.claimNext("route-1");
    assert.equal(claim.kind, "claimed");
    if (claim.kind !== "claimed") {
      throw new Error("测试 queue 项未被 claim。");
    }
    await queue.complete("route-1", claim.item.id);

    assert.deepEqual(await queue.list("route-1"), []);
    const queueFiles = await readdir(join(directory, "queue"));
    assert.equal(queueFiles.some((fileName) => fileName.endsWith(".jsonl")), false);
    const dedupeContents = await readFile(
      join(directory, "queue", queueFiles.find((fileName) => fileName.endsWith(".dedupe.json"))!),
      "utf8",
    );
    assert.equal(dedupeContents.includes(replyContext.contextToken), false);
    assert.equal(dedupeContents.includes(enqueued.item.messageId), false);
  } finally {
    await lease.release();
    await rm(directory, { recursive: true, force: true });
  }
});

test("统一附件队列能继续读取上一版写入的图片引用", async () => {
  const directory = await mkdtemp(join(tmpdir(), "pi-wechat-legacy-images-"));
  const lease = await GatewayLease.acquire(directory);
  const queue = new DurableMessageQueue(directory, lease);
  try {
    await queue.enqueue("route-1", "old-message", "上一版图片提示", 5);
    const queueDirectory = join(directory, "queue");
    const path = join(queueDirectory, (await readdir(queueDirectory)).find((name) => name.endsWith(".jsonl"))!);
    const event = JSON.parse(await readFile(path, "utf8"));
    const media = { query: "legacy-image", key: "legacy-test-key" };
    await writeFile(path, `${JSON.stringify({ ...event, imageRefs: [media] })}\n`);
    const item = (await new DurableMessageQueue(directory, lease).list("route-1"))[0];
    assert.deepEqual(item.attachments, [{ kind: "image", media }]);
    const claim = await queue.claimNext("route-1");
    assert.ok(claim.kind === "claimed");
    await queue.complete("route-1", claim.item.id);
    assert.deepEqual(await queue.list("route-1"), []);
  } finally {
    await lease.release();
    await rm(directory, { recursive: true, force: true });
  }
});
