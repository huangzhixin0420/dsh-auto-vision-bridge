import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInspectImageTool, INSPECT_IMAGE_DESCRIPTION } from "../lib/inspect-image.js";
import { loadLocalImage, loadRemoteImage, setDnsLookup } from "../lib/image-source.js";
import { bridgeMessages } from "../lib/bridge.js";
import { VisionClient } from "../lib/vision-client.js";
import { fakeAttachments, fakeLlm, identityDefineTool, testConfig, transcriptionOf } from "./helpers.js";

const tempDir = fileURLToPath(new URL("./.tmp/", import.meta.url));
const imagePath = join(tempDir, "tiny.png");
const bytes = Buffer.from("fake-png-for-transport-test");

/**
 * HOME 沙箱：attachmentId 不在会话里时，插件会回落到全局附件库
 * （${homedir()}/.dsh/attachments/v1/objects）。不隔离就会读到本机真实附件，
 * 「会话里没有就该报未找到」那条断言就成了看运气。
 */
let homeSandbox;
let originalHome;

before(async () => {
  originalHome = process.env.HOME;
  homeSandbox = mkdtempSync(join(tmpdir(), "avb-inspect-image-home-"));
  process.env.HOME = homeSandbox;
  await mkdir(tempDir, { recursive: true });
  await writeFile(imagePath, bytes);
});

after(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (homeSandbox) rmSync(homeSandbox, { recursive: true, force: true });
  await rm(tempDir, { recursive: true, force: true });
});

/** 带 llm 通道与附件服务的测试上下文。 */
function harness(routes = { "c2a/vision": "视觉结果" }, options = {}) {
  const attachments = fakeAttachments({
    readImage(ref) {
      return { ref, data: bytes };
    },
  });
  const llm = fakeLlm(routes, options);
  const ctx = { attachments, llm, get(name) { return this[name]; } };
  const config = testConfig({ pool: [{ provider: "c2a", model: "vision", maxConcurrent: 2 }] });
  const client = new VisionClient(() => config, { ctx, llm });
  return { ctx, llm, client, config, attachments };
}

test("inspect_image 支持本地绝对路径与 cwd 相对路径，并返回视觉文本", async () => {
  const h = harness({ "c2a/vision": "视觉结果" });
  const tool = createInspectImageTool(identityDefineTool, {
    ctx: h.ctx,
    client: h.client,
    getConfig: () => h.config,
  });
  assert.equal(tool.name, "inspect_image");
  assert.equal(tool.parameters.path.required, undefined);
  assert.equal(tool.parameters.attachmentId.required, undefined);
  assert.match(INSPECT_IMAGE_DESCRIPTION, /attachmentId/);
  assert.match(INSPECT_IMAGE_DESCRIPTION, /screenshot/);
  // 描述必须明确指示模型：多图时一次调用传数组，而不是每张图调一次。
  assert.match(INSPECT_IMAGE_DESCRIPTION, /array/i);
  assert.match(INSPECT_IMAGE_DESCRIPTION, /one call/i);
  assert.match(INSPECT_IMAGE_DESCRIPTION, /concurrent/i);
  assert.doesNotMatch(INSPECT_IMAGE_DESCRIPTION, /user attachments are bridged automatically/i);
  const first = await tool.execute({ path: imagePath }, {});
  assert.deepEqual(first, [{ index: 0, source: "path", id: imagePath, ok: true, text: "视觉结果" }]);
  const second = await tool.execute({ path: "tiny.png", question: "只读文字" }, {
    agent: { session: { header: { cwd: tempDir } } },
  });
  assert.equal(second.length, 1);
  assert.equal(second[0].ok, true);
  assert.equal(second[0].text, "视觉结果");
  assert.equal(second[0].source, "path");
  assert.equal(h.llm.calls.length, 2);
  assert.equal(h.llm.calls[0].provider, "c2a");
  assert.equal(h.llm.calls[0].model, "vision");
});

test("图片先经附件服务落成持久引用，再交给 llm 通道", async () => {
  const h = harness();
  const tool = createInspectImageTool(identityDefineTool, {
    ctx: h.ctx,
    client: h.client,
    getConfig: () => h.config,
  });
  await tool.execute({ path: imagePath }, {});
  assert.equal(h.attachments.saved.length, 1);
  assert.ok(h.attachments.saved[0].ref.attachmentId);
  // 落盘的是图片字节本身。
  assert.ok(h.attachments.saved[0].bytes.byteLength > 0);
});

