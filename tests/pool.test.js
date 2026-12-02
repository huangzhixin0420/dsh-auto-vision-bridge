import test from "node:test";
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { PoolScheduler, poolEmptyMessage, poolEntryKey, resolvePool } from "../lib/pool.js";
import { testConfig } from "./helpers.js";

function poolEntry(overrides = {}) {
  return {
    provider: "c2a",
    model: "vision",
    maxConcurrent: 1,
    ...overrides,
  };
}

test("池为空时不派发，报错文案指向设置页", () => {
  const config = testConfig();
  const pool = resolvePool(config);
  assert.equal(pool.length, 0);
  assert.match(poolEmptyMessage(config), /模型池为空/);
});

test("池条目解析出 provider 与模型，并补齐并发上限", () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "vision" }),
      poolEntry({ model: "other" }),
    ],
  });
  assert.deepEqual(pool.map((item) => item.model), ["vision", "other"]);
  assert.deepEqual(pool.map((item) => item.provider), ["c2a", "c2a"]);
  assert.deepEqual(pool.map((item) => item.maxConcurrent), [1, 1]);
  assert.equal(pool[0].key, poolEntryKey({ provider: "c2a", model: "vision" }));
});

test("缺 provider 或 model 的条目不参与派发", () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ provider: "" }),
      poolEntry({ model: "" }),
      poolEntry({ provider: "  ", model: "x" }),
      poolEntry({ provider: "c2a", model: "ok" }),
    ],
  });
  assert.equal(pool.length, 1);
  assert.equal(pool[0].model, "ok");
});

test("重复的 provider+model 只保留第一个", () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "vision", maxConcurrent: 1 }),
      poolEntry({ model: "vision", maxConcurrent: 5 }),
    ],
  });
  assert.equal(pool.length, 1);
  assert.equal(pool[0].maxConcurrent, 1);
});

test("条目并发上限非法时按 1 处理", () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "a", maxConcurrent: 0 }),
      poolEntry({ model: "b", maxConcurrent: "x" }),
      poolEntry({ model: "c", maxConcurrent: 3 }),
    ],
  });
  assert.deepEqual(pool.map((item) => item.maxConcurrent), [1, 1, 3]);
});

test("池里条目都不完整时报错文案指向条目本身", () => {
  const config = testConfig({ pool: [poolEntry({ provider: "" })] });
  assert.equal(resolvePool(config).length, 0);
  assert.match(poolEmptyMessage(config), /没有可用条目/);
});

test("调度器按轮转派发，单条目并发上限满后跳到下一个", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "a", maxConcurrent: 1 }),
      poolEntry({ model: "b", maxConcurrent: 1 }),
    ],
  });
  const scheduler = new PoolScheduler(() => pool);
  const first = await scheduler.acquire();
  const second = await scheduler.acquire();
  assert.notEqual(first.index, second.index);
  assert.equal(scheduler.totalUsage(), 2);

  // 全部满载时排队等待，释放后立刻唤醒。
  const waiting = scheduler.acquire();
  let settled = false;
  waiting.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  scheduler.release(first.index);
  const resumed = await waiting;
  assert.equal(resumed.index, first.index);
  scheduler.release(second.index);
  scheduler.release(resumed.index);
});

test("全局并发上限会拦住在途总数，超出的请求排队", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [poolEntry({ model: "a", maxConcurrent: 5 })],
  });
  const scheduler = new PoolScheduler(() => pool, () => 1);
  const first = await scheduler.acquire();
  assert.ok(first);
  const waiting = scheduler.acquire();
  let settled = false;
  waiting.then(() => { settled = true; });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  scheduler.release(first.index);
  await waiting;
});

test("等待中的请求被取消时立即失败，不占用条目", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [poolEntry({ model: "a", maxConcurrent: 1 })],
  });
  const scheduler = new PoolScheduler(() => pool);
  const held = await scheduler.acquire();
  const controller = new AbortController();
  const waiting = scheduler.acquire(controller.signal);
  controller.abort();
  await assert.rejects(waiting, /已取消/);
  scheduler.release(held.index);
});

