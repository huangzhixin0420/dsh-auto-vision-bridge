import test from "node:test";
import assert from "node:assert/strict";
import { CircuitBreaker, classifyFailure } from "../lib/breaker.js";
import { poolEntryKey } from "../lib/pool.js";

function breakerWith(config = {}) {
  return new CircuitBreaker(() => ({ failureThreshold: 3, cooldownMs: 60000, ...config }));
}

test("失败分类：限流与配额类归为可恢复", () => {
  assert.equal(classifyFailure(new Error("HTTP 429 too many requests")), "recoverable");
  assert.equal(classifyFailure(new Error("额度耗尽（窗口未知）")), "recoverable");
  assert.equal(classifyFailure(new Error("insufficient credits")), "recoverable");
  assert.equal(classifyFailure(new Error("视觉请求超时（60000ms）")), "recoverable");
  assert.equal(classifyFailure(new Error("socket hang up")), "recoverable");
});

test("失败分类：参数与鉴权类归为不可恢复", () => {
  assert.equal(classifyFailure(new Error("unsupported content type 'image_url'")), "unrecoverable");
  assert.equal(classifyFailure(new Error("unknown model: gpt-4o")), "unrecoverable");
  assert.equal(classifyFailure(new Error("no API key for provider route")), "unrecoverable");
});

test("失败分类：无法判断时归为未知", () => {
  assert.equal(classifyFailure(new Error("某个说不清的错误")), "unknown");
  assert.equal(classifyFailure(null), "unknown");
});

test("连续失败达到阈值后熔断，未达阈值不熔断", () => {
  const breaker = breakerWith({ failureThreshold: 3, cooldownMs: 60000 });
  assert.equal(breaker.isTripped("a"), false);
  breaker.recordFailure("a", "recoverable");
  assert.equal(breaker.isTripped("a"), false);
  breaker.recordFailure("a", "recoverable");
  assert.equal(breaker.isTripped("a"), false);
  breaker.recordFailure("a", "recoverable");
  assert.equal(breaker.isTripped("a"), true);
});

test("不可恢复的失败立刻熔断，不必等阈值", () => {
  const breaker = breakerWith({ failureThreshold: 3, cooldownMs: 60000 });
  breaker.recordFailure("a", "unrecoverable");
  assert.equal(breaker.isTripped("a"), true);
});

test("成功一次即清零计数并解除熔断", () => {
  const breaker = breakerWith({ failureThreshold: 2, cooldownMs: 60000 });
  breaker.recordFailure("a", "recoverable");
  breaker.recordFailure("a", "recoverable");
  assert.equal(breaker.isTripped("a"), true);
  breaker.recordSuccess("a");
  assert.equal(breaker.isTripped("a"), false);
  assert.equal(breaker.stateOf("a").failures, 0);
});

test("阈值设为 0 时不熔断", () => {
  const breaker = breakerWith({ failureThreshold: 0, cooldownMs: 60000 });
  breaker.recordFailure("a", "unrecoverable");
  breaker.recordFailure("a", "unrecoverable");
  assert.equal(breaker.isTripped("a"), false);
});

test("冷却结束后进入半开：允许探测，再次失败重新冷却", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 50 });
  breaker.recordFailure("a", "recoverable");
  assert.equal(breaker.isTripped("a"), true);
  // 冷却未到期仍在熔断。
  assert.equal(breaker.isTripped("a", Date.now() + 10), true);
  // 冷却到期后放行一次探测。
  assert.equal(breaker.isTripped("a", Date.now() + 100), false);
  // 探测失败，重新冷却。
  breaker.recordFailure("a", "recoverable");
  assert.equal(breaker.isTripped("a"), true);
});

test("冷却时长逐次翻倍并封顶", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 1000 });
  const base = Date.now();
  breaker.recordFailure("a", "recoverable");
  const first = breaker.remainingCooldown("a", base);
  assert.ok(first > 0 && first <= 1000);
  breaker.recordFailure("a", "recoverable");
  const second = breaker.remainingCooldown("a", base);
  assert.ok(second > first, `冷却应变长：${second} > ${first}`);
});

test("熔断状态按条目键隔离，互不影响", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 60000 });
  breaker.recordFailure("a", "recoverable");
  assert.equal(breaker.isTripped("a"), true);
  assert.equal(breaker.isTripped("b"), false);
  assert.deepEqual(breaker.trippedKeys(), ["a"]);
});

test("reset 与 clear 清除熔断状态", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 60000 });
  breaker.recordFailure("a", "recoverable");
  breaker.reset("a");
  assert.equal(breaker.isTripped("a"), false);
  breaker.recordFailure("b", "recoverable");
  breaker.clear();
  assert.deepEqual(breaker.trippedKeys(), []);
});

test("不可恢复的失败首次只给 1 倍冷却，不直接顶到 8 倍", () => {
  const breaker = breakerWith({ failureThreshold: 3, cooldownMs: 60000 });
  const base = Date.now();
  breaker.recordFailure("a", "unrecoverable");
  // 一次 401 就把模型摘掉，但冷却不该从 8 倍起步：用户当场改好凭据也不用干等 8 分钟。
  const remaining = breaker.remainingCooldown("a", base);
  assert.ok(remaining > 0 && remaining <= 60000, `首次冷却应是 1 倍：${remaining}`);
  assert.equal(breaker.stateOf("a").failures, 3, "失败计数直接补到阈值以便立刻摘除");
});