test("inspect_image 下载 http(s) URL，且不向图片主机泄露任何凭据", async () => {
  const fetched = [];
  const h = harness();
  const ctx = {
    attachments: h.attachments,
    llm: h.llm,
    get(name) { return this[name]; },
  };
  const tool = createInspectImageTool(identityDefineTool, {
    ctx,
    client: h.client,
    getConfig: () => h.config,
    fetchImpl: async (url, options = {}) => {
      fetched.push({ url: url.href, options });
      return new Response(bytes, { status: 200, headers: { "Content-Type": "image/png" } });
    },
  });
  // SSRF 校验会真查 DNS，单测不能依赖网络解析结果：注入一个公网地址。
  const restoreDns = setDnsLookup(async () => [{ address: "93.184.216.34", family: 4 }]);
  try {
    const result = await tool.execute({ path: "https://images.example/a.png" }, {});
    assert.equal(result.length, 1);
    assert.equal(result[0].ok, true);
    assert.equal(result[0].text, "视觉结果");
    assert.equal(result[0].id, "https://images.example/a.png");
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0].url, "https://images.example/a.png");
    assert.equal(fetched[0].options.headers, undefined);
    assert.equal(fetched[0].options.redirect, "manual", "重定向必须手动跟，默认跟跳会绕过内网校验");
    assert.equal(h.llm.calls.length, 1);
  } finally {
    restoreDns();
  }
});

test("自动桥接与 inspect_image 共用内容缓存，同图同提示不重复请求", async () => {
  const h = harness({ "c2a/vision": "共享" });
  const image = await loadLocalImage(imagePath, process.cwd(), h.config);
  const { admitImage } = await import("../lib/vision-client.js");
  const attachmentRef = await admitImage(h.ctx, image);
  assert.equal(await h.client.recognize({ ...image, attachmentRef }), "共享");
  const tool = createInspectImageTool(identityDefineTool, {
    ctx: h.ctx,
    client: h.client,
    getConfig: () => h.config,
  });
  const cached = await tool.execute({ path: imagePath }, {});
  assert.equal(cached[0].text, "共享");
  assert.equal(h.llm.calls.length, 1);
});

test("本地图片超过 maxImageBytes 时在视觉请求前失败", async () => {
  const h = harness();
  const config = testConfig({ maxImageBytes: 2, pool: [{ provider: "c2a", model: "vision" }] });
  const client = new VisionClient(() => config, { ctx: h.ctx, llm: h.llm });
  const tool = createInspectImageTool(identityDefineTool, {
    ctx: h.ctx,
    client,
    getConfig: () => config,
  });
  const result = await tool.execute({ path: imagePath }, {});
  assert.equal(result.length, 1);
  assert.equal(result[0].ok, false);
  assert.match(result[0].error, /图片过大/);
  assert.equal(h.llm.calls.length, 0);
});

/** 完整附件 ID（只认完整 ID 后，测试也不能再用短串）。 */
const REVIEW_ID = `sha256:${"a1".repeat(32)}`;
const OTHER_ID = `sha256:${"b2".repeat(32)}`;

function attachmentFixture() {
  const ref = {
    attachmentId: REVIEW_ID,
    mediaType: "image/png",
    bytes: bytes.byteLength,
    width: 1,
    height: 1,
    name: "review.png",
  };
  const session = {
    header: { cwd: tempDir },
    events: [{
      type: "user/message",
      data: { content: [{ type: "image", attachment: ref }] },
    }],
  };
  return { ref, session };
}

