import test from "node:test";
import assert from "node:assert/strict";
import { createVisionBridgeAdapter } from "../lib/provider-bridge.js";
import { VisionClient } from "../lib/vision-client.js";
import { attachment, fakeAttachments, fakeLlm, hostPathAttachments, imageMessage, testConfig } from "./helpers.js";

const BRIDGE_PROVIDER = "vision-bridge";
const INNER_PROVIDER = "c2a";
const TEXT_MODEL = "text";
const VISION_MODEL = "vision";

/**
 * 模拟真实 dsh-llm 的 prepareCall 契约：stream 前逐字段比对控制参数。
 *
 * 实测宿主会比对 provider/model/temperature/maxTokens/reasoningEffort/stop，
 * 有一项不同就抛 INVALID_PREPARED_CALL。假 llm 不校验的话，包装层把整包
 * options 原样丢给内部流的错误就测不出来。
 */
function strictLlm(llm) {
  const prepareCall = llm.prepareCall.bind(llm);
  llm.prepareCall = async (config, signal) => {
    const call = await prepareCall(config, signal);
    return {
      ...call,
      config: { ...config },
      stream(options) {
        for (const key of ["provider", "model", "temperature", "maxTokens", "reasoningEffort"]) {
          assert.equal(options?.[key], call.config?.[key], `内部流收到不一致的 ${key}`);
        }
        return call.stream(options);
      },
    };
  };
  return llm;
}

/**
 * 装一套桥接环境。
 *
 * 内部 provider 同时扮演两个角色：主模型（c2a/text）与视觉模型（c2a/vision），
 * 和真实部署一致 —— 转写走的是宿主的 llm 通道，不是另一条 HTTP 连接。
 */
function harness({
  providerBridge = { enabled: true },
  omitProviderBridge = false,
  recognition = "图里是一只橘猫",
  recognitionError = null,
  history = null,
  imageHostPath = null,
  customAttachments = null,
} = {}) {
  const seen = [];
  const reads = [];
  const recognitions = [];
  const attachments = customAttachments ?? fakeAttachments({
    readImage(ref) {
      reads.push(ref.attachmentId);
      return { ref, data: Buffer.from(`bytes:${ref.attachmentId}`) };
    },
  });
  // 可选的真实宿主路径能力：给了就模拟 attachments.imageHostPath(ref)。
  if (typeof imageHostPath === "function") attachments.imageHostPath = imageHostPath;
  const llm = fakeLlm({
    [`${INNER_PROVIDER}/${VISION_MODEL}`]: recognition,
    [`${INNER_PROVIDER}/${TEXT_MODEL}`]: (options) => {
      seen.push(options);
      return "主模型回复";
    },
  });
  // 真实 dsh-llm 由适配器提供这两项能力查询；假 llm 只模拟派发，这里补齐最小契约。
  llm.resolveModelInfo = async (provider, model) => ({
    provider,
    id: model,
    name: `模型 ${model}`,
    inputModalities: ["text"],
  });
  llm.listModels = async (provider) => [{ provider, id: TEXT_MODEL, name: "文本模型", inputModalities: ["text"] }];
  strictLlm(llm);

  const ctx = {
    attachments,
    get(name) { return this[name]; },
    logger: { info() {}, warn() {} },
  };
  const client = {
    async recognizeWithReport(image) {
      if (recognitionError) throw recognitionError;
      recognitions.push({ attachmentId: image.attachmentId, ref: image.attachmentRef });
      const text = typeof recognition === "function" ? await recognition(image) : recognition;
      return { text, provider: INNER_PROVIDER, model: VISION_MODEL, durationMs: 1, cached: false, attempt: 1 };
    },
  };
  // 缺省语义是「只有显式 true 才接管」，所以这里默认带上 enabled: true；
  // omitProviderBridge 复现设置页把整块删掉后的形态：配置里连这个键都没有。
  const getConfig = () => {
    const config = testConfig();
    if (!omitProviderBridge) config.providerBridge = providerBridge;
    return config;
  };
  const adapter = createVisionBridgeAdapter({
    ctx,
    llm,
    getConfig,
    client,
    innerProvider: INNER_PROVIDER,
    modelId: TEXT_MODEL,
    logger: ctx.logger,
    history: () => history,
  });
  return { adapter, ctx, llm, client, attachments, seen, reads, recognitions, getConfig };
}

