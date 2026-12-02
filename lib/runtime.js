import { attachPreStepBridge } from "./bridge.js";
import { CircuitBreaker } from "./breaker.js";
import { VisionHistory, DEFAULT_RETENTION_DAYS } from "./history.js";
import { createFileStore, defaultHistoryDir, legacyHistoryDir } from "./history-store.js";
import { createInspectImageTool } from "./inspect-image.js";
import { PoolScheduler, resolvePool } from "./pool.js";
import { createVisionBridgeAdapter } from "./provider-bridge.js";
import { installAutoImageAdmission } from "./route.js";
import { VisionClient } from "./vision-client.js";

const SETTINGS_NS = "auto-vision-bridge";

/** 一天对应的毫秒数（保留期换算）。 */
const DAY_MS = 24 * 60 * 60 * 1000;

/** 识图历史的取数路由（Connection 的精确 Fetch 路由，路径必须以 /api 开头）。 */
export const HISTORY_PATH = "/api/auto-vision-bridge.history";

/** 取数路由默认返回条数：全量读盘会随历史增长线性变慢，默认只给最近 200 条。 */
export const DEFAULT_HISTORY_LIMIT = 200;

/** 取数路由允许的最大条数：防止一次请求把整份历史拉爆。 */
export const MAX_HISTORY_LIMIT = 2000;

/**
 * 读保留天数。
 *
 * 配置非法（负数、NaN）时退回默认；0 表示不自动清理。
 */
export function retentionDaysOf(config) {
  const value = Number(config?.historyRetentionDays);
  if (!Number.isFinite(value) || value < 0) return DEFAULT_RETENTION_DAYS;
  return value;
}

/**
 * 从请求里取 `?limit=`。
 *
 * 取数路由拿到的就是标准 Request（Connection 用 `new URL(req.url, "http://dsh.internal")`
 * 构造），所以从 searchParams 里读；个别宿主会把 query 预解析好，一并兜底。
 *
 * @param {Request|undefined} request - 请求对象。
 * @returns {string|undefined} 原始 limit 文本。
 */
function rawLimitOf(request) {
  try {
    if (typeof request?.url === "string" && request.url) {
      return new URL(request.url, "http://dsh.internal").searchParams.get("limit") ?? undefined;
    }
  } catch {
    // url 不合法就退回预解析的 query。
  }
  const fallback = request?.query?.limit;
  return fallback === undefined || fallback === null ? undefined : String(fallback);
}

/**
 * 解析取数条数上限。
 *
 * 非法值（非数字、0、负数）退回默认 200；超过上限（2000）按上限截断。
 * 老前端不传 limit 时走默认值，响应结构不变（只是多了 total/truncated 字段）。
 *
 * @param {Request|undefined} request - 请求对象。
 * @returns {number} 实际生效的条数上限。
 */
export function historyLimitOf(request) {
  const value = Number(rawLimitOf(request));
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_HISTORY_LIMIT;
  return Math.min(Math.floor(value), MAX_HISTORY_LIMIT);
}

/** 运行时组合与配置 schema 分离，便于用假 Cordis fiber 验证热禁用。 */
/** 各上下文自己的诊断视图。 */
const DIAGNOSTICS = new WeakMap();

/**
 * 解析 provider 桥接的目标 provider 与内层 provider。
 *
 * 抽成独立函数是因为装配状态要能「比较」：配置里的 providerId/innerProvider
 * 热改之后必须重建 adapter（注册的是旧 id 时，路由切到新 id 会 NO_ADAPTER）。
 *
 * @param {object} config - 配置快照。
 * @returns {{providerId: string, innerProvider: string}} 目标 id。
 */
function providerBridgeTargets(config) {
  const settings = config?.providerBridge ?? {};
  const providerId = typeof settings.providerId === "string" && settings.providerId.trim()
    ? settings.providerId.trim()
    : "vision-bridge";
  const innerProvider = typeof settings.innerProvider === "string" && settings.innerProvider.trim()
    ? settings.innerProvider.trim()
    : "c2a";
  return { providerId, innerProvider };
}

