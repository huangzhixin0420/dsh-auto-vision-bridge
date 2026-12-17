import { basename } from "node:path";
import { loadAttachmentById, loadToolImage } from "./image-source.js";
import { admitImage, safeErrorMessage } from "./vision-client.js";

/**
 * 一次调用最多接受的图片条目数。
 *
 * 上限的作用是兜住「把整个相册塞进一次调用」这类输入：条目越多，
 * 峰值内存与同时打开的远程连接就线性增长，而超出上限的部分本来也只能排队。
 * 超出时明确报错，不静默截断 —— 截断会返回似完整的结果，模型以为看到了全部图片。
 */
export const MAX_INSPECT_TASKS = 16;

/**
 * 取图与落附件（admitImage）阶段的并发上限。
 *
 * 这一段不经过 VisionClient 的池调度器：取图是磁盘/网络 IO，落附件是附件服务写入，
 * 全量并发时 100 张 10MB 图会同时占约 1GB 内存并开 100 条远程连接。
 * 模型调用仍由 VisionClient 统一限流（maxConcurrent + 每条目上限），这里不重复限。
 */
export const INSPECT_IMAGE_IO_CONCURRENCY = 4;

export const INSPECT_IMAGE_DESCRIPTION =
  "Read one or more images with the configured vision model. " +
  "Images the user sent are wrapped in an auto-vision-bridge block: a line `[附件：<name>，attachmentId=sha256:...]`, " +
  "then, when the host exposes it, a line `保存路径：<absolute path>` with the real host path where DSH saved the image, " +
  "then the transcription text. When that transcription is present you already have the image content. " +
  "Call this tool to re-read the original when the transcription is missing, unclear, or you must verify a detail — " +
  "pass the attachment id as attachmentId, or use path with that saved path (a screenshot, generated image, local " +
  "absolute/cwd-relative path, or http(s) URL also work). " +
  "An attachmentId MUST be the complete `sha256:` + 64 hex characters copied verbatim from the marker; shortened ids, " +
  "prefixes and reconstructed ids are rejected with the list of valid ids, so copy the full id and retry. " +
  "When you need several images, inspect them in ONE call instead of calling the tool once per image: use paths " +
  "(or attachmentIds) when they share the same question, or items when each image needs its own question. " +
  `At most ${MAX_INSPECT_TASKS} images per call (paths + attachmentIds + items combined); a larger batch is rejected ` +
  "with an explicit error, so split it into several calls. " +
  "Images are recognized concurrently and the result is an array whose entries correspond one-to-one with the inputs " +
  "in order, each carrying its own success or failure.";

/** 把 string | string[] 归一成非空字符串数组。 */
function toList(value) {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? [trimmed] : [];
  }
  if (!Array.isArray(value)) return [];
  const out = [];
  for (const item of value) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

/**
 * 用固定并发度跑一批任务，结果按输入顺序返回。
 *
 * 与 `Promise.all(items.map(...))` 的差别只在「同时在跑多少个」：这里最多 limit 个。
 * 结果数组按输入下标回填，调用方拿到的顺序与输入顺序一致。
 *
 * @param {unknown[]} items - 任务数组。
 * @param {number} limit - 并发上限（<1 时按 1 处理）。
 * @param {(item: unknown, index: number) => Promise<unknown>} worker - 单任务执行体，需自己处理异常。
 * @returns {Promise<unknown[]>} 与 items 等长、同序的结果数组。
 */
