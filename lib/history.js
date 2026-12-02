// 识图历史账本：每张图一条记录，落盘在插件自己的目录（实现见 history-store.js）。
//
// 落盘方式与格式（原子写、fsync、版本兼容、坏记录隔离、临时文件清理）全部
// 收口在 history-store.js 的顶部注释里，这里只负责记录内容与保留期。
//
// 为什么每张图一条而不是每条消息一条：
//   用户要能看出「哪张图用了哪个模型」。多图并发时每张图的耗时、结果、
//   实际命中的模型都可能不同，聚合到消息级会丢掉这些信息。
//
// 记账是旁路：record() 只把写盘任务追加到串行链就立即返回，识图链路不等磁盘；
// 写失败只 warn，绝不抛给调用方。需要等落盘完成（测试、关闭时）用 flush()。
//
// 保留期：list() 按 cutoff 过滤过期记录（不依赖磁盘上是否已删），
// 写入时按「每 100 条或距上次清理超过 1 小时」增量 prune 一次，
// 启动时另有一次全量清理（runtime 负责）。
//
// 记录里存 sessionId 而不是标题：识图发生在 pre-step，此刻标题多半还没生成
// （标题是 DSH 事后用模型生成的），取数响应时再按 sessionId 解析最新标题，
// 标题因此总是最新的，也不会把标题复制进每条记录。

/** 默认保留天数。 */
export const DEFAULT_RETENTION_DAYS = 7;

/** 增量清理的写入计数阈值：每写这么多条触发一次清理。 */
const PRUNE_EVERY_WRITES = 100;

/** 增量清理的时间阈值：距上次清理超过这么久也触发一次。 */
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;

/** 一天对应的毫秒数。 */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 记录键：时间戳 + 随机后缀。
 *
 * 同一毫秒内可能有多条记录（多图并发），所以要加随机后缀避免撞键。
 * 键里带时间戳，天然按时间有序，便于清理时找区间。
 */
export function historyKey(time, suffix) {
  return `${time}-${suffix}`;
}

/** 生成一个短随机后缀。 */
function randomSuffix() {
  return Math.random().toString(36).slice(2, 8);
}

/**
 * 识图历史账本。
 *
 * 对外只暴露记录与查询；落盘细节（目录、键、原子写、清理）都在 history-store.js。
 */
export class VisionHistory {
  /**
   * @param {object} options - 选项。
   * @param {object} options.store - 存储实例（table 同款接口）。
   * @param {() => number} options.now - 取当前时间（便于测试注入）。
   * @param {() => number} options.random - 取随机后缀（便于测试注入）。
   * @param {() => number} [options.retention] - 读当前保留天数（增量清理用）。
   */
  constructor({ store, now = () => Date.now(), random = randomSuffix, retention = null } = {}) {
    this.store = store;
    this.now = now;
    this.random = random;
    this.retention = typeof retention === "function" ? retention : null;
    /** 写队列：落盘是异步的，串起来避免并发写乱序。 */
    this.pending = Promise.resolve();
    /** 上次清理时间：构造时视为刚清过，首写不会立刻再清一遍。 */
    this.lastPruneAt = this.now();
    /** 距上次清理的写入条数。 */
    this.writesSincePrune = 0;
  }

  /**
   * 记一条识图记录。
   *
   * fire-and-forget：任务追加到串行链就返回，不 await 磁盘。写失败只记日志，
   * 绝不把错误抛给识图链路 —— 历史记录是旁路，不能因为它失败而让用户的识图失败。
   *
   * @param {object} record - 记录内容。
   * @param {object} [logger] - 可选的 logger（写失败时 warn）。
   * @returns {void}
   */
  record(record, logger) {
    if (!this.store) return;
    const time = typeof record.time === "number" ? record.time : this.now();
    const key = historyKey(time, this.random());
    const value = {
      time,
      provider: String(record.provider ?? ""),
      model: String(record.model ?? ""),
      ok: record.ok === true,
      error: String(record.error ?? ""),
      durationMs: Number.isFinite(record.durationMs) ? record.durationMs : 0,
      /** 排队等待时间：池满时请求在 acquire 里等着，不属于模型耗时。 */
      waitMs: Number.isFinite(record.waitMs) ? record.waitMs : 0,
      cached: record.cached === true,
      attachmentId: String(record.attachmentId ?? ""),
      imageName: String(record.imageName ?? ""),
      source: String(record.source ?? "bridge"),
      sessionId: String(record.sessionId ?? ""),
      attempt: Number.isFinite(record.attempt) ? record.attempt : 1,
    };
    this.pending = this.pending.then(async () => {
      try {
        await this.store.put(key, value);
      } catch (error) {
        logger?.warn?.(`[auto-vision-bridge] 识图历史写入失败：${error?.message ?? error}`);
      }
    }).catch(() => {
      // 链尾兜底：任何意外异常都不允许污染后续写盘。
    });
    this.schedulePrune(logger);
  }