/** 走一次完整的 prepared call，返回宿主会收到的 chunk。 */
async function streamOnce(adapter, messages) {
  const call = await adapter.prepareCall(BRIDGE_PROVIDER, TEXT_MODEL, undefined);
  const chunks = [];
  for await (const chunk of call.stream({ provider: BRIDGE_PROVIDER, model: TEXT_MODEL, messages })) {
    chunks.push(chunk);
  }
  return chunks;
}

test("图片块被换成转写文本，转发给内部 provider 的消息里不再有 image", async () => {
  const h = harness({ recognition: "页面标题是统计" });
  const messages = [imageMessage([
    { type: "text", text: "这是什么" },
    { type: "image", attachment: attachment("sha256:aaa", "猫.png") },
  ])];

  const chunks = await streamOnce(h.adapter, messages);

  assert.equal(h.seen.length, 1, "内部流应该被调用一次");
  const forwarded = h.seen[0];
  assert.equal(forwarded.provider, INNER_PROVIDER, "转发时 provider 必须切回内部 provider");
  assert.equal(forwarded.model, TEXT_MODEL);
  const content = forwarded.messages[0].content;
  assert.equal(content.some((block) => block.type === "image"), false, "图片块必须已被替换");
  assert.ok(
    content.some((block) => block.type === "text" && block.text.includes("页面标题是统计")),
    "转写文本应作为 text 块出现",
  );
  assert.deepEqual(chunks, [{ text: "主模型回复" }], "内部 chunk 原样透传");
});

test("包装模型的 inputModalities 必须含 image，否则宿主会先把图剥成占位符", async () => {
  const h = harness();
  const info = await h.adapter.resolveModel(BRIDGE_PROVIDER, TEXT_MODEL);
  assert.ok(info.inputModalities.includes("image"));
  assert.deepEqual(info.inputModalities, ["text", "image"], "原有模态不能被覆盖掉");
  // 归属与 id 必须改写成包装 provider 名下的，否则宿主校验过不去。
  assert.equal(info.provider, BRIDGE_PROVIDER);
  assert.equal(info.id, TEXT_MODEL);

  const call = await h.adapter.prepareCall(BRIDGE_PROVIDER, TEXT_MODEL);
  assert.ok(call.model.inputModalities.includes("image"));
  assert.equal(call.model.provider, BRIDGE_PROVIDER);
});

test("转写失败只降级成说明文字，不把整轮请求打掉", async () => {
  const h = harness({ recognitionError: new Error("视觉路由 429") });
  const messages = [imageMessage([
    { type: "text", text: "看看这张" },
    { type: "image", attachment: attachment("sha256:bad", "坏图.png") },
  ])];

  const chunks = await streamOnce(h.adapter, messages);

  assert.equal(h.seen.length, 1, "主模型仍要收到请求");
  const content = h.seen[0].messages[0].content;
  assert.equal(content.some((block) => block.type === "image"), false);
  const text = content.map((block) => block.text ?? "").join("\n");
  assert.match(text, /图片转写失败/);
  assert.match(text, /429/, "失败原因要带给主模型");
  assert.deepEqual(chunks, [{ text: "主模型回复" }]);
});

test("同一 attachmentId 只转写一次：同轮重复引用与跨轮重复都命中缓存", async () => {
  const h = harness();
  const shared = attachment("sha256:dup", "同一张.png");
  const messages = [imageMessage([
    { type: "image", attachment: shared },
    { type: "text", text: "再看一眼" },
    { type: "image", attachment: shared },
  ])];

  await streamOnce(h.adapter, messages);
  assert.equal(h.recognitions.length, 1, "同一轮里两次引用只该转写一次");

  await streamOnce(h.adapter, messages);
  await streamOnce(h.adapter, messages);
  assert.equal(h.recognitions.length, 1, "后续轮次仍是同一张图，应该直接命中缓存");
});

