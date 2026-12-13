/**
 * 识图模型池：把多个「DSH 模型目录里的视觉模型」组成池，按并发占用均衡派发。
 *
 * 池条目结构（与设置页数组字段一一对应）：
 *   { provider, model, maxConcurrent, priority }
 *
 * - provider/model 直接取自 DSH 的实时模型目录（0.2.2 是 ctx.remote.session.modelCatalog，
 *   0.3.0 挪到 ctx.remote.models.catalog，客户端在 resolveModelCatalog 里两代兼容）。
 *   插件不经手 baseURL 与凭据：识别请求走 DSH 自己的 llm 通道。
 * - 缺 provider 或 model 的条目不参与派发。
 * - maxConcurrent 缺省为 1；小于 1 按 1 处理，避免池被配置成不可用。
 * - priority 缺省为 1，数字越小越优先；只认 >= 1 的有限整数，
 *   其余（0、负数、小数、数字字符串、NaN、Infinity）一律回落为 1。
 * - 派发先按 priority 分层：优先用高优先级层的条目，该层满载才降级到下一层；
 *   同层内按轮转挑选未满的条目。全部层满载时排队等待，空出位置后先来先服务唤醒。
 * - 在途计数按条目键（provider+model）统计，不按配置数组下标：
 *   用户在运行期增删或重排池条目时，下标会指到别的模型上，
 *   按下标统计会同时造成超额派发与饥饿。
 */

const DEFAULT_MAX_CONCURRENT = 1;
/** 默认优先级：所有条目同级，等价于纯轮转。 */
const DEFAULT_PRIORITY = 1;
/**
 * 排队等待的兜底上限：配置里的 timeoutMs 更小时用配置值。
 *
 * 没有上限时，池被清空或配置改坏会让请求永远挂在队列里，
 * 调用方既等不到条目也拿不到失败原因。上限与单次请求超时同一量级，
 * 排队不该比请求本身更有耐心。
 */
const MAX_QUEUE_WAIT_MS = 60000;

function positiveInteger(value, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return fallback;
  return Math.floor(number);
}

/**
 * 优先级比 maxConcurrent 更严格：只认 >= 1 的有限整数，不做宽容转换
 * （floor 会把 2.7 变成 2，Number 会把 "2" 变成 2）。半合法值一旦参与
 * 分层，派发顺序会随层的划分悄悄漂移，比回落到默认层更难排查。
 */
function priorityInteger(value, fallback) {
  if (!Number.isInteger(value) || value < 1) return fallback;
  return value;
}

/** 条目名只用于界面展示与日志，派发不依赖唯一性。 */
export function poolEntryName(entry, index) {
  const model = typeof entry?.model === "string" ? entry.model.trim() : "";
  if (model) return model;
  const provider = typeof entry?.provider === "string" ? entry.provider.trim() : "";
  if (provider) return provider;
  return `视觉模型 ${index + 1}`;
}

/**
 * 条目路由键：同一 provider 下的同一模型视为同一条目。
 *
 * 两个字段之间必须有分隔符：早先直接拼接，provider "c2a" + model "vision"
 * 与 provider "c2av" + model "ision" 会拼成同一个键。撞键后两台不同模型
 * 共用一份在途计数与熔断状态，一边失败另一边跟着被摘掉。
 * 用 NUL 是因为 provider/model 里不可能出现它，天然不会二次撞键。
 */
export function poolEntryKey(entry) {
  const provider = typeof entry?.provider === "string" ? entry.provider.trim() : "";
  const model = typeof entry?.model === "string" ? entry.model.trim() : "";
  return `${provider}\u0000${model}`;
}

/**
 * 从配置里解析出可派发的池。
 * 缺 provider 或 model 的条目被剔除；重复的 provider+model 只留第一个。
 *
 * index 保留配置数组下标，只用于展示命名；调度器对外的条目身份是
 * poolEntryKey（见 PoolScheduler），两者不要混用。
 */