test("inspect_image 按 attachmentId 经宿主服务读原图，并与自动桥接复用视觉客户端缓存", async () => {
  const { ref, session } = attachmentFixture();
  const reads = [];
  const attachments = fakeAttachments({
    readImage(actualRef, signal) {
      reads.push({ actualRef, signal });
      return { ref: actualRef, data: bytes };
    },
  });
  const llm = fakeLlm({ "c2a/vision": "首次转写" });
  const ctx = { attachments, llm, get(name) { return this[name]; } };
  const config = testConfig({ pool: [{ provider: "c2a", model: "vision" }] });
  const client = new VisionClient(() => config, { ctx, llm });
  const getConfig = () => config;
  const imageBlock = { type: "image", attachment: ref };
  const bridged = await bridgeMessages([{ role: "user", content: [imageBlock] }], {
    ctx, client, getConfig,
  });
  assert.match(transcriptionOf(bridged.messages), /首次转写/);

  const tool = createInspectImageTool(identityDefineTool, { ctx, client, getConfig });
  const result = await tool.execute({ attachmentId: `  ${ref.attachmentId}  ` }, {
    agent: { session },
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].ok, true);
  assert.equal(result[0].text, "首次转写");
  assert.equal(result[0].source, "attachmentId");
  assert.equal(result[0].id, ref.attachmentId);
  assert.equal(llm.calls.length, 1);
  assert.equal(reads.length, 2);
  assert.strictEqual(reads[0].actualRef, ref);
  assert.strictEqual(reads[1].actualRef, ref);
});

test("inspect_image 的 path 与 attachmentId 同时提供或都缺失时，在读取和网络前报中文错误", async () => {
  let reads = 0;
  let fetches = 0;
  let recognitions = 0;
  const config = testConfig();
  const ctx = {
    attachments: { async readImage() { reads++; throw new Error("不应读取"); } },
  };
  const client = {
    async recognize() { recognitions++; return "不应识别"; },
  };
  const tool = createInspectImageTool(identityDefineTool, {
    ctx,
    client,
    getConfig: () => config,
    fetchImpl: async () => { fetches++; throw new Error("不应联网"); },
  });
  const { session } = attachmentFixture();
  for (const args of [
    {},
    { path: "  ", attachmentId: "" },
    { path: [], attachmentId: [] },
  ]) {
    await assert.rejects(
      tool.execute(args, { agent: { session } }),
      /至少要提供一个非空参数/,
    );
  }
  assert.equal(reads, 0);
  assert.equal(fetches, 0);
  assert.equal(recognitions, 0);
});

test("附件读取失败时该条目失败，其余继续，不伪造识别文本", async () => {
  const { session } = attachmentFixture();
  let recognitions = 0;
  const ctx = {
    attachments: { async readImage() { throw new Error("附件读取失败测试"); } },
  };
  const tool = createInspectImageTool(identityDefineTool, {
    ctx,
    client: { async recognize() { recognitions++; return "伪造文本"; } },
    getConfig: () => testConfig(),
  });
  const result = await tool.execute({ attachmentId: REVIEW_ID }, { agent: { session } });
  assert.equal(result.length, 1);
  assert.equal(result[0].ok, false);
  assert.match(result[0].error, /附件读取失败测试/);
  assert.equal(recognitions, 0);
});

test("attachmentId 未在当前会话用户图片中登记时拒绝读取", async () => {
  let reads = 0;
  const ctx = { attachments: { async readImage() { reads++; } } };
  const tool = createInspectImageTool(identityDefineTool, {
    ctx,
    client: { async recognize() { throw new Error("不应识别"); } },
    getConfig: () => testConfig(),
  });
  const result = await tool.execute(
    { attachmentId: OTHER_ID },
    { agent: { session: { events: [] } } },
  );
  assert.equal(result.length, 1);
  assert.equal(result[0].ok, false);
  assert.match(result[0].error, new RegExp(`当前会话未找到图片附件：${OTHER_ID}`));
  assert.equal(reads, 0);
});

// ---- 复数参数：早先用 oneOf 表达「字符串或数组」，实测传数组进来会被整体当成
// 一个字符串（报错里能看到 "[…]" 被当作文件名），所以拆成 path/paths 两组明确参数。

test("inspect_image 的 attachmentIds 一次识别多张，结果按输入顺序返回", async () => {
  const { ref, session } = attachmentFixture();
  const attachments = fakeAttachments({
    readImage(actualRef) { return { ref: actualRef, data: bytes }; },
  });
  const llm = fakeLlm({ "c2a/vision": "转写内容" });
  const ctx = { attachments, llm, get(name) { return this[name]; } };
  const config = testConfig({ pool: [{ provider: "c2a", model: "vision" }] });
  const client = new VisionClient(() => config, { ctx, llm });
  const tool = createInspectImageTool(identityDefineTool, { ctx, client, getConfig: () => config });

  const result = await tool.execute(
    { attachmentIds: [ref.attachmentId, ref.attachmentId] },
    { agent: { session } },
  );
  assert.equal(result.length, 2, "两条输入应产出两条结果");
  assert.deepEqual(result.map((item) => item.index), [0, 1]);
  assert.ok(result.every((item) => item.ok));
});

