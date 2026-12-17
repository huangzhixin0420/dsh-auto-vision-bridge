// 转写作为「独立的一条 user/message 事件」注入，不再塞进原消息的 content。
//
// 为什么不能塞进 content（2026-11-10 实测定位的偶现泄漏）：
//   1. DSH 把一条 user/message 的所有 text block 拼成同一个用户气泡
//      （dsh-client-ui-chat/lib/client.js:6010 contentParts）。
//   2. 转写一旦进了 content，前端就会把它渲染出来；插件的浏览器端清理脚本
//      又删不掉它 —— DSH 0.2.2 起新增 dsh-message-quotes 与 markdown 行内渲染，
//      会把一段文本切成多个节点，START/END 标记落在不同节点时单节点替换失效。
//      实测（Chrome）：START/END 分属不同父元素时，清理模式为 none、0 节点清除、
//      转写正文完整泄漏；生产 44 个转写块里 1 例命中（2.3%），与「偶现」吻合。
//   3. 会话标题生成器也读同一份 content，于是标题被标记污染。
//
// 现在怎么做：
//   转写单独成一条 user/message 事件，source.kind 不是 "user"，于是宿主把它
//   投影成「上下文注入」而不是用户气泡（dsh-client-ui-chat/lib/client.js:11964：
//   source.kind !== "user" → contextMessage 分支 → 折叠的上下文卡片）。
//   模型侧照常读到它（session.deriveMessages() 走 surface fold，事件即输入），
//   前端用户气泡永远干净。
//
// 事件形态照抄 DSH 官方的 model-selection notice（dsh-agent/lib/index.js:208）：
//   source: { kind, form: "notice", summary }
// 其中 form:"notice" 要求 summary 是非空字符串，否则 notice 分支退化成 opaque。

import { randomUUID } from "node:crypto";
import { loadAttachment, savedImagePath, sessionEvents } from "./image-source.js";
import { SAVED_PATH_PREFIX, transcriptionBlock, failedTranscriptionBlock, TRANSCRIPTION_DISCLAIMER } from "./markers.js";
import { admitImage, safeErrorMessage } from "./vision-client.js";
import { currentRoute, markBridgedRoute, routeModality } from "./route.js";

/** 转写事件的 source.kind。宿主据此把它归类为上下文注入而非用户消息。 */
export const TRANSCRIPTION_SOURCE_KIND = "auto-vision-bridge";

export function hasImageBlock(messages) {
  return (messages ?? []).some((message) => Array.isArray(message?.content)
    && message.content.some((block) => block?.type === "image"));
}

/** 落盘时承载转写的消息字段名（v0.3.0 遗留，读时兼容）。 */
export const TRANSCRIPTION_FIELD = "transcription";

/** 标记「这条消息里的图片已经**全部**成功转写过」的自定义字段（值=条数）。 */
export const TRANSCRIBED_FIELD = "transcribed";

/**
 * 记「这张图已经成功转写过」的块级字段（值=图片 key 数组）。
 *
 * 为什么需要它：一条消息可能有多张图，其中几张成功、几张失败。失败的那几张
 * 必须留着重试（不能盖上「已转写」整条跳过），但成功的那几张绝不能每轮
 * 重新识别一遍（会把视觉配额烧光）。两者只能分开记：整条 transcribed 只在
 * 全部成功时写，块级的 transcribedImages 记已经拿到结果的那几张。
 *
 * 为什么不会死循环：只要一张图成功，它的 key 就进 transcribedImages，下一轮
 * 直接从待识别集合里剔掉；重试集合里只剩「上一轮失败」的图，它们是有限的
 * （消息里的图片张数固定），且成功一次就永久退出。真正会死循环的是旧写法
 * ——失败也算「已转写」→ 永久不重试；或者失败完全不记 → 成功图每轮重识别。
 */
export const TRANSCRIBED_IMAGES_FIELD = "transcribedImages";