async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  const width = Math.max(1, Math.min(limit, items.length));
  // cursor 在 await 之前自增：JS 单线程，不会有两条 runner 抢到同一个下标。
  let cursor = 0;
  const runners = Array.from({ length: width }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/** defineTool 由入口按宿主真实 API 注入，便于在无宿主单元测试中验证完整契约。 */
/**
 * 记一条识图历史。
 *
 * 历史是旁路：写失败只记日志，绝不让它把工具调用带崩。
 */
async function recordHistory(history, record, logger) {
  if (!history) return;
  try {
    await history.record(record, logger);
  } catch (error) {
    logger?.warn?.(`[auto-vision-bridge] 识图历史记账失败：${error?.message ?? error}`);
  }
}

export function createInspectImageTool(defineTool, { ctx, client, getConfig, fetchImpl = fetch, history = null }) {
  // history 可能是函数（账本异步就绪时传活对象引用），每次调用时解析一次。
  const historyOf = () => (typeof history === "function" ? history() : history);
  return defineTool({
    name: "inspect_image",
    description: INSPECT_IMAGE_DESCRIPTION,
    parameters: {
      path: {
        type: "string",
        description: "One local absolute path, cwd-relative path, or http(s) image URL. For several images use paths instead.",
      },
      paths: {
        type: "array",
        items: { type: "string" },
        description: "Several images in one call (they are recognized concurrently; results come back in the same order). Use this instead of calling the tool once per image.",
      },
      attachmentId: {
        type: "string",
        description: "One DSH user attachment ID — the COMPLETE `sha256:` + 64 hex string copied verbatim from the attachment marker (never shortened). For several attachments use attachmentIds instead.",
      },
      attachmentIds: {
        type: "array",
        items: { type: "string" },
        description: "Several COMPLETE DSH user attachment IDs in one call (each `sha256:` + 64 hex, verbatim). Recognized concurrently, results in the same order.",
      },
      items: {
        type: "array",
        description: "Several images each with its OWN question, in one call. Use this instead of paths/attachmentIds when the questions differ per image. Entries are recognized concurrently and returned in the same order.",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            path: {
              type: "string",
              description: "Local absolute path, cwd-relative path, or http(s) image URL. Takes precedence over attachmentId when both are given.",
            },
            attachmentId: {
              type: "string",
              description: "DSH user attachment ID (for example sha256:...). Used when path is absent; an entry with neither is skipped.",
            },
            question: {
              type: "string",
              description: "Question for THIS image only; falls back to the top-level question when omitted.",
            },
          },
        },
      },
      question: {
        type: "string",
        description: "Optional question applied to images that do not carry their own (items entries override it per image).",
      },
    },
    output: {
      schema: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            index: { type: "number" },
            source: { type: "string" },
            id: { type: "string" },
            ok: { type: "boolean" },
            text: { type: "string" },
            error: { type: "string" },
          },
        },
      },
      render: (_args, value) => {
        const items = Array.isArray(value) ? value : [];
        return [{
          type: "text",
          text: items.map((item) => {
            const head = `[${item?.index ?? "?"}] ${item?.source ?? ""}:${item?.id ?? ""}`;
            if (!item?.ok) return `${head}\n识别失败：${item?.error ?? "未知错误"}`;
            return `${head}\n${item.text ?? ""}`;
          }).join("\n\n"),
        }];
      },
    },
    async execute(args, exec) {
      // 单数与复数参数并存：path/paths、attachmentId/attachmentIds 各自可单独使用。
      // 早先用 oneOf 表达「字符串或数组」，实测传数组进来会被整体当成一个字符串
      // 路径（报错里能看到 "[\"/a.png\",\"/b.png\"]" 被当作文件名），所以拆成两组明确参数。
      const paths = [...toList(args?.path), ...toList(args?.paths)];
      const attachmentIds = [...toList(args?.attachmentId), ...toList(args?.attachmentIds)];
      // items 是「图 + 它自己的问题」的成对输入：多图各问各的时用它，
      // 平行数组（paths[0] 配 questions[0]）容易错位，所以绑定成对象。
      const itemTasks = (Array.isArray(args?.items) ? args.items : [])
        .map((item) => {
          if (!item || typeof item !== "object") return null;
          const path = typeof item.path === "string" ? item.path.trim() : "";
          const id = typeof item.attachmentId === "string" ? item.attachmentId.trim() : "";
          const source = path ? "path" : id ? "attachmentId" : "";
          if (!source) return null;
          const own = typeof item.question === "string" && item.question.trim() ? item.question.trim() : undefined;
          return { source, value: source === "path" ? path : id, question: own };
        })
        .filter(Boolean);
      if (paths.length === 0 && attachmentIds.length === 0 && itemTasks.length === 0) {
        throw new Error("inspect_image 的 path/paths、attachmentId/attachmentIds 与 items 至少要提供一个非空参数");
      }

      // 三组输入合成一条任务队列，顺序即输出顺序。
      const tasks = [
        ...paths.map((value) => ({ source: "path", value })),
        ...attachmentIds.map((value) => ({ source: "attachmentId", value })),
        ...itemTasks,
      ];

      // 上限检查放在合成之后：items 里既没 path 也没 attachmentId 的条目已被过滤，
      // 这里数的就是真正要识别的图片数。超限直接报错而不是只处理前 N 张：
      // 静默截断会让模型以为看到了全部图片，后续结论全错。
      if (tasks.length > MAX_INSPECT_TASKS) {
        throw new Error(`一次最多识别 ${MAX_INSPECT_TASKS} 张图片，本次传入 ${tasks.length} 张；请拆成多次调用`);
      }

      const cwd = exec?.agent?.session?.header?.cwd ?? process.cwd();
      const question = typeof args?.question === "string" && args.question.trim() ? args.question : undefined;

      // 第一段：取图 + 落附件。这一段不经过模型池，必须自己限流，
      // 否则 100 张 10MB 图会同时占约 1GB 内存、并同时打开 100 条远程连接。
      const prepared = await mapWithConcurrency(tasks, INSPECT_IMAGE_IO_CONCURRENCY, async (task) => {
        const startedAt = Date.now();
        try {
          const image = task.source === "attachmentId"
            ? await loadAttachmentById(ctx, exec?.agent?.session, task.value, getConfig(), exec?.signal)
            : await loadToolImage(task.value, cwd, getConfig(), { signal: exec?.signal, fetchImpl });
          // llm 通道只认持久引用，图片要先经附件服务落盘。
          const attachmentRef = await admitImage(ctx, image);
          return { startedAt, image: { ...image, attachmentRef } };
        } catch (error) {
          // 失败留给第二段统一记账：先取图成功、后识别失败的路径与这里共用一套返回契约。
          return { startedAt, error };
        }
      });

      // 第二段：模型识别。并发不再本地限制，交给 VisionClient 的池调度器
      // （maxConcurrent + 每条目上限）统一排队，两处限流叠加只会白白降低吞吐。
      // Promise.all 保序：results[i] 永远对应 tasks[i]；单张失败只影响它自己。
      const results = await Promise.all(prepared.map(async (slot, index) => {
        const task = tasks[index];
        const base = { index, source: task.source, id: task.value };
        const { startedAt } = slot;
        const imageName = task.source === "path" ? basename(task.value) : "";
        try {
          if (slot.error) throw slot.error;
          const image = slot.image;
          // 优先用带回报的接口（能拿到实际派发的模型与耗时）；旧客户端
          // 只有 recognize 时退回，记账里就没有模型信息。
          // 任务自带的 question 优先，没带才用顶层那个。
          const taskQuestion = task.question ?? question;
          const report = typeof client.recognizeWithReport === "function"
            ? await client.recognizeWithReport(image, taskQuestion, exec?.signal)
            : { text: await client.recognize(image, taskQuestion, exec?.signal), provider: "", model: "", durationMs: Date.now() - startedAt, cached: false, attempt: 1 };
          await recordHistory(historyOf(), {
            provider: report.provider,
            model: report.model,
            ok: true,
            error: "",
            durationMs: report.durationMs,
            waitMs: Number.isFinite(report.waitMs) ? report.waitMs : 0,
            cached: report.cached,
            attachmentId: String(image.attachmentId ?? ""),
            imageName,
            source: "inspect",
            sessionId: String(exec?.agent?.session?.id ?? ""),
            attempt: report.attempt,
          }, ctx?.logger);
          // 工具结果直接给模型看，全文返回：不再截断、不再落盘。
          // 截断曾让模型只拿到头尾摘要、漏掉中段细节，白白再调一次 inspect_image。
          return {
            ...base,
            ok: true,
            text: String(report.text ?? ""),
          };
        } catch (error) {
          const message = safeErrorMessage(error, getConfig());
          // 失败也记账「试过哪个模型」，路由由 VisionClient 挂在 error 上。
          const route = (error && typeof error === "object" && error.dshVisionRoute) || {};
          await recordHistory(historyOf(), {
            provider: route.provider ?? "",
            model: route.model ?? "",
            ok: false,
            error: message,
            durationMs: Date.now() - startedAt,
            cached: false,
            attachmentId: String(base.id ?? ""),
            imageName,
            source: "inspect",
            sessionId: String(exec?.agent?.session?.id ?? ""),
            attempt: route.attempt ?? 1,
          }, ctx?.logger);
          return { ...base, ok: false, error: message };
        }
      }));

      return results;
    },
  });
}