test("池条目的优先级归一：非法值回落为 1，合法值原样保留", () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "a", priority: 3 }),
      poolEntry({ model: "b", priority: 0 }),
      poolEntry({ model: "c", priority: -2 }),
      poolEntry({ model: "d", priority: 2.7 }),
      poolEntry({ model: "e", priority: "2" }),
      poolEntry({ model: "f", priority: Number.NaN }),
      poolEntry({ model: "g", priority: Number.POSITIVE_INFINITY }),
      poolEntry({ model: "h" }),
    ],
  });
  // priority 只认 >= 1 的有限整数：不 floor 小数、不转换数字字符串，
  // 半合法值直接回落，避免悄悄改变分层顺序。
  assert.deepEqual(pool.map((item) => item.priority), [3, 1, 1, 1, 1, 1, 1, 1]);
});

test("分层派发：优先级数字更小的条目先被选中", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "low", priority: 3, maxConcurrent: 5 }),
      poolEntry({ model: "high", priority: 1, maxConcurrent: 5 }),
      poolEntry({ model: "mid", priority: 2, maxConcurrent: 5 }),
    ],
  });
  const scheduler = new PoolScheduler(() => pool);
  const first = await scheduler.acquire();
  const second = await scheduler.acquire();
  assert.equal(first.model, "high");
  assert.equal(second.model, "high");
  scheduler.release(first.index);
  scheduler.release(second.index);
});

test("分层派发：高优先级层满载后降级到下一层", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "high", priority: 1, maxConcurrent: 1 }),
      poolEntry({ model: "mid", priority: 2, maxConcurrent: 1 }),
      poolEntry({ model: "low", priority: 3, maxConcurrent: 1 }),
    ],
  });
  const scheduler = new PoolScheduler(() => pool);
  const first = await scheduler.acquire();
  assert.equal(first.model, "high");
  const second = await scheduler.acquire();
  assert.equal(second.model, "mid");
  const third = await scheduler.acquire();
  assert.equal(third.model, "low");
  // 所有层都满载时返回 undefined，调用方排队等待。
  assert.equal(scheduler.pick(), undefined);
  scheduler.release(first.index);
  scheduler.release(second.index);
  scheduler.release(third.index);
});

test("分层派发：同层内仍按轮转分单，不因分层改变节奏", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "a", priority: 1, maxConcurrent: 2 }),
      poolEntry({ model: "b", priority: 1, maxConcurrent: 2 }),
    ],
  });
  const scheduler = new PoolScheduler(() => pool);
  const first = await scheduler.acquire();
  const second = await scheduler.acquire();
  assert.deepEqual([first.model, second.model], ["a", "b"]);
  scheduler.release(first.index);
  scheduler.release(second.index);
});

test("分层派发：优先级相同时行为与纯轮转一致", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "a", maxConcurrent: 1 }),
      poolEntry({ model: "b", maxConcurrent: 1 }),
      poolEntry({ model: "c", maxConcurrent: 1 }),
    ],
  });
  const scheduler = new PoolScheduler(() => pool);
  const picked = [];
  for (let i = 0; i < 3; i += 1) {
    const entry = await scheduler.acquire();
    picked.push(entry.model);
    scheduler.release(entry.index);
  }
  assert.deepEqual(picked, ["a", "b", "c"]);
});

test("分层派发：全部条目显式配置同一优先级时仍是纯轮转", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "a", priority: 2, maxConcurrent: 1 }),
      poolEntry({ model: "b", priority: 2, maxConcurrent: 1 }),
      poolEntry({ model: "c", priority: 2, maxConcurrent: 1 }),
    ],
  });
  const scheduler = new PoolScheduler(() => pool);
  const picked = [];
  for (let i = 0; i < 3; i += 1) {
    const entry = await scheduler.acquire();
    picked.push(entry.model);
    scheduler.release(entry.index);
  }
  assert.deepEqual(picked, ["a", "b", "c"]);
});

test("分层派发：高优先级条目释放后，后续派发回到高优先级层", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ model: "high", priority: 1, maxConcurrent: 1 }),
      poolEntry({ model: "low", priority: 2, maxConcurrent: 1 }),
    ],
  });
  const scheduler = new PoolScheduler(() => pool);
  const first = await scheduler.acquire();
  assert.equal(first.model, "high");
  const second = await scheduler.acquire();
  assert.equal(second.model, "low");
  scheduler.release(first.index);
  const third = await scheduler.acquire();
  assert.equal(third.model, "high");
  scheduler.release(second.index);
  scheduler.release(third.index);
});

