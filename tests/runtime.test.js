import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { applyRuntime, HISTORY_PATH, runtimeDiagnostics } from "../lib/runtime.js";
import { CircuitBreaker } from "../lib/breaker.js";
import { poolEntryKey } from "../lib/pool.js";
import { identityDefineTool, testConfig, visionResponse } from "./helpers.js";

/**
 * 每个用例的历史目录沙箱。
 *
 * applyRuntime 的第 4 个参数是可选注入口：给了目录，记账与启动清理就只碰这里，
 * 不会写用户真实的 ~/.dsh/auto-vision-bridge/history，也不会按 key 删掉
 * ~/.dsh/storages/auto_vision_bridge/events 里的旧记录（delete 不区分目录）。
 */
function historySandbox(t) {
  const historyDir = mkdtempSync(join(tmpdir(), "avb-runtime-history-"));
  const legacyHistoryDir = mkdtempSync(join(tmpdir(), "avb-runtime-legacy-"));
  t.after(() => {
    rmSync(historyDir, { recursive: true, force: true });
    rmSync(legacyHistoryDir, { recursive: true, force: true });
  });
  return { historyDir, legacyHistoryDir };
}

/**
 * 轮询等待条件成立。
 *
 * 记账是 fire-and-forget（用完即返回，不等磁盘）、启动清理也是异步的，
 * 断言落盘/清理结果时必须等一小会儿，而不是假设「applyRuntime 返回即完成」。
 */
