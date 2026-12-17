import { lookup as dnsLookup } from "node:dns/promises";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { isIP } from "node:net";
import { homedir } from "node:os";
import { extname, isAbsolute, join, resolve } from "node:path";

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".avif": "image/avif",
  ".svg": "image/svg+xml",
};

function asBuffer(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return Buffer.from(data);
}

function assertSize(bytes, config, identity) {
  const limit = Number(config.maxImageBytes);
  if (!Number.isFinite(limit) || limit <= 0) throw new Error("maxImageBytes 必须是正数");
  if (bytes.byteLength > limit) {
    throw new Error(`图片过大：${identity}（${bytes.byteLength} 字节，上限 ${limit} 字节）`);
  }
}

/** 扩展名不可信时，用常见文件头补充判断。 */
export function sniffMediaType(bytes) {
  const data = asBuffer(bytes);
  if (data.length >= 8 && data.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return "image/jpeg";
  if (data.length >= 6 && data.subarray(0, 6).toString("ascii") === "GIF89a") return "image/gif";
  if (data.length >= 6 && data.subarray(0, 6).toString("ascii") === "GIF87a") return "image/gif";
  if (data.length >= 12 && data.subarray(0, 4).toString("ascii") === "RIFF" && data.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  return undefined;
}

/**
 * 取图片保存后的真实宿主绝对路径。
 *
 * 唯一来源是宿主附件服务的 `imageHostPath(ref)`：图片经 `attachments.saveImages`
 * 落盘后，它返回该对象在宿主文件系统里的绝对路径（由存储实现自己解析
 * DSH_HOME 与布局）。插件绝不按 `~/.dsh/attachments/...` 之类的规则自行拼接，
 * 也不拿附件名凑一个「看起来像路径」的东西 —— 猜出来的路径一旦指向别处或
 * 不存在，模型拿着它去核对只会得到错误结论。
 *
 * 以下情况一律返回空串，由调用方省略路径行（不伪造）：
 *   - 附件服务不存在、没有 `imageHostPath` 方法（非宿主文件存储后端）；
 *   - 方法抛错（引用无效等）、返回值不是非空字符串、不是绝对路径；
 *   - 路径里含换行/控制字符（写进转写文本会伪造插件自己的协议行）。
 *
 * @param {object} ctx - 宿主上下文，提供 attachments 服务。
 * @param {object} ref - 已由 saveImages 保存/返回的附件引用。
 * @returns {string} 真实绝对路径；不可得时为空串。
 */
export function savedImagePath(ctx, ref) {
  if (!ref || typeof ref !== "object") return "";
  const attachments = ctx?.attachments ?? ctx?.get?.("attachments");
  if (!attachments || typeof attachments.imageHostPath !== "function") return "";
  let value;
  try {
    value = attachments.imageHostPath(ref);
  } catch {
    return "";
  }
  if (typeof value !== "string" || value.length === 0) return "";
  if (!isAbsolute(value)) return "";
  if (/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)) return "";
  return value;
}

/** 读取 DSH 原始附件，不导出副本，不改变附件引用。 */
export async function loadAttachment(ctx, attachment, config, signal) {
  if (!attachment) throw new Error("图片块缺少 attachment 引用");
  const attachments = ctx?.attachments ?? ctx?.get?.("attachments");
  if (!attachments || typeof attachments.readImage !== "function") {
    throw new Error("DSH attachments 服务不可用");
  }
  const stored = await attachments.readImage(attachment, signal);
  const data = asBuffer(stored.data);
  assertSize(data, config, attachment.name ?? attachment.attachmentId ?? "附件");
  return {
    data,
    mediaType: stored.ref?.mediaType ?? attachment.mediaType ?? sniffMediaType(data) ?? "image/png",
    attachmentId: attachment.attachmentId,
  };
}

/**
 * 在一组内容块里找出匹配附件 ID 的图片引用。
 */
function imageRefIn(content, attachmentId) {
  if (!Array.isArray(content)) return undefined;
  const wanted = attachmentHex(attachmentId);
  if (!wanted) return undefined;
  for (const block of content) {
    const ref = block?.type === "image" ? block.attachment : undefined;
    // 按 hex 归一化后比较：完整 ID 的大小写、`sha256:` 前缀、首尾空白都容忍，
    // 但仍然是全等匹配 —— 前缀永远不等于完整 ID。
    if (ref && attachmentHex(ref.attachmentId) === wanted) return ref;
  }
  return undefined;
}

/**
 * 取出附件 ID 的 hex 部分，用于比较。
 *
 * 模型抄 64 位 hex 时经常走样：只抄前 8 位、大小写不一致、漏掉 `sha256:` 前缀。
 * 这里统一去掉前缀、转小写、去空白，让上述走样都能对齐。
 *
 * @param {unknown} value - 附件 ID。
 * @returns {string} 小写 hex 串；没有内容时为空串。
 */
function attachmentHex(value) {
  const text = String(value ?? "").trim().toLowerCase();
  return text.startsWith("sha256:") ? text.slice("sha256:".length) : text;
}

/**
 * 收集会话里出现过的所有图片引用（原始 ref，保留 bytes 等字段）。
 *
 * 与 {@link findUserImageAttachment} 的差别：这里不按事件类型分别取字段，
 * 而是把所有可能承载图片的位置都扫一遍，返回去重后的原始引用数组。
 * 前缀匹配需要「会话里到底有哪些图」的全貌，用这个。
 *
 * @param {object} session - 会话。
 * @returns {object[]} 原始图片引用数组。
 */
export function collectImageRefs(session) {
  const events = sessionEvents(session);
  const found = new Map();
  const visit = (content) => {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      const ref = block?.type === "image" ? block.attachment : undefined;
      const id = ref?.attachmentId;
      if (!id) continue;
      const key = String(id);
      if (!found.has(key)) found.set(key, ref);
    }
  };
  for (const event of events) {
    const data = event?.data;
    if (!data || typeof data !== "object") continue;
    visit(data.content);
    visit(data.message?.content);
    visit(data.summary);
    visit(data.rawOutput);
    if (Array.isArray(data.inserted)) {
      for (const message of data.inserted) visit(message?.content);
    }
  }
  return [...found.values()];
}

