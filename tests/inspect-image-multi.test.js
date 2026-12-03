import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createInspectImageTool, INSPECT_IMAGE_IO_CONCURRENCY, MAX_INSPECT_TASKS } from "../lib/inspect-image.js";
import { findUserImageAttachment, listSessionImages } from "../lib/image-source.js";
import { VisionClient } from "../lib/vision-client.js";
import { fakeAttachments, fakeLlm, identityDefineTool, testConfig } from "./helpers.js";

const tempDir = fileURLToPath(new URL("./.tmp-multi/", import.meta.url));
const bytes = Buffer.from("fake-png-for-multi-test");

/**
 * 每个文件内容必须不同：视觉客户端按图片内容做缓存，
 * 字节相同的三张图只会发一次请求，测不出并发。
 */
const FILES = ["a.png", "b.png", "c.png"];
/** 批量用例用的图集：一次传 5~16 张都从这里取。 */
const BATCH_FILES = Array.from({ length: 12 }, (_, index) => `p${String(index).padStart(2, "0")}.png`);
const fileBytes = new Map();
/**
 * 附件名 → 内容哈希前缀（`sha256:` + 12 位 hex）。
 *
 * 与 fakeAttachments.saveImages 生成附件 ID 的规则一致，用来反查「这次识别的是哪张图」。
 */
const idByFile = new Map();

// HOME 沙箱：attachmentId 不在会话里时插件会回落到全局附件库（${homedir()}/.dsh/attachments）。
// 不隔离就可能读到本机真实附件；隔离后测试既不读也不写真实 ~/.dsh。
let homeSandbox;
let originalHome;

/** 登记一张测试图：字节表 + 附件 ID 反查表。 */
function registerFile(name, data) {
  fileBytes.set(name, data);
  idByFile.set(name, `sha256:${data.toString("hex").slice(0, 12)}`);
}

before(async () => {
  homeSandbox = await mkdtemp(join(tmpdir(), "dsh-multi-home-"));
  originalHome = process.env.HOME;
  process.env.HOME = homeSandbox;
  await mkdir(tempDir, { recursive: true });
  for (const [index, name] of FILES.entries()) {
    // 首字节各不相同：附件 ID 取的是内容哈希的前若干字节，开头不同才能区分。
    const data = Buffer.concat([Buffer.from([0xa0 + index]), Buffer.from(`fake-png-multi-${index}`)]);
    registerFile(name, data);
    await writeFile(join(tempDir, name), data);
  }
  // 批量图集：首字节从 0xc0 起，与 a/b/c 不撞内容哈希。
  for (const [index, name] of BATCH_FILES.entries()) {
    const data = Buffer.concat([Buffer.from([0xc0 + index]), Buffer.from(`fake-png-batch-${index}`)]);
    registerFile(name, data);
    await writeFile(join(tempDir, name), data);
  }
});

after(async () => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  await rm(homeSandbox, { recursive: true, force: true });
  await rm(tempDir, { recursive: true, force: true });
});

/**
 * 取附件字节：先按 ref 的 name 查，再按附件 ID（内容哈希前缀）查。
 *
 * 早先这里恒返回 a.png 的字节 —— 所有附件 ID 都读到同一张图，既让
 * 「按 ID 识别到的是哪张」这类断言失效，也会让视觉客户端按内容误命中缓存。
 * 查不到直接报错，不静默拿别的图顶上。
 */
function bytesOf(ref) {
  const name = typeof ref?.name === "string" ? ref.name : "";
  const data = fileBytes.get(name) ?? idByFile.get(String(ref?.attachmentId ?? ""));
  if (!data) {
    throw new Error(`多图测试未登记该附件的字节：${String(ref?.attachmentId ?? name ?? "")}`);
  }
  return data;
}

/**
 * 组装一个工具实例。
 *
 * options.io 用来量「取图 + 落附件」这一段的并发峰值：
 * `{ readDelayMs, saveDelayMs, readInflight, readPeak, saveInflight, savePeak }`。
 */