export function resolvePool(config) {
  const raw = Array.isArray(config?.pool) ? config.pool : [];
  const entries = [];
  const seen = new Set();
  raw.forEach((entry, index) => {
    if (!entry || typeof entry !== "object") return;
    const provider = typeof entry.provider === "string" ? entry.provider.trim() : "";
    const model = typeof entry.model === "string" ? entry.model.trim() : "";
    if (!provider || !model) return;
    const key = poolEntryKey(entry);
    if (seen.has(key)) return;
    seen.add(key);
    entries.push({
      index,
      key,
      name: poolEntryName(entry, index),
      provider,
      model,
      maxConcurrent: positiveInteger(entry.maxConcurrent, DEFAULT_MAX_CONCURRENT),
      priority: priorityInteger(entry.priority, DEFAULT_PRIORITY),
    });
  });
  return entries;
}

/** 池不可用时的报错文案：区分「没配池」和「配了但条目不完整」。 */
export function poolEmptyMessage(config) {
  const raw = Array.isArray(config?.pool) ? config.pool : [];
  if (raw.length === 0) return "识图模型池为空：请在设置里至少选择一个视觉模型。";
  return "识图模型池没有可用条目：每个条目都需要选定提供方与模型。";
}

/**
 * 池调度器：维护每个条目的在途数量，派发时挑未满的条目；
 * 全部满载时排队等待，空出位置后按先来先服务唤醒。
 *
 * getLimit 返回全局并发上限（多图并发的总闸门）。
 */
export class PoolScheduler {
  /**
   * @param {() => Array} getPool - 取当前池配置。
   * @param {() => number} [getLimit] - 全局并发上限。
   * @param {object} [breaker] - 熔断器，提供 isTripped(key) 判断条目是否该跳过。
   * @param {() => object} [getConfig] - 取当前配置；缺省时复用熔断器手里的同一份读取器。
   */
  constructor(getPool, getLimit = null, breaker = null, getConfig = null) {
    this.getPool = getPool;
    this.getLimit = getLimit;
    this.breaker = breaker;
    // 排队超时要跟着配置的 timeoutMs 走。生产路径上视觉客户端只给调度器三个参数，
    // 能读到的只有熔断器持有的同一份 getConfig，所以缺省从它借。
    this.getConfig = typeof getConfig === "function"
      ? getConfig
      : (typeof breaker?.getConfig === "function" ? breaker.getConfig : null);
    /** @type {Map<string, number>} 条目键 -> 在途数。 */
    this.inflight = new Map();
    /** @type {Map<string, number>} 条目键 -> 稳定数字身份，供只认数字的旧调用方沿用。 */
    this.slots = new Map();
    /** @type {Map<number, string>} 稳定数字身份 -> 条目键。 */
    this.keysBySlot = new Map();
    this.nextSlot = 1;
    /** @type {Set<string>} 上一轮池里出现过的条目键，用来发现「条目消失了」。 */
    this.knownKeys = new Set();
    this.waiters = [];
    this.cursor = 0;
  }

  /** 条目当前是否处于熔断冷却中。 */
  isTripped(entry) {
    const breaker = this.breaker;
    if (!breaker || typeof breaker.isTripped !== "function") return false;
    try {
      return breaker.isTripped(entry.key) === true;
    } catch {
      return false;
    }
  }

  /**
   * 纯查询版熔断判断：只读状态，不占用半开探测位。
   *
   * 判断「全池是否都不可用」时不能用 isTripped：它会替条目占住探测位，
   * 但那条路并不会真的派发出去，占位的条目就再也等不到结果来清标记。
   */
  isBlocked(entry) {
    const breaker = this.breaker;
    if (!breaker) return false;
    if (typeof breaker.blocked === "function") {
      try {
        return breaker.blocked(entry.key) === true;
      } catch {
        return false;
      }
    }
    if (typeof breaker.isTripped === "function") {
      try {
        return breaker.isTripped(entry.key) === true;
      } catch {
        return false;
      }
    }
    return false;
  }