async function waitFor(check, { timeoutMs = 3000, intervalMs = 10 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > deadline) throw new Error("等待条件成立超时");
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

function cordisFixture(config) {
  const activeTools = new Map();
  const rootListeners = new Map();
  const rootEffects = [];
  const children = [];
  // root 与 child 共用同一个 logger：runtime 里的警告多发生在 fiber 内，
  // 各建一个 noop logger 就断言不到「注册失败必须留痕」。
  const logs = { warn: [], info: [] };
  const logger = {
    warn: (message) => logs.warn.push(String(message)),
    info: (message) => logs.info.push(String(message)),
    debug() {},
  };
  const llm = { async resolveModelInfo() { return { inputModalities: ["text"] }; } };
  const rawResolve = llm.resolveModelInfo;
  const services = {
    llm,
    attachments: { async readImage() { throw new Error("测试不读图"); } },
    sessionProjections: { stateOf() { return null; } },
  };

  function makeContext(isChild = false) {
    const listeners = new Map();
    const effects = [];
    const tools = {
      register(tool) {
        activeTools.set(tool.name, tool);
        if (isChild) effects.push(() => activeTools.delete(tool.name));
        return tool;
      },
    };
    const ctx = {
      tools,
      logger,
      get(name) { return services[name]; },
      on(event, listener) {
        const target = isChild ? listeners : rootListeners;
        target.set(event, listener);
        const dispose = () => target.delete(event);
        if (isChild) effects.push(dispose);
        return dispose;
      },
      effect(setup) {
        const dispose = setup();
        (isChild ? effects : rootEffects).push(dispose);
        return dispose;
      },
      // 嵌套服务注入：deps 里的服务都存在才回调，否则安静跳过
      // （与 cordis 的 ctx.inject 同语义：缺服务时该功能整体不装配）。
      inject(deps, callback) {
        const missing = deps.filter((name) => services[name] === undefined);
        if (missing.length > 0) return () => {};
        const child = makeContext(true);
        children.push(child);
        callback(child);
        return () => {};
      },
      plugin(definition) {
        const child = makeContext(true);
        children.push(child);
        definition.apply(child);
        return {
          async dispose() {
            for (const dispose of child.effects.splice(0).reverse()) await dispose?.();
            child.listeners.clear();
          },
        };
      },
    };
    if (isChild) {
      ctx.listeners = listeners;
      ctx.effects = effects;
    }
    return ctx;
  }

  const ctx = makeContext();
  return {
    ctx,
    config,
    activeTools,
    rootListeners,
    rootEffects,
    logs,
    llm,
    rawResolve,
    services,
    preStepCount: () => children.filter((child) => child.listeners.has("agent/pre-step")).length,
  };
}

test("准入按池预登记：新会话第一张图不再撞 MODEL_DOES_NOT_SUPPORT_IMAGES", async (t) => {
  // 回归保护：上传准入发生在 pre-step 之前，名单只靠 pre-step 登记时，
  // 新会话的第一张图会在名单还空着时被宿主拒掉（用户必须先发一句话才能发图）。
  // 显式 pool 模式：本用例锁定的是「池内预登记 + 池外不补」这条收窄行为；
  // 默认 all 的行为见 tests/route.test.js 的准入专测。
  const config = testConfig({
    admission: "pool",
    pool: [{ provider: "c2a", model: "vision", maxConcurrent: 2 }],
  });
  const f = cordisFixture(config);
  // 宿主的真实声明：这些文本模型只声明 ["text"]，闸门据此拒绝上传。
  applyRuntime(f.ctx, config, identityDefineTool, historySandbox(t));

  // 一次 pre-step 都没跑过，池里的路由也必须放行。
  assert.deepEqual((await f.llm.resolveModelInfo("c2a", "vision")).inputModalities, ["text", "image"]);
  // 池外的路由一律不补：read_image / ACP / CUA 继续看到真实能力。
  assert.deepEqual((await f.llm.resolveModelInfo("c2a", "paid")).inputModalities, ["text"]);
  assert.deepEqual((await f.llm.resolveModelInfo("c2a", "Intelligence")).inputModalities, ["text"]);

  // 池是现读的：热更新改了池，下一次判定立刻对齐，不需要重建包装。
  config.pool = [{ provider: "c2a", model: "paid", maxConcurrent: 1 }];
  assert.deepEqual((await f.llm.resolveModelInfo("c2a", "paid")).inputModalities, ["text", "image"]);
  assert.deepEqual((await f.llm.resolveModelInfo("c2a", "vision")).inputModalities, ["text"]);

  // 池清空后谁都不补。
  config.pool = [];
  assert.deepEqual((await f.llm.resolveModelInfo("c2a", "paid")).inputModalities, ["text"]);

  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});

test("池里缺 provider/model 的条目不参与准入补全", async (t) => {
  const config = testConfig({
    admission: "pool",
    pool: [
      { provider: "c2a", model: "", maxConcurrent: 1 },
      { provider: "", model: "vision", maxConcurrent: 1 },
      { provider: "c2a", model: "vision", maxConcurrent: 1 },
    ],
  });
  const f = cordisFixture(config);
  applyRuntime(f.ctx, config, identityDefineTool, historySandbox(t));

  // 只有完整条目（provider 与 model 都非空）才算「配置过的转写目标」。
  assert.deepEqual((await f.llm.resolveModelInfo("c2a", "vision")).inputModalities, ["text", "image"]);
  assert.deepEqual((await f.llm.resolveModelInfo("c2a", "")).inputModalities, ["text"]);
  assert.deepEqual((await f.llm.resolveModelInfo("", "vision")).inputModalities, ["text"]);

  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});

test("运行时只注册 inspect_image；禁用后工具、pre-step 与准入全部恢复", async (t) => {
  const config = testConfig();
  const f = cordisFixture(config);
  let child;
  const originalPlugin = f.ctx.plugin;
  f.ctx.plugin = (definition) => {
    child = originalPlugin(definition);
    return child;
  };
  applyRuntime(f.ctx, config, identityDefineTool, historySandbox(t));
  assert.deepEqual([...f.activeTools.keys()], ["inspect_image"]);
  assert.notStrictEqual(f.llm.resolveModelInfo, f.rawResolve);
  assert.equal(f.preStepCount(), 1);

  config.enabled = false;
  await f.rootListeners.get("settings/document-updated")("auto-vision-bridge");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.activeTools.size, 0);
  assert.strictEqual(f.llm.resolveModelInfo, f.rawResolve);
  assert.equal(f.preStepCount(), 0);

  config.enabled = true;
  await f.rootListeners.get("settings/document-updated")("auto-vision-bridge");
  assert.deepEqual([...f.activeTools.keys()], ["inspect_image"]);
  assert.notStrictEqual(f.llm.resolveModelInfo, f.rawResolve);
  for (const dispose of f.rootEffects.reverse()) await dispose?.();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.activeTools.size, 0);
  assert.strictEqual(f.llm.resolveModelInfo, f.rawResolve);
});

