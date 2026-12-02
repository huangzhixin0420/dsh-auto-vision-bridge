import test from "node:test";
import assert from "node:assert/strict";
import {
  admissionModeOf,
  clearBridgedRoutes,
  currentRoute,
  installAutoImageAdmission,
  markBridgedRoute,
  routeModality,
  unwrappedResolveModelInfo,
} from "../lib/route.js";
import { resolveConfig } from "../index.js";

test("路由选择 pending > lastUsed > requestHeader > agent.options", () => {
  const session = { requestHeader: () => ({ config: { provider: "header", model: "header-model" } }) };
  const agent = { session, options: { provider: "option", model: "option-model" } };
  const projections = (state) => ({ stateOf: () => state });
  assert.deepEqual(currentRoute(agent, projections({
    pending: { provider: "pending", model: "pending-model" },
    lastUsed: { provider: "last", model: "last-model" },
  })), { provider: "pending", model: "pending-model", source: "pending" });
  assert.deepEqual(currentRoute(agent, projections({
    pending: null,
    lastUsed: { provider: "last", model: "last-model" },
  })), { provider: "last", model: "last-model", source: "lastUsed" });
  assert.deepEqual(currentRoute(agent, projections(null)), {
    provider: "header", model: "header-model", source: "requestHeader",
  });
  assert.deepEqual(currentRoute({ options: agent.options }, projections(null)), {
    provider: "option", model: "option-model", source: "agent.options",
  });
  // pre-step payload 的 modelSelection 是本步权威路由，优先于投影里的 pending/lastUsed。
  assert.deepEqual(currentRoute(agent, projections({
    pending: { provider: "pending", model: "pending-model" },
    lastUsed: { provider: "last", model: "last-model" },
  }), { provider: "step", model: "step-model" }), {
    provider: "step", model: "step-model", source: "step",
  });
  // payload 缺字段时退回投影，不能让半截选择顶掉权威值。
  assert.deepEqual(currentRoute(agent, projections({
    pending: { provider: "pending", model: "pending-model" },
  }), { provider: "step" }), { provider: "pending", model: "pending-model", source: "pending" });
});

test("准入 admission=pool：只补本插件接管的路由，read_image 等闸门不再被放行", async () => {
  clearBridgedRoutes();
  const raw = async (_provider, model) => {
    if (model === "text") return { inputModalities: ["text"] };
    if (model === "native") return { inputModalities: ["text", "image"] };
    return {};
  };
  const registration = () => ({ adapter: { prepareCall() {} } });
  const llm = { resolveModelInfo: raw, registration };
  const dispose = installAutoImageAdmission(llm, undefined, () => ({ admission: "pool" }));
  assert.notStrictEqual(llm.resolveModelInfo, raw);
  assert.strictEqual(llm.registration, registration);

  // 未接管：文本路由保持纯文本 —— dsh-tool-fs 的 read_image、ACP 图片声明、
  // CUA 截图读到的都是真实能力，不会再被插件的包装误放行。
  assert.deepEqual((await llm.resolveModelInfo("p", "text")).inputModalities, ["text"]);

  // 接管之后才补：这是「用户给文本路由上传图片」唯一需要放行的那条准入。
  markBridgedRoute("p", "text");
  assert.deepEqual((await llm.resolveModelInfo("p", "text")).inputModalities, ["text", "image"]);

  // 原生视觉不用补；未声明模态说明宿主本来就不拦，补了只会误导下游闸门。
  assert.deepEqual((await llm.resolveModelInfo("p", "native")).inputModalities, ["text", "image"]);
  assert.deepEqual((await llm.resolveModelInfo("p", "unknown")), {});

  // 模态判断读的是未包装的真实声明：转写决策不受准入影响，不会自己把图当原生视觉直发。
  assert.equal(await routeModality(llm, { provider: "p", model: "text" }), "text");
  assert.equal(await routeModality(llm, { provider: "p", model: "native" }), "image");
  assert.equal(await routeModality(llm, { provider: "p", model: "unknown" }), "unknown");

  dispose();
  assert.strictEqual(llm.resolveModelInfo, raw);
  clearBridgedRoutes();
});