/**
 * 把 provider 层桥接挂上去。
 *
 * 注册一个新 provider，它的 adapter 在请求发出前把图片块换成转写文本，
 * 再把改好的消息交给真实 provider。相比 agent/pre-step 的阻塞式转写：
 *   - 用户消息不等转写就能落库，Web GUI 的图文闪烁消失；
 *   - 转写不进 content，用户气泡保持干净；
 *   - 模型第一轮就看到转写，不必自己再调 inspect_image。
 *
 * 代价是模型路由要切到 providerId，所以在设置里默认关闭。
 *
 * 注册本身放在 effect 之外、先同步尝试：宿主在重复注册同名 provider 时会抛
 * DUPLICATE_ADAPTER，必须能立刻捕获并返回 false，让调用方回退到 pre-step；
 * 只有注册成功之后才挂注销 effect，避免「没注册上却挂了个空 disposer」。
 *
 * @param {object} ctx - 内层上下文（fiber 内）。
 * @param {object} deps - 依赖。
 * @param {object} deps.client - 视觉客户端。
 * @param {() => object} deps.getConfig - 读配置。
 * @param {object|null} [deps.history] - 识图历史账本。
 * @param {{providerId: string, innerProvider: string}} deps.targets - 装配快照里的目标 id。
 * @returns {boolean} 是否真的接上了 provider 层桥接（false 时调用方回退 pre-step）。
 */
function attachProviderBridge(ctx, { client, getConfig, history = null, targets }) {
  const { providerId, innerProvider } = targets;
  const llm = ctx?.llm ?? ctx.get?.("llm");
  if (!llm || typeof llm.registerAdapter !== "function") {
    ctx.logger?.warn?.("[auto-vision-bridge] llm.registerAdapter 不可用，provider 桥接未启用，回退到 pre-step 转写");
    return false;
  }
  if (providerId === innerProvider) {
    ctx.logger?.warn?.(`[auto-vision-bridge] providerBridge.providerId 与 innerProvider 相同（${providerId}），会导致自引用，已跳过`);
    return false;
  }
  const settings = getConfig()?.providerBridge ?? {};
  let adapter;
  try {
    adapter = createVisionBridgeAdapter({
      ctx,
      llm,
      getConfig,
      client,
      innerProvider,
      displayName: settings.displayName,
      logger: ctx.logger,
      // 识图历史账本：provider 层转写也要记账，否则历史页只看得见 inspect_image。
      history,
    });
  } catch (error) {
    // adapter 自身构造失败（llm 缺 prepareCall、配置不自洽）同样要回退，
    // 不能把异常抛给装配链 —— 否则整个 feature fiber 都装不上，连工具都没了。
    ctx.logger?.warn?.(`[auto-vision-bridge] 包装 provider 构造失败，回退到 pre-step 转写：${String(error?.message ?? error)}`);
    return false;
  }
  let handle;
  try {
    handle = llm.registerAdapter([providerId], adapter);
  } catch (error) {
    // 宿主已有同名 provider、或 adapter 不满足契约：桥接盘不起来，
    // 静默回退 pre-step（可用性优先），但必须留痕，否则路由切过去只会看到 NO_ADAPTER。
    ctx.logger?.warn?.(`[auto-vision-bridge] 包装 provider「${providerId}」注册失败，回退到 pre-step 转写：${String(error?.message ?? error)}`);
    return false;
  }
  const restore = () => {
    try {
      handle?.();
    } catch (error) {
      ctx.logger?.warn?.(`[auto-vision-bridge] 注销包装 provider 失败：${String(error?.message ?? error)}`);
    }
  };
  try {
    ctx.effect(() => restore, "auto-vision-bridge: 包装 provider");
  } catch (error) {
    // 挂不上生命周期就立刻自己注销：宁可没有桥接，也不能留一个永不卸载的 adapter。
    restore();
    ctx.logger?.warn?.(`[auto-vision-bridge] 包装 provider 生命周期注册失败：${String(error?.message ?? error)}`);
    return false;
  }
  ctx.logger?.warn?.(`[auto-vision-bridge] 已注册包装 provider「${providerId}」→「${innerProvider}」；把模型路由切到 ${providerId}/* 即可生效`);
  return true;
}

