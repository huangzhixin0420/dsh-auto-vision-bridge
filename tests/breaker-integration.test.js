import test from "node:test";
import assert from "node:assert/strict";
import { admitImage, VisionClient } from "../lib/vision-client.js";
import { poolEntryKey } from "../lib/pool.js";
import { fakeAttachments, fakeLlm, imageOf, testConfig } from "./helpers.js";

function poolEntry(overrides = {}) {
  return {
    provider: "c2a",
    model: "vision",
    maxConcurrent: 1,
    priority: 1,
    ...overrides,
  };
}

// 熔断键由 poolEntryKey 生成，不写死：键的拼接格式属于实现细节，
// 测试跟着实现一起变就失去回归价值了。
const visionKey = poolEntryKey({ provider: "c2a", model: "vision" });
const otherKey = poolEntryKey({ provider: "c2a", model: "other" });

function harness(routes, options = {}) {
  const attachments = fakeAttachments();
  const llm = fakeLlm(routes, options);
  const ctx = { attachments, llm, get(name) { return this[name]; } };
  return { ctx, llm, attachments };
}

test("连续失败到阈值后，该模型被熔断不再派发", async () => {
  let calls = 0;
  const h = harness({
    "c2a/vision": () => {
      calls += 1;
      throw new Error("HTTP 429 too many requests");
    },
  });
  const config = testConfig({
    retries: 0,
    retryDelayMs: 0,
    failureThreshold: 2,
    cooldownMs: 60000,
    pool: [poolEntry()],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const image = imageOf("x");
  const attachmentRef = await admitImage(h.ctx, image);

  // 第一次失败：还没到阈值。
  await assert.rejects(client.recognize({ ...image, attachmentRef }), /429/);
  assert.equal(calls, 1);
  // 第二次失败：达到阈值，熔断。
  await assert.rejects(client.recognize({ ...image, attachmentRef }), /429/);
  assert.equal(calls, 2);
  assert.equal(client.breaker.isTripped(visionKey), true);

  // 第三次：熔断中，直接失败且不发请求。
  await assert.rejects(client.recognize({ ...image, attachmentRef }), /熔断/);
  assert.equal(calls, 2);
});

test("熔断后重试改派到其他模型", async () => {
  const h = harness({
    "c2a/vision": () => { throw new Error("HTTP 429 too many requests"); },
    "c2a/other": "备用模型识别结果",
  });
  const config = testConfig({
    retries: 1,
    retryDelayMs: 0,
    failureThreshold: 1,
    cooldownMs: 60000,
    pool: [poolEntry({ model: "vision" }), poolEntry({ model: "other", priority: 2 })],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const image = imageOf("x");
  const attachmentRef = await admitImage(h.ctx, image);

  // 首选模型失败后，重试改派到备用模型并成功。
  assert.equal(await client.recognize({ ...image, attachmentRef }), "备用模型识别结果");
  assert.equal(client.breaker.isTripped(visionKey), true);
  assert.equal(client.breaker.isTripped(otherKey), false);
});

test("不可恢复的失败立刻熔断，不必等阈值", async () => {
  const h = harness({
    "c2a/vision": () => { throw new Error("unknown model: gpt-4o"); },
  });
  const config = testConfig({
    retries: 0,
    retryDelayMs: 0,
    failureThreshold: 5,
    cooldownMs: 60000,
    pool: [poolEntry()],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const image = imageOf("x");
  const attachmentRef = await admitImage(h.ctx, image);

  await assert.rejects(client.recognize({ ...image, attachmentRef }), /unknown model/);
  // 阈值是 5，但不可恢复的失败一次就熔断。
  assert.equal(client.breaker.isTripped(visionKey), true);
});

test("模型恢复成功后清零计数", async () => {
  let calls = 0;
  const h = harness({
    "c2a/vision": () => {
      calls += 1;
      if (calls === 1) throw new Error("HTTP 429 too many requests");
      return "恢复成功";
    },
  });
  const config = testConfig({
    retries: 0,
    retryDelayMs: 0,
    failureThreshold: 1,
    cooldownMs: 60000,
    pool: [poolEntry()],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const image = imageOf("x");
  const attachmentRef = await admitImage(h.ctx, image);

  await assert.rejects(client.recognize({ ...image, attachmentRef }), /429/);
  assert.equal(client.breaker.isTripped(visionKey), true);

  // 手动解除冷却后重试成功，计数归零。
  client.breaker.stateOf(visionKey).cooldownUntil = 0;
  assert.equal(await client.recognize({ ...image, attachmentRef }), "恢复成功");
  assert.equal(client.breaker.isTripped(visionKey), false);
  assert.equal(client.breaker.stateOf(visionKey).failures, 0);
});

test("阈值设为 0 时不熔断，失败照常重试", async () => {
  const h = harness({
    "c2a/vision": () => { throw new Error("HTTP 429 too many requests"); },
  });
  const config = testConfig({
    retries: 1,
    retryDelayMs: 0,
    failureThreshold: 0,
    cooldownMs: 60000,
    pool: [poolEntry()],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const image = imageOf("x");
  const attachmentRef = await admitImage(h.ctx, image);

  await assert.rejects(client.recognize({ ...image, attachmentRef }), /429/);
  assert.equal(client.breaker.isTripped(visionKey), false);
  assert.equal(h.llm.calls.length, 2);
});

test("全池熔断时报出明确原因，而不是无限排队", async () => {
  const h = harness({
    "c2a/vision": () => { throw new Error("HTTP 429 too many requests"); },
  });
  const config = testConfig({
    retries: 0,
    retryDelayMs: 0,
    failureThreshold: 1,
    cooldownMs: 60000,
    pool: [poolEntry()],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const image = imageOf("x");
  const attachmentRef = await admitImage(h.ctx, image);

  await assert.rejects(client.recognize({ ...image, attachmentRef }), /429/);
  assert.equal(client.breaker.isTripped(visionKey), true);
  // 再次请求：全池熔断，立刻给出可读错误。
  await assert.rejects(client.recognize({ ...image, attachmentRef }), /熔断冷却/);
  assert.equal(h.llm.calls.length, 1);
});

test("真实 c2a 额度耗尽错误会触发熔断并改派", async () => {
  // c2a 配额耗尽时的真实错误文案（实测取自 127.0.0.1:8788 的 502 响应）。
  const quotaError = 'all candidates failed: skipped: 额度耗尽（窗口未知）· 预计 08:00 恢复（依据：retry-after）';
  const h = harness({
    "c2a/vision": () => { throw new Error(quotaError); },
    "c2a/other": "备用模型识别结果",
  });
  const config = testConfig({
    retries: 1,
    retryDelayMs: 0,
    failureThreshold: 1,
    cooldownMs: 60000,
    pool: [poolEntry({ model: "vision" }), poolEntry({ model: "other", priority: 2 })],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const image = imageOf("x");
  const attachmentRef = await admitImage(h.ctx, image);

  // 首选模型真实配额耗尽 → 熔断 → 重试改派备用模型并成功。
  assert.equal(await client.recognize({ ...image, attachmentRef }), "备用模型识别结果");
  assert.equal(client.breaker.isTripped(visionKey), true);
  assert.equal(client.breaker.isTripped(otherKey), false);
});

test("401 类不可恢复失败首次只冷却 1 倍时长", async () => {
  const h = harness({
    "c2a/vision": () => { throw new Error("401 Unauthorized: invalid api key"); },
  });
  const config = testConfig({
    retries: 0,
    retryDelayMs: 0,
    failureThreshold: 3,
    cooldownMs: 60000,
    pool: [poolEntry()],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const image = imageOf("x");
  const attachmentRef = await admitImage(h.ctx, image);

  await assert.rejects(client.recognize({ ...image, attachmentRef }), /401/);
  assert.equal(client.breaker.isTripped(visionKey), true);
  // 一次鉴权失败就摘掉模型，但冷却只给 1 倍：用户当场改对凭据不用干等 8 分钟。
  const remaining = client.breaker.remainingCooldown(visionKey);
  assert.ok(remaining > 0 && remaining <= 60000, `首次冷却应是 1 倍：${remaining}`);
});

test("冷却到期后，并发请求只有一个作为探测被放出去", async () => {
  let calls = 0;
  let releaseProbe;
  const gate = new Promise((resolve) => { releaseProbe = resolve; });
  const h = harness({
    "c2a/vision": async () => {
      calls += 1;
      if (calls === 1) throw new Error("HTTP 429 too many requests");
      await gate;
      return "探测成功";
    },
  });
  const config = testConfig({
    retries: 0,
    retryDelayMs: 0,
    failureThreshold: 1,
    cooldownMs: 20,
    pool: [poolEntry()],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const first = imageOf("x");
  const firstRef = await admitImage(h.ctx, first);
  await assert.rejects(client.recognize({ ...first, attachmentRef: firstRef }), /429/);
  assert.equal(client.breaker.isTripped(visionKey), true);
  // 等冷却到期，让熔断器进入半开。
  await new Promise((resolve) => setTimeout(resolve, 40));

  // 第二张图用不同缓存键，否则会复用第一个请求的 promise，根本走不到熔断器。
  const probe = client.recognize({ ...first, attachmentRef: firstRef });
  const second = imageOf("y");
  const secondRef = await admitImage(h.ctx, second);
  await new Promise((resolve) => setImmediate(resolve));
  // 探测在飞行中，第二个并发请求应该被拦在熔断器外面，不再打到模型上。
  await assert.rejects(client.recognize({ ...second, attachmentRef: secondRef }), /熔断/);
  assert.equal(h.llm.calls.length, 2, "只有探测请求真正发出");
  releaseProbe();
  assert.equal(await probe, "探测成功");
});