  /**
   * 把调用方手里的 target 统一解成条目键。
   * 支持三种形态：条目键字符串、条目对象、稳定数字身份。
   */
  keyOf(target) {
    if (typeof target === "string") return target;
    if (typeof target === "number") return this.keysBySlot.get(target) ?? null;
    if (target && typeof target === "object") {
      return typeof target.key === "string" ? target.key : null;
    }
    return null;
  }

  /**
   * 条目键对应的稳定数字身份。
   *
   * 上层（视觉客户端）把 acquire 结果里的 index 原样传回 release/usage，
   * 所以这个数字一旦分配就绑定到条目键上，不能是配置数组下标——
   * 配置重排后同一个下标会指到另一个模型，释放时就还错了位置。
   */
  slotOf(key) {
    const existing = this.slots.get(key);
    if (existing !== undefined) return existing;
    const slot = this.nextSlot;
    this.nextSlot += 1;
    this.slots.set(key, slot);
    this.keysBySlot.set(slot, key);
    return slot;
  }

  /** 条目当前在途数量。 */
  usage(target) {
    const key = this.keyOf(target);
    if (key === null) return 0;
    return this.inflight.get(key) ?? 0;
  }

  /** 全局在途数量。 */
  totalUsage() {
    let total = 0;
    for (const value of this.inflight.values()) total += value;
    return total;
  }

  /** 回收某个条目键的在途计数与数字身份。 */
  forgetKey(key) {
    this.inflight.delete(key);
    const slot = this.slots.get(key);
    if (slot !== undefined) {
      this.slots.delete(key);
      this.keysBySlot.delete(slot);
    }
  }

  /**
   * 把调度器内部状态对齐到当前池。
   *
   * 池条目会在运行期被增删重排（用户在设置页改配置），消失的条目必须把在途数
   * 清零、把熔断状态回收：留着会让 diagnostics 一直挂着旧键，删了又加回来时
   * 还会带着上一轮的冷却时长。熔断器那边按它自己的全部键来对照，
   * 这样连「上次进程留下的状态」也能一并收掉，而不只是本调度器见过的键。
   *
   * @param {Array} [pool] - 当前池；缺省时现取一次。
   * @returns {Array} 当前池。
   */
  syncPool(pool = this.getPool()) {
    const current = Array.isArray(pool) ? pool : [];
    const live = new Set();
    for (const entry of current) {
      if (entry && typeof entry.key === "string") live.add(entry.key);
    }
    // 在途计数与数字身份：只认当前池里还存在的键。
    for (const key of [...this.inflight.keys()]) {
      if (!live.has(key)) this.forgetKey(key);
    }
    for (const key of [...this.slots.keys()]) {
      if (!live.has(key)) this.forgetKey(key);
    }
    // 熔断状态：优先按熔断器里的全部键对照，拿不到状态表时退回已知键。
    const breaker = this.breaker;
    if (breaker && typeof breaker.reset === "function") {
      const states = breaker.states instanceof Map ? breaker.states : null;
      const candidates = states ? [...states.keys()] : [...this.knownKeys];
      for (const key of candidates) {
        if (live.has(key)) continue;
        try {
          breaker.reset(key);
        } catch {
          // 熔断器状态回收失败不该影响派发，最坏只是多挂一条旧状态。
        }
      }
    }
    this.knownKeys = live;
    return current;
  }