test("inspect_image 的单数与复数参数同时提供时按顺序合并", async () => {
  const { ref, session } = attachmentFixture();
  const attachments = fakeAttachments({
    readImage(actualRef) { return { ref: actualRef, data: bytes }; },
  });
  const llm = fakeLlm({ "c2a/vision": "转写内容" });
  const ctx = { attachments, llm, get(name) { return this[name]; } };
  const config = testConfig({ pool: [{ provider: "c2a", model: "vision" }] });
  const client = new VisionClient(() => config, { ctx, llm });
  const tool = createInspectImageTool(identityDefineTool, { ctx, client, getConfig: () => config });

  const result = await tool.execute(
    { attachmentId: ref.attachmentId, attachmentIds: [ref.attachmentId] },
    { agent: { session } },
  );
  assert.equal(result.length, 2);
  assert.deepEqual(result.map((item) => item.index), [0, 1]);
});

// ---- items：多图各带各的问题 ----
// 早先只有单个 question，多图只能问同一件事；而平行数组（paths[0] 配 questions[0]）
// 容易错位，所以把「图 + 问题」绑成对象。

test("inspect_image 的 items 让每张图带自己的问题，结果按输入顺序返回", async () => {
  const { ref, session } = attachmentFixture();
  const attachments = fakeAttachments({
    readImage(actualRef) { return { ref: actualRef, data: bytes }; },
  });
  const prompts = [];
  const llm = fakeLlm({
    "c2a/vision": (streamOptions) => {
      prompts.push(JSON.stringify(streamOptions.messages ?? streamOptions));
      return "回答";
    },
  });
  const ctx = { attachments, llm, get(name) { return this[name]; } };
  const config = testConfig({ pool: [{ provider: "c2a", model: "vision" }] });
  const client = new VisionClient(() => config, { ctx, llm });
  const tool = createInspectImageTool(identityDefineTool, { ctx, client, getConfig: () => config });

  const result = await tool.execute(
    {
      items: [
        { attachmentId: ref.attachmentId, question: "QUESTION_ALPHA" },
        { attachmentId: ref.attachmentId, question: "QUESTION_BETA" },
      ],
    },
    { agent: { session } },
  );
  assert.equal(result.length, 2, "两条 items 应产出两条结果");
  assert.deepEqual(result.map((item) => item.index), [0, 1]);
  assert.ok(result.every((item) => item.ok));
  const joined = prompts.join("\n");
  assert.match(joined, /QUESTION_ALPHA/, "第一条要用它自己的问题");
  assert.match(joined, /QUESTION_BETA/, "第二条要用它自己的问题");
});

test("inspect_image 的 items 里没写 question 时回落到顶层 question，无效条目被跳过", async () => {
  const { ref, session } = attachmentFixture();
  const attachments = fakeAttachments({
    readImage(actualRef) { return { ref: actualRef, data: bytes }; },
  });
  const prompts = [];
  const llm = fakeLlm({
    "c2a/vision": (streamOptions) => {
      prompts.push(JSON.stringify(streamOptions.messages ?? streamOptions));
      return "回答";
    },
  });
  const ctx = { attachments, llm, get(name) { return this[name]; } };
  const config = testConfig({ pool: [{ provider: "c2a", model: "vision" }] });
  const client = new VisionClient(() => config, { ctx, llm });
  const tool = createInspectImageTool(identityDefineTool, { ctx, client, getConfig: () => config });

  const result = await tool.execute(
    {
      question: "TOP_LEVEL_FALLBACK",
      items: [
        { attachmentId: ref.attachmentId },
        { question: "只有问题没有图" },
        { attachmentId: ref.attachmentId, question: "OWN_QUESTION" },
      ],
    },
    { agent: { session } },
  );
  assert.equal(result.length, 2, "缺图的条目应被跳过");
  assert.deepEqual(result.map((item) => item.index), [0, 1]);
  const joined = prompts.join("\n");
  assert.match(joined, /TOP_LEVEL_FALLBACK/, "没写 question 的那条回落到顶层");
  assert.match(joined, /OWN_QUESTION/, "写了自己的问题的那条用自己的");
});

