// Symbol.for 让 HMR 重新加载模块后仍能识别同一宿主服务上的包装。
export const LLM_WRAP_MARK = Symbol.for("dsh-auto-vision-bridge.resolveModelInfo");
/** 适配器层包装的标记：让池内模型真正能接收图片。 */
export const ADAPTER_WRAP_MARK = Symbol.for("dsh-auto-vision-bridge.adapterPrepareCall");

/**
 * 当前路由。
 *
 * **优先用 agent/pre-step payload 里的 modelSelection**：那是宿主本步捕获的
 * 权威选择（dsh-agent/runtime-types.ts 的 payload 声明），模型刚切过去时投影
 * 里可能还是旧值。sessionProjections.stateOf 已被宿主标 deprecated
 * （dsh-session-projection 内部注释），只在没有 payload 时作回退。
 */
export function currentRoute(agent, sessionProjections, selection) {
  if (typeof selection?.provider === "string" && typeof selection?.model === "string") {
    return { provider: selection.provider, model: selection.model, source: "step" };
  }
  let state;
  try { state = sessionProjections?.stateOf(agent?.session, "modelSelection"); } catch { /* 使用兼容回退 */ }
  const selected = state?.pending ?? state?.lastUsed;
  if (typeof selected?.provider === "string" && typeof selected?.model === "string") {
    return { provider: selected.provider, model: selected.model, source: state.pending ? "pending" : "lastUsed" };
  }
  const header = agent?.session?.requestHeader?.();
  const config = header?.config;
  if (typeof config?.model === "string") {
    return {
      provider: config.provider ?? agent?.options?.provider,
      model: config.model,
      source: "requestHeader",
    };
  }
  if (typeof agent?.options?.model === "string") {
    return { provider: agent.options.provider, model: agent.options.model, source: "agent.options" };
  }
  return { provider: undefined, model: undefined, source: "none" };
}

/** 模态判断只读取准入包装前的真实函数。 */
export function unwrappedResolveModelInfo(llm) {
  const marked = llm?.[LLM_WRAP_MARK];
  const fn = marked?.original ?? llm?.resolveModelInfo;
  return typeof fn === "function" ? fn.bind(llm) : undefined;
}

/** image=原生直发；text=显式文本路由；unknown=无法确认，不擅自识图。 */
export async function routeModality(llm, route, signal) {
  const resolve = unwrappedResolveModelInfo(llm);
  if (!resolve || typeof route?.provider !== "string" || typeof route?.model !== "string") return "unknown";
  try {
    const info = await resolve(route.provider, route.model, signal);
    const modalities = info?.inputModalities;
    if (!Array.isArray(modalities)) return "unknown";
    return modalities.includes("image") ? "image" : "text";
  } catch {
    return "unknown";
  }
}

/**
 * 图片上传准入：为什么必须包装 `llm.resolveModelInfo`。
 *
 * 调研宿主后的结论（2026-12）：宿主**没有**专门的上传准入 API。
 * `llm.resolveModelInfo` 返回的 `inputModalities` 是唯一的能力信息源，被至少
 * 五处「闸门」读取：
 *   - dsh-api-session-controller/src/commands.ts:353 —— 用户带图发消息的准入
 *     （不声明 image 就直接拒绝 MODEL_DOES_NOT_SUPPORT_IMAGES）；
 *   - dsh-tool-fs/src/read-image.ts:132 —— read_image 工具闸门；
 *   - dsh-acp/src/content.ts:76 —— ACP 客户端的图片内容；
 *   - dsh-cua/src/index.ts:124 —— 截图；mcp-client、compaction-basic 同理。
 *
 * 而真正发请求时，宿主按 **adapter 自己的** model 能力投影消息
 * （dsh-llm/src/index.ts:1120 的 projectImagesForTextModel，走
 * adapter.prepareCall，不经过这个公共方法），所以补 image 只是把闸门骗开，
 * 图片在发请求时照样被剥成占位符 —— 典型的「假放行」。
 *
 * 因此这里是一个**可取值的取舍**，由配置 `admission` 决定（index.js）：
 *
 *   - `all`（默认）：所有声明为文本的模型都补 image。这是「文本模型能发图」
 *     这个主功能的唯一保障 —— 用户在任何路由、任何会话（包括新会话第一张图）
 *     都能上传；代价是 read_image / ACP / CUA 也看到伪造能力（见上，假放行）。
 *   - `pool`：只给「池内路由 ∪ pre-step 观察到的接管路由」补。副作用小
 *     （池外闸门看到真实能力），但池外路由的新会话第一张图会在 pre-step
 *     之前被拒（准入发生在 pre-step 之前，dsh-api-session-controller 的 admit
 *     读 agent.model.current()），用户得先发一句话才放行。
 *
 * 缺省/非法值一律按 `all`：配置坏了不能把主功能弄没。
 *
 * 两种模式都保留两条底线：
 *   - 未声明 `inputModalities` 的模型不补（宿主本来就不拦，补了只会误导下游闸门）；
 *   - 原生已支持 image 的模型不动。
 */