/**
 * 读取某个上下文的运行期诊断视图。
 *
 * 不能把视图直接挂在 ctx 上：Cordis 的 ctx 是 Proxy，赋未声明的属性会抛
 * "cannot set property ... without provide"，插件会直接加载失败。
 */
export function runtimeDiagnostics(ctx) {
  return DIAGNOSTICS.get(ctx) ?? null;
}

/**
 * 取出注入口里的目录：只有非空字符串才算「给了」。
 *
 * @param {unknown} value - 注入值。
 * @returns {string|undefined} 可直接使用的目录；未提供时为 undefined。
 */
function nonEmptyDir(value) {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * 装配运行时。
 *
 * 第 4 个参数是**可选注入口**，只供测试使用，不改变任何默认行为：
 * 不传（或传空）时与之前完全一致；传了目录时，识图历史落到该目录，
 * 不再读写用户真实的 `~/.dsh/auto-vision-bridge/history`。
 *
 * 为什么要两个字段都收：`historyDir` 是唯一写入目录，`legacyHistoryDir` 是
 * 只有读兼容的旧目录。prune 会遍历两个目录并**按 key 删除**（delete 不区分
 * 目录），只隔离主目录的话，测试的启动清理仍可能删掉用户旧目录里的真实记录。
 *
 * 记账（VisionHistory）、启动清理（prune）与取数路由都只经由下面同一个 store，
 * 所以注入一处即可覆盖整条链路。
 *
 * @param {object} ctx - Cordis 上下文。
 * @param {object|{get: () => object}} config - 配置对象或响应式配置句柄。
 * @param {(definition: object) => object} defineTool - 宿主的工具定义包装。
 * @param {{historyDir?: string, legacyHistoryDir?: string}} [options] - 可选注入口；
 *   各自为空时用对应的默认目录。
 * @returns {void}
 */
export function applyRuntime(ctx, config, defineTool, options = {}) {
  const getConfig = () => typeof config?.get === "function" ? config.get() : config;
  /** provider 层桥接是否启用：默认关闭，只有显式 true 才接管转写。 */
  const isProviderBridgeOn = () => getConfig()?.providerBridge?.enabled === true;
  /** 当前装配的 feature fiber；null 表示未装配。 */
  let featureFiber = null;
  /**
   * 上次装配时求值的目标状态快照。
   *
   * 只按顶层 enabled 判断是不够的：providerBridge.enabled / providerId /
   * innerProvider 任何一个热改，都必须重建（否则热开不注册 provider、
   * 热关留下 adapter）。所以基准存的是装配时的完整快照，不是当前配置。
   */
  let installedFeatures = null;
  /**
   * 生命周期串行链：设置页连续热更时，「卸载 → 装配」必须按顺序完成。
   *
   * 宿主的 adapter 注销是异步的（registerAdapter 返回的 handle 里可能有 await），
   * 不串行化的话「快速关→开」会让新 fiber 撞上旧 adapter → DUPLICATE_ADAPTER。
   */
  let lifecycle = Promise.resolve();
  /** 在途的装配/卸载任务数：>0 时不走同步快路径，避免与链上的卸载抢顺序。 */
  let lifecycleDepth = 0;
  /**
   * provider 桥接**实际**是否注册成功。
   *
   * 不能从 installedFeatures 推断：那是「期望快照」，注册失败（DUPLICATE_ADAPTER、
   * llm 服务缺失、id 自引用）时快照仍是 providerBridge: true，但实际已回退 pre-step。
   */
  let activeProviderBridge = false;
  /**
   * 运行期诊断视图：暴露当前熔断状态，供设置页或排障查看。
   * 熔断器只存在于进程内存，这里返回的是活对象上的即时快照。
   */
  let activeBreaker = null;
  /**
   * 识图历史账本。runtime 里同步创建（文件存储不需要异步 open），之后所有记账
   * 都走这个活对象；插件关闭时先 flush 再置空。
   */
  let activeHistory = null;
  /** 按 sessionId 读会话标题：取数时用它把记账里的 id 补成人类可读标题。 */
  let titleById = undefined;
  const diagnostics = {
    /** 当前处于冷却中的条目路由键。 */
    trippedKeys: () => activeBreaker?.trippedKeys() ?? [],
    /** 实际读到的配置快照：排查配置是否真的生效用。 */
    configSnapshot: () => {
      const raw = getConfig();
      return {
        providerBridge: raw?.providerBridge ?? null,
        providerBridgeEnabled: isProviderBridgeOn(),
        poolSize: Array.isArray(raw?.pool) ? raw.pool.length : 0,
      };
    },
    /** 每个条目剩余的冷却毫秒数。 */
    cooldowns: () => {
      const breaker = activeBreaker;
      if (!breaker) return {};
      const out = {};
      for (const [key, state] of breaker.states) {
        const remaining = breaker.remainingCooldown(key);
        if (remaining > 0) out[key] = { remaining, failures: state.failures };
      }
      return out;
    },
    /**
     * 装配状态：期望（按当前配置算）与已装配（按安装时快照算）。
     * 排查「开关热切换没生效」时看这两者是否一致。
     */
    featureState: () => ({
      /** 按当前配置算出来的目标状态。 */
      desired: desiredFeatures(),
      /** 上次装配时的快照（比较基准，不代表注册成功）。 */
      installed: installedFeatures ? { ...installedFeatures } : null,
      /** provider 桥接是否真的注册上了（false 表示已回退 pre-step）。 */
      providerBridgeRegistered: activeProviderBridge,
    }),
    /** 仅供测试注入熔断器：真实运行路径不需要。 */
    __setBreaker: (breaker) => { activeBreaker = breaker; },
  };

  /** 按当前配置算出「期望的装配状态」。 */
  function desiredFeatures() {
    const cfg = getConfig() ?? {};
    const targets = providerBridgeTargets(cfg);
    return {
      enabled: cfg.enabled !== false,
      providerBridge: cfg?.providerBridge?.enabled === true,
      providerId: targets.providerId,
      innerProvider: targets.innerProvider,
    };
  }

  /** 装配快照是否等价：providerBridge 的子字段也参与比较。 */
  function sameFeatures(left, right) {
    return Boolean(left) && Boolean(right)
      && left.enabled === right.enabled
      && left.providerBridge === right.providerBridge
      && left.providerId === right.providerId
      && left.innerProvider === right.innerProvider;
  }

  /**
   * 装配 feature 子插件。
   *
   * 入参是**装配快照**而不是实时配置：注册 adapter 用的 providerId 必须与
   * 快照一致，否则「装了什么」和「以为装了什么」会对不上（热切换判断失准）。
   *
   * @param {{enabled: boolean, providerBridge: boolean, providerId: string, innerProvider: string}} state - 装配快照。
   * @returns {void}
   */
  function installFeatures(state) {
    activeProviderBridge = false;
    // 装配定义与「挂到 ctx」分开：挂载本身可能抛错，抛错时不能让插件加载失败。
    const definition = {
      name: "dsh-auto-vision-bridge:features",
      apply(inner) {
        // 熔断器与调度器共用同一份配置读取，配置热更新后立即生效。
        const breaker = new CircuitBreaker(getConfig);
        activeBreaker = breaker;
        // 调度器每次取配置时重算池，配置热更新后立即生效。
        const scheduler = new PoolScheduler(
          () => resolvePool(getConfig()),
          () => getConfig().maxConcurrent,
          breaker,
        );
        const client = new VisionClient(getConfig, {
          ctx: inner,
          llm: inner.get("llm"),
          scheduler,
          breaker,
        });
        // 识图历史账本用活对象引用：账本在 runtime 里已同步就绪，这里传函数
        // 只是为了让「账本生命周期」和 feature fiber 解耦（关插件时账本还在）。
        // provider 层接管：转写挪到请求发出前，pre-step 不再阻塞。
        // 这样用户消息立刻落库，图文闪烁消失；转写也不进 content，气泡保持干净。
        // 注册失败（llm 服务缺失、id 自引用、宿主已有同名 provider）时
        // 回退到 pre-step 老路径，不影响可用性。
        const bridged = state.providerBridge && attachProviderBridge(inner, {
          client,
          getConfig,
          history: () => activeHistory,
          targets: { providerId: state.providerId, innerProvider: state.innerProvider },
        });
        activeProviderBridge = bridged;
        if (!bridged) {
          attachPreStepBridge(inner, {
            client,
            getConfig,
            history: () => activeHistory,
            sessionIdOf: (session) => String(session?.id ?? ""),
          });
          // 不再挂 llm/stream 注入：cordis 的 waterfall 里 next() 是无参闭包，
          // next({...options, messages}) 的实参被丢弃，注入从未送达模型。
          // 转写现在直接成为一条 user/message 事件，模型侧靠 surface fold 读到。
        }
        // getConfig 传进去让准入**每次现读**配置：`admission` 与池都会热更新，
        // 现读后 all ↔ pool、池增删都立刻生效，不必重建 fiber（见 syncFeatures 注释）。
        // 为什么必须现读池：上传闸门发生在 pre-step 之前，只靠 pre-step 事后登记
        // 会漏掉「新会话第一张图」（见 route.js 的 poolRouteKeys）。
        const restoreAdmission = installAutoImageAdmission(inner.get("llm"), inner.logger, getConfig);
        inner.effect(() => restoreAdmission, "auto-vision-bridge: 图片上传准入");
        inner.tools.register(createInspectImageTool(defineTool, {
          ctx: inner,
          client,
          getConfig,
          history: () => activeHistory,
        }));
      },
    };
    let fiber;
    try {
      fiber = ctx.plugin(definition);
    } catch (error) {
      // 装配本身失败（apply 抛错）不能把插件加载带崩：记 warn、保持未装配，
      // 下一次配置更新会重新尝试。
      featureFiber = null;
      installedFeatures = null;
      activeProviderBridge = false;
      ctx.logger?.warn?.(`[auto-vision-bridge] 功能装配失败：${String(error?.message ?? error)}`);
      return;
    }
    featureFiber = fiber;
    installedFeatures = state;
  }

  /**
   * 卸载 feature 子插件，并**等**它真正卸载完。
   *
   * 旧实现是 fire-and-forget（Promise.resolve(...).catch），快速「关→开」时
   * 新 fiber 先注册、旧 adapter 后注销，撞上宿主的 DUPLICATE_ADAPTER；
   * 现在所有调用点都在 lifecycle 链上 await 它，保证「先卸后装」。
   *
   * @returns {Promise<void>}
   */
  async function uninstallFeatures() {
    const fiber = featureFiber;
    featureFiber = null;
    installedFeatures = null;
    activeProviderBridge = false;
    if (!fiber) return;
    try {
      await fiber.dispose();
    } catch (error) {
      ctx.logger?.warn?.(`[auto-vision-bridge] 功能卸载失败：${String(error?.message ?? error)}`);
    }
  }

  /**
   * 把装配状态对齐到配置（串行执行）。
   *
   * 除顶层 enabled 外，providerBridge 的 enabled/providerId/innerProvider 变化
   * 也会触发重建：热开时必须注册 provider（否则路由切过去 NO_ADAPTER），
   * 热关时必须注销 adapter（否则残留且静默不转写）。
   *
   * **`admission` 不在重建条件里**：上传准入的包装函数是「每次调用现读配置」的
   * （见 route.js 的 readAdmission / isPoolRoute），所以 `all` ↔ `pool` 热切换
   * 立刻生效，不需要卸载再装配 fiber，也不该把 admission 塞进 desiredFeatures
   * 的等价比较 —— 否则改一个准入开关会顺带重建 provider 桥接与工具注册。
   *
   * 返回 promise：真实的事件总线忽略返回值，但测试可以 await 它确认装配完成。
   *
   * @returns {Promise<void>}
   */
  function syncFeatures() {
    // 快路径：没有卸载/重建在途时同步处理，保证 applyRuntime 返回时已经装配好
    // （宿主加载完插件立刻就会用工具，不能等一个 microtask）。真正异步的只有
    // 「需要先卸载旧 fiber」的路径 —— 宿主注销 adapter 是异步的。
    if (lifecycleDepth === 0) {
      const desired = desiredFeatures();
      if (!desired.enabled && !featureFiber) return Promise.resolve();
      if (desired.enabled && !featureFiber) {
        installFeatures(desired);
        return Promise.resolve();
      }
      // 快照等价就什么都不做：重复装配会撞宿主的重复注册。
      if (featureFiber && sameFeatures(installedFeatures, desired)) return Promise.resolve();
    }
    const run = async () => {
      const desired = desiredFeatures();
      if (!desired.enabled) {
        await uninstallFeatures();
        return;
      }
      if (featureFiber && sameFeatures(installedFeatures, desired)) return;
      if (featureFiber) await uninstallFeatures();
      installFeatures(desired);
    };
    lifecycleDepth += 1;
    lifecycle = lifecycle.then(run, run)
      .catch((error) => {
        ctx.logger?.warn?.(`[auto-vision-bridge] 功能装配失败：${String(error?.message ?? error)}`);
      })
      .finally(() => {
        lifecycleDepth -= 1;
      });
    return lifecycle;
  }

  DIAGNOSTICS.set(ctx, diagnostics);
  ctx.on("settings/document-updated", (id) => {
    // 返回 promise：真实事件总线忽略返回值，但测试/调用方可以 await 它确认装配完成。
    if (id === SETTINGS_NS) return syncFeatures();
    return undefined;
  });
  ctx.effect(() => () => uninstallFeatures(), "auto-vision-bridge: 功能生命周期");

  // ---- 识图历史存储 ----
  //
  // 不用 DSH 的 storageDomain：它每次 put 都 emit("domain/changed")，前端收到就
  // 重渲染消息列表；图片组件被销毁重建、重新 createObjectURL，浏览器必须重新
  // 解码——用户看到的就是「转写完成后整张图闪一下」。实测跳过写历史后，发送
  // 2 秒内的图片 DOM 变化次数由 1 降到 0。
  //
  // 改为直接落盘（lib/history-store.js）：原子写 + fsync + 坏记录跳过自己实现，
  // 不产生任何事件。storages 下历史域的旧目录仍只读兼容（见 legacyHistoryDir）。
  {
    // 历史目录的唯一来源：记账（VisionHistory）、启动清理（prune）与
    // 取数路由都只经由下面这个 store，所以这里注入一次就全链路生效。
    const historyDir = nonEmptyDir(options?.historyDir) ?? defaultHistoryDir();
    const legacyDir = nonEmptyDir(options?.legacyHistoryDir) ?? legacyHistoryDir();
    const store = createFileStore({
      dir: historyDir,
      readDirs: [legacyDir],
      // 存储层警告（读版本过新、删除失败等）统一走插件日志，不静默吞掉。
      onWarn: (message) => ctx.logger?.warn?.(`[auto-vision-bridge] ${message}`),
    });
    // 保留天数用回调注入：增量清理（写入时的定时 prune）要读当前配置，
    // 设置页把保留期改小之后，下一次写入就能按新值清理。
    const history = new VisionHistory({ store, retention: () => retentionDaysOf(getConfig()) });
    activeHistory = history;
    ctx.logger?.info?.(`[auto-vision-bridge] 识图历史目录：${historyDir}`);
    // 启动清理分两步：
    //   1) 删掉上次写入中断留下的 `*.json.tmp` —— 它们既不是合法记录，
    //      也永远不会被 rename 覆盖，只能主动扫；
    //   2) 清一遍过期记录（保留期可能刚被改小）。
    // 失败只 warn：历史是旁路，不能影响插件加载。
    void (async () => {
      try {
        const removed = await store.cleanupTemps();
        if (removed > 0) ctx.logger?.info?.(`[auto-vision-bridge] 已清理 ${removed} 个识图历史临时文件`);
      } catch (error) {
        ctx.logger?.warn?.(`[auto-vision-bridge] 识图历史临时文件清理失败：${String(error?.message ?? error)}`);
      }
      try {
        await history.prune(retentionDaysOf(getConfig()));
      } catch (error) {
        ctx.logger?.warn?.(`[auto-vision-bridge] 识图历史清理失败：${String(error?.message ?? error)}`);
      }
    })();
    ctx.effect(() => () => {
      activeHistory = null;
      // 关闭时把串行链上已排队的写盘等完：fire-and-forget 的代价是
      // 退出瞬间可能有几条记录还在链上，flush 让它们尽量落盘。
      return history.flush();
    }, "auto-vision-bridge: 识图历史生命周期");
  }

  // ---- 会话标题读取 ----
  //
  // 标题是 DSH 事后用模型生成的，识图发生时多半还没有；取数时按 sessionId
  // 解析最新标题，因此明细里显示的总是当前标题。
  // 标题是 DSH 事后用模型生成的，识图发生时多半还没有；取数时按 sessionId
  // 解析最新标题，因此明细里显示的总是当前标题。
  //
  // sessionTitle.get 要的是 Session 实例，而记账里只有 sessionId，
  // 所以要经 sessions 服务把 id 换回实例（见 dsh-session-title 内部同样做法）。
  ctx.inject(["sessions", "sessionTitle"], (titleCtx) => {
    const titleService = titleCtx.get?.("sessionTitle") ?? titleCtx.sessionTitle;
    const sessions = titleCtx.get?.("sessions") ?? titleCtx.sessions;
    if (titleService === undefined || sessions === undefined) {
      ctx.logger?.warn?.("auto-vision-bridge: sessionTitle/sessions 服务不可用，识图历史只显示会话 id");
      return;
    }
    titleById = (sessionId) => {
      if (!sessionId) return undefined;
      try {
        const session = sessions.get(sessionId);
        if (session === undefined) return undefined;
        return titleService.get(session)?.title;
      } catch {
        return undefined;
      }
    };
  });

  // ---- 识图历史取数路由 ----
  //
  // 注册在 Connection 的精确 Fetch 路由表里：路径必须以 /api 开头，
  // 且只有 owner Peer 能到达。浏览器侧同源 fetch 会带上会话 cookie。
  ctx.inject(["connection"], (connectionCtx) => {
    const connection = connectionCtx.get?.("connection") ?? connectionCtx.connection;
    if (connection?.fetch === undefined) {
      ctx.logger?.warn?.("auto-vision-bridge: Connection 的 Fetch 路由表不可用，识图历史页不提供取数");
      return;
    }
    connection.fetch.register({
      path: HISTORY_PATH,
      methods: ["GET"],
      requestBody: "buffered",
      fetch: async (request) => {
        const retentionDays = retentionDaysOf(getConfig());
        // 保留期生效时按 cutoff 过滤过期记录：不依赖启动清理是否跑过、
        // 也不依赖磁盘上的记录是否已被删干净。
        const cutoff = retentionDays > 0 ? Date.now() - retentionDays * DAY_MS : 0;
        const limit = historyLimitOf(request);
        const history = activeHistory;
        // 先取过滤后的全量再截断：summary 与 total 必须与「实际有多少条」同口径，
        // 不能随 limit 变化而失真。
        const all = history ? await history.list(0, { cutoff }) : [];
        const records = all.slice(0, limit);
        return Response.json({
          records: records.map((record) => {
            // 取不到标题就留空串，由前端退回短 sessionId 显示。
            // 已结束的会话不在 live store 里，拿不到标题属于正常情况。
            const title = titleById?.(record.sessionId);
            return { ...record, sessionTitle: title || "" };
          }),
          summary: VisionHistory.summarize(all),
          /** 过滤过期后的总条数：不受 limit 影响，前端据此显示「共 N 条」。 */
          total: all.length,
          /** 是否因为 limit 被截断。 */
          truncated: all.length > records.length,
          /** 实际生效的条数上限，便于前端提示「仅显示最近 N 条」。 */
          limit,
          retentionDays,
        }, { headers: { "cache-control": "no-store" } });
      },
    });
  });

  syncFeatures();
}