/** 一张图在本条消息里的稳定 key：优先 attachmentId，没有就退回序号。 */
function imageKey(block, index) {
  const id = block?.attachment?.attachmentId;
  if (typeof id === "string" && id) return id;
  return `#${index}`;
}

/** 已经成功转写过的图片 key。 */
function transcribedImageKeys(message) {
  const raw = message?.[TRANSCRIBED_IMAGES_FIELD];
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((key) => typeof key === "string" && key));
}

/**
 * 一条消息是否已经被本插件**完整**转写过（没有任何待重试的图）。
 *
 * 判据：
 *   1. message.transcribed —— 本插件写下的标记（只在全部成功时写）；
 *   2. message.transcription —— v0.3.0 的旧形态（转写挂在字段里）；
 *   3. content 里存在带 START/END 标记的旧式转写块（v0.4.x 的旧形态）；
 *   4. 新形态：transcribedImages 覆盖了这条消息里的全部图片。
 *
 * 第 1/4 条避免历史修复每次扫描都重新识别同一张图 —— 旧实现没有标记时实测
 * 会打成无限循环（内存爆掉）。新写法里 transcribed 只在全成功时写，部分失败
 * 的消息靠第 4 条判断「还有哪些图没转写」，只重试没成功的那几张。
 */
function alreadyTranscribed(message) {
  if (!message || typeof message !== "object") return false;
  // transcribed 记的是转写条数（数字）；历史上也可能存成数组，两种都认。
  const mark = message.transcribed;
  if (typeof mark === "number" && mark > 0) return true;
  if (Array.isArray(mark) && mark.length > 0) return true;
  if (typeof message.transcription === "string" && message.transcription.length > 0) return true;
  const content = message.content;
  if (!Array.isArray(content)) return false;
  if (content.some((block) => block?.type === "text"
    && typeof block.text === "string"
    && block.text.includes("\u200b[auto-vision-bridge:start]"))) return true;
  const done = transcribedImageKeys(message);
  if (done.size === 0) return false;
  let images = 0;
  let covered = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index]?.type !== "image") continue;
    images += 1;
    if (done.has(imageKey(content[index], images - 1))) covered += 1;
  }
  return images > 0 && covered === images;
}

/**
 * 记一条识图历史。
 *
 * 历史是旁路：写失败只记日志，绝不让它把用户的识图带崩。
 */
async function recordHistory(history, record, logger) {
  if (!history) return;
  try {
    await history.record(record, logger);
  } catch (error) {
    logger?.warn?.(`[auto-vision-bridge] 识图历史记账失败：${error?.message ?? error}`);
  }
}

/**
 * 识别一条消息里的图片，把转写结果收集起来。
 *
 * 转写**不写进原消息的 content**：原消息保持原样（图片 + 用户自己的文字），
 * 转写另起一条 user/message 事件。模型侧照样读到（事件即输入），前端读到的
 * 是折叠的上下文卡片，用户气泡永远干净。
 *
 * 多图并发识别，单图失败转为该图的失败说明，不中断其他图片；有失败时只写块级
 * 标记（成功的那几张），整条「已转写」标记留空，下一轮会重试失败的那几张。
 *
 * @param {object[]} messages - 待处理消息。
 * @param {object} deps - 依赖。
 * @param {object} [deps.history] - 识图历史账本；给了就逐图记账。
 * @param {string} [deps.sessionId] - 所属会话 id（记账用）。
 * @returns {Promise<{messages: object[], changed: boolean, failures: number}>}
 *   `failures` 是本轮仍失败的图片数：调用方据此决定是否标记完成（历史修复用）。
 */