/** 完整附件 ID 的 hex 长度：sha256 的 64 位十六进制。 */
export const FULL_HEX_LENGTH = 64;

/**
 * 判断模型给的 ID 是不是「完整」的附件 ID。
 *
 * 2026-11-07 起只接受完整 ID：不猜前缀。理由见 {@link truncatedIdMessage}。
 *
 * @param {unknown} value - 模型给的附件 ID。
 * @returns {boolean} 是否为完整 ID。
 */
export function isCompleteAttachmentId(value) {
  return new RegExp(`^[0-9a-f]{${FULL_HEX_LENGTH}}$`).test(attachmentHex(value));
}

/**
 * 模型抄短了附件 ID 时的纠正提示。
 *
 * 为什么不猜前缀（2026-11-07 决定）：模型把 64 位抄成前 8 位时，前缀补全看起来
 * 很友好，但它无法区分「抄的是这张图的正确前缀」和「抄错了、而这个错误前缀恰好
 * 唯一命中另一张图」—— 后者会静默返回无关图片的识别结果，模型和用户都发现不了。
 * 实测全局附件库里桶内最多 5 个对象，4 位前缀误中概率约 2%，不是可以忽略的量级。
 *
 * 所以改成硬失败：报错里把当前会话所有图片的完整 ID 原样列出，让模型照着重抄。
 * 抄错是可恢复的（重抄即可），找错图是不可恢复的（拿错内容）。
 *
 * @param {string} given - 模型给的 ID。
 * @param {object[]} available - 当前会话里的图片引用。
 * @returns {string} 可直接抛给模型的错误信息。
 */
export function truncatedIdMessage(given, available) {
  const hex = attachmentHex(given);
  const head = hex
    ? `附件 ID 不完整：你传的是 ${hex.length} 位（${given}），必须传完整的 sha256: + ${FULL_HEX_LENGTH} 位十六进制。`
    : `附件 ID 为空，必须传完整的 sha256: + ${FULL_HEX_LENGTH} 位十六进制。`;
  return head + availableHint(available) + " 请从附件标记里逐字复制完整 ID 后重试。";
}