  /**
   * 等串行链上的写盘/清理全部完成。
   *
   * 正常路径不需要（record 是 fire-and-forget）；测试要断言落盘、插件关闭时
   * 想尽量把已排队的写盘落完，才需要它。
   *
   * @returns {Promise<void>}
   */
  async flush() {
    await this.pending.catch(() => {});
  }

  /**
   * 按阈值决定要不要做一次增量清理。
   *
   * 触发条件：写入条数到阈值，或距上次清理超过时间阈值。清理本身也挂在串行链上，
   * 失败只 warn —— 与写入一样，绝不冒泡给识图链路。
   *
   * @param {object} [logger] - 可选 logger。
   * @returns {void}
   */
  schedulePrune(logger) {
    this.writesSincePrune += 1;
    const now = this.now();
    const enoughWrites = this.writesSincePrune >= PRUNE_EVERY_WRITES;
    const enoughTime = now - this.lastPruneAt >= PRUNE_INTERVAL_MS;
    if (!enoughWrites && !enoughTime) return;
    this.writesSincePrune = 0;
    this.lastPruneAt = now;
    const days = this.retention?.() ?? 0;
    if (!(days > 0)) return;
    this.pending = this.pending.then(async () => {
      try {
        await this.prune(days);
      } catch (error) {
        logger?.warn?.(`[auto-vision-bridge] 识图历史增量清理失败：${error?.message ?? error}`);
      }
    }).catch(() => {});
  }

  /**
   * 读记录，按时间倒序（新的在前）。
   *
   * @param {number} [limit] - 最多返回多少条；非正数表示不截断。
   * @param {{cutoff?: number}} [options] - cutoff 为毫秒时间戳：只返回 time >= cutoff 的记录。
   *   保留期生效时由调用方传入，这样过期记录即使还躺在磁盘上也不会被展示。
   * @returns {Promise<object[]>} 记录数组。
   */
  async list(limit, options = {}) {
    if (!this.store) return [];
    const cutoff = Number.isFinite(options?.cutoff) && options.cutoff > 0 ? options.cutoff : 0;
    const rows = [];
    try {
      for (const [, value] of await this.store.entries()) {
        if (!value || typeof value !== "object") continue;
        // 过期记录直接过滤：不依赖启动清理是否跑过、是否被磁盘上的其他进程删干净。
        if (cutoff > 0 && !(typeof value.time === "number" && value.time >= cutoff)) continue;
        rows.push(value);
      }
    } catch (error) {
      return [];
    }
    rows.sort((left, right) => (right.time ?? 0) - (left.time ?? 0));
    return Number.isFinite(limit) && limit > 0 ? rows.slice(0, limit) : rows;
  }

  /**
   * 清理过期记录。
   *
   * @param {number} retentionDays - 保留天数；小于等于 0 表示不清理。
   * @returns {Promise<number>} 删掉的条数。
   */
  async prune(retentionDays) {
    if (!this.store || !(retentionDays > 0)) return 0;
    const cutoff = this.now() - retentionDays * DAY_MS;
    const expired = [];
    try {
      for (const [key, value] of await this.store.entries()) {
        if (!value || typeof value.time !== "number") continue;
        if (value.time < cutoff) expired.push(key);
      }
      if (expired.length === 0) {
        this.lastPruneAt = this.now();
        return 0;
      }
      const removed = await this.store.deleteMany(expired);
      this.lastPruneAt = this.now();
      return removed;
    } catch (error) {
      return 0;
    }
  }

  /**
   * 汇总统计。
   *
   * @param {object[]} records - 记录数组。
   * @returns {object} 汇总结果。
   */
  static summarize(records) {
    const rows = Array.isArray(records) ? records : [];
    let ok = 0;
    let cached = 0;
    let durationTotal = 0;
    let durationCount = 0;
    const byModel = new Map();
    for (const row of rows) {
      if (row.ok) ok += 1;
      if (row.cached) cached += 1;
      if (row.ok && !row.cached && Number.isFinite(row.durationMs)) {
        durationTotal += row.durationMs;
        durationCount += 1;
      }
      const key = `${row.provider ?? ""}/${row.model ?? ""}`;
      const bucket = byModel.get(key) ?? { provider: row.provider ?? "", model: row.model ?? "", total: 0, failed: 0 };
      bucket.total += 1;
      if (!row.ok) bucket.failed += 1;
      byModel.set(key, bucket);
    }
    return {
      total: rows.length,
      ok,
      failed: rows.length - ok,
      cached,
      successRate: rows.length === 0 ? 0 : ok / rows.length,
      cacheRate: rows.length === 0 ? 0 : cached / rows.length,
      avgDurationMs: durationCount === 0 ? 0 : Math.round(durationTotal / durationCount),
      models: [...byModel.values()].sort((left, right) => right.total - left.total),
    };
  }
}