const bridgedRoutes = new Set();
const ROUTE_SEP = "\u0000";

/**
 * 登记「这条路由由本插件接管转写，可以补图片准入」。
 *
 * 这是 `pool` 模式的两个名单来源之一：另一个是配置里的模型池（见 poolRouteKeys）。
 * 池不能省 —— 上传准入发生在 pre-step 之前，只靠这里事后登记会漏掉「新会话第一张图」；
 * 而 `all` 模式（默认）不看这两个名单，所有声明为文本的模型都补。
 */
export function markBridgedRoute(provider, model) {
  if (typeof provider !== "string" || !provider) return;
  if (typeof model !== "string" || !model) return;
  bridgedRoutes.add(`${provider}${ROUTE_SEP}${model}`);
}

/** 清空登记表：HMR / 测试用，避免上一份实例的路由残留。 */
export function clearBridgedRoutes() {
  bridgedRoutes.clear();
}

function isBridgedRoute(provider, model) {
  return bridgedRoutes.has(`${provider}${ROUTE_SEP}${model}`);
}

/**
 * 配置里模型池声明的路由键。
 *
 * 池条目是「用户配置的转写目标」：provider 或 model 为空的条目不参与派发
 * （见 pool.js 的 resolvePool），这里同样跳过 —— 半个条目不代表任何模型，
 * 拿它去补准入只会误导下游闸门。
 *
 * @param {object} config - 配置快照。
 * @returns {Set<string>} `provider\u0000model` 形式的键集合。
 */
export function poolRouteKeys(config) {
  const pool = Array.isArray(config?.pool) ? config.pool : [];
  const keys = new Set();
  for (const entry of pool) {
    const provider = typeof entry?.provider === "string" ? entry.provider.trim() : "";
    const model = typeof entry?.model === "string" ? entry.model.trim() : "";
    if (!provider || !model) continue;
    keys.add(`${provider}${ROUTE_SEP}${model}`);
  }
  return keys;
}

/**
 * 这条路由是否在配置的池里。
 *
 * 每次判定都现读配置：池是热更新的（设置页改完立刻生效），包装函数却只在
 * 装配时建一次。现读让「池变了」立刻对齐，不必重建包装；读到坏配置时按
 * 「不在池里」处理，宁可少补也不误放行。
 *
 * @param {(() => object)|null} readConfig - 读当前配置。
 * @param {string} provider - 提供方 id。
 * @param {string} model - 模型 id。
 * @returns {boolean} 是否命中池。
 */
function isPoolRoute(readConfig, provider, model) {
  if (typeof provider !== "string" || !provider.trim()) return false;
  if (typeof model !== "string" || !model.trim()) return false;
  let config;
  try {
    config = readConfig?.();
  } catch {
    return false;
  }
  try {
    return poolRouteKeys(config).has(`${provider.trim()}${ROUTE_SEP}${model.trim()}`);
  } catch {
    return false;
  }
}