// ---- 远程下载的安全边界：SSRF、流式大小上限、超时校验、错误脱敏 ----

/** 假的公网解析：单测不联网，也不受本机 DNS/hosts 影响。 */
const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

test("内网地址与「域名解析到内网」都在联网前被拒", async () => {
  const config = testConfig();
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return new Response(bytes, { status: 200, headers: { "Content-Type": "image/png" } });
  };
  // IP 字面量：各类内网/回环/链路本地/保留段，以及 IPv4 映射的 IPv6。
  for (const target of [
    "http://127.0.0.1/a.png",
    "http://10.1.2.3/a.png",
    "http://172.16.0.1/a.png",
    "http://192.168.1.1/a.png",
    "http://169.254.169.254/latest/meta-data/",
    "http://0.0.0.0/a.png",
    "http://[::1]/a.png",
    "http://[::ffff:127.0.0.1]/a.png",
  ]) {
    await assert.rejects(loadRemoteImage(target, config, undefined, fetchImpl), /拒绝访问内网地址/, target);
  }
  // 域名：DNS 解析到内网同样拒绝。多 A 记录里只要混一个内网就整条拒绝。
  await assert.rejects(
    loadRemoteImage("http://images.example/a.png", config, undefined, fetchImpl, async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.7", family: 4 },
    ]),
    /拒绝访问内网地址/,
  );
  // IPv6：唯一本地地址、链路本地地址、回环地址同样拒绝。
  for (const address of ["fc00::1", "fd12::34", "fe80::1", "::1"]) {
    await assert.rejects(
      loadRemoteImage("http://images.example/a.png", config, undefined, fetchImpl, async () => [{ address, family: 6 }]),
      /拒绝访问内网地址/,
      address,
    );
  }
  assert.equal(fetches, 0, "拒绝必须发生在联网前");
});

test("重定向每一跳都重新校验，跳到内网时不再联网", async () => {
  const targets = [];
  const fetchImpl = async (url) => {
    targets.push(url.href);
    return new Response(null, {
      status: 302,
      headers: { location: "http://169.254.169.254/latest/meta-data/iam/" },
    });
  };
  await assert.rejects(
    loadRemoteImage("https://pub.example/a.png", testConfig(), undefined, fetchImpl, publicDns),
    /拒绝访问内网地址/,
  );
  assert.deepEqual(targets, ["https://pub.example/a.png"], "只请求第一跳，落到内网的那跳不再联网");
});

test("重定向最多跟 3 跳，超过即失败", async () => {
  let hops = 0;
  const fetchImpl = async () => {
    hops += 1;
    return new Response(null, { status: 302, headers: { location: "/next.png" } });
  };
  await assert.rejects(
    loadRemoteImage("https://pub.example/a.png", testConfig(), undefined, fetchImpl, publicDns),
    /重定向次数过多（最多 3 跳）/,
  );
  assert.equal(hops, 4, "3 次跟跳之外的那次响应仍会读到，然后拒绝");
});

test("无 content-length 的超大响应在越界时中断下载", async () => {
  const config = testConfig({ maxImageBytes: 4096 });
  let pulled = 0;
  let canceled = false;
  const stream = new ReadableStream({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(2048));
    },
    cancel() { canceled = true; },
  });
  const fetchImpl = async () => new Response(stream, {
    status: 200,
    headers: { "Content-Type": "image/png" },
  });
  await assert.rejects(
    loadRemoteImage("https://pub.example/big.png", config, undefined, fetchImpl, publicDns),
    /超过大小上限/,
  );
  assert.equal(canceled, true, "越界后必须 cancel 掉响应流");
  // 这条流是无界的：真要继续读就永远读不完，块数停在个位数即证明越界就停了。
  assert.ok(pulled < 10, `越界后应立即停，实际拉了 ${pulled} 块`);
});

test("content-length 声明超限时前置拒绝，不读响应体", async () => {
  let reads = 0;
  let canceled = false;
  const stream = new ReadableStream({
    pull(controller) { reads += 1; controller.enqueue(new Uint8Array(2048)); },
    cancel() { canceled = true; },
  });
  const fetchImpl = async () => new Response(stream, {
    status: 200,
    headers: { "Content-Type": "image/png", "Content-Length": "999999" },
  });
  await assert.rejects(
    loadRemoteImage("https://pub.example/big.png", testConfig({ maxImageBytes: 4096 }), undefined, fetchImpl, publicDns),
    /超过大小上限/,
  );
  assert.equal(canceled, true, "声明超限时直接放弃响应体");
  // 构造 Response 时底层流会预填一块，之后不再增长；真去读会一直读下去（流无界）。
  assert.ok(reads <= 2, `声明已超限就不该再读响应体，实际拉了 ${reads} 块`);
});