test("条目键带分隔符：provider/model 首尾拼接不再互相撞键", () => {
  // 早先直接拼接，这两组会拼成同一个键 "c2avision"，共享一份在途计数与熔断状态。
  const left = poolEntryKey({ provider: "c2a", model: "vision" });
  const right = poolEntryKey({ provider: "c2av", model: "ision" });
  assert.notEqual(left, right);
  const pool = resolvePool({
    ...testConfig(),
    pool: [
      poolEntry({ provider: "c2a", model: "vision" }),
      poolEntry({ provider: "c2av", model: "ision" }),
    ],
  });
  assert.equal(pool.length, 2, "两个条目不该被当成重复条目去重掉");
});

test("排队超时：池一直满载时等待者按配置超时失败", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [poolEntry({ model: "a", maxConcurrent: 1 })],
  });
  // 配置里的 timeoutMs 就是这张图的总预算，排队不该比请求本身更有耐心。
  const scheduler = new PoolScheduler(() => pool, null, null, () => ({ timeoutMs: 30 }));
  const held = await scheduler.acquire();
  await assert.rejects(scheduler.acquire(), /等待可用模型超时/);
  scheduler.release(held.index);
});

test("排队超时上限取配置 timeoutMs 与 60s 中更小的那个", () => {
  const pool = resolvePool({ ...testConfig(), pool: [poolEntry()] });
  const short = new PoolScheduler(() => pool, null, null, () => ({ timeoutMs: 500 }));
  const long = new PoolScheduler(() => pool, null, null, () => ({ timeoutMs: 120000 }));
  const bare = new PoolScheduler(() => pool);
  assert.equal(short.queueWaitMs(), 500);
  assert.equal(long.queueWaitMs(), 60000);
  assert.equal(bare.queueWaitMs(), 60000);
});

test("clear() 显式拒绝排队等待者，不留悬挂 Promise", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [poolEntry({ model: "a", maxConcurrent: 1 })],
  });
  const scheduler = new PoolScheduler(() => pool);
  const held = await scheduler.acquire();
  const waiting = scheduler.acquire();
  scheduler.clear();
  await assert.rejects(waiting, /已重置/);
  assert.equal(scheduler.totalUsage(), 0);
  assert.equal(scheduler.waiters.length, 0);
  scheduler.release(held.index);
});

test("dispose() 与 clear() 同义：排队者立刻失败", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [poolEntry({ model: "a", maxConcurrent: 1 })],
  });
  const scheduler = new PoolScheduler(() => pool);
  await scheduler.acquire();
  const waiting = scheduler.acquire();
  scheduler.dispose();
  await assert.rejects(waiting, /已重置/);
  assert.equal(scheduler.waiters.length, 0);
});

test("池被清空后，排队等待者立刻收到明确失败而不是永远等", async () => {
  let config = testConfig({ pool: [poolEntry({ model: "a" })] });
  const scheduler = new PoolScheduler(() => resolvePool(config));
  const held = await scheduler.acquire();
  const waiting = scheduler.acquire();
  config = testConfig({ pool: [] });
  scheduler.release(held.index);
  await assert.rejects(waiting, /无可用条目/);
});

test("池条目被替换后，排队者会被新条目接走而不是卡死", async () => {
  let config = testConfig({ pool: [poolEntry({ model: "a" })] });
  const scheduler = new PoolScheduler(() => resolvePool(config));
  const held = await scheduler.acquire();
  assert.equal(held.model, "a");
  const waiting = scheduler.acquire();
  config = testConfig({ pool: [poolEntry({ model: "b" })] });
  scheduler.release(held.index);
  const granted = await waiting;
  assert.equal(granted.model, "b");
  scheduler.release(granted.index);
});