test("被取消的转写不会毒化缓存：同一张图在下一轮仍能重新转写", async () => {
  const h = harness();
  const shared = attachment("sha256:poison", "取消.png");
  const messages = [imageMessage([{ type: "image", attachment: shared }])];
  const controller = new AbortController();
  controller.abort();
  // 取消时 transcribe 会把错误原样抛出（不能用「转写失败」的降级语义吞掉），
  // 这正是 rejected promise 的来源：它绝不能留在缓存里。
  h.client.recognizeWithReport = async () => {
    throw new Error("请求已取消");
  };
  await assert.rejects(async () => {
    const call = await h.adapter.prepareCall(BRIDGE_PROVIDER, TEXT_MODEL, undefined);
    for await (const _chunk of call.stream({
      provider: BRIDGE_PROVIDER,
      model: TEXT_MODEL,
      messages,
      signal: controller.signal,
    })) {
      // 本轮结果就是失败，chunk 内容无关紧要。
    }
  }, /请求已取消/);

  // 缓存里若还留着那个 rejected promise，这里会直接失败而不会再调一次视觉模型。
  h.client.recognizeWithReport = async (image) => {
    h.recognitions.push({ attachmentId: image.attachmentId, ref: image.attachmentRef });
    return { text: "取消后重新识别成功", provider: INNER_PROVIDER, model: VISION_MODEL, durationMs: 1, cached: false, attempt: 1 };
  };
  await streamOnce(h.adapter, messages);
  assert.equal(h.recognitions.length, 1, "缓存键必须已被清掉，重新转写一次");
  const text = h.seen.at(-1).messages[0].content.map((block) => block.text ?? "").join("\n");
  assert.match(text, /取消后重新识别成功/);
});

test("单条消息里的多张图并发转写，块顺序与 non-image 块位置保持不变", async () => {
  let inflight = 0;
  let peak = 0;
  const h = harness({
    recognition: async (image) => {
      inflight += 1;
      peak = Math.max(peak, inflight);
      // 串行时前一张转写完才轮到下一张，峰值只会是 1；并发才能到 2。
      await new Promise((resolve) => setTimeout(resolve, 10));
      inflight -= 1;
      return `识别结果 ${image.attachmentId}`;
    },
  });
  const messages = [imageMessage([
    { type: "text", text: "开头" },
    { type: "image", attachment: attachment("sha256:multi1", "图一.png") },
    { type: "text", text: "中间" },
    { type: "image", attachment: attachment("sha256:multi2", "图二.png") },
  ])];

  await streamOnce(h.adapter, messages);

  assert.equal(peak, 2, "两张图应该并发转写，而不是一张接一张排队");
  const content = h.seen[0].messages[0].content;
  assert.equal(content.length, 4, "块数量与位置都不能变");
  assert.equal(content[0].text, "开头");
  assert.equal(content[2].text, "中间");
  assert.match(content[1].text, /sha256:multi1/, "第一张图回填到自己的位置");
  assert.match(content[3].text, /sha256:multi2/, "第二张图回填到自己的位置");
});

test("没有图片的消息原样透传，完全不碰视觉模型", async () => {
  const h = harness();
  const messages = [imageMessage([{ type: "text", text: "纯文本" }])];

  const chunks = await streamOnce(h.adapter, messages);

  assert.strictEqual(h.seen[0].messages, messages, "无图时应保持同一引用");
  assert.equal(h.recognitions.length, 0, "没有图就不该调视觉模型");
  assert.equal(h.reads.length, 0);
  assert.equal(h.seen[0].messages[0].content.length, 1);
  assert.deepEqual(chunks, [{ text: "主模型回复" }]);
});

test("显式 enabled: false 时完全透传，既不转写也不声明 image", async () => {
  const h = harness({ providerBridge: { enabled: false } });
  const messages = [imageMessage([{ type: "image", attachment: attachment("sha256:off") }])];

  const info = await h.adapter.resolveModel(BRIDGE_PROVIDER, TEXT_MODEL);
  assert.deepEqual(info.inputModalities, ["text"], "关闭时保持内部模态，让宿主自己投影");

  await streamOnce(h.adapter, messages);
  assert.equal(h.recognitions.length, 0);
  assert.strictEqual(h.seen[0].messages, messages);
});

test("配置里没有 providerBridge 块时按缺省＝关闭处理：完全透传", async () => {
  const h = harness({ omitProviderBridge: true });
  const messages = [imageMessage([{ type: "image", attachment: attachment("sha256:missing") }])];

  const info = await h.adapter.resolveModel(BRIDGE_PROVIDER, TEXT_MODEL);
  assert.deepEqual(info.inputModalities, ["text"], "缺省关闭时不声明 image，让宿主自己投影");

  await streamOnce(h.adapter, messages);
  assert.equal(h.recognitions.length, 0, "缺省关闭时不该调视觉模型");
  assert.strictEqual(h.seen[0].messages, messages, "缺省关闭时消息原样透传");
});