/** 「当前会话有哪些图」的提示片段；没有图时说明这一点。 */
function availableHint(available) {
  if (!available.length) return "当前会话里没有任何图片附件。";
  return `当前会话可用的图片附件：${available
    .map((item) => `${item.name ?? "未命名"}（${item.attachmentId}）`)
    .join("；")}。`;
}

/**
 * 取出会话事件列表。
 *
 * 会话对象暴露的是 snapshotEvents() 方法（与宿主 dsh-api-session-controller
 * 读取附件的方式一致），不是 events 属性。读错取法会拿到空数组，表现为
 * 「附件永远找不到」。这里同时兼容两种形态，便于测试用普通对象构造会话。
 */
export function sessionEvents(session) {
  if (!session) return [];
  if (typeof session.snapshotEvents === "function") {
    try {
      return session.snapshotEvents() ?? [];
    } catch {
      return [];
    }
  }
  return Array.isArray(session.events) ? session.events : [];
}

/**
 * readImage 的真实契约要求会话日志中的完整 ImageAttachmentRef，不能只传 ID。
 *
 * 事件形态与宿主 dsh-api-session-controller 的 imageInEvent 保持一致：图片块
 * 不只出现在 user/message.data.content——system/developer/tool-result 用
 * data.message.content，inbox 拼接用 data.inserted[].content，压缩摘要用
 * data.summary / data.rawOutput，助手消息还可能来自流式 chunk。只认一种
 * 形态会在真实会话里直接找不到附件。
 */
export function findUserImageAttachment(session, attachmentId) {
  const events = sessionEvents(session);
  for (const event of events) {
    const data = event?.data;
    if (!data || typeof data !== "object") continue;
    let found;
    switch (event.type) {
      case "user/message":
      case "tool/ptc-dispatch":
        // user/message 的内容既可能在 data.content，也可能在 data.message.content。
        found = imageRefIn(data.content, attachmentId) ?? imageRefIn(data.message?.content, attachmentId);
        break;
      case "system/message":
      case "developer/message":
      case "tool/result":
      case "team/message/queued":
        found = imageRefIn(data.message?.content, attachmentId);
        break;
      case "agent/inbox/spliced":
        if (Array.isArray(data.inserted)) {
          for (const message of data.inserted) {
            if (!message || typeof message !== "object") continue;
            found = imageRefIn(message.content, attachmentId);
            if (found) break;
          }
        }
        break;
      case "compaction/summary":
        found = imageRefIn(data.summary, attachmentId) ?? imageRefIn(data.rawOutput, attachmentId);
        break;
      case "assistant/message":
        found = imageRefIn(data.message?.content, attachmentId);
        break;
      default:
        found = undefined;
    }
    if (found) return found;
  }
  return undefined;
}

/**
 * 列出会话里出现过的所有图片引用。
 *
 * 找不到附件时把可选项告诉模型，它能自己纠正 ID 重试，不必把错误原样丢回去。
 */
export function listSessionImages(session) {
  const events = sessionEvents(session);
  const found = new Map();
  const visit = (content) => {
    if (!Array.isArray(content)) return;
    for (const block of content) {
      const ref = block?.type === "image" ? block.attachment : undefined;
      const id = ref?.attachmentId;
      if (!id) continue;
      if (!found.has(String(id))) {
        found.set(String(id), { attachmentId: String(id), name: ref.name, mediaType: ref.mediaType });
      }
    }
  };
  for (const event of events) {
    const data = event?.data;
    if (!data || typeof data !== "object") continue;
    visit(data.content);
    visit(data.message?.content);
    visit(data.summary);
    visit(data.rawOutput);
    if (Array.isArray(data.inserted)) {
      for (const message of data.inserted) visit(message?.content);
    }
  }
  return [...found.values()];
}

/**
 * 解析出可读取事件的会话对象。
 *
 * 工具执行时拿到的是 agent.session；它若不含事件，则回退到宿主 sessions
 * 服务里挂载的同一会话记录（官方读附件走的就是这条路径）。
 */