test("运行期重排池条目后，在途计数仍按条目键累计，不超额派发", async () => {
  let config = testConfig({
    pool: [poolEntry({ model: "a", maxConcurrent: 2 })],
  });
  const scheduler = new PoolScheduler(() => resolvePool(config), () => 10);
  const one = await scheduler.acquire();
  const two = await scheduler.acquire();
  assert.equal(scheduler.totalUsage(), 2);
  // 在前面插一个条目：a 的配置下标从 0 变成 1。
  // 按下标统计时 a 的在途数会被记到 0 号位上，重排后 a 看起来是空闲的，于是超额派发。
  config = testConfig({
    pool: [
      poolEntry({ model: "b", maxConcurrent: 1 }),
      poolEntry({ model: "a", maxConcurrent: 2 }),
    ],
  });
  const three = await scheduler.acquire();
  assert.equal(three.model, "b");
  assert.equal(scheduler.pick(), undefined, "a 已满 2、b 已满 1，不该再派发");
  assert.equal(scheduler.totalUsage(), 3);
  scheduler.release(one.index);
  scheduler.release(two.index);
  scheduler.release(three.index);
});

test("条目被删掉时，在途计数与熔断状态一并回收", async () => {
  const resets = [];
  const breaker = {
    isTripped: () => false,
    blocked: () => false,
    reset: (key) => resets.push(key),
  };
  let config = testConfig({ pool: [poolEntry({ model: "a" })] });
  const scheduler = new PoolScheduler(() => resolvePool(config), null, breaker);
  const held = await scheduler.acquire();
  assert.equal(scheduler.totalUsage(), 1);
  config = testConfig({ pool: [poolEntry({ model: "b" })] });
  const next = await scheduler.acquire();
  assert.equal(next.model, "b");
  assert.equal(scheduler.totalUsage(), 1, "消失条目的在途清零，新条目单独计数");
  assert.deepEqual(resets, [poolEntryKey({ provider: "c2a", model: "a" })], "消失的键要从熔断器里回收");
  // 旧槽位已被回收，迟到的 release 不该误伤新条目。
  scheduler.release(held.index);
  assert.equal(scheduler.totalUsage(), 1);
  scheduler.release(next.index);
});

test("熔断器里残留的旧键也会被回收，不只是调度器见过的键", async () => {
  const states = new Map([
    [poolEntryKey({ provider: "c2a", model: "gone" }), { failures: 3, cooldownUntil: Date.now() + 60000 }],
    [poolEntryKey({ provider: "c2a", model: "a" }), { failures: 0, cooldownUntil: 0 }],
  ]);
  const resets = [];
  const breaker = {
    states,
    isTripped: () => false,
    blocked: () => false,
    reset: (key) => { resets.push(key); states.delete(key); },
  };
  const pool = resolvePool({ ...testConfig(), pool: [poolEntry({ model: "a" })] });
  const scheduler = new PoolScheduler(() => pool, null, breaker);
  await scheduler.pick();
  // 「gone」从没进过调度器的池，但熔断器里有它的状态（比如上次进程留下的），
  // 同样要收掉，否则 diagnostics 里会一直挂着一条不存在的模型。
  assert.deepEqual(resets, [poolEntryKey({ provider: "c2a", model: "gone" })]);
});

test("未显式传配置读取器时，排队超时从熔断器借同一份配置", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [poolEntry({ model: "a", maxConcurrent: 1 })],
  });
  // 生产路径（vision-client）只给调度器三个参数，配置读取器只能从熔断器借；
  // 借不到就会退化成固定 60s，配置改小 timeoutMs 也就不生效了。
  const breaker = { isTripped: () => false, blocked: () => false, getConfig: () => ({ timeoutMs: 25 }) };
  const scheduler = new PoolScheduler(() => pool, null, breaker);
  assert.equal(scheduler.queueWaitMs(), 25);
  const held = await scheduler.acquire();
  await assert.rejects(scheduler.acquire(), /等待可用模型超时/);
  scheduler.release(held.index);
});

test("等待者被唤醒后不再挂着 abort 监听，长会话里不会持续泄漏", async () => {
  const pool = resolvePool({
    ...testConfig(),
    pool: [poolEntry({ model: "a", maxConcurrent: 1 })],
  });
  const scheduler = new PoolScheduler(() => pool);
  const controller = new AbortController();
  const held = await scheduler.acquire();
  const waiting = scheduler.acquire(controller.signal);
  assert.equal(getEventListeners(controller.signal, "abort").length, 1);
  scheduler.release(held.index);
  const granted = await waiting;
  assert.equal(getEventListeners(controller.signal, "abort").length, 0, "settle 后必须摘掉监听");
  scheduler.release(granted.index);
});