test("HMR 重复安装幂等，最后一个 dispose 恢复原函数并清理标记", async () => {
  const raw = async () => ({ inputModalities: ["text"] });
  const llm = { resolveModelInfo: raw };
  const disposeA = installAutoImageAdmission(llm);
  const wrapped = llm.resolveModelInfo;
  const originalA = unwrappedResolveModelInfo(llm);
  const disposeB = installAutoImageAdmission(llm);
  assert.strictEqual(llm.resolveModelInfo, wrapped);
  disposeA();
  disposeA(); // dispose 自身也幂等
  assert.strictEqual(llm.resolveModelInfo, wrapped);
  assert.equal(await routeModality(llm, { provider: "p", model: "m" }), "text");
  assert.strictEqual(unwrappedResolveModelInfo(llm) !== undefined, true);
  assert.strictEqual(typeof originalA, "function");
  disposeB();
  assert.strictEqual(llm.resolveModelInfo, raw);
});

/**
 * 准入探针：一个「文本模型只声明 text」的假 llm。
 *
 * 宿主的上传闸门读的就是这份声明，所以断言包装后的 `inputModalities` 是否含
 * image，等价于断言「这个路由能不能上传图片」。
 */
function admissionFixture(config) {
  const raw = async (_provider, model) => {
    if (model === "native") return { inputModalities: ["text", "image"] };
    if (model === "undeclared") return {};
    return { inputModalities: ["text"] };
  };
  const llm = { resolveModelInfo: raw };
  return { llm, raw, readConfig: () => config };
}

const POOL = [{ provider: "c2a", model: "vision", maxConcurrent: 1 }];

test("admission=all：池外文本路由（c2a/paid）也补 image，主功能不依赖池", async () => {
  clearBridgedRoutes();
  const config = { admission: "all", pool: POOL };
  const { llm } = admissionFixture(config);
  const dispose = installAutoImageAdmission(llm, undefined, () => config);
  try {
    // 池外的三条主会话路由：新会话第一张图必须能直接上传，不能要求先发一句话。
    for (const model of ["paid", "free", "subagent"]) {
      assert.deepEqual((await llm.resolveModelInfo("c2a", model)).inputModalities, ["text", "image"]);
    }
    // 池内同样补。
    assert.deepEqual((await llm.resolveModelInfo("c2a", "vision")).inputModalities, ["text", "image"]);
  } finally {
    dispose();
    clearBridgedRoutes();
  }
});

test("admission=pool：池外不补、池内补，pre-step 观察到的路由也补", async () => {
  clearBridgedRoutes();
  const config = { admission: "pool", pool: POOL };
  const { llm } = admissionFixture(config);
  const dispose = installAutoImageAdmission(llm, undefined, () => config);
  try {
    assert.deepEqual((await llm.resolveModelInfo("c2a", "paid")).inputModalities, ["text"]);
    assert.deepEqual((await llm.resolveModelInfo("c2a", "vision")).inputModalities, ["text", "image"]);
    markBridgedRoute("c2a", "free");
    assert.deepEqual((await llm.resolveModelInfo("c2a", "free")).inputModalities, ["text", "image"]);
    assert.deepEqual((await llm.resolveModelInfo("c2a", "subagent")).inputModalities, ["text"]);
  } finally {
    dispose();
    clearBridgedRoutes();
  }
});