function resolveSession(ctx, session) {
  if (session && sessionEvents(session).length > 0) return session;
  const id = session?.id ?? session?.header?.id;
  if (!id) return session;
  try {
    const sessions = ctx?.sessions ?? ctx?.get?.("sessions");
    const record = sessions?.get?.(id);
    if (record && sessionEvents(record).length > 0) return record;
  } catch {
    // 取不到就按原样继续，错误信息里会列出可用附件。
  }
  return session;
}

/**
 * 从 DSH 的全局附件对象库读图。
 *
 * 宿主把附件按 sha256 落在 `~/.dsh/attachments/v1/objects/<前 2 位>/<完整 hex>`，
 * 这个库跨会话、跨重启都在。只查会话的话，换个会话或重启之后就再也看不到旧图
 * （实测：会话 A 传的图，在会话 B 里连完整 ID 都查不到）。
 *
 * 只认图片（按文件头判定）、只接受十六进制 ID（防路径穿越），并沿用 maxImageBytes 上限。
 *
 * @returns {Promise<{data: Buffer, mediaType: string, attachmentId: string}|undefined>}
 *   读不到返回 undefined。只按完整 ID 精确命中，不做前缀猜测。
 */
async function readGlobalAttachment(attachmentId, config) {
  const hex = attachmentHex(attachmentId);
  // 只认完整 ID：前缀会让「抄错但唯一命中」静默拿到无关图片，见 truncatedIdMessage。
  if (!new RegExp(`^[0-9a-f]{${FULL_HEX_LENGTH}}$`).test(hex)) return undefined;
  const dir = join(homedir(), ".dsh", "attachments", "v1", "objects", hex.slice(0, 2));
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return undefined;
  }
  if (!names.includes(hex)) return undefined;
  let data;
  try {
    data = asBuffer(await readFile(join(dir, hex)));
  } catch {
    return undefined;
  }
  const mediaType = sniffMediaType(data);
  if (!mediaType) return undefined;
  assertSize(data, config, `附件 ${hex.slice(0, 8)}`);
  return { data, mediaType, attachmentId: `sha256:${hex}` };
}

/** 按 ID 找回当前会话引用，再通过宿主 attachments 服务读取并校验原图。 */
export async function loadAttachmentById(ctx, session, attachmentId, config, signal) {
  const resolved = resolveSession(ctx, session);
  const ref = findUserImageAttachment(resolved, attachmentId);
  // 抄短了就直接拒绝：前缀补全会静默拿错图，恢复成本远高于让模型重抄一次。
  if (!isCompleteAttachmentId(attachmentId)) {
    throw new Error(truncatedIdMessage(attachmentId, listSessionImages(resolved)));
  }
  if (!ref) {
    // 会话里没有：这张图可能是别的会话上传的，或重启前那个会话留下的。
    // 宿主的全局对象库还留着它，按完整 ID 回落到那里读。
    const global = await readGlobalAttachment(attachmentId, config);
    if (global) {
      ctx?.logger?.info?.(
        `[auto-vision-bridge] 附件不在当前会话，已从全局对象库补读：${attachmentId} → ${global.attachmentId}`,
      );
      return global;
    }
    // 完整 ID 也对不上：把会话里真实存在的图片列出来，模型据此自行纠正。
    throw new Error(
      `当前会话未找到图片附件：${attachmentId}。${availableHint(listSessionImages(resolved))}`,
    );
  }
  return loadAttachment(ctx, ref, config, signal);
}

// ---- 远程图片：先校验目标地址，再流式下载 ----
// 只校验协议挡不住 SSRF：`http://169.254.169.254/latest/meta-data/` 这种地址由主机
// 代跑，云元数据就会被读走。所以先解析出全部 IP 并按网段拒绝，再发起请求。

/** 手动跟跳的上限：正常图片最多一次 CDN 跳转，3 跳足够且留有余量。 */
const MAX_REMOTE_REDIRECTS = 3;

// DNS 解析默认走 dns.lookup；单测要注入假解析才能在不联网的前提下验证「域名解析到内网」。
let dnsResolver = dnsLookup;