test("providerBridge 块存在但没写 enabled 时同样按关闭处理", async () => {
  const h = harness({ providerBridge: {} });
  const messages = [imageMessage([{ type: "image", attachment: attachment("sha256:no-flag") }])];

  await streamOnce(h.adapter, messages);
  assert.equal(h.recognitions.length, 0, "只有显式 true 才接管，空对象等于关闭");
  assert.strictEqual(h.seen[0].messages, messages);
});

test("已卸载（offloaded）的图不读字节、不转写，但要留下说明文字", async () => {
  const h = harness();
  const messages = [imageMessage([
    { type: "image", attachment: attachment("sha256:gone"), offloaded: true },
    { type: "text", text: "继续" },
  ])];

  await streamOnce(h.adapter, messages);

  assert.equal(h.reads.length, 0, "卸载的图没有可读字节");
  assert.equal(h.recognitions.length, 0);
  const content = h.seen[0].messages[0].content;
  assert.equal(content.some((block) => block.type === "image"), false, "绝不能把 image 块原样转给文本模型");
  assert.match(content[0].text, /已因上下文压缩被省略/);
});

test("adapter 契约：providerInfo 对齐 id、listModels 改归属、重试策略转发", async () => {
  const h = harness();
  assert.deepEqual(h.adapter.providerInfo(BRIDGE_PROVIDER), { id: BRIDGE_PROVIDER, name: "视觉桥接" });

  const models = await h.adapter.listModels(BRIDGE_PROVIDER);
  assert.equal(models.length, 1);
  assert.equal(models[0].provider, BRIDGE_PROVIDER);
  assert.ok(models[0].inputModalities.includes("image"));

  // 实测 dsh-llm 的 prepareRoutes 会无条件调用本方法，缺了直接 TypeError。
  assert.equal(typeof h.adapter.providerRetryPolicy, "function");
  assert.equal(h.adapter.providerRetryPolicy(BRIDGE_PROVIDER), undefined);
});

test("adapter 契约：图片计费与投影必须存在，并转发给内层 provider", async () => {
  const h = harness();
  const image = { width: 800, height: 600, bytes: 4096 };
  // 宿主 token meter / spill-policy 会无条件调用这两个方法，缺了直接 TypeError。
  assert.equal(typeof h.adapter.imageRequestPricing, "function");
  assert.equal(typeof h.adapter.imageRequestTarget, "function");
  // 内层没提供能力时返回 undefined（宿主用中性估算），且不能抛。
  assert.equal(h.adapter.imageRequestPricing(BRIDGE_PROVIDER, TEXT_MODEL), undefined);
  assert.equal(h.adapter.imageRequestTarget(BRIDGE_PROVIDER, TEXT_MODEL, image), undefined);

  const calls = [];
  const pricing = { inputPerImage: 900 };
  const target = { width: 400, height: 300, maxBytes: 2048 };
  h.llm.imageRequestPricing = (provider, model) => {
    calls.push(["pricing", provider, model]);
    return pricing;
  };
  h.llm.imageRequestTarget = (provider, model, received) => {
    calls.push(["target", provider, model, received]);
    return target;
  };
  assert.strictEqual(h.adapter.imageRequestPricing(BRIDGE_PROVIDER, TEXT_MODEL), pricing);
  assert.strictEqual(h.adapter.imageRequestTarget(BRIDGE_PROVIDER, TEXT_MODEL, image), target);
  assert.deepEqual(calls, [
    ["pricing", INNER_PROVIDER, TEXT_MODEL],
    ["target", INNER_PROVIDER, TEXT_MODEL, image],
  ], "必须转发到内层 provider，而不是用包装 provider 去查");

  // 内层抛「未知模型/无投影」时不能把整轮请求打断。
  h.llm.imageRequestTarget = () => {
    throw new Error("UNKNOWN_MODEL");
  };
  assert.equal(h.adapter.imageRequestTarget(BRIDGE_PROVIDER, TEXT_MODEL, image), undefined);
});

test("内层 provider 配成自己时给出可读报错，不会递归到栈溢出", async () => {
  const h = harness();
  const self = createVisionBridgeAdapter({
    ctx: h.ctx,
    llm: h.llm,
    getConfig: h.getConfig,
    client: h.client,
    innerProvider: BRIDGE_PROVIDER,
  });
  await assert.rejects(self.prepareCall(BRIDGE_PROVIDER, TEXT_MODEL), /不能是本 provider 自己/);
});