function harness(routes = { "c2a/vision": "视觉结果" }, options = {}) {
  const io = options.io ?? null;
  const attachments = fakeAttachments({
    async readImage(ref) {
      if (io) {
        io.readInflight += 1;
        io.readPeak = Math.max(io.readPeak, io.readInflight);
      }
      try {
        if (io?.readDelayMs) await new Promise((done) => setTimeout(done, io.readDelayMs));
        return { ref, data: bytesOf(ref) };
      } finally {
        if (io) io.readInflight -= 1;
      }
    },
  });
  // 落附件（admitImage → saveImages）与取图同属 IO 段，两段都要量到峰值。
  const saveImages = attachments.saveImages.bind(attachments);
  attachments.saveImages = async (inputs) => {
    if (io) {
      io.saveInflight += 1;
      io.savePeak = Math.max(io.savePeak, io.saveInflight);
    }
    try {
      if (io?.saveDelayMs) await new Promise((done) => setTimeout(done, io.saveDelayMs));
      return await saveImages(inputs);
    } finally {
      if (io) io.saveInflight -= 1;
    }
  };
  const llm = fakeLlm(routes, options);
  const ctx = { attachments, llm, get(name) { return this[name]; } };
  const config = testConfig({ pool: [{ provider: "c2a", model: "vision", maxConcurrent: 4 }] });
  const client = new VisionClient(() => config, { ctx, llm });
  return { ctx, llm, client, config, attachments };
}

function toolOf(h) {
  return createInspectImageTool(identityDefineTool, {
    ctx: h.ctx,
    client: h.client,
    getConfig: () => h.config,
  });
}

test("多图输入返回数组，每项与输入一一对应且顺序保持", async () => {
  const h = harness();
  const result = await toolOf(h).execute({
    path: [join(tempDir, "a.png"), join(tempDir, "b.png"), join(tempDir, "c.png")],
  }, { agent: { session: { header: { cwd: tempDir } } } });

  assert.equal(Array.isArray(result), true);
  assert.equal(result.length, 3);
  assert.deepEqual(result.map((item) => item.index), [0, 1, 2]);
  assert.deepEqual(result.map((item) => item.ok), [true, true, true]);
  assert.equal(result[0].source, "path");
  assert.equal(result[0].id, join(tempDir, "a.png"));
  assert.equal(result[1].id, join(tempDir, "b.png"));
  assert.equal(result[2].id, join(tempDir, "c.png"));
  for (const item of result) assert.equal(item.text, "视觉结果");
});

test("多图并发识别，全部发出请求且真正并行", async () => {
  // 加上延迟，才能量到同时在途的请求数。
  const h = harness({ "c2a/vision": "视觉结果" }, { delayMs: 30 });
  await toolOf(h).execute({
    path: [join(tempDir, "a.png"), join(tempDir, "b.png"), join(tempDir, "c.png")],
  }, { agent: { session: { header: { cwd: tempDir } } } });
  assert.equal(h.llm.calls.length, 3);
  // 三张图同时在途，证明是并发而不是逐个等待。
  assert.equal(h.llm.peak, 3);
});

test("单张失败只影响它自己，其余照常返回", async () => {
  const h = harness();
  const result = await toolOf(h).execute({
    path: [
      join(tempDir, "a.png"),
      join(tempDir, "missing.png"),
      join(tempDir, "c.png"),
    ],
  }, { agent: { session: { header: { cwd: tempDir } } } });

  assert.equal(result.length, 3);
  assert.deepEqual(result.map((item) => item.ok), [true, false, true]);
  assert.match(result[1].error, /图片不存在/);
  assert.equal(result[0].text, "视觉结果");
  assert.equal(result[2].text, "视觉结果");
  // 失败的那张没发出识别请求。
  assert.equal(h.llm.calls.length, 2);
});

test("path 与 attachmentId 可同时提供，序号按 path 在前、attachmentId 在后", async () => {
  const h = harness();
  const ref = { attachmentId: "sha256:" + "b".repeat(64), mediaType: "image/png", bytes: bytes.byteLength, width: 1, height: 1, name: "a.png" };
  const session = {
    header: { cwd: tempDir },
    events: [{ type: "user/message", data: { content: [{ type: "image", attachment: ref }] } }],
  };
  const result = await toolOf(h).execute({
    path: [join(tempDir, "a.png"), join(tempDir, "b.png")],
    attachmentId: [ref.attachmentId],
  }, { agent: { session } });

  assert.equal(result.length, 3);
  assert.deepEqual(result.map((item) => item.source), ["path", "path", "attachmentId"]);
  assert.deepEqual(result.map((item) => item.index), [0, 1, 2]);
  assert.deepEqual(result.map((item) => item.ok), [true, true, true]);
  assert.equal(result[2].id, ref.attachmentId);
});