export async function bridgeMessages(messages, { ctx, client, getConfig, signal, history = null, sessionId = "" } = {}) {
  let changed = false;
  let failures = 0;
  const nextMessages = [];
  for (const message of messages ?? []) {
    const content = message?.content;
    const hasImage = Array.isArray(content)
      && content.some((block) => block?.type === "image");
    if (!hasImage || alreadyTranscribed(message)) {
      nextMessages.push(message);
      continue;
    }
    // 已经成功转写过的图直接跳过：上一轮部分失败时，这里只留下失败的那几张。
    const done = transcribedImageKeys(message);
    const pending = [];
    let imageIndex = 0;
    for (let index = 0; index < content.length; index += 1) {
      const block = content[index];
      if (block?.type !== "image") continue;
      const currentImage = imageIndex++;
      const key = imageKey(block, currentImage);
      if (done.has(key)) continue;
      pending.push({ block, currentImage, key });
    }
    if (pending.length === 0) {
      nextMessages.push(message);
      continue;
    }
    // 多张图片并发识别；模型池的并发上限负责真正限流。
    const results = await Promise.all(pending.map(async (item) => {
      const startedAt = Date.now();
      const attachment = item.block.attachment;
      const imageName = String(attachment?.name ?? "");
      // 图片保存后的真实绝对路径：只从宿主 attachments.imageHostPath(ref) 取。
      // 识别失败时它仍然有效（保存已经成功），随失败说明一起带进转写文本。
      let savedPath = "";
      try {
        const image = await loadAttachment(ctx, item.block.attachment, getConfig(), signal);
        // llm 通道只认持久引用，图片要先经附件服务落盘。
        const attachmentRef = await admitImage(ctx, image);
        savedPath = savedImagePath(ctx, attachmentRef);
        // 优先用带回报的接口（能拿到实际派发的模型与耗时）；旧客户端
        // 只有 recognize 时退回，记账里就没有模型信息。
        const report = typeof client.recognizeWithReport === "function"
          ? await client.recognizeWithReport({ ...image, attachmentRef }, undefined, signal)
          : { text: await client.recognize({ ...image, attachmentRef }, undefined, signal), provider: "", model: "", durationMs: Date.now() - startedAt, cached: false, attempt: 1 };
        await recordHistory(history, {
          provider: report.provider,
          model: report.model,
          ok: true,
          error: "",
          durationMs: report.durationMs,
          waitMs: Number.isFinite(report.waitMs) ? report.waitMs : 0,
          cached: report.cached,
          attachmentId: String(image.attachmentId ?? attachment?.attachmentId ?? ""),
          imageName,
          source: "bridge",
          sessionId,
          attempt: report.attempt,
        }, ctx?.logger);
        return { item, answer: report.text, savedPath };
      } catch (error) {
        const message = safeErrorMessage(error, getConfig());
        // 失败也记账「试过哪个模型」：VisionClient 会把最后一次派发的路由挂到
        // error.dshVisionRoute 上，没有就用空值（旧客户端或调用前的失败）。
        const route = (error && typeof error === "object" && error.dshVisionRoute) || {};
        await recordHistory(history, {
          provider: route.provider ?? "",
          model: route.model ?? "",
          ok: false,
          error: message,
          durationMs: Date.now() - startedAt,
          waitMs: 0,
          cached: false,
          attachmentId: String(attachment?.attachmentId ?? ""),
          imageName,
          source: "bridge",
          sessionId,
          attempt: route.attempt ?? 1,
        }, ctx?.logger);
        return { item, error, savedPath };
      }
    }));
    const blocks = [];
    const succeeded = new Set(done);
    let roundFailures = 0;
    for (const result of results) {
      const { item } = result;
      if (result.error) {
        roundFailures += 1;
        blocks.push(failedTranscriptionBlock(
          item.block.attachment,
          item.currentImage,
          safeErrorMessage(result.error, getConfig()),
          { savedPath: result.savedPath },
        ));
        continue;
      }
      succeeded.add(item.key);
      // 转写全文进上下文，不再截断、不再落盘：
      // 实测 44 个转写块中位 870 字符、平均 1303、最大 7173，token 成本可忽略；
      // 而截断会让模型只拿到头尾摘要、漏掉中段细节，白白再调一次 inspect_image。
      blocks.push(transcriptionBlock(item.block.attachment, item.currentImage, result.answer, { savedPath: result.savedPath }));
    }
    changed = true;
    failures += roundFailures;
    // 原消息原样保留（宿主给的消息本就是冻结的），但**加上标记**：
    // 转写现在是独立的一条消息，原消息的 content 里没有任何标记。
    //   - 全部成功 → 写整条 transcribed（已转写判定为真，修复不再重扫）；
    //   - 有失败   → 只写块级 transcribedImages（已转写判定为假，失败的那几张
    //     下一轮/下次修复会重试，成功的那几张靠块级 key 不再重复识别）。
    nextMessages.push(markTranscribed(message, { succeeded, failed: roundFailures }));
    nextMessages.push(...transcriptionMessages(blocks));
  }
  return { messages: changed ? nextMessages : messages, changed, failures };
}