test("走真实 VisionClient 时整条链路仍然成立", async () => {
  const h = harness();
  // 自己的 getConfig 不走 harness：缺省语义是关闭，这里必须显式打开才测得到链路。
  const config = testConfig({
    providerBridge: { enabled: true },
    pool: [{ provider: INNER_PROVIDER, model: VISION_MODEL, maxConcurrent: 1 }],
  });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const adapter = createVisionBridgeAdapter({
    ctx: h.ctx,
    llm: h.llm,
    getConfig: () => config,
    client,
    innerProvider: INNER_PROVIDER,
    modelId: TEXT_MODEL,
  });
  const messages = [imageMessage([{ type: "image", attachment: attachment("sha256:real", "真图.png") }])];

  const call = await adapter.prepareCall(BRIDGE_PROVIDER, TEXT_MODEL, undefined);
  for await (const _chunk of call.stream({ provider: BRIDGE_PROVIDER, model: TEXT_MODEL, messages })) {
    // 只关心链路跑通，chunk 内容由前面的用例覆盖。
  }

  // 视觉调用与主模型调用各一次，且都走了同一个 llm 通道。
  assert.deepEqual(h.llm.calls, [
    { provider: INNER_PROVIDER, model: VISION_MODEL },
    { provider: INNER_PROVIDER, model: TEXT_MODEL },
  ]);
  const text = h.seen[0].messages[0].content.map((block) => block.text).join("\n");
  assert.match(text, /图里是一只橘猫/);
});

test("历史 assistant 消息的归属改回内部 provider，否则 reasoning 回放会被宿主剥掉", async () => {
  const { adapter, seen } = harness({ recognition: "转写结果" });
  const history = [
    {
      role: "assistant",
      source: {
        kind: "model",
        provider: BRIDGE_PROVIDER,
        model: TEXT_MODEL,
        replayState: { blob: "reasoning-1" },
      },
      content: [{ type: "text", text: "上一轮回答" }],
    },
  ];
  await streamOnce(adapter, history);

  // 宿主的 forAdapter() 按 source.provider 找 adapter，认不出就把 replayState 删掉，
  // 推理模型的多轮 reasoning 回放会因此失效。请求确实发给了内层，所以归属要改回去。
  const forwarded = seen.at(-1).messages[0];
  assert.equal(forwarded.source.provider, INNER_PROVIDER);
  assert.deepEqual(forwarded.source.replayState, { blob: "reasoning-1" }, "replayState 必须还在");
  assert.equal(forwarded.role, "assistant");
});

// ── 识图历史：provider 层转写也要记账 ────────────────────────────────
// 之前只有 inspect_image 那条路径记账，历史页看不到 provider 桥接的用量与耗时。
test("provider 层转写成功后写一条 source=provider 的历史", async () => {
  const records = [];
  const history = { async record(record) { records.push(record); } };
  const h = harness({ recognition: "唯一码 MNH-8842-LK", history });
  const messages = [imageMessage([
    { type: "text", text: "这是什么" },
    { type: "image", attachment: attachment("sha256:hist1", "验证图.png") },
  ])];
  await streamOnce(h.adapter, messages);

  assert.equal(records.length, 1, "每张图应记一条");
  const rec = records[0];
  assert.equal(rec.ok, true);
  assert.equal(rec.source, "provider", "要与 inspect / bridge 区分开");
  assert.equal(rec.attachmentId, "sha256:hist1");
  assert.equal(rec.imageName, "验证图.png");
  assert.equal(rec.provider, INNER_PROVIDER);
  assert.equal(rec.model, VISION_MODEL);
  assert.ok(Number.isFinite(rec.durationMs));
  assert.equal(rec.error, "");
});

test("provider 层转写失败也记账，带上失败原因", async () => {
  const records = [];
  const history = { async record(record) { records.push(record); } };
  const h = harness({ recognitionError: new Error("视觉模型 502"), history });
  const messages = [imageMessage([
    { type: "image", attachment: attachment("sha256:hist2", "坏图.png") },
  ])];
  await streamOnce(h.adapter, messages);

  assert.equal(records.length, 1);
  assert.equal(records[0].ok, false);
  assert.equal(records[0].source, "provider");
  assert.match(records[0].error, /502/);
});

test("没有账本时不炸，转写照常完成", async () => {
  const h = harness({ recognition: "照常识别", history: null });
  const messages = [imageMessage([
    { type: "image", attachment: attachment("sha256:hist3", "图.png") },
  ])];
  await streamOnce(h.adapter, messages);
  const forwarded = h.seen.at(-1).messages.flatMap((m) => m.content).filter((b) => b.type === "text");
  assert.ok(forwarded.some((b) => b.text.includes("照常识别")));
});