test("不可恢复失败后的半开探测再失败，冷却才逐次翻倍", () => {
  const breaker = breakerWith({ failureThreshold: 3, cooldownMs: 1000 });
  const base = Date.now();
  breaker.recordFailure("a", "unrecoverable");
  const first = breaker.remainingCooldown("a", base);
  // 半开探测失败 → 冷却翻倍。
  breaker.recordFailure("a", "unrecoverable");
  const second = breaker.remainingCooldown("a", base);
  assert.ok(second > first, `第二次冷却应变长：${second} > ${first}`);
  assert.ok(second <= 2000, `第二次冷却不应超过 2 倍：${second}`);
});

test("半开只放走一个探测，其余并发继续被跳过", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 50 });
  breaker.recordFailure("a", "recoverable");
  const after = Date.now() + 100;
  assert.equal(breaker.isTripped("a", after), false, "第一个请求拿到探测名额");
  assert.equal(breaker.isTripped("a", after), true, "第二个并发仍被跳过");
  assert.equal(breaker.isTripped("a", after), true, "第三个并发仍被跳过");
  // 探测结果回来后名额才释放。
  breaker.recordSuccess("a");
  assert.equal(breaker.isTripped("a", after), false);
});

test("半开探测失败后重新冷却，且冷却继续翻倍", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 50 });
  breaker.recordFailure("a", "recoverable");
  const after = Date.now() + 100;
  assert.equal(breaker.isTripped("a", after), false, "冷却到期后放走第一个探测");
  breaker.recordFailure("a", "recoverable");
  // 重新冷却用的是「此刻」的时刻：冷却时长翻倍，但判断要用当前时间，
  // 拿之前算好的时间点比会正好压在截止线上。
  assert.equal(breaker.isTripped("a"), true, "探测失败应重新进入冷却");
  assert.equal(breaker.statusOf("a"), "cooling");
  assert.ok(breaker.remainingCooldown("a") > 50, "第二次冷却应长于第一次");
});

test("冷却未到期时诊断状态是 cooling，到期后是 halfOpen", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 1000 });
  breaker.recordFailure("a", "recoverable");
  const now = Date.now();
  assert.equal(breaker.statusOf("a", now), "cooling");
  assert.equal(breaker.statusOf("a", now + 2000), "halfOpen");
  assert.equal(breaker.diagnostics(now)[0].status, "cooling");
  assert.equal(breaker.diagnostics(now + 2000)[0].status, "halfOpen");
});

test("半开探测名额带租期：结果没回账时到期自动重发，模型不会被永久摘除", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 50 });
  breaker.recordFailure("a", "recoverable");
  const opened = Date.now() + 100;
  assert.equal(breaker.isTripped("a", opened), false, "第一个探测拿到名额");
  assert.equal(breaker.isTripped("a", opened + 1000), true, "租期内其余请求仍被跳过");
  // 探测请求被取消、recordSuccess/recordFailure 一次都没发生：租期到了要能重新放行。
  const afterLease = opened + 120000;
  assert.equal(breaker.isTripped("a", afterLease), false, "租期过后重新放走一个探测");
  assert.equal(breaker.isTripped("a", afterLease + 1000), true, "新探测的名额同样只给一个");
});

test("诊断能区分 cooling / halfOpen / closed 三种状态", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 1000 });
  breaker.recordFailure("a", "recoverable");
  const now = Date.now();
  const snapshot = breaker.diagnostics(now);
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].key, "a");
  assert.equal(snapshot[0].status, "cooling");
  assert.ok(snapshot[0].remaining > 0, "cooling 应给出剩余冷却毫秒数");
  // 没有失败过的条目是 closed。
  breaker.recordSuccess("b");
  assert.equal(breaker.statusOf("b", now), "closed");
});

test("半开探测名额不会被纯查询白白占掉", () => {
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 50 });
  breaker.recordFailure("a", "recoverable");
  const after = Date.now() + 100;
  // blocked 是只读查询：查完名额还在，探测请求仍能派出去。
  assert.equal(breaker.blocked("a", after), false);
  assert.equal(breaker.blocked("a", after), false);
  assert.equal(breaker.isTripped("a", after), false);
  assert.equal(breaker.blocked("a", after), true, "探测名额被占走后应报告不可用");
});

test("条目键带分隔符后，不同 provider/model 组合不再互相撞键", () => {
  const left = poolEntryKey({ provider: "c2a", model: "vision" });
  const right = poolEntryKey({ provider: "c2av", model: "ision" });
  assert.notEqual(left, right);
  const breaker = breakerWith({ failureThreshold: 1, cooldownMs: 60000 });
  breaker.recordFailure(left, "unrecoverable");
  assert.equal(breaker.isTripped(left), true);
  assert.equal(breaker.isTripped(right), false, "另一个模型不该跟着被熔断");
});