test("单值输入仍返回单元素数组，向后兼容调用方读第一项", async () => {
  const h = harness();
  const result = await toolOf(h).execute({ path: join(tempDir, "a.png") }, {
    agent: { session: { header: { cwd: tempDir } } },
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].ok, true);
  assert.equal(result[0].text, "视觉结果");
});

test("识别失败时该项标记失败，其余不受影响", async () => {
  // 多图并发，完成顺序不确定：按图片内容的哈希标识判断哪张失败，不依赖调用次序。
  // fakeAttachments 的 attachmentId 是图片内容哈希的前 12 字节 hex。
  // 第二张图的附件 ID 片段（内容哈希前 12 位 hex）。
  const failedMarker = "a166616b652d";
  const h = harness({
    "c2a/vision": (streamOptions) => {
      const marker = JSON.stringify(streamOptions?.messages ?? "");
      if (marker.includes(failedMarker)) throw new Error("识别炸了");
      return "视觉结果";
    },
  });
  const result = await toolOf(h).execute({
    path: [join(tempDir, "a.png"), join(tempDir, "b.png"), join(tempDir, "c.png")],
  }, { agent: { session: { header: { cwd: tempDir } } } });

  assert.equal(result.length, 3);
  const failed = result.filter((item) => !item.ok);
  assert.equal(failed.length, 1);
  assert.match(failed[0].error, /识别炸了/);
  assert.equal(result.filter((item) => item.ok).length, 2);
});

test("全部失败时仍返回数组，不整体抛错", async () => {
  const h = harness({
    "c2a/vision": () => { throw new Error("全都炸了"); },
  });
  const result = await toolOf(h).execute({
    path: [join(tempDir, "a.png"), join(tempDir, "b.png")],
  }, { agent: { session: { header: { cwd: tempDir } } } });
  assert.equal(result.length, 2);
  assert.deepEqual(result.map((item) => item.ok), [false, false]);
  for (const item of result) assert.match(item.error, /全都炸了/);
});

test("输出渲染成带序号的可读文本", async () => {
  const h = harness();
  const tool = toolOf(h);
  const rendered = tool.output.render(
    { path: "x" },
    [
      { index: 0, source: "path", id: "/a.png", ok: true, text: "第一张" },
      { index: 1, source: "path", id: "/b.png", ok: false, error: "读不出来" },
    ],
  );
  const text = rendered.map((part) => part.text).join("\n");
  assert.match(text, /\[0\] path:\/a\.png/);
  assert.match(text, /第一张/);
  assert.match(text, /\[1\] path:\/b\.png/);
  assert.match(text, /识别失败：读不出来/);
});

test("attachmentId 查找覆盖宿主的全部事件形态", async () => {
  // 与宿主 dsh-api-session-controller 的 imageInEvent 覆盖面保持一致：
  // 只认 user/message + data.content 会让真实会话直接找不到附件。
  const ID = "sha256:" + "a".repeat(64);
  const ref = { attachmentId: ID, mediaType: "image/png", bytes: 1, width: 1, height: 1 };
  const shapes = [
    ["user/message + data.content", { type: "user/message", data: { content: [{ type: "image", attachment: ref }] } }],
    ["user/message + data.message.content", { type: "user/message", data: { message: { content: [{ type: "image", attachment: ref }] } } }],
    ["tool/ptc-dispatch + data.content", { type: "tool/ptc-dispatch", data: { content: [{ type: "image", attachment: ref }] } }],
    ["system/message + data.message.content", { type: "system/message", data: { message: { content: [{ type: "image", attachment: ref }] } } }],
    ["developer/message + data.message.content", { type: "developer/message", data: { message: { content: [{ type: "image", attachment: ref }] } } }],
    ["tool/result + data.message.content", { type: "tool/result", data: { message: { content: [{ type: "image", attachment: ref }] } } }],
    ["team/message/queued + data.message.content", { type: "team/message/queued", data: { message: { content: [{ type: "image", attachment: ref }] } } }],
    ["agent/inbox/spliced + data.inserted", { type: "agent/inbox/spliced", data: { inserted: [{ content: [{ type: "image", attachment: ref }] }] } }],
    ["compaction/summary + data.summary", { type: "compaction/summary", data: { summary: [{ type: "image", attachment: ref }] } }],
    ["compaction/summary + data.rawOutput", { type: "compaction/summary", data: { rawOutput: [{ type: "image", attachment: ref }] } }],
    ["assistant/message + data.message.content", { type: "assistant/message", data: { message: { content: [{ type: "image", attachment: ref }] } } }],
  ];
  for (const [name, event] of shapes) {
    const found = findUserImageAttachment({ events: [event] }, ID);
    assert.ok(found, `应命中：${name}`);
    assert.equal(found.attachmentId, ID);
  }
});