/**
 * 替换 DNS 解析实现，返回还原函数。
 *
 * 只给测试用：真实运行永远走 dns.lookup，注入点不暴露成配置项。
 *
 * @param {Function} impl - `(hostname, options) => Promise<{address: string}[]>`。
 * @returns {Function} 还原函数。
 */
export function setDnsLookup(impl) {
  const previous = dnsResolver;
  dnsResolver = typeof impl === "function" ? impl : dnsLookup;
  return () => { dnsResolver = previous; };
}

/** 远程 URL 进错误消息前只保留 origin + pathname：签名 query 不该随会话与历史留存。 */
function safeRemoteLabel(url) {
  return `${url.origin}${url.pathname}`;
}

/**
 * IPv4 是否落在内网/回环/链路本地/保留段。
 *
 * 刻意不拦 100.64.0.0/10 与 198.18.0.0/15：本地代理的 fake-ip DNS 会把所有域名
 * 解析到 198.18/15（实测本机 images.example → 198.18.4.47），误判会让正常图片
 * 下载全线失败。两段都不承载真正的内网服务，放过它们的代价远小于误伤。
 */
function isPrivateIPv4(ip) {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = parts;
  if (a === 0) return true; // 0.0.0.0/8 本机任意地址
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 127) return true; // 127.0.0.0/8 回环
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 链路本地（云元数据就在这）
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // 224.0.0.0/4 组播 + 240.0.0.0/4 保留 + 广播
  return false;
}