/**
 * 给原消息盖上「已转写」标记。
 *
 * 宿主只校验消息的 id / role / source.kind / content 是数组，**允许额外字段**
 * （v0.3.0 的 transcription 字段就是这么用的，生产已验证）。这里是同一机制：
 * 块级 transcribedImages 永远写（记下已经拿到结果的图），整条 transcribed 只在
 * 这一轮没有任何失败时写。
 *
 * **总是造副本**：就地改会污染调用方传进来的对象 —— 历史修复写回失败时，
 * 原事件对象已经带上标记，下一轮扫描就会误判「已转写」而永远不再修复。
 */
function markTranscribed(message, { succeeded, failed }) {
  if (!message || typeof message !== "object") return message;
  const images = [...succeeded];
  const next = { ...message, [TRANSCRIBED_IMAGES_FIELD]: images };
  // 有失败就绝不写整条标记：它同时是「这条消息不用再扫」的判据，
  // 一旦写上，失败的图永远不会被重试（这正是修复前的 bug）。
  if (failed === 0) next[TRANSCRIBED_FIELD] = images.length;
  else delete next[TRANSCRIBED_FIELD];
  return next;
}

/**
 * 把转写块变成模型侧的消息。
 *
 * 每条转写块独立成一条 user/message，source 形如
 * `{ kind: "auto-vision-bridge", form: "notice", summary }`：
 *   - kind 不是 "user" → 前端渲染成折叠的上下文卡片，不是用户气泡；
 *   - form:"notice" 要求 summary 非空，折叠行才有一行摘要可读；
 *   - id 与 role 由 createUserMessage 生成（宿主要求消息有稳定 id）。
 */
function transcriptionMessages(blocks) {
  return blocks.map((block) => createTranscriptionMessage(block));
}

/** 造一条转写消息。 */
function createTranscriptionMessage(block) {
  const text = typeof block?.text === "string" ? block.text : "";
  // 消息形态照抄 DSH 官方的 model-selection notice（dsh-agent/lib/index.js:208）：
  //   source: { kind, form: "notice", summary }
  // 宿主只校验 source.kind 是非空字符串（dsh-session/lib/index.js:1205）、
  // role 是 "user"、content 是数组、消息有非空 id，其余字段自由。
  return {
    role: "user",
    id: randomUUID(),
    content: [{ type: "text", text }],
    source: {
      kind: TRANSCRIPTION_SOURCE_KIND,
      form: "notice",
      summary: noticeSummaryOf(text),
    },
  };
}

/**
 * 折叠行的一行摘要。
 *
 * 取转写的第一段有意义的话（去掉标记行与附件行）。
 * 空则退回固定文案 —— form:"notice" 的 summary 必须非空，否则退化成 opaque。
 * 长度按官方 notice 的同一上限截断（CONTEXT_SUMMARY_MAX_CHARS = 120，
 * 见 dsh-llm/lib/types/message.d.ts）。
 */
const NOTICE_SUMMARY_MAX_CHARS = 120;

export function noticeSummaryOf(text) {
  const lines = String(text ?? "")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line
      && !line.startsWith("\u200b[auto-vision-bridge:")
      && !line.startsWith("[附件：")
      // 保存路径是给模型定位原图用的元数据，不该顶掉摘要正文。
      && !line.startsWith(SAVED_PATH_PREFIX)
      // 声明行是固定文案，拿它当摘要等于没有摘要。
      && line !== TRANSCRIPTION_DISCLAIMER);
  const first = lines[0] ?? "";
  if (!first) return "图片已转写为文字";
  return first.length > NOTICE_SUMMARY_MAX_CHARS
    ? `${first.slice(0, NOTICE_SUMMARY_MAX_CHARS)}…`
    : first;
}

