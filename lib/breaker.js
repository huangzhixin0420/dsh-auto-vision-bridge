/**
 * 模型级熔断：某个视觉模型连续失败到阈值后，临时把它从派发里摘掉。
 *
 * 分两类失败：
 * - 可恢复（限流、配额耗尽、5xx、网络抖动）：计入连续失败计数，
 *   到阈值就进入冷却，冷却期内不再派发给它。
 * - 不可恢复（参数错误、鉴权失败、空响应）：立刻让这个模型退出派发，
 *   不必等重试次数耗尽——重试也不会变好。
 *
 * 冷却结束后进入半开：只放一个探测请求过去。成功则清零计数恢复常态，
 * 失败则重新冷却并把冷却时长翻倍。
 *
 * 状态只存在进程内存里：重启后重新计数是可接受语义，
 * 也避免把运行状态写进用户的配置。
 */

/** 连续失败多少次后熔断；小于 1 表示不熔断。 */
export const DEFAULT_FAILURE_THRESHOLD = 3;
/** 熔断冷却时长（毫秒）。 */
export const DEFAULT_COOLDOWN_MS = 60000;
/** 冷却时长的最大倍数，避免指数退避无限增长。 */
const MAX_COOLDOWN_FACTOR = 8;
/**
 * 半开探测名额的兜底租期下限（毫秒）。
 *
 * 探测结果未必都会回账：请求被用户取消、调度层抛在 catch 之外，都可能让
 * `recordSuccess/recordFailure` 一次都不发生。名额一旦被永久占住，这个模型
 * 就再也不会被派发，等于被悄悄摘除。所以名额带租期，到期自动作废重发。
 * 租期不短于一次常规请求超时，正常探测不会被误判。
 */
const MIN_PROBE_LEASE_MS = 60000;

/**
 * 判断一次失败是否值得计入熔断计数。
 *
 * 依据错误信息里的关键词判断上游语义：限流/配额/额度/熔断等属于「上游暂时
 * 不可用」，重试或换模型有意义；参数错误/鉴权失败属于「这个模型用不了」。
 *
 * @param {unknown} error - 捕获到的错误。
 * @returns {"recoverable"|"unrecoverable"|"unknown"} 失败类别。
 */
export function classifyFailure(error) {
  const text = String(error?.message ?? error ?? "").toLowerCase();
  if (!text) return "unknown";
  // 明确不可恢复：请求本身有问题，重试多少次都一样。
  const unrecoverable = [
    "unsupported_content",
    "unsupported content",
    "invalid_request",
    "invalid request",
    "invalid model",
    "unknown model",
    "not found",
    "unauthorized",
    "invalid api key",
    "no api key",
    "missing_credential",
    "authentication",
    "permission denied",
    "不支持",
  ];
  for (const needle of unrecoverable) {
    if (text.includes(needle)) return "unrecoverable";
  }
  // 明确可恢复：上游暂时不可用，换模型或等一会就好。
  const recoverable = [
    "429",
    "rate limit",
    "ratelimit",
    "too many requests",
    "quota",
    "quota exhausted",
    "insufficient credits",
    "insufficient",
    "credit balance",
    "额度",
    "配额",
    "限流",
    "余额不足",
    "冷却",
    "服务不可用",
    "service unavailable",
    "bad gateway",
    "gateway timeout",
    "internal server error",
    "timeout",
    "超时",
    "econnreset",
    "econnrefused",
    "socket hang up",
    "network",
  ];
  for (const needle of recoverable) {
    if (text.includes(needle)) return "recoverable";
  }
  return "unknown";
}

/** 新条目的初始熔断状态。 */
function newState() {
  return {
    failures: 0,
    cooldownUntil: 0,
    cooldownFactor: 1,
    /** 冷却已到期、正在半开：只允许一个探测。 */
    halfOpen: false,
    /** 半开探测是否已被占走（占走期间其余请求继续被跳过）。 */
    probing: false,
    /** 探测名额的占用时刻，用来给无法回账的探测设租期。 */
    probeSince: 0,
  };
}

/**
 * 熔断器：按条目 key 记录连续失败次数与冷却截止时间。
 *
 * 熔断状态挂在条目 key（provider+model）上，而不是配置数组下标上：
 * 用户调整条目顺序或删除条目都不该让计数错位。
 */
export class CircuitBreaker {
  /**
   * @param {() => {failureThreshold?: number, cooldownMs?: number}} getConfig - 读当前配置。
   */
  constructor(getConfig) {
    this.getConfig = getConfig;
    /** @type {Map<string, {failures: number, cooldownUntil: number, cooldownFactor: number, halfOpen: boolean, probing: boolean}>} */
    this.states = new Map();
  }

  /** 熔断阈值与冷却时长；配置非法时回落到默认。 */
  limits() {
    const config = this.getConfig?.() ?? {};
    const threshold = Number(config.failureThreshold);
    const cooldown = Number(config.cooldownMs);
    return {
      // 阈值 0 是显式的「不熔断」，必须与「未配置」区分开。
      threshold: Number.isFinite(threshold) && threshold >= 0
        ? Math.floor(threshold)
        : DEFAULT_FAILURE_THRESHOLD,
      cooldown: Number.isFinite(cooldown) && cooldown >= 0 ? Math.floor(cooldown) : DEFAULT_COOLDOWN_MS,
    };
  }

  stateOf(key) {
    return this.states.get(key);
  }

