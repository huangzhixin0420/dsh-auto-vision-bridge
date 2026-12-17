import { createHash } from "node:crypto";
import { BRIDGE_END, BRIDGE_START } from "../lib/markers.js";
export function testConfig(overrides = {}) {
  return {
    enabled: true,
    prompt: "默认识别提示",
    timeoutMs: 1000,
    maxImageBytes: 1024 * 1024,
    retries: 0,
    retryDelayMs: 0,
    maxConcurrent: 4,
    failureThreshold: 3,
    cooldownMs: 60000,
    pool: [],
    ...overrides,
  };
}

export function attachment(id = "sha256:abc", name = `${id.replace(/:/g, "-")}.png`) {
  return { attachmentId: id, name, mediaType: "image/png", bytes: 3 };
}

export function imageMessage(blocks, extra = {}) {
  return {
    role: "user",
    source: { kind: "user" },
    content: blocks,
    ...extra,
  };
}

/**
 * 取一条消息（或一组消息）里的转写文本。
 *
 * 2026-11-10 起转写不再并进原消息的 content，而是**独立成一条 user/message
 * 事件**（source.kind = "auto-vision-bridge"）。所以提取器要能从「一组消息」
 * 里找出转写消息并拼起来。
 *
 * 旧形态（v0.4.x 的 content 内标记块、v0.3.0 的 transcription 字段）也一并认，
 * 便于历史事件的用例继续跑。
 */
export function transcriptionOf(input) {
  if (typeof input === "string") return input;
  const messages = Array.isArray(input) ? input : [input];
  const parts = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const legacy = message.transcription;
    if (typeof legacy === "string" && legacy) {
      parts.push(legacy);
      continue;
    }
    const blocks = Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      const isLegacy = block.text.includes(BRIDGE_START) && block.text.includes(BRIDGE_END);
      const isTranscription = message.source?.kind === "auto-vision-bridge";
      if (isLegacy || isTranscription) parts.push(block.text);
    }
  }
  return parts.join("\n\n");
}

/**
 * 取消息里第 index 段转写（多图时每张图一段）。
 */
export function transcriptionPart(input, index = 0) {
  return transcriptionOf(input).split("\n\n")[index] ?? "";
}

export function jsonResponse(value, init = {}) {
  return new Response(JSON.stringify(value), {
    status: 200,
    headers: { "Content-Type": "application/json" },
    ...init,
  });
}

/** 旧的 OpenAI 兼容响应体，仅供仍按该协议断言的用例使用。 */
export function visionResponse(text) {
  return jsonResponse({ choices: [{ message: { content: text } }] });
}

export function imageOf(text, attachmentId = "") {
  return { data: Buffer.from(text), mediaType: "image/png", attachmentId };
}

export const identityDefineTool = (definition) => definition;

/** 可控的取数器：记录并发峰值，便于断言并发行为。 */
export function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

/**
 * 假的 attachments 服务：把图片字节落成持久引用。
 *
 * llm 通道只接受 `{ type: "image", attachment: <引用> }`，
 * 插件必须先把图片经 saveImages 换成引用，测试要能观察到这一步。
 */
export function fakeAttachments(options = {}) {
  const saved = [];
  return {
    saved,
    async readImage(ref) {
      if (options.readImage) return options.readImage(ref);
      return { data: Buffer.from("bytes"), mediaType: "image/png", ref: { mediaType: "image/png" } };
    },
    async saveImages(inputs) {
      const refs = [];
      for (const input of inputs) {
        const ref = {
          attachmentId: `sha256:${Buffer.from(input.data).toString("hex").slice(0, 12)}`,
          name: input.name,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
        };
        saved.push({ ref, bytes: input.data });
        refs.push(ref);
      }
      return refs;
    },
  };
}

/**
 * 带「图片保存后真实绝对路径」语义的假附件服务。
 *
 * saveImages 按完整 sha256 生成内容寻址引用（与真实宿主一样，不同图片的引用不同），
 * imageHostPath(ref) 再按引用给出一个非常规的宿主绝对路径 —— 用来验证插件只是
 * 原样使用宿主返回值，没有按 ~/.dsh 的固定目录或附件名自行推导。
 */
export function hostPathAttachments({ failSave = false } = {}) {
  const saved = [];
  const hostPathCalls = [];
  const hostPathOf = (ref) => {
    const hex = String(ref.attachmentId).replace(/^sha256:/, "");
    return `/var/tmp/avb-host/objects/${hex.slice(0, 2)}/${hex}`;
  };
  return {
    saved,
    hostPathCalls,
    hostPathOf,
    async readImage(ref) {
      return { ref, data: Buffer.from(`image-bytes:${ref.attachmentId}`), mediaType: "image/png" };
    },
    async saveImages(inputs) {
      if (failSave) throw new Error("附件存储写入失败：磁盘已满");
      const refs = inputs.map((input) => {
        const hex = createHash("sha256").update(input.data).digest("hex");
        const ref = {
          attachmentId: `sha256:${hex}`,
          name: input.name,
          mediaType: input.mediaType,
          bytes: input.data.byteLength,
        };
        saved.push({ ref, bytes: input.data });
        return ref;
      });
      return refs;
    },
    imageHostPath(ref) {
      hostPathCalls.push(ref);
      return hostPathOf(ref);
    },
  };
}

/**
 * 假的 llm 服务：按 provider+model 派发可编程的回复。
 *
 * routes 形如 `{ "c2a/vision": "识别文本" }`；未命中的路由抛错，
 * 便于断言「换条目重试」。
 */
export function fakeLlm(routes = {}, options = {}) {
  const calls = [];
  let inflight = 0;
  let peak = 0;
  return {
    calls,
    get peak() { return peak; },
    async prepareCall(config, signal) {
      const key = `${config.provider}/${config.model}`;
      calls.push({ provider: config.provider, model: config.model });
      const answer = routes[key];
      if (answer === undefined) {
        throw new Error(`未配置的路由：${key}`);
      }
      return {
        config,
        async *stream(streamOptions) {
          inflight += 1;
          peak = Math.max(peak, inflight);
          try {
            // 注意：延迟来自构造参数，不是 stream 的入参。
            if (options.delayMs) await new Promise((r) => setTimeout(r, options.delayMs));
            const text = typeof answer === "function" ? await answer(streamOptions) : answer;
            yield { text };
          } finally {
            inflight -= 1;
          }
        },
      };
    },
  };
}