/**
 * 懒修复历史 user/message：把历史上未转写的图片消息补上转写。
 *
 * 只有「写回成功且没有图片失败」的事件才进入 repaired：写回抛错、或某张图转写
 * 失败，都保留待重试 —— 块级 transcribedImages 保证下次只重试失败的那几张，
 * 成功过的不会重复识别。这一步由 attachPreStepBridge 以 fire-and-forget 方式
 * 调用，不占本轮响应时间。
 */
export async function repairLoggedImages(ctx, session, deps, repaired = new Set()) {
  // Session 不暴露 events 属性，只有 eventsSnapshot 字段与 snapshotEvents()
  // 方法；早前误读 session.events 导致这里恒为空数组，replace 写回从未发生。
  //
  // **必须先复制一份再遍历**：下面的写回会 append 新事件，若宿主返回的是
  // 活数组，遍历会追着自己 append 的事件跑成无限循环（实测内存爆掉）。
  const events = [...sessionEvents(session)];
  const shadowed = new Set();
  for (const event of events) {
    if (event.surfaceOp?.op !== "replace") continue;
    for (const seq of event.sourceEventSeqs ?? []) shadowed.add(seq);
  }
  for (const event of events) {
    if (repaired.has(event.seq) || shadowed.has(event.seq)) continue;
    if (event.type !== "user/message" || !Array.isArray(event.data?.content)) {
      repaired.add(event.seq);
      continue;
    }
    // 已有转写就不再重复识别。
    if (alreadyTranscribed(event.data) || event.data.content.some((block) =>
      block?.type === "image" && alreadyTranscribed({ content: [block] }))) {
      repaired.add(event.seq);
      continue;
    }
    const hasUnbridged = event.data.content.some((block) => block?.type === "image");
    if (!hasUnbridged) {
      repaired.add(event.seq);
      continue;
    }
    try {
      const bridged = await bridgeMessages([event.data], {
        ...deps,
        ctx,
        signal: deps.signal,
      });
      if (!bridged.changed) {
        repaired.add(event.seq);
        continue;
      }
      // 写回：原消息用 replace 覆盖（同 seq，不新增气泡），转写另起一条 append 事件。
      await session.append("user/message", bridged.messages[0], {
        surfaceOp: { op: "replace", startSeq: event.seq, endSeq: event.seq },
        sourceEventSeqs: [event.seq],
      });
      for (const message of bridged.messages.slice(1)) {
        await session.append("user/message", message, { surfaceOp: "append" });
      }
      if (bridged.failures > 0) {
        // 有图没转写成功：写回带块级标记（成功的那几张下一轮不再重识别），
        // 但**不标记完成** —— 下一次修复只重试失败的那几张。
        ctx.logger?.warn?.(`[auto-vision-bridge] 历史事件 seq=${event.seq} 有 ${bridged.failures} 张图片转写失败，保留待重试`);
        continue;
      }
      repaired.add(event.seq);
      ctx.logger?.info?.(`[auto-vision-bridge] 已修复历史图片事件 seq=${event.seq}`);
    } catch (error) {
      ctx.logger?.warn?.(`[auto-vision-bridge] 历史事件 seq=${event.seq} 写回失败：${safeErrorMessage(error, deps.getConfig())}`);
    }
  }
  return repaired;
}

/**
 * 根级监听器服务所有 Agent，包括重启后恢复、不会再触发 created 的会话。
 *
 * @param {object} ctx - 插件上下文。
 * @param {object} deps - 依赖。
 * @param {object} deps.client - 视觉客户端。
 * @param {Function} deps.getConfig - 读配置。
 * @param {() => object|null} [deps.history] - 取识图历史账本（可能还没就绪）。
 * @param {(session: object) => string} [deps.sessionIdOf] - 取会话 id。
 */