  /**
   * 该条目当前是否应被跳过。**有副作用**：冷却到期后第一次调用会占走唯一的
   * 半开探测名额并返回 false，之后同一条目的调用一律返回 true。
   *
   * 只有真正要派发的那条路径可以调用它（调度器的 pick）。批量判断
   * 「全池是否都不可用」请用 {@link blocked}，否则会把探测名额白白占掉，
   * 而那次派发根本不会发生，名额就再也没人还回来。
   *
   * @param {string} key - 条目路由键。
   * @param {number} [now] - 当前时间戳，便于测试注入。
   * @returns {boolean} true 表示熔断中，不应派发。
   */
  isTripped(key, now = Date.now()) {
    const { threshold } = this.limits();
    if (threshold < 1) return false;
    const state = this.states.get(key);
    if (!state) return false;
    if (state.cooldownUntil > now) return true;
    if (state.cooldownUntil > 0) {
      // 冷却已过：进入半开，重新给一个探测名额（上一轮探测没回结果就失效了）。
      state.cooldownUntil = 0;
      state.halfOpen = true;
      state.probing = false;
    }
    if (!state.halfOpen) return false;
    // 半开：只放走第一个，其余继续跳过，避免冷却一结束全部并发一起涌上去。
    if (state.probing) {
      const { cooldown } = this.limits();
      const lease = Math.max(cooldown, MIN_PROBE_LEASE_MS);
      if (now - state.probeSince <= lease) return true;
      // 探测结果没回账（取消/异常）：租期到了就作废重发，否则这个模型被永久摘除。
      state.probing = false;
    }
    state.probing = true;
    state.probeSince = now;
    return false;
  }

  /**
   * 纯查询：该条目现在是否不可用（不改任何状态）。
   *
   * 冷却刚到期、探测名额还空着时返回 false——那一刻它是可用的，
   * 真正的占位留给随后必然发生的 {@link isTripped}。
   *
   * @param {string} key - 条目路由键。
   * @param {number} [now] - 当前时间戳，便于测试注入。
   */
  blocked(key, now = Date.now()) {
    const { threshold } = this.limits();
    if (threshold < 1) return false;
    const state = this.states.get(key);
    if (!state) return false;
    if (state.cooldownUntil > now) return true;
    return state.halfOpen === true && state.probing === true;
  }

  /** 剩余冷却毫秒数；未熔断返回 0。 */
  remainingCooldown(key, now = Date.now()) {
    const state = this.states.get(key);
    if (!state) return 0;
    return Math.max(0, state.cooldownUntil - now);
  }

  /**
   * 某条目当前状态，用于诊断与日志。
   *
   * @param {string} key - 条目路由键。
   * @param {number} [now] - 当前时间戳。
   * @returns {"closed"|"cooling"|"halfOpen"} closed=正常派发，cooling=冷却中，
   *   halfOpen=冷却到期、等一个探测结果。
   */
  statusOf(key, now = Date.now()) {
    const state = this.states.get(key);
    if (!state) return "closed";
    if (state.cooldownUntil > 0) return state.cooldownUntil > now ? "cooling" : "halfOpen";
    return state.halfOpen ? "halfOpen" : "closed";
  }

  /** 全量诊断快照：留过状态的条目各一条，区分 cooling/halfOpen/closed。 */
  diagnostics(now = Date.now()) {
    const out = [];
    for (const [key, state] of this.states) {
      const status = this.statusOf(key, now);
      out.push({
        key,
        status,
        failures: state.failures,
        remaining: status === "cooling" ? Math.max(0, state.cooldownUntil - now) : 0,
        probing: state.probing === true,
      });
    }
    return out;
  }

  /**
   * 记录一次失败。
   *
   * @param {string} key - 条目路由键。
   * @param {"recoverable"|"unrecoverable"|"unknown"} kind - 失败类别。
   * @returns {boolean} true 表示该条目已被熔断。
   */
  recordFailure(key, kind) {
    const { threshold, cooldown } = this.limits();
    if (threshold < 1) return false;
    const state = this.states.get(key) ?? newState();
    this.states.set(key, state);
    // 一次失败结果回来了，半开探测名额随之释放（否则之后再也放不出探测）。
    state.probing = false;
    state.probeSince = 0;
    state.halfOpen = false;

    // 不可恢复的失败不等待阈值：把计数直接补到阈值，立刻摘除这个模型。
    // 但冷却时长仍从 1× 起步：一次 401 就按 8× 顶格冷却，用户当场改对
    // 凭据也得干等 8 分钟。之后半开探测再失败才逐次翻倍。
    if (kind === "unrecoverable") {
      state.failures = Math.max(state.failures, threshold);
    } else {
      state.failures += 1;
    }

    if (state.failures < threshold) return false;

    const factor = Math.min(state.cooldownFactor, MAX_COOLDOWN_FACTOR);
    state.cooldownUntil = Date.now() + cooldown * factor;
    state.cooldownFactor = Math.min(state.cooldownFactor * 2, MAX_COOLDOWN_FACTOR);
    return true;
  }

  /** 记录一次成功：清零计数、结束冷却与半开。 */
  recordSuccess(key) {
    const state = this.states.get(key);
    if (!state) return;
    state.failures = 0;
    state.cooldownUntil = 0;
    state.cooldownFactor = 1;
    state.halfOpen = false;
    state.probing = false;
    state.probeSince = 0;
  }

  /** 丢弃某个条目的全部状态（配置变更或条目被删除时调用）。 */
  reset(key) {
    this.states.delete(key);
  }

  /** 清空全部状态。 */
  clear() {
    this.states.clear();
  }

  /** 当前处于熔断状态的条目键列表，用于诊断输出。 */
  trippedKeys(now = Date.now()) {
    const out = [];
    for (const [key, state] of this.states) {
      if (state.cooldownUntil > now) out.push(key);
    }
    return out;
  }
}