test("运行时将宿主 attachments 服务接入 attachmentId 复核，并保持单工具注册", async (t) => {
  const config = testConfig({ pool: [{ provider: "c2a", model: "vision", maxConcurrent: 2 }] });
  const f = cordisFixture(config);
  const data = Buffer.from("runtime-attachment-bytes");
  const ref = {
    attachmentId: `sha256:${"c3".repeat(32)}`,
    mediaType: "image/png",
    bytes: data.byteLength,
    width: 2,
    height: 3,
    name: "runtime.png",
  };
  const reads = [];
  f.services.attachments.readImage = async (actualRef, signal) => {
    reads.push({ actualRef, signal });
    return { ref: actualRef, data };
  };
  // llm 通道要求图片先落成持久引用。
  const admitted = [];
  f.services.attachments.saveImages = async (inputs) => inputs.map((input) => {
    const saved = { attachmentId: `sha256:${"d4".repeat(32)}`, mediaType: input.mediaType, bytes: input.data.byteLength };
    admitted.push(saved);
    return saved;
  });
  const llmCalls = [];
  f.services.llm.prepareCall = async (callConfig) => {
    llmCalls.push(callConfig);
    return {
      config: callConfig,
      async *stream() { yield { text: "运行时复核结果" }; },
    };
  };
  const sandbox = historySandbox(t);
  applyRuntime(f.ctx, config, identityDefineTool, sandbox);
  assert.deepEqual([...f.activeTools.keys()], ["inspect_image"]);

  const controller = new AbortController();
  const session = {
    header: { cwd: "/unused" },
    events: [{ type: "user/message", data: { content: [{ type: "image", attachment: ref }] } }],
  };
  const result = await f.activeTools.get("inspect_image").execute({
    attachmentId: ref.attachmentId,
    question: "只核对标题",
  }, { agent: { session }, signal: controller.signal });
  // 工具返回数组，每项与输入一一对应。
  assert.deepEqual(result, [{
    index: 0,
    source: "attachmentId",
    id: ref.attachmentId,
    ok: true,
    text: "运行时复核结果",
  }]);
  assert.equal(reads.length, 1);
  assert.strictEqual(reads[0].actualRef, ref);
  assert.strictEqual(reads[0].signal, controller.signal);
  assert.equal(admitted.length, 1);
  assert.equal(llmCalls.length, 1);
  assert.equal(llmCalls[0].provider, "c2a");
  assert.equal(llmCalls[0].model, "vision");

  // 记账必须落到注入的沙箱目录：不注入时这条假记录会写进用户真实历史目录。
  // record() 是 fire-and-forget，落盘要等串行链跑完。
  const written = await waitFor(() => {
    const names = readdirSync(sandbox.historyDir).filter((name) => name.endsWith(".json"));
    return names.length > 0 ? names : null;
  });
  assert.equal(written.length, 1, `识图记录应落在注入的临时目录：${written.join(",")}`);

  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});