export function attachPreStepBridge(ctx, { client, getConfig, history = null, sessionIdOf = (session) => String(session?.id ?? "") }) {
  const repairedBySession = new WeakMap();
  /**
   * 同一会话同一时间只跑一个后台修复。
   *
   * 不能「每会话只跑一次」：新消息要靠修复才能把「已转写」标记与转写事件写回
   * 会话存储（pre-step 返回的消息只是本轮发给模型，不落库）。所以每轮 pre-step
   * 都允许再启动一次扫描，但重扫由 repaired 集合跳过已完成事件，成本只剩一次
   * 快照遍历；真正耗时的那几张图仍然在后台跑。
   */
  const repairRunning = new WeakSet();
  /**
   * 后台修复的生命周期跟插件走，而不是跟某一步的 signal。
   *
   * pre-step 的 signal 是 agent loop 每个 turn 换一个的 AbortController
   * （dsh-agent-loop 的 phase.abort），这一轮结束就 abort —— 跟着它走等于
   * 修复刚启动就被取消。卸载插件时才中止，避免后台任务泄漏。
   */
  const repairAbort = new AbortController();
  if (typeof ctx?.effect === "function") {
    ctx.effect(
      () => () => repairAbort.abort(new Error("auto-vision-bridge: 插件已卸载")),
      "auto-vision-bridge: 后台历史修复生命周期",
    );
  }
  return ctx.on("agent/pre-step", async (payload, next) => {
    const decision = await next();
    if (!decision || decision.kind !== "enter") return decision;
    const agent = payload?.agent;
    if (!agent?.session) return decision;
    const projections = ctx.sessionProjections ?? ctx.get?.("sessionProjections");
    // payload.modelSelection 是本步捕获的权威路由；sessionProjections.stateOf 已被宿主
    // 标 deprecated（dsh-session-projection 内 stateOf 走兼容层），只在没有 payload 时回退。
    const route = currentRoute(agent, projections, payload.modelSelection);
    const llm = ctx.llm ?? ctx.get?.("llm");
    const modality = await routeModality(llm, route, payload.signal);
    // 原生视觉与无法确认的路由均不做历史修复或新消息改写。
    if (modality !== "text") return decision;
    // 这条路由由本插件接管转写：只有它需要补图片准入（见 route.js 的说明），
    // 其它路由的 read_image / ACP 闸门必须继续按真实能力判断。
    markBridgedRoute(route.provider, route.model);

    let repaired = repairedBySession.get(agent.session);
    if (!repaired) {
      repaired = new Set();
      repairedBySession.set(agent.session, repaired);
    }
    // 历史修复**不阻塞本轮**：单图最坏 600s，串行扫全部快照会把用户这一轮卡死。
    // 同一会话同一时间只有一个后台修复在跑（见 repairRunning）；真正的识图并发
    // 由 VisionClient 的池调度器统一限流（maxConcurrent + 每条目上限），
    // 失败的事件不标记完成（下次修复只重试失败的那几张，见 repairLoggedImages）。
    if (!repairRunning.has(agent.session) && !repairAbort.signal.aborted) {
      repairRunning.add(agent.session);
      void repairLoggedImages(ctx, agent.session, { client, getConfig, signal: repairAbort.signal }, repaired)
        .catch((error) => {
          if (repairAbort.signal.aborted) return;
          ctx.logger?.warn?.(`[auto-vision-bridge] 后台历史修复失败：${safeErrorMessage(error, getConfig())}`);
        })
        .then(() => { repairRunning.delete(agent.session); });
    }
    const bridged = await bridgeMessages(decision.messages, {
      ctx,
      client,
      getConfig,
      signal: payload.signal,
      history: typeof history === "function" ? history() : history,
      sessionId: sessionIdOf(agent.session),
    });
    if (!bridged.changed) return decision;
    return { ...decision, messages: bridged.messages };
  });
}