test("缺省 admission（不写）按 all 处理：配置缺字段不影响发图", async () => {
  clearBridgedRoutes();
  const config = { pool: POOL };
  const { llm } = admissionFixture(config);
  const dispose = installAutoImageAdmission(llm, undefined, () => config);
  try {
    assert.deepEqual((await llm.resolveModelInfo("c2a", "paid")).inputModalities, ["text", "image"]);
    // 连 getConfig 都没有（老装配路径）也按 all 兜底。
    const bare = { resolveModelInfo: async () => ({ inputModalities: ["text"] }) };
    const disposeBare = installAutoImageAdmission(bare);
    try {
      assert.deepEqual((await bare.resolveModelInfo("c2a", "paid")).inputModalities, ["text", "image"]);
    } finally {
      disposeBare();
    }
  } finally {
    dispose();
    clearBridgedRoutes();
  }
});

test("非法 admission 值按 all 处理：配置写坏不能把主功能弄没", async () => {
  clearBridgedRoutes();
  const config = { admission: "bogus", pool: POOL };
  const { llm } = admissionFixture(config);
  const dispose = installAutoImageAdmission(llm, undefined, () => config);
  try {
    assert.deepEqual((await llm.resolveModelInfo("c2a", "paid")).inputModalities, ["text", "image"]);
    assert.equal(admissionModeOf(config), "all");
  } finally {
    dispose();
    clearBridgedRoutes();
  }
  // schema 层:写坏的 admission 不能让整份配置解析失败（否则插件装配就抛了，
  // 主功能跟着消失）。resolveConfig 按 all 兜底，读配置抛错时 readAdmission 也兜 all。
  assert.equal(resolveConfig({ admission: "bogus" }).admission, "all");
  assert.equal(resolveConfig({ admission: "all" }).admission, "all");
  assert.equal(resolveConfig({}).admission, "all", "缺省必须是 all");
  assert.equal(resolveConfig({ admission: "pool" }).admission, "pool");
  const broken = { resolveModelInfo: async () => ({ inputModalities: ["text"] }) };
  const disposeBroken = installAutoImageAdmission(broken, undefined, () => { throw new Error("坏配置"); });
  try {
    assert.deepEqual((await broken.resolveModelInfo("c2a", "paid")).inputModalities, ["text", "image"]);
  } finally {
    disposeBroken();
  }
});

test("原生支持 image 的模型与未声明 inputModalities 的模型，两种模式都不动", async () => {
  clearBridgedRoutes();
  for (const admission of ["all", "pool"]) {
    const config = { admission, pool: POOL };
    const { llm } = admissionFixture(config);
    const dispose = installAutoImageAdmission(llm, undefined, () => config);
    try {
      // 原生视觉：已是 ["text", "image"]，不重复追加入参，引用原样返回。
      const native = await llm.resolveModelInfo("c2a", "native");
      assert.deepEqual(native.inputModalities, ["text", "image"]);
      // 未声明模态：宿主本来就不拦，补了只会误导下游闸门（且会多出一个假 image）。
      assert.deepEqual(await llm.resolveModelInfo("c2a", "undeclared"), {});
    } finally {
      dispose();
      clearBridgedRoutes();
    }
  }
});

test("admission 热切换立即生效：包装只装一次，判定每次现读配置", async () => {
  clearBridgedRoutes();
  const config = { admission: "all", pool: POOL };
  const { llm } = admissionFixture(config);
  const dispose = installAutoImageAdmission(llm, undefined, () => config);
  try {
    const wrapped = llm.resolveModelInfo;
    assert.deepEqual((await llm.resolveModelInfo("c2a", "paid")).inputModalities, ["text", "image"]);
    config.admission = "pool";
    assert.deepEqual((await llm.resolveModelInfo("c2a", "paid")).inputModalities, ["text"]);
    // 池也现读：热改池后立刻对齐。
    config.pool = [{ provider: "c2a", model: "paid" }];
    assert.deepEqual((await llm.resolveModelInfo("c2a", "paid")).inputModalities, ["text", "image"]);
    config.admission = "all";
    assert.deepEqual((await llm.resolveModelInfo("c2a", "subagent")).inputModalities, ["text", "image"]);
    assert.strictEqual(llm.resolveModelInfo, wrapped, "热切换不能重建包装函数");
  } finally {
    dispose();
    clearBridgedRoutes();
  }
});