  /**
   * 找一个未满的条目；全部满载时返回 undefined。
   *
   * 分层派发：按 priority 从小到大逐层检查，高优先级层有可用条目就用它，
   * 该层全部满载才降级到下一层。层内仍按游标轮转，轮转节奏与纯轮转一致。
   */
  pick() {
    const pool = this.syncPool();
    if (pool.length === 0) return undefined;
    const limit = Number(this.getLimit?.());
    if (Number.isFinite(limit) && limit >= 1 && this.totalUsage() >= limit) return undefined;

    // 收集池里出现过的优先级并升序排列；数字越小越优先。
    const levels = [];
    for (let i = 0; i < pool.length; i += 1) {
      const priority = pool[i].priority ?? DEFAULT_PRIORITY;
      if (!levels.includes(priority)) levels.push(priority);
    }
    levels.sort((a, b) => a - b);

    for (const priority of levels) {
      const best = this.pickWithin(priority, pool);
      if (!best) continue;
      this.inflight.set(best.key, this.usage(best.key) + 1);
      // 返回副本：index 换成稳定数字身份，调用方原样传回 release 就能对上同一条目。
      return { ...best, index: this.slotOf(best.key) };
    }
    return undefined;
  }

  /**
   * 在某一优先级层里按游标轮转挑一个未满的条目。
   *
   * 扫描从游标位置起绕整池一圈，只看属于该层的条目：这样层内轮转的起点
   * 与全局轮转一致，不会因为分层而改变原有的分单节奏。比较时对 priority
   * 做与 pick() 划层相同的缺省兜底，两条路径口径一致才不会漏选条目。
   */
  pickWithin(priority, pool) {
    for (let step = 0; step < pool.length; step += 1) {
      const entry = pool[(this.cursor + step) % pool.length];
      if ((entry.priority ?? DEFAULT_PRIORITY) !== priority) continue;
      if (this.usage(entry.key) >= entry.maxConcurrent) continue;
      // 熔断冷却中的条目直接跳过，不占用它的并发名额。
      if (this.isTripped(entry)) continue;
      this.cursor = (this.cursor + step + 1) % pool.length;
      return entry;
    }
    return undefined;
  }

  /**
   * 池里是否所有条目都处于熔断冷却中。
   *
   * 全部熔断时不该无限排队：调用方应立刻拿到明确失败，而不是干等到超时。
   */
  allTripped() {
    const pool = this.syncPool();
    if (pool.length === 0) return false;
    return pool.every((entry) => this.isBlocked(entry));
  }

  /**
   * 排队最长等待毫秒数：配置 timeoutMs 与固定上限取小。
   *
   * 与单次请求超时同一口径：排队花掉的时间也算在这张图的总预算里，
   * 所以排队上限不该比请求本身更长。配置读不到或非法时用固定上限兜底。
   */
  queueWaitMs() {
    let configured = Number.NaN;
    try {
      configured = Number(this.getConfig?.()?.timeoutMs);
    } catch {
      configured = Number.NaN;
    }
    const budget = Number.isFinite(configured) && configured > 0
      ? Math.floor(configured)
      : MAX_QUEUE_WAIT_MS;
    return Math.min(budget, MAX_QUEUE_WAIT_MS);
  }