test("会话用 snapshotEvents() 方法暴露事件时也能命中（真实宿主形态）", async () => {
  // 真实会话对象暴露的是 snapshotEvents()，不是 events 属性。
  // 之前只读 .events，拿到空数组，表现为「附件永远找不到」。
  const ID = "sha256:" + "c".repeat(64);
  const ref = { attachmentId: ID, name: "a.png", mediaType: "image/png" };
  const session = {
    snapshotEvents() {
      return [{ type: "user/message", data: { content: [{ type: "image", attachment: ref }] } }];
    },
  };
  const found = findUserImageAttachment(session, ID);
  assert.ok(found, "应通过 snapshotEvents() 命中");
  assert.equal(found.attachmentId, ID);
  assert.equal(found.name, "a.png");
});

test("会话同时有 events 与 snapshotEvents 时优先用 snapshotEvents", async () => {
  const ID = "sha256:" + "d".repeat(64);
  const ref = { attachmentId: ID, name: "b.png" };
  const session = {
    events: [{ type: "user/message", data: { content: [{ type: "text", text: "无关" }] } }],
    snapshotEvents() {
      return [{ type: "user/message", data: { content: [{ type: "image", attachment: ref }] } }];
    },
  };
  const found = findUserImageAttachment(session, ID);
  assert.ok(found, "应命中 snapshotEvents 里的图片");
  assert.equal(found.attachmentId, ID);
});

test("snapshotEvents 抛异常时不炸，退回空结果", async () => {
  const ID = "sha256:" + "e".repeat(64);
  const session = {
    snapshotEvents() { throw new Error("会话已关闭"); },
  };
  assert.equal(findUserImageAttachment(session, ID), undefined);
});

test("找不到附件时能列出会话里真实存在的图片，供模型自我纠正", async () => {
  const ID = "sha256:" + "f".repeat(64);
  const ref = { attachmentId: ID, name: "验证码.png", mediaType: "image/png" };
  const session = {
    snapshotEvents() {
      return [
        { type: "user/message", data: { content: [{ type: "image", attachment: ref }] } },
        { type: "user/message", data: { content: [{ type: "text", text: "hi" }] } },
      ];
    },
  };
  const imgs = listSessionImages(session);
  assert.equal(imgs.length, 1);
  assert.equal(imgs[0].attachmentId, ID);
  assert.equal(imgs[0].name, "验证码.png");
});

test("attachmentId 查找在事件里无图片时返回 undefined", async () => {
  const ID = "sha256:" + "b".repeat(64);
  const found = findUserImageAttachment({
    events: [
      { type: "user/message", data: { content: [{ type: "text", text: "hi" }] } },
      { type: "assistant/message", data: { message: { content: [{ type: "text", text: "yo" }] } } },
    ],
  }, ID);
  assert.equal(found, undefined);
});

test("工具侧：转写全文直返，不截断不落盘", async () => {
  const longText = "识别细节".repeat(300);
  const h = harness({ "c2a/vision": longText });
  const tool = createInspectImageTool(identityDefineTool, {
    ctx: h.ctx,
    client: h.client,
    getConfig: () => h.config,
  });
  const result = await tool.execute({ path: join(tempDir, "a.png") }, {
    agent: { session: { header: { cwd: tempDir } } },
  });
  assert.equal(result.length, 1);
  assert.equal(result[0].ok, true);
  // 2026-11-10 起不再截断、不再落盘：全文进结果，且没有 file 字段。
  assert.equal(result[0].text, longText, "工具结果应是全文");
  assert.equal(result[0].file, undefined, "不再有 file 字段");
});

test("工具侧：渲染文本不再提全文路径", async () => {
  const h = harness();
  const tool = createInspectImageTool(identityDefineTool, {
    ctx: h.ctx,
    client: h.client,
    getConfig: () => h.config,
  });
  const rendered = tool.output.render({ path: "x" }, [
    { index: 0, source: "path", id: "/a.png", ok: true, text: "全文" },
  ]);
  const text = rendered.map((part) => part.text).join("\n");
  assert.match(text, /全文/);
  assert.doesNotMatch(text, /全文已存文件/);
});