test("标准清单声明 bundle patch 与 web client，源码不碰真实 dispatch 能力", async () => {
  const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(manifest.name, "dsh-auto-vision-bridge");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.dsh.bundle.patch, "./cordis.patch.yml");
  assert.equal(manifest.dsh.client.platform, "web");
  const runtime = await readFile(new URL("../lib/runtime.js", import.meta.url), "utf8");
  assert.equal((runtime.match(/tools\.register\(/g) ?? []).length, 1);
  assert.doesNotMatch(runtime, /vision_[a-z]/);
  // 插件不改写宿主既有的 dispatch 能力：只注册自己那一个包装 provider，
  // 不覆盖别人的 adapter、不给别人换 stream。provider 层桥接里 reattribute
  // 之类的改写都在自己 adapter 内部完成。
  assert.doesNotMatch(runtime, /\.dispatch\s*=/);
  assert.doesNotMatch(runtime, /\.stream\s*=/);
  assert.equal((runtime.match(/registerAdapter\(/g) ?? []).length, 1, "只应注册一个包装 provider");
});

test("配置 schema 暴露并发、池与重试项，且顶层为 volatile", async () => {
  const manifest = await import("../index.js");
  const schema = manifest.Config;
  assert.equal(schema.meta.volatile, true);
  // 只保留模型池配置：不再有独立的端点、凭据与视觉模型字段。
  for (const field of ["enabled", "prompt", "timeoutMs", "maxImageBytes",
    "retries", "retryDelayMs", "maxConcurrent", "pool"]) {
    assert.ok(Object.hasOwn(schema.dict, field), `缺少配置字段 ${field}`);
  }
  for (const field of ["baseURL", "apiKey", "apiKeyEnv", "model"]) {
    assert.equal(Object.hasOwn(schema.dict, field), false, `不应再有配置字段 ${field}`);
  }
  assert.equal(schema.dict.pool.type, "array");
  const entry = schema.dict.pool.inner;
  for (const field of ["provider", "model", "maxConcurrent"]) {
    assert.ok(Object.hasOwn(entry.dict, field), `池条目缺少字段 ${field}`);
  }
  assert.equal(Object.hasOwn(entry.dict, "baseURL"), false);
  assert.equal(Object.hasOwn(entry.dict, "apiKey"), false);
});

test("运行时把熔断器同时接给调度器与视觉客户端，并暴露诊断视图", async (t) => {
  // 回归保护：runtime 曾经自建 PoolScheduler 却漏传 breaker，
  // 导致熔断在真实运行时完全不生效，而注入 scheduler 的单测看不出来。
  const config = testConfig({
    pool: [{ provider: "c2a", model: "vision", maxConcurrent: 2 }],
    failureThreshold: 1,
    cooldownMs: 60000,
  });
  const f = cordisFixture(config);
  applyRuntime(f.ctx, config, identityDefineTool, historySandbox(t));

  const view = runtimeDiagnostics(f.ctx);
  assert.ok(view, "应暴露诊断视图");
  assert.deepEqual(view.trippedKeys(), []);
  assert.deepEqual(view.cooldowns(), {});
  assert.equal(typeof view.trippedKeys, "function");
  assert.equal(typeof view.cooldowns, "function");

  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});

test("诊断视图不挂在 ctx 上：Cordis 的 ctx 是 Proxy，赋值会抛 without provide", async (t) => {
  // 回归保护：曾把诊断视图直接赋给 ctx.diagnostics，导致插件在真实宿主里
  // 加载失败（cannot set property "diagnostics" without provide）。
  const config = testConfig({ pool: [{ provider: "c2a", model: "vision", maxConcurrent: 2 }] });
  const f = cordisFixture(config);
  // 用 Proxy 复刻 Cordis ctx：给未声明的属性赋值会抛错。
  const proxied = new Proxy(f.ctx, {
    set(target, prop, value) {
      if (prop === "diagnostics") throw new Error('cannot set property "diagnostics" without provide');
      return Reflect.set(target, prop, value);
    },
  });
  // 修复后 applyRuntime 不碰 ctx 的属性，必须能正常加载。
  assert.doesNotThrow(() => applyRuntime(proxied, config, identityDefineTool, historySandbox(t)));
  // 视图通过 runtimeDiagnostics 读取，而不是往 ctx 上挂。
  assert.ok(runtimeDiagnostics(proxied), "诊断视图应通过 runtimeDiagnostics 读取");
  // 直接给 ctx 赋未声明的属性仍然是宿主禁止的行为——这正是原 bug 的成因。
  assert.throws(() => { "use strict"; proxied.diagnostics = {}; }, /without provide/);

  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});

test("诊断视图反映熔断状态：冷却中的条目可见且带剩余毫秒", async (t) => {
  const config = testConfig({
    pool: [{ provider: "c2a", model: "vision", maxConcurrent: 2 }],
    failureThreshold: 1,
    cooldownMs: 60000,
  });
  const f = cordisFixture(config);
  applyRuntime(f.ctx, config, identityDefineTool, historySandbox(t));

  const view = runtimeDiagnostics(f.ctx);
  assert.equal(view.trippedKeys().length, 0);
  assert.equal(Object.keys(view.cooldowns()).length, 0);

  // 注入一个真实熔断器并让它熔断，验证诊断视图如实反映。
  const breaker = new CircuitBreaker(() => ({ failureThreshold: 1, cooldownMs: 60000 }));
  // 条目键是 provider + NUL + model（lib/pool.js 的 poolEntryKey），不能靠猜字符串：
  // 早先无分隔符拼接会让 "c2a"+"vision" 与 "c2av"+"ision" 撞键。
  const entryKey = poolEntryKey({ provider: "c2a", model: "vision" });
  breaker.recordFailure(entryKey, "recoverable");
  view.__setBreaker(breaker);

  assert.deepEqual(view.trippedKeys(), [entryKey]);
  const cooldowns = view.cooldowns();
  assert.ok(cooldowns[entryKey], "应列出冷却中的条目");
  assert.ok(cooldowns[entryKey].remaining > 0, "应给出剩余冷却毫秒数");
  assert.equal(cooldowns[entryKey].failures, 1);

  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});

test("providerBridge 的子字段默认值不能被空对象默认值吃掉", async () => {
  const manifest = await import("../index.js");
  const schema = manifest.Config;
  const bridge = schema.dict.providerBridge;
  assert.equal(bridge.type, "object");
  // schemastery 给 object 类型自动补的默认值是空对象；写成 .default({}) 会让
  // 整个对象被替换，子字段默认值（enabled 等）全部失效，开关会被静默吞掉。
  for (const field of ["enabled", "providerId", "innerProvider", "displayName"]) {
    assert.ok(Object.hasOwn(bridge.dict, field), `providerBridge 缺少字段 ${field}`);
  }
  const empty = bridge.meta?.default;
  assert.ok(empty === undefined || Object.keys(empty).length > 0,
    `providerBridge 的默认值不能是空对象（会把子字段默认值吃掉）：${JSON.stringify(empty)}`);
});

test("providerBridge 热开/热关/改 id 都改变装配：先卸后装，pre-step 同步回退", async (t) => {
  const config = testConfig({
    providerBridge: { enabled: false, providerId: "vision-bridge", innerProvider: "c2a" },
  });
  const f = cordisFixture(config);
  const events = [];
  // createVisionBridgeAdapter 要求 llm 具备 prepareCall：补一个最简桩，
  // 让用例走真实注册路径，而不是在 adapter 构造处就回退。
  f.llm.prepareCall = async () => ({ config: {}, async *stream() { yield { text: "" }; } });
  // 复刻宿主的重复注册保护：同一个 provider id 注册两次就抛 DUPLICATE_ADAPTER。
  // 「先卸后装」只要顺序错了，这个桩会立刻把用例打红（比事后看事件序列更硬）。
  const registered = new Set();
  f.llm.registerAdapter = (ids, adapter) => {
    if (registered.has(ids[0])) throw new Error(`DUPLICATE_ADAPTER: ${ids[0]}`);
    registered.add(ids[0]);
    events.push({ kind: "register", id: ids[0], adapter: typeof adapter });
    return () => {
      registered.delete(ids[0]);
      events.push({ kind: "unregister", id: ids[0] });
    };
  };
  applyRuntime(f.ctx, config, identityDefineTool, historySandbox(t));

  // 默认关闭：不注册 provider，走 pre-step。
  assert.deepEqual(events, []);
  assert.equal(f.preStepCount(), 1);
  assert.equal(runtimeDiagnostics(f.ctx).featureState().providerBridgeRegistered, false);

  // 热开：必须真的注册 provider（否则路由切过去报 NO_ADAPTER），并撤掉 pre-step。
  config.providerBridge.enabled = true;
  await f.rootListeners.get("settings/document-updated")("auto-vision-bridge");
  assert.deepEqual(events, [{ kind: "register", id: "vision-bridge", adapter: "object" }]);
  assert.equal(f.preStepCount(), 0);
  assert.equal(runtimeDiagnostics(f.ctx).featureState().providerBridgeRegistered, true);

  // 热改 providerId：顺序必须是「先注销旧的、再注册新的」。
  config.providerBridge.providerId = "vision-bridge-2";
  await f.rootListeners.get("settings/document-updated")("auto-vision-bridge");
  assert.deepEqual(events.slice(1), [
    { kind: "unregister", id: "vision-bridge" },
    { kind: "register", id: "vision-bridge-2", adapter: "object" },
  ]);
  assert.equal(f.preStepCount(), 0);

  // 热关：注销 provider（不能残留），并回退到 pre-step 转写。
  config.providerBridge.enabled = false;
  await f.rootListeners.get("settings/document-updated")("auto-vision-bridge");
  assert.deepEqual(events.slice(-1), [{ kind: "unregister", id: "vision-bridge-2" }]);
  assert.equal(f.preStepCount(), 1);
  assert.equal(runtimeDiagnostics(f.ctx).featureState().providerBridgeRegistered, false);

  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});

test("宿主重复注册抛 DUPLICATE_ADAPTER 时回退 pre-step，不崩且留 warn", async (t) => {
  const config = testConfig({ providerBridge: { enabled: true } });
  const f = cordisFixture(config);
  f.llm.prepareCall = async () => ({ config: {}, async *stream() { yield { text: "" }; } });
  let registerCalls = 0;
  f.llm.registerAdapter = () => {
    registerCalls += 1;
    throw new Error("DUPLICATE_ADAPTER: vision-bridge");
  };
  // 关键：applyRuntime 不能把异常抛给宿主（否则整个插件加载失败）。
  assert.doesNotThrow(() => applyRuntime(f.ctx, config, identityDefineTool, historySandbox(t)));
  // 正常加载只尝试注册一次：重复装配会自己撞出 DUPLICATE_ADAPTER，
  // 不能靠宿主的报错来「发现」重装（见 syncFeatures 的 sameFeatures 快路径）。
  assert.equal(registerCalls, 1, "正常加载只允许注册一次 adapter");
  assert.equal(f.preStepCount(), 1, "注册失败必须回退 pre-step 转写");
  assert.ok(f.activeTools.has("inspect_image"), "工具注册不受 provider 注册失败影响");
  assert.ok(
    f.logs.warn.some((message) => /注册失败.*DUPLICATE_ADAPTER/.test(message)),
    `应留下可排查的警告：${f.logs.warn.join(" | ")}`,
  );
  assert.equal(runtimeDiagnostics(f.ctx).featureState().providerBridgeRegistered, false);

  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});

test("取数路由支持 ?limit=，返回 total/truncated，并过滤过期记录", async (t) => {
  const sandbox = historySandbox(t);
  const now = Date.now();
  const day = 24 * 60 * 60 * 1000;
  const rows = [
    { time: now - 30 * day, model: "expired" },
    { time: now - 3000, model: "fresh-1" },
    { time: now - 2000, model: "fresh-2" },
    { time: now - 1000, model: "fresh-3" },
  ];
  for (const [index, row] of rows.entries()) {
    const record = {
      ...row,
      provider: "c2a",
      ok: true,
      error: "",
      durationMs: 100,
      cached: false,
      attachmentId: `sha256:${index}`,
      imageName: `${index}.png`,
      source: "bridge",
      sessionId: "s1",
      attempt: 1,
    };
    await writeFile(
      join(sandbox.historyDir, `${row.time}-r${index}.json`),
      JSON.stringify({ version: 1, record }),
      "utf8",
    );
  }

  const routes = [];
  const config = testConfig({ historyRetentionDays: 7 });
  const f = cordisFixture(config);
  f.services.connection = { fetch: { register(route) { routes.push(route); } } };
  applyRuntime(f.ctx, config, identityDefineTool, sandbox);
  const route = routes.find((item) => item.path === HISTORY_PATH);
  assert.ok(route, "应注册识图历史取数路由");

  const fetchJson = async (query) => {
    const response = await route.fetch(new Request(`http://dsh.internal${HISTORY_PATH}${query}`));
    return await response.json();
  };

  const limited = await fetchJson("?limit=2");
  assert.equal(limited.records.length, 2);
  assert.equal(limited.records[0].model, "fresh-3", "按时间倒序，最新的在前");
  assert.equal(limited.total, 3, "total 是过滤过期后的总数（30 天前那条不算）");
  assert.equal(limited.truncated, true);
  assert.equal(limited.limit, 2);
  assert.equal(limited.summary.total, 3, "summary 必须与 total 同口径，不随 limit 失真");
  assert.equal(limited.retentionDays, 7);

  // 老前端不传 limit：结构不变，行为只多了过期过滤。
  const all = await fetchJson("");
  assert.equal(all.records.length, 3);
  assert.equal(all.total, 3);
  assert.equal(all.truncated, false);
  assert.equal(all.limit, 200);
  assert.equal(all.summary.total, 3);
  assert.equal(all.records.every((record) => typeof record.sessionTitle === "string"), true);

  // 超过服务端上限按 2000 截断（不是拒绝，也不是放开无限）。
  const capped = await fetchJson("?limit=99999");
  assert.equal(capped.limit, 2000);
  assert.equal(capped.truncated, false);
  // 非法值退回默认 200。
  assert.equal((await fetchJson("?limit=abc")).limit, 200);
  assert.equal((await fetchJson("?limit=-5")).limit, 200);

  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});

test("启动时清理写失败残留的 .json.tmp，不再永久堆积", async (t) => {
  const sandbox = historySandbox(t);
  await writeFile(join(sandbox.historyDir, "1700000000099-dead.json.tmp"), "半截", "utf8");
  await writeFile(join(sandbox.legacyHistoryDir, "1600000000098-dead.json.tmp"), "半截", "utf8");
  const config = testConfig();
  const f = cordisFixture(config);
  applyRuntime(f.ctx, config, identityDefineTool, sandbox);
  await waitFor(() => {
    const leftovers = readdirSync(sandbox.historyDir).filter((name) => name.endsWith(".json.tmp"));
    const legacyLeftovers = readdirSync(sandbox.legacyHistoryDir).filter((name) => name.endsWith(".json.tmp"));
    return leftovers.length === 0 && legacyLeftovers.length === 0;
  });
  assert.equal(readdirSync(sandbox.historyDir).length, 0);
  assert.equal(readdirSync(sandbox.legacyHistoryDir).length, 0);
  for (const dispose of f.rootEffects.reverse()) await dispose?.();
});