  /**
   * 占用一个条目；池为空时返回 undefined（调用方给出准确原因），
   * 池非空但全部满载时排队等待，等待超过 queueWaitMs() 即失败。
   */
  acquire(signal) {
    const entry = this.pick();
    if (entry) return Promise.resolve(entry);
    const pool = this.syncPool();
    if (pool.length === 0) return Promise.resolve(undefined);
    // 全部条目都在冷却：立刻失败，错误文案说明是熔断而不是排队。
    if (this.allTripped()) return Promise.resolve(undefined);
    return new Promise((resolve, reject) => {
      const waiter = { settled: false, timer: null, signal: null, onAbort: null };
      /** 统一收尾：abort 监听与超时定时器都要摘掉，否则长会话里会持续泄漏。 */
      const cleanup = () => {
        if (waiter.timer !== null) {
          clearTimeout(waiter.timer);
          waiter.timer = null;
        }
        if (waiter.signal && waiter.onAbort) {
          waiter.signal.removeEventListener("abort", waiter.onAbort);
        }
        waiter.signal = null;
        waiter.onAbort = null;
      };
      const settle = (fn, value) => {
        if (waiter.settled) return;
        waiter.settled = true;
        this.forget(waiter);
        cleanup();
        fn(value);
      };
      waiter.cancel = () => settle(reject, new Error("视觉请求已取消"));
      waiter.fail = (error) => settle(reject, error);
      waiter.grant = (granted) => settle(resolve, granted);
      if (signal) {
        if (signal.aborted) {
          waiter.cancel();
          return;
        }
        waiter.signal = signal;
        waiter.onAbort = waiter.cancel;
        signal.addEventListener("abort", waiter.onAbort, { once: true });
      }
      waiter.timer = setTimeout(() => {
        waiter.fail(new Error("等待可用模型超时"));
      }, this.queueWaitMs());
      // 定时器不该成为进程退出的最后一道闸：宿主正常运行时它照样按时触发。
      waiter.timer.unref?.();
      this.waiters.push(waiter);
    });
  }

  /** 把等待者从队列里摘掉（它自己已经收尾）。 */
  forget(waiter) {
    const index = this.waiters.indexOf(waiter);
    if (index >= 0) this.waiters.splice(index, 1);
  }

  /** 一次性拒绝所有等待者：池已经给不出条目时必须这样做，否则调用方永远等下去。 */
  rejectWaiters(message) {
    if (this.waiters.length === 0) return;
    const waiters = this.waiters.splice(0, this.waiters.length);
    for (const waiter of waiters) waiter.fail(new Error(message));
  }

  /** 释放占用并唤醒等待者。 */
  release(target) {
    const key = this.keyOf(target);
    if (key === null) return;
    const current = this.inflight.get(key) ?? 0;
    if (current <= 1) this.inflight.delete(key);
    else this.inflight.set(key, current - 1);
    this.drain();
  }

  /** 把一个在途名额还回去，但不触发队列唤醒（用于 drain 内部的回滚）。 */
  putBack(key) {
    const current = this.inflight.get(key) ?? 0;
    if (current <= 1) this.inflight.delete(key);
    else this.inflight.set(key, current - 1);
  }

  drain() {
    const pool = this.syncPool();
    if (this.waiters.length === 0) return;
    if (pool.length === 0) {
      // 池被清空：队列里等的人不会再有可用模型，给他们明确失败而不是永久挂住。
      this.rejectWaiters("识图模型池已无可用条目，排队请求已取消");
      return;
    }
    while (this.waiters.length > 0) {
      if (this.allTripped()) {
        // 全池熔断：排队等待已无意义，唤醒并让调用方拿到明确失败。
        this.rejectWaiters("识图模型池全部处于熔断冷却中");
        return;
      }
      const entry = this.pick();
      if (!entry) return;
      const waiter = this.waiters.shift();
      if (!waiter) {
        this.putBack(entry.key);
        return;
      }
      if (waiter.settled) {
        // 等待者已自行收尾（超时/取消）：把刚占到的位置还回去，别把名额吞掉。
        this.putBack(entry.key);
        continue;
      }
      waiter.grant(entry);
    }
  }

  /**
   * 重置调度器：在途计数、身份映射、队列全部作废。
   *
   * 排队者必须显式失败：它们等的条目已经不在了，静默丢弃只会让调用方
   * 拿着一个永远不 settled 的 Promise 卡在界面上。
   */
  clear() {
    this.inflight.clear();
    this.slots.clear();
    this.keysBySlot.clear();
    this.nextSlot = 1;
    this.knownKeys = new Set();
    this.cursor = 0;
    this.rejectWaiters("识图模型池已重置，排队请求已取消");
    this.waiters = [];
  }

  /** 释放调度器（插件卸载、客户端销毁）；语义上此后不再复用。 */
  dispose() {
    this.clear();
  }
}