test("timeoutMs 不是正数时直接报明确错误，不发起请求", async () => {
  let fetches = 0;
  const fetchImpl = async () => {
    fetches += 1;
    return new Response(bytes, { status: 200, headers: { "Content-Type": "image/png" } });
  };
  for (const timeoutMs of [0, -1, Number.NaN, "abc", undefined]) {
    await assert.rejects(
      loadRemoteImage("https://pub.example/a.png", testConfig({ timeoutMs }), undefined, fetchImpl, publicDns),
      /timeoutMs 必须是正数/,
      String(timeoutMs),
    );
  }
  assert.equal(fetches, 0);
});

test("远程错误消息只保留 origin + pathname，签名 query 不进会话", async () => {
  const signed = "https://pub.example/a/b.png?sig=SECRET_SIGNATURE&expires=1700000000";
  const config = testConfig({ maxImageBytes: 4096 });
  const cases = [
    ["HTTP 500", async () => new Response("boom", { status: 500 }), /图片下载返回 HTTP 500：https:\/\/pub\.example\/a\/b\.png$/],
    ["非图片响应", async () => new Response("hello", { status: 200, headers: { "Content-Type": "text/plain" } }), /远程响应不是图片：https:\/\/pub\.example\/a\/b\.png$/],
    ["声明超限", async () => new Response(null, { status: 200, headers: { "Content-Type": "image/png", "Content-Length": "999999" } }), /超过大小上限：https:\/\/pub\.example\/a\/b\.png/],
  ];
  for (const [name, fetchImpl, pattern] of cases) {
    await assert.rejects(async () => {
      try {
        await loadRemoteImage(signed, config, undefined, fetchImpl, publicDns);
      } catch (error) {
        assert.doesNotMatch(error.message, /SECRET_SIGNATURE/, `${name} 错误里不能带签名 query`);
        assert.doesNotMatch(error.message, /\?/, `${name} 错误里不能带 query`);
        throw error;
      }
    }, pattern, name);
  }
});

test("成功下载的消息身份同样不带 query", async () => {
  const image = await loadRemoteImage(
    "https://pub.example/a/b.png?sig=SECRET_SIGNATURE",
    testConfig(),
    undefined,
    async () => new Response(bytes, { status: 200, headers: { "Content-Type": "image/png" } }),
    publicDns,
  );
  assert.equal(image.identity, "https://pub.example/a/b.png");
  assert.deepEqual(image.data, bytes);
});

test("本地路径先解 symlink 再判定：指向目录/缺失都拒绝，指向文件正常读取", async () => {
  const dir = join(tempDir, "symlinks");
  await mkdir(dir, { recursive: true });
  const linkToDir = join(dir, "dir.png");
  await symlink(tempDir, linkToDir);
  await assert.rejects(loadLocalImage(linkToDir, dir, testConfig()), /图片路径不是文件/);
  const linkToFile = join(dir, "file.png");
  await symlink(imagePath, linkToFile);
  const image = await loadLocalImage(linkToFile, dir, testConfig());
  assert.equal(image.identity, linkToFile);
  assert.deepEqual(image.data, bytes);
  await assert.rejects(loadLocalImage(join(dir, "missing.png"), dir, testConfig()), /图片不存在/);
});

test("inspect_image 对内网 URL 的拒绝落进结果，不抛崩整次调用", async () => {
  const h = harness();
  let fetches = 0;
  const tool = createInspectImageTool(identityDefineTool, {
    ctx: h.ctx,
    client: h.client,
    getConfig: () => h.config,
    fetchImpl: async () => { fetches += 1; throw new Error("不应联网"); },
  });
  const result = await tool.execute({ path: "http://127.0.0.1/secret.png" }, {});
  assert.equal(result.length, 1);
  assert.equal(result[0].ok, false);
  assert.match(result[0].error, /拒绝访问内网地址/);
  assert.equal(fetches, 0);
});