/** 把 IPv6 文本展开成 8 组 16 位整数；解析失败返回 undefined。 */
function expandIPv6(input) {
  let text = String(input).toLowerCase();
  const tail4 = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (tail4) {
    const [a, b, c, d] = tail4.slice(1).map(Number);
    if ([a, b, c, d].some((n) => n > 255)) return undefined;
    text = `${text.slice(0, tail4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const groups = halves.length === 2
    ? [...head, ...Array(Math.max(0, 8 - head.length - tail.length)).fill("0"), ...tail]
    : head;
  if (groups.length !== 8) return undefined;
  const parsed = groups.map((group) => (/^[0-9a-f]{1,4}$/.test(group) ? parseInt(group, 16) : NaN));
  return parsed.some(Number.isNaN) ? undefined : parsed;
}

/** IPv6 是否落在回环/未指定/唯一本地/链路本地，或内嵌了私有 IPv4。 */
function isPrivateIPv6(ip) {
  const groups = expandIPv6(ip);
  if (!groups) return true; // 认不出的写法按不可信处理
  const dotted = (hi, lo) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  // ::/96 里的 IPv4：::ffff:a.b.c.d 是映射地址，::a.b.c.d 是已废弃的兼容地址，
  // 两者最终都打到那个 IPv4 上，按 IPv4 规则判。
  if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0) {
    if (groups[5] === 0xffff) return isPrivateIPv4(dotted(groups[6], groups[7]));
    if (groups[5] === 0) return isPrivateIPv4(dotted(groups[6], groups[7]));
  }
  // 64:ff9b::/96（NAT64）里嵌的也是 IPv4 目标，绕过去同样是 SSRF。
  if (groups[0] === 0x0064 && groups[1] === 0xff9b && groups.slice(2, 6).every((group) => group === 0)) {
    return isPrivateIPv4(dotted(groups[6], groups[7]));
  }
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 唯一本地
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 链路本地
  return false;
}

/** 一个 IP 字面量是否不可公网访问。 */
function isPrivateAddress(address) {
  const ip = String(address).replace(/^\[|\]$/g, "");
  const family = isIP(ip);
  if (family === 4) return isPrivateIPv4(ip);
  if (family === 6) return isPrivateIPv6(ip);
  return true; // 既不是 IPv4 也不是 IPv6：按不可信处理
}

/** 让不可取消的 await（DNS 解析）也能被 abort 打断，超时才不会只在 fetch 上生效。 */
function raceAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error("已取消"));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error("已取消"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (error) => { signal.removeEventListener("abort", onAbort); reject(error); },
    );
  });
}

/**
 * 校验目标主机解析出的全部地址都不是内网。
 *
 * 任一地址命中内网就整条拒绝：多 A 记录里混一个内网，跳过校验就等于 SSRF。
 */
async function assertPublicHost(url, lookupImpl, signal) {
  const hostname = String(url.hostname ?? "").replace(/^\[|\]$/g, "");
  if (!hostname) throw new Error("图片 URL 缺少主机名");
  // 主机名直接就是 IP 字面量时不查 DNS，省一次解析也免得本地 hosts 改写绕过。
  if (isIP(hostname)) {
    if (isPrivateAddress(hostname)) throw new Error(`拒绝访问内网地址：${hostname}`);
    return;
  }
  let addresses;
  try {
    addresses = await raceAbort(lookupImpl(hostname, { all: true }), signal);
  } catch (error) {
    if (error?.name === "AbortError" || signal?.aborted) throw error;
    throw new Error(`无法解析图片域名：${hostname}（${error?.code ?? error?.message ?? "DNS 查询失败"}）`);
  }
  const list = Array.isArray(addresses) ? addresses : [];
  const resolved = list
    .map((item) => (typeof item === "string" ? item : item?.address))
    .filter((address) => typeof address === "string" && address.length > 0);
  if (resolved.length === 0) throw new Error(`无法解析图片域名：${hostname}`);
  for (const address of resolved) {
    if (isPrivateAddress(address)) throw new Error(`拒绝访问内网地址：${hostname} 解析到 ${address}`);
  }
}

/** 逐块读响应体并累计字节；越界立刻中断。 */
async function readRemoteBody(response, limit, label, controller) {
  const body = response.body;
  if (!body || typeof body.getReader !== "function") {
    // 非标准 Response（如 204）没有流：退回整体校验，至少不放大既有行为。
    const data = Buffer.from(await response.arrayBuffer());
    assertSize(data, { maxImageBytes: limit }, label);
    return data;
  }
  const reader = body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const chunk = asBuffer(value);
      total += chunk.byteLength;
      if (total > limit) {
        // 越界就停：cancel 让流别再推数据，abort 断掉底层连接。
        // 先 arrayBuffer() 再校验的老写法会把整个文件收进内存，慢速大文件足以打爆进程。
        try { await reader.cancel(); } catch { /* 流可能已结束，取消失败无所谓 */ }
        controller.abort();
        throw new Error(`远程图片超过大小上限：${label}（已读取 ${total} 字节，上限 ${limit} 字节）`);
      }
      chunks.push(chunk);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* 已关闭的流释放会抛，忽略 */ }
  }
  const data = Buffer.concat(chunks, total);
  assertSize(data, { maxImageBytes: limit }, label);
  return data;
}

/** 本地绝对路径或 cwd 相对路径。 */
export async function loadLocalImage(target, cwd, config, signal) {
  const absolute = isAbsolute(target) ? target : resolve(cwd, target);
  // 先解 symlink 再判定：否则 link.png -> /etc/passwd 这类路径能绕开「是不是普通文件」，
  // 后续也会按链接名读到一个不是图片的东西。realpath 失败基本等于路径不存在。
  let real;
  try {
    real = await realpath(absolute);
  } catch {
    throw new Error(`图片不存在：${absolute}`);
  }
  let info;
  try {
    info = await stat(real);
  } catch {
    throw new Error(`图片不存在：${absolute}`);
  }
  if (!info.isFile()) throw new Error(`图片路径不是文件：${absolute}`);
  const limit = Number(config?.maxImageBytes);
  if (!Number.isFinite(limit) || limit <= 0) throw new Error("maxImageBytes 必须是正数");
  if (info.size > limit) {
    throw new Error(`图片过大：${absolute}（${info.size} 字节，上限 ${limit} 字节）`);
  }
  const data = await readFile(real, { signal });
  assertSize(data, config, absolute);
  const mediaType = MIME_BY_EXT[extname(absolute).toLowerCase()] ?? sniffMediaType(data);
  if (!mediaType) throw new Error(`无法识别图片格式：${absolute}`);
  return { data, mediaType, identity: absolute };
}

/**
 * 下载远程图片；不向图片主机转发视觉 API key。
 *
 * @param {string} target - http(s) 图片 URL。
 * @param {object} config - 配置（timeoutMs、maxImageBytes）。
 * @param {AbortSignal} [signal] - 取消信号。
 * @param {typeof fetch} [fetchImpl] - 测试注入的 fetch。
 * @param {Function} [lookupImpl] - 测试注入的 DNS 解析（默认 dns.lookup）。
 */
export async function loadRemoteImage(target, config, signal, fetchImpl = fetch, lookupImpl = dnsResolver) {
  const url = new URL(target);
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("inspect_image 仅支持 http(s) 图片 URL");
  // 非法 timeoutMs 不能静默变成「立即超时」：setTimeout(NaN) 等价 0ms，现场看像网络故障。
  const timeoutMs = Number(config?.timeoutMs);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error("图片下载 timeoutMs 必须是正数");
  const limit = Number(config?.maxImageBytes);
  if (!Number.isFinite(limit) || limit <= 0) throw new Error("maxImageBytes 必须是正数");
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onAbort = () => controller.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason);
    else signal.addEventListener("abort", onAbort, { once: true });
  }
  // 重定向后真正的目标可能变，错误消息要用最后落到的地址（且不带 query）。
  let current = url;
  try {
    controller.signal.throwIfAborted();
    let response;
    for (let hop = 0; ; hop += 1) {
      await assertPublicHost(current, lookupImpl, controller.signal);
      controller.signal.throwIfAborted();
      // 手动跟跳：fetch 默认最多跟 20 跳且不暴露落点，一次 302 就能绕过内网校验。
      response = await fetchImpl(current, { signal: controller.signal, redirect: "manual" });
      const location = response.status >= 300 && response.status < 400
        ? response.headers?.get?.("location")
        : null;
      if (!location) break;
      if (hop >= MAX_REMOTE_REDIRECTS) {
        throw new Error(`图片下载重定向次数过多（最多 ${MAX_REMOTE_REDIRECTS} 跳）：${safeRemoteLabel(current)}`);
      }
      let next;
      try {
        next = new URL(location, current);
      } catch {
        throw new Error(`图片下载重定向地址无效：${safeRemoteLabel(current)}`);
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        throw new Error("inspect_image 仅支持 http(s) 图片 URL");
      }
      // 丢掉这一跳的响应体，否则连接会挂着等 GC。
      try { await response.body?.cancel?.(); } catch { /* 响应体可能已结束 */ }
      current = next;
    }
    if (!response.ok) {
      try { await response.body?.cancel?.(); } catch { /* 同上 */ }
      throw new Error(`图片下载返回 HTTP ${response.status}：${safeRemoteLabel(current)}`);
    }
    const declared = Number(response.headers?.get?.("content-length"));
    if (Number.isFinite(declared) && declared > limit) {
      try { await response.body?.cancel?.(); } catch { /* 同上 */ }
      throw new Error(`远程图片超过大小上限：${safeRemoteLabel(current)}（声明 ${declared} 字节，上限 ${limit} 字节）`);
    }
    const data = await readRemoteBody(response, limit, safeRemoteLabel(current), controller);
    const mediaType = response.headers?.get?.("content-type")?.split(";", 1)[0].trim()
      || MIME_BY_EXT[extname(current.pathname).toLowerCase()]
      || sniffMediaType(data);
    if (!mediaType?.startsWith("image/")) throw new Error(`远程响应不是图片：${safeRemoteLabel(current)}`);
    return { data, mediaType, identity: safeRemoteLabel(current) };
  } catch (error) {
    if (timedOut) throw new Error(`图片下载超时（${timeoutMs}ms）：${safeRemoteLabel(current)}`);
    if (signal?.aborted) throw new Error("图片下载已取消");
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  }
}

export async function loadToolImage(target, cwd, config, { signal, fetchImpl = fetch, lookupImpl = dnsResolver } = {}) {
  const input = String(target ?? "").trim();
  if (!input) throw new Error("inspect_image 需要 path 参数");
  if (/^https?:\/\//i.test(input)) return loadRemoteImage(input, config, signal, fetchImpl, lookupImpl);
  return loadLocalImage(input, cwd, config, signal);
}