test("记账抛错不影响转写：历史是旁路", async () => {
  const history = { async record() { throw new Error("账本坏了"); } };
  const h = harness({ recognition: "识别仍然成功", history });
  const messages = [imageMessage([
    { type: "image", attachment: attachment("sha256:hist4", "图.png") },
  ])];
  await streamOnce(h.adapter, messages);
  const forwarded = h.seen.at(-1).messages.flatMap((m) => m.content).filter((b) => b.type === "text");
  assert.ok(forwarded.some((b) => b.text.includes("识别仍然成功")));
});

// ── 图片保存后的真实绝对路径进入转写文本 ─────────────────────────────

test("provider 层转写带图片保存后的真实绝对路径：多图各自对应不串", async () => {
  // 用完整 sha256 生成保存引用：两张不同图片的引用与宿主路径都不同，
  // 才能验证「第 N 张图带第 N 张图的路径」而不是靠相同的假引用蒙混过关。
  const custom = hostPathAttachments();
  const h = harness({
    customAttachments: custom,
    imageHostPath: (ref) => custom.hostPathOf(ref),
    recognition: (image) => `识别:${image.attachmentId}`,
  });
  const messages = [imageMessage([
    { type: "image", attachment: attachment("sha256:aaa", "a.png") },
    { type: "image", attachment: attachment("sha256:bbb", "b.png") },
  ])];

  await streamOnce(h.adapter, messages);

  const content = h.seen[0].messages[0].content;
  const texts = content.filter((block) => block.type === "text").map((block) => block.text);
  assert.equal(texts.length, 2, "两张图应各产出一段转写");

  // 保存后的引用按实际字节对应回原图；路径由宿主针对保存后的引用返回。
  const savedA = custom.saved.find((item) => item.bytes.equals(Buffer.from("image-bytes:sha256:aaa")));
  const savedB = custom.saved.find((item) => item.bytes.equals(Buffer.from("image-bytes:sha256:bbb")));
  assert.ok(savedA && savedB);
  const pathA = custom.hostPathOf(savedA.ref);
  const pathB = custom.hostPathOf(savedB.ref);
  assert.notEqual(pathA, pathB);

  assert.match(texts[0], /识别:sha256:aaa/);
  assert.match(texts[1], /识别:sha256:bbb/);
  assert.ok(texts[0].includes(`保存路径：${pathA}`), "第 1 张图必须带自己的完整绝对路径");
  assert.ok(texts[1].includes(`保存路径：${pathB}`), "第 2 张图必须带自己的完整绝对路径");
  assert.equal(texts[0].includes(pathB), false, "路径不能串到另一张图的转写里");
  assert.equal(texts[1].includes(pathA), false);
});

test("provider 层转写失败说明也带保存路径；宿主拿不出真实路径时不伪造", async () => {
  const custom = hostPathAttachments();
  const h = harness({
    customAttachments: custom,
    recognitionError: new Error("视觉路由 429"),
    imageHostPath: (ref) => custom.hostPathOf(ref),
  });
  const messages = [imageMessage([
    { type: "image", attachment: attachment("sha256:pbad", "坏图.png") },
  ])];

  await streamOnce(h.adapter, messages);

  const text = h.seen[0].messages[0].content.map((block) => block.text ?? "").join("\n");
  assert.match(text, /图片转写失败/);
  assert.match(text, /429/);
  const saved = custom.saved.find((item) => item.bytes.equals(Buffer.from("image-bytes:sha256:pbad")));
  assert.ok(saved, "失败发生在保存之后，保存引用应存在");
  assert.ok(text.includes(`保存路径：${custom.hostPathOf(saved.ref)}`), "失败说明同样要带真实保存路径");

  // 对照组：宿主没有 imageHostPath（旧后端）时省略路径行，不按文件名猜路径。
  const plain = harness({ recognitionError: new Error("视觉路由 429") });
  const plainMessages = [imageMessage([
    { type: "image", attachment: attachment("sha256:pbad2", "坏图2.png") },
  ])];
  await streamOnce(plain.adapter, plainMessages);
  const plainText = plain.seen[0].messages[0].content.map((block) => block.text ?? "").join("\n");
  assert.match(plainText, /图片转写失败/);
  assert.equal(plainText.includes("保存路径："), false);
});