test("超过单次任务上限时明确报错，不会静默只处理前 N 张", async () => {
  const h = harness();
  // 17 张 = 上限 + 1；超限检查必须在取图之前，一张都不该动。
  const paths = Array.from({ length: MAX_INSPECT_TASKS + 1 }, (_, index) =>
    join(tempDir, BATCH_FILES[index % BATCH_FILES.length]));
  await assert.rejects(
    () => toolOf(h).execute({ paths }, { agent: { session: { header: { cwd: tempDir } } } }),
    (error) => {
      assert.match(
        error.message,
        new RegExp(`一次最多识别 ${MAX_INSPECT_TASKS} 张图片，本次传入 ${MAX_INSPECT_TASKS + 1} 张`),
      );
      return true;
    },
  );
  assert.equal(MAX_INSPECT_TASKS, 16, "单次上限取 16：够覆盖常见批量，又不至于把峰值内存顶到 GB 级");
  assert.equal(h.llm.calls.length, 0, "超限时不该发出任何识别请求");
  assert.equal(h.attachments.saved.length, 0, "超限时不该落任何附件");
});

test("取图与落附件并发不超过上限，模型调用仍交给客户端池", async () => {
  const io = { readDelayMs: 40, saveDelayMs: 15, readInflight: 0, readPeak: 0, saveInflight: 0, savePeak: 0 };
  const h = harness({ "c2a/vision": "视觉结果" }, { delayMs: 5, io });
  // 8 张图：超过 IO 池上限（4），能看出被限流而不是全量并发。
  const refs = BATCH_FILES.slice(0, 8).map((name, index) => ({
    attachmentId: `sha256:${String(index + 1).padStart(2, "0").repeat(32)}`,
    name,
    mediaType: "image/png",
  }));
  const session = {
    header: { cwd: tempDir },
    events: [{ type: "user/message", data: { content: refs.map((attachment) => ({ type: "image", attachment })) } }],
  };
  const result = await toolOf(h).execute(
    { attachmentIds: refs.map((ref) => ref.attachmentId) },
    { agent: { session } },
  );

  assert.equal(result.length, 8);
  assert.deepEqual(result.map((item) => item.ok), Array.from({ length: 8 }, () => true));
  // 断言写死 4：改实现（不清池）或改建议上限都必须同时改这里，测试才有牙齿。
  assert.equal(INSPECT_IMAGE_IO_CONCURRENCY, 4, "IO 并发上限取 4");
  // 前 4 个取图同时开始，第 5 个必须等前一个结束，所以峰值恰好等于上限。
  assert.equal(io.readPeak, 4, "取图并发峰值应被限到 4，而不是全量 8");
  assert.ok(io.savePeak <= 4, `落附件并发峰值不应超过上限，实测 ${io.savePeak}`);
  assert.ok(io.savePeak >= 1, "落附件必须真的发生过");
  // 模型调用由 VisionClient 池调度（maxConcurrent=4），没有被 IO 池重复限成 1。
  assert.ok(h.llm.peak > 1, `模型调用应保持并发，实测峰值 ${h.llm.peak}`);
});

test("5~16 张批量结果顺序与内容一一对应", async () => {
  const names = BATCH_FILES.slice(0, 12);
  // 按图片内容回不同的文本，才能验证「第 i 项对应第 i 张图」而不是只有顺序下标对。
  const h = harness({
    "c2a/vision": (streamOptions) => {
      const blob = JSON.stringify(streamOptions?.messages ?? "");
      for (const [name, id] of idByFile) {
        if (blob.includes(id)) return `来自 ${name}`;
      }
      return "未知图片";
    },
  });
  const result = await toolOf(h).execute(
    { paths: names.map((name) => join(tempDir, name)) },
    { agent: { session: { header: { cwd: tempDir } } } },
  );

  assert.equal(result.length, 12);
  assert.deepEqual(result.map((item) => item.index), names.map((_, index) => index));
  assert.deepEqual(result.map((item) => item.id), names.map((name) => join(tempDir, name)));
  assert.deepEqual(result.map((item) => item.source), names.map(() => "path"));
  assert.deepEqual(result.map((item) => item.ok), names.map(() => true));
  assert.deepEqual(result.map((item) => item.text), names.map((name) => `来自 ${name}`));
});