/**
 * 把配置里的 `admission` 归一成两种已知取值。
 *
 * 缺省、非法值、读到坏配置时一律 `all` —— 这是主功能（文本模型能发图）的保障，
 * 不能因为配置里多了一个错字就让用户上传图片被宿主直接拒掉。
 *
 * @param {object} [config] - 配置快照。
 * @returns {"all"|"pool"} 准入模式。
 */
export function admissionModeOf(config) {
  return config?.admission === "pool" ? "pool" : "all";
}

/**
 * 现读当前准入模式。
 *
 * **不缓存**：包装函数只在第一次装配时建一次，配置却随时会热更新；每次判定都
 * 现读，`admission` 改了立刻生效，不需要重建 fiber（见 runtime.js 的 syncFeatures）。
 *
 * @param {(() => object)|null} readConfig - 读当前配置。
 * @returns {"all"|"pool"} 准入模式。
 */
function readAdmission(readConfig) {
  if (typeof readConfig !== "function") return "all";
  try {
    return admissionModeOf(readConfig());
  } catch {
    return "all";
  }
}

/**
 * 只补宿主的图片上传准入，补哪些路由由配置 `admission` 决定（见文件顶部注释）。
 * registration、adapter、prepareCall 一律不碰。
 * 多实例引用计数保证 HMR 幂等，最后一个 dispose 才恢复原函数。
 *
 * @param {object} llm - 宿主的 llm 服务（只读用它的 resolveModelInfo）。
 * @param {object} [logger] - 日志器。
 * @param {(() => object)|null} [getConfig] - 读当前配置；缺省按 `all` 处理。
 * @returns {() => void} dispose。
 */
export function installAutoImageAdmission(llm, logger, getConfig = null) {
  if (!llm || typeof llm.resolveModelInfo !== "function") {
    logger?.warn?.("[auto-vision-bridge] llm.resolveModelInfo 不可用，未安装图片准入");
    return () => {};
  }
  const owner = Symbol("auto-vision-bridge-owner");
  // 配置要现读：包装函数只在第一次装配时建，config 却随时会热更新
  // （admission 与 pool 都是现读，见 readAdmission / isPoolRoute）。
  const readConfig = typeof getConfig === "function" ? getConfig : null;
  let marker = llm[LLM_WRAP_MARK];
  if (!marker) {
    const raw = llm.resolveModelInfo;
    const original = raw.bind(llm);
    const wrapped = async (provider, model, signal) => {
      const info = await original(provider, model, signal);
      const modalities = info?.inputModalities;
      // 两条底线（两种模式都保留）：
      //   - 未声明模态说明宿主本来就不拦，补了只会误导下游闸门；
      //   - 原生视觉路由已经含 image，不用补。
      if (!info || !Array.isArray(modalities) || modalities.includes("image")) return info;
      // 准入模式现读：all 保主功能（所有文本路由都能上传），pool 只放行
      // 「池内 ∪ pre-step 观察到的」路由。缺省/非法一律 all（见 readAdmission）。
      const admission = readAdmission(readConfig);
      if (admission === "pool" && !isBridgedRoute(provider, model) && !isPoolRoute(readConfig, provider, model)) {
        return info;
      }
      return { ...info, inputModalities: [...modalities, "image"] };
    };
    marker = { raw, original, wrapped, owners: new Set() };
    llm[LLM_WRAP_MARK] = marker;
    llm.resolveModelInfo = wrapped;
  }
  marker.owners.add(owner);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    const live = llm[LLM_WRAP_MARK];
    if (live !== marker) return;
    marker.owners.delete(owner);
    if (marker.owners.size > 0) return;
    if (llm.resolveModelInfo === marker.wrapped) llm.resolveModelInfo = marker.raw;
    delete llm[LLM_WRAP_MARK];
  };
}

