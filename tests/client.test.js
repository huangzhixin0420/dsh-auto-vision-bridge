import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import vm from "node:vm";
import { BRIDGE_END, BRIDGE_START } from "../lib/markers.js";
import { attachment } from "./helpers.js";

/** 宿主快照 store 的深冻结行为：只有新对象能写，被冻结对象写入无效。 */
function deepFreeze(value) {
  if (value === null || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const key of Object.keys(value)) deepFreeze(value[key]);
  return Object.freeze(value);
}

function clientRequire(models, id, reactHooks) {
  if (id === "react/jsx-runtime") {
    const element = (type, props, key) => ({ type, props, key });
    return { jsx: element, jsxs: element };
  }
  if (id === "react") {
    // 识图历史页用到 useState/useEffect；测试里只提供最小替身。
    // 需要观察副作用（轮询定时器）的用例通过 reactHooks 覆盖。
    return reactHooks ?? {
      useState: (init) => [typeof init === "function" ? init() : init, () => {}],
      useEffect: () => {},
    };
  }
  if (id === "@deepseek-ai/dsh-client-ui-primitives") {
    class SettingsFormModel {
      constructor(scope, fields, secrets) {
        this.scope = scope;
        this.fields = fields;
        this.secrets = secrets;
        this.specs = new Map(fields.map((item) => [item.field, item]));
        models.push(this);
      }
      shell() {
        return { available: true, writable: true, dirty: false, invalid: false, saving: false, failed: false };
      }
      // 照抄宿主 SettingsFormModel.field()：字段没在注册列表里就抛
      // `plugin card has no field …`。旧 mock 对任何字段都返回空文本，
      // 于是「漏注册 historyRetentionDays」这种 P1 在测试里静默通过。
      field(name) {
        if (!this.specs.has(name)) throw new Error(`plugin card has no field ${name}`);
        return { text: String(this.scope.getSnapshot().value?.[name] ?? "") };
      }
      bind(project) {
        const store = {
          snapshot: project(),
          getSnapshot() { return this.snapshot; },
          // 宿主快照 store 会深冻结写入的值；草稿数组本体若被交给它，
          // 后续字段赋值会被静默吞掉（读取正常、写入无效）。
          set(value) { this.snapshot = deepFreeze(value); },
          subscribe() { return () => {}; },
        };
        return store;
      }
      actions() {
        return {
          edit: (name, text) => { this.scope.getSnapshot().value[name] = text; },
          resetField() {}, save() {}, discard() {},
        };
      }
      dispose() { this.disposed = true; }
    }
    return {
      SettingsFormModel,
      settingsTextField: (field) => ({ field }),
      settingsNumberField: (field) => ({ field, numeric: true }),
      SettingsForm() {}, SettingsValueField() {}, SettingsSecretField() {}, Switch() {},
    };
  }
  throw new Error(`未预期的客户端依赖：${id}`);
}

function settingsContext(overrides = {}) {
  const registrations = [];
  const writes = [];
  const mutates = [];
  const scope = {
    value: { enabled: true, pool: [] },
    getSnapshot() {
      return { value: this.value, user: {}, writable: true, revision: 1 };
    },
    async set(name, value) { writes.push([name, value]); this.value[name] = value; return true; },
    async mutate(ops) { mutates.push(ops); return true; },
  };
  const mirror = {
    getSnapshot: () => ({
      view: {
        namespaces: [{ ns: "auto-vision-bridge", secrets: [{ path: ["apiKey"], set: true }] }],
      },
    }),
  };
  const catalog = {
    ok: true,
    value: {
      groups: [
        {
          id: "c2a",
          name: "c2a (codingplan2api)",
          models: [
            { id: "vision", name: "c2a vision", inputModalities: ["text", "image"] },
            { id: "paid", name: "c2a paid", inputModalities: ["text"] },
          ],
        },
        {
          id: "other",
          name: "另一个提供方",
          models: [{ id: "vl", name: "视觉模型", inputModalities: ["text", "image"] }],
        },
      ],
      failures: [],
    },
  };
  // 0.3.0 形状：`remote.models` 是独立 cordis 服务（名字带点），经 ctx.get 取；
  // 传 overrides.modelsCatalog 即可模拟 0.3.0 客户端（此时 remote.session 不再有 modelCatalog）。
  const ctx = {
    disposers: [],
    effect(fn) { const dispose = fn(); this.disposers.push(dispose); return dispose; },
    get(name) { return name === "remote.models" ? overrides.modelsCatalog : undefined; },
    remote: {
      session: {
        async modelCatalog() { return catalog; },
      },
    },
    configForms: {
      get(name) { assert.equal(name, "auto-vision-bridge"); return scope; },
      describe() { return mirror; },
      whileServed(names, register) {
        assert.deepEqual([...names], ["auto-vision-bridge"]);
        return register(new Set(names));
      },
    },
    slots: {
      inject(_name, register) { return register(); },
      register(options, component) {
        registrations.push({ ...options, component });
        return () => {};
      },
    },
    ...overrides,
  };
  return { ctx, registrations, writes, mutates, scope };
}

async function loadClient(extra = {}) {
  const code = await readFile(new URL("../client.js", import.meta.url), "utf8");
  const models = [];
  let definition;
  const { reactHooks, ...sandboxExtra } = extra;
  const frames = [];
  const sandbox = {
    window: { __ModuleLoader__: { load(value) { definition = value; } } },
    document: { body: null },
    MutationObserver: class { observe() {} disconnect() {} },
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
    // 清理器的节流改成一帧（rAF）合批；沙箱里用 0ms 定时器冒充「下一帧」。
    // 帧句柄单独记账，用例才能断言「一帧只扫一次」和「卸载时撤销待执行帧」。
    requestAnimationFrame(callback) {
      const handle = setTimeout(() => { frames.pop(); callback(0); }, 0);
      frames.push(handle);
      return handle;
    },
    cancelAnimationFrame(handle) {
      const index = frames.indexOf(handle);
      if (index >= 0) frames.splice(index, 1);
      clearTimeout(handle);
    },
    // 客户端会挂 15 秒的取数兜底定时器；测试里必须 unref，
    // 否则用例跑完了还要陪着它等满 15 秒才退出。
    setTimeout(callback, ms) {
      const handle = setTimeout(callback, ms);
      if (typeof handle?.unref === "function") handle.unref();
      return handle;
    },
    clearTimeout,
    ...sandboxExtra,
  };
  vm.runInNewContext(code, sandbox, { filename: "client.js" });
  const exports = definition.factory((id) => clientRequire(models, id, reactHooks));
  return { exports, models, frames };
}

// 旧会话里已经落盘的转写块（带 START/END 标记）。
// 2026-11-10 起新消息不再带标记（转写独占一条事件、渲染成上下文卡片），
// 但历史消息仍在会话 log 里，浏览器端清理脚本仍要伺候它们。
function legacyMarked(body) {
  return `${BRIDGE_START}\n[附件：x.png]\n${body}\n${BRIDGE_END}`;
}

test("client 仅删除所有完整标记段，不多删前后用户文字", async () => {
  const { exports } = await loadClient();
  const clean = exports.__test.stripBridgedText;
  assert.equal(exports.__test.START, BRIDGE_START);
  assert.equal(exports.__test.END, BRIDGE_END);
  const one = legacyMarked("第一张");
  const two = legacyMarked("第二张");
  assert.equal(clean(`用户前文${one}用户中段${two}用户后文`), "用户前文用户中段用户后文");
  assert.equal(clean("普通 [auto-vision-bridge:start] 文本"), "普通 [auto-vision-bridge:start] 文本");
  const incomplete = `用户文字${BRIDGE_START}\n没有结束标记`;
  assert.equal(clean(incomplete), incomplete);
});

test("client 初次扫描覆盖刷新，MutationObserver 覆盖新增多文本块，且不创建图片预览", async () => {
  const marked = legacyMarked("隐藏");
  const nodes = [{ data: `前文${marked}后文` }];
  let observer;
  class FakeMutationObserver {
    constructor(callback) { this.callback = callback; observer = this; }
    observe(_target, options) { this.options = options; }
    disconnect() { this.disconnected = true; }
  }
  const document = {
    body: {},
    createTreeWalker() {
      let index = -1;
      return {
        currentNode: null,
        nextNode() {
          index++;
          while (index < nodes.length && !nodes[index].data.includes(BRIDGE_START)) index++;
          if (index >= nodes.length) return false;
          this.currentNode = nodes[index];
          return true;
        },
      };
    },
  };
  const { exports, frames } = await loadClient({
    document,
    MutationObserver: FakeMutationObserver,
    NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 },
  });
  const { ctx } = settingsContext();
  exports.apply(ctx);
  // 首帧也走 rAF 合批：刷新后的持久消息在下一帧内被剥掉，不必等 300ms。
  assert.equal(frames.length, 1, "首帧扫描应排在下一帧，而不是同步执行");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(nodes[0].data, "前文后文");
  assert.equal(observer.options.childList, true);
  assert.equal(observer.options.subtree, true);
  assert.equal(observer.options.characterData, true);

  nodes.push({ data: `甲${marked}乙${marked}丙` });
  // 流式输出一帧内会触发多次 mutation：必须合批，只扫一次。
  observer.callback();
  observer.callback();
  observer.callback();
  assert.equal(frames.length, 1, "同一帧内的连续变更只排一次扫描");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(nodes[1].data, "甲乙丙");

  // 卸载时必须撤销待执行帧，否则组件销毁后还会扫一棵已经没人管的树。
  nodes.push({ data: `丁${marked}戊` });
  observer.callback();
  assert.equal(frames.length, 1);
  ctx.disposers.at(-1)();
  assert.equal(frames.length, 0, "卸载必须撤销待执行帧");
  assert.equal(observer.disconnected, true);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(nodes[2].data, `丁${marked}戊`, "撤销后的帧不应再扫描");
});

/**
 * 构造贴近 DSH 真实结构的假 DOM：消息列里是附件行 + 气泡兄弟。
 *
 * 元素桩只提供客户端实际用到的那几个接口：textContent、children、
 * childNodes、appendChild、hasAttribute、getAttribute、setAttribute、querySelector。
 */
function buildBubbleDocument(specs) {
  const registry = new Map();
  const body = { children: [], childNodes: [] };
  const createElement = (tag) => {
    const element = {
      tagName: tag.toUpperCase(),
      children: [],
      childNodes: [],
      attributes: {},
      style: {},
      parentElement: null,
      get textContent() {
        return this.childNodes.map((node) => node.textContent ?? "").join("");
      },
      set textContent(value) {
        this.childNodes = [{ textContent: String(value) }];
      },
      appendChild(node) {
        this.childNodes.push(node);
        this.children.push(node);
        node.parentElement = this;
        return node;
      },
      hasAttribute(name) {
        return Object.prototype.hasOwnProperty.call(this.attributes, name);
      },
      getAttribute(name) {
        return this.hasAttribute(name) ? this.attributes[name] : null;
      },
      setAttribute(name, value) {
        this.attributes[name] = String(value);
      },
      querySelector(selector) {
        for (const child of this.children) {
          if (child.tagName === String(selector).toUpperCase()) return child;
          const found = child.querySelector?.(selector);
          if (found) return found;
        }
        return null;
      },
    };
    return element;
  };

  for (const spec of specs) {
    const column = createElement("div");
    const bubble = createElement("div");
    // 文本节点要挂在气泡下，客户端从它往上找气泡。
    // 客户端改的是 data，bubble 的 textContent 由它派生。
    const textNode = { data: spec.text, childNodes: [], children: [] };
    Object.defineProperty(textNode, "textContent", {
      get() { return this.data; },
      set(value) { this.data = String(value); },
    });
    bubble.appendChild(textNode);
    column.appendChild(bubble);
    if (spec.hasAttachments) {
      const row = createElement("div");
      row.setAttribute("data-message-attachments", "true");
      column.appendChild(row);
    }
    body.children.push(column);
    body.childNodes.push(column);
    registry.set(spec.name, { column, bubble, textNode });
  }

  // 客户端靠 TreeWalker 找文本节点；这里按深度优先吐出所有文本节点。
  const textNodes = [];
  const collect = (element) => {
    for (const child of element.childNodes ?? []) {
      if (!child || !Array.isArray(child.childNodes)) continue;
      if (child.childNodes.length === 0) {
        textNodes.push(child);
        continue;
      }
      collect(child);
    }
  };
  collect(body);
  const walker = () => {
    let index = 0;
    return {
      nextNode() {
        const node = textNodes[index];
        index += 1;
        return node ?? null;
      },
      get currentNode() { return textNodes[index - 1] ?? null; },
    };
  };

  // 客户端用的是 document.createTreeWalker(document.body, ...)。
  const document = {
    body,
    createTreeWalker: walker,
  };

  return {
    body,
    document,
    byName(name) { return registry.get(name); },
  };
}

test("仅图片消息的空气泡被隐藏，图片与用户文字气泡不受影响", async () => {
  const marked = legacyMarked("隐藏");
  const document = buildBubbleDocument([
    { name: "empty-bubble", text: marked, hasAttachments: true },
    { name: "text-bubble", text: `用户文字${marked}`, hasAttachments: true },
    { name: "no-attachment", text: marked, hasAttachments: false },
  ]);
  const { exports } = await loadClient({
    document: document.document,
    MutationObserver: class { observe() {} disconnect() {} },
  });
  const { ctx } = settingsContext();
  exports.apply(ctx);
  // 首帧扫描排在 rAF 上，剥标记与隐藏空气泡都在下一帧完成。
  await new Promise((resolve) => setTimeout(resolve, 0));

  const empty = document.byName("empty-bubble");
  assert.equal(empty.bubble.style.display, "none");
  assert.equal(empty.bubble.getAttribute("data-auto-vision-empty-bubble"), "true");
  // CSS 兜底：START 所在的 text 父元素剥空后加 hidden（不是 display:none），
  // 这样 React 重渲染把正文写回来时容器仍然不显示。
  assert.equal(empty.bubble.getAttribute("hidden"), "");

  const withText = document.byName("text-bubble");
  assert.notEqual(withText.bubble.style.display, "none");
  // 剥完还剩用户文字：绝不能给容器加 hidden，否则把用户的话一起藏了。
  assert.equal(withText.bubble.getAttribute("hidden"), null);
  assert.equal(withText.bubble.getAttribute("data-auto-vision-empty-bubble"), null);
  assert.equal(withText.bubble.textContent, "用户文字");

  // 没有附件行时不做任何隐藏，避免误伤助手消息或其他文本容器。
  const noAttachment = document.byName("no-attachment");
  assert.notEqual(noAttachment.bubble.style.display, "none");
});

test("顶层设置复用 auto-vision-bridge 配置，只保留模型池与并发/重试项", async () => {
  const { exports, models } = await loadClient();
  const { ctx, registrations, writes } = settingsContext();
  exports.apply(ctx);
  assert.deepEqual([...exports.inject], ["slots", "remote", "remote.session", "configForms"]);
  // 设置页 + 识图历史页（侧栏条目与独立主页面）。
  assert.deepEqual(registrations.map((item) => item.name), ["settings.section", "main", "sidebar.panellist"]);
  assert.equal(registrations[0].id, "auto-vision-bridge");
  assert.equal(registrations[0].label, "自动视觉桥接");
  assert.equal(registrations[1].key, "auto-vision-bridge-history");
  assert.equal(registrations[1].label, "识图历史");
  assert.equal(registrations[2].id, "auto-vision-bridge-history");
  assert.equal(registrations[2].label, "识图历史");

  assert.equal(models.length, 1);
  const model = models[0];
  assert.equal(model.scope, ctx.configForms.get("auto-vision-bridge"));
  const covered = [...model.fields.map((item) => item.field), ...model.secrets.map((item) => item.field), "enabled"];
  // 不再有端点、凭据与独立的视觉模型字段；
  // 截断配置也已删除（2026-11-10 起转写全文进会话事件，不再截断落盘）。
  assert.deepEqual(covered.sort(), [
    "cooldownMs", "enabled", "failureThreshold", "historyRetentionDays", "maxConcurrent",
    "maxImageBytes", "prompt", "retries", "retryDelayMs", "timeoutMs",
  ]);

  const face = registrations[0].inject();
  assert.equal(face.hooks.autoVision, registrations[0].inject().hooks.autoVision);
  face.setEnabled(false);
  // 不再有密钥字段：写入的只有开关。
  assert.deepEqual(writes, [["enabled", false]]);
  assert.equal(model.secrets.length, 0);

  const state = face.hooks.autoVision.getSnapshot();
  const tree = registrations[0].component({
    ...face,
    useAutoVision: (select) => select(state),
  });
  const nodes = [];
  function visit(node) {
    if (Array.isArray(node)) return node.forEach(visit);
    if (!node || typeof node !== "object") return;
    nodes.push(node);
    visit(node.props?.children);
  }
  visit(tree);
  assert.equal(nodes.find((node) => node.type === "h3")?.props.children, "自动视觉桥接");
  // 不再有独立的密钥控件与端点/视觉模型输入框。
  assert.equal(nodes.some((node) => node.type?.name === "SettingsSecretField"), false);
  // 8 个标量输入框（含识图历史保留天数）；提示词是独立的 textarea。
  // 截断阈值与摘要长度两个字段已删除（2026-11-10 起转写全文进会话事件）。
  assert.equal(nodes.filter((node) => node.type?.name === "SettingsValueField").length, 8);
  assert.equal(nodes.some((node) => node.props?.["data-auto-vision-prompt"] === true), true);

  ctx.disposers[0]();
  assert.equal(model.disposed, true);
});

test("模型池条目可自由增减，整组经 scope.mutate 写回", async () => {
  const { exports } = await loadClient();
  const { ctx, registrations, mutates } = settingsContext();
  exports.apply(ctx);
  const face = registrations[0].inject();

  // 加五个条目：条目数没有上限。
  for (let i = 0; i < 5; i++) face.addEntry("c2a", `model-${i}`);
  face.editEntry(0, "maxConcurrent", "3");
  face.removeEntry(0);

  const state = face.hooks.autoVision.getSnapshot();
  assert.equal(state.entries.length, 4);
  assert.equal(state.entries[0].provider, "c2a");
  assert.equal(state.entries[0].model, "model-1");
  assert.equal(state.poolDirty, true);

  await face.save();
  assert.equal(mutates.length, 1);
  const payload = JSON.parse(JSON.stringify(mutates[0]));
  assert.equal(payload[0].op, "set");
  assert.deepEqual(payload[0].path, ["pool"]);
  assert.equal(payload[0].value.length, 4);
  assert.deepEqual(Object.keys(payload[0].value[0]).sort(), ["maxConcurrent", "model", "priority", "provider"]);
});

test("池条目只接受来自模型目录的 provider 与模型，重复项不入池", async () => {
  const { exports } = await loadClient();
  const { ctx, registrations } = settingsContext();
  exports.apply(ctx);
  const face = registrations[0].inject();

  face.addEntry("c2a", "vision");
  face.addEntry("c2a", "vision");
  face.addEntry("", "vision");
  face.addEntry("c2a", "");
  const state = face.hooks.autoVision.getSnapshot();
  assert.equal(state.entries.length, 1);
  assert.equal(state.entries[0].provider, "c2a");
  assert.equal(state.entries[0].model, "vision");
});

test("模型目录按提供方分组，并标出每个模型的视觉能力", async () => {
  const { exports } = await loadClient();
  const { ctx, registrations } = settingsContext();
  exports.apply(ctx);
  const face = registrations[0].inject();

  face.loadCatalog();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const state = face.hooks.autoVision.getSnapshot();
  assert.equal(state.catalogStatus, "ready");
  const groups = state.catalogGroups;
  assert.equal(groups.length, 2);
  assert.equal(groups[0].id, "c2a");
  // 全部模型都列出，但标出视觉能力：vision 是视觉模型，paid 需要先声明模态。
  const c2aRows = groups[0].rows;
  assert.equal(c2aRows.map((m) => m.model).includes("paid"), true);
  assert.equal(c2aRows.find((m) => m.model === "vision").vision, true);
  assert.equal(c2aRows.find((m) => m.model === "paid").vision, false);
  // 已在池中的候选会被标记。
  face.addEntry("c2a", "vision");
  const after = face.hooks.autoVision.getSnapshot();
  const marked = after.catalogGroups[0].rows.find((m) => m.model === "vision");
  assert.equal(marked.selected, true);
});

test("池条目并发上限原样保留输入，非法值在落盘时回落为 1", async () => {
  const { exports } = await loadClient();
  const { ctx, registrations, mutates } = settingsContext();
  exports.apply(ctx);
  const face = registrations[0].inject();

  face.addEntry("c2a", "vision");
  // 数字框原样保留用户输入：清空后接着输入不会被拼成 "13"。
  face.editEntry(0, "maxConcurrent", "");
  assert.equal(face.hooks.autoVision.getSnapshot().entries[0].maxConcurrent, "");
  face.editEntry(0, "maxConcurrent", "4");
  assert.equal(face.hooks.autoVision.getSnapshot().entries[0].maxConcurrent, "4");
  // 落盘时才把非法或空值回落为 1。
  await face.save();
  assert.equal(mutates.at(-1)[0].value[0].maxConcurrent, 4);
});

test("池条目优先级原样保留输入，非法值在落盘时回落为 1", async () => {
  const { exports } = await loadClient();
  const { ctx, registrations, mutates } = settingsContext();
  exports.apply(ctx);
  const face = registrations[0].inject();

  face.addEntry("c2a", "vision");
  // 新条目默认优先级 1。
  assert.equal(face.hooks.autoVision.getSnapshot().entries[0].priority, 1);

  // 数字框原样保留用户输入，不当场回落。
  face.editEntry(0, "priority", "");
  assert.equal(face.hooks.autoVision.getSnapshot().entries[0].priority, "");
  face.editEntry(0, "priority", "3");
  assert.equal(face.hooks.autoVision.getSnapshot().entries[0].priority, "3");

  await face.save();
  assert.equal(mutates.at(-1)[0].value[0].priority, 3);
});

test("优先级非法值在落盘时回落为 1，且 dirty 判定包含优先级", async () => {
  const { exports } = await loadClient();
  const { ctx, registrations, mutates } = settingsContext();
  exports.apply(ctx);
  const face = registrations[0].inject();

  face.addEntry("c2a", "vision");
  face.editEntry(0, "priority", "0");
  assert.equal(face.hooks.autoVision.getSnapshot().poolDirty, true);

  await face.save();
  assert.equal(mutates.at(-1)[0].value[0].priority, 1);
});

test("识图历史展示层：短 id、图片名与数值格式化", async () => {
  const { exports } = await loadClient();
  const t = exports.__test;

  assert.equal(t.shortenSessionId("session-10b9ce26-3049-4863-8767-aaa5ad6a96ea"), "10b9ce26");
  assert.equal(t.shortenSessionId(""), "—");
  assert.equal(t.shortenSessionId(undefined), "—");
  assert.equal(t.shortenSessionId("a392b4b0"), "a392b4b0");

  assert.equal(t.imageLabelOf({ imageName: "photo.png", attachmentId: "sha256:abc" }), "photo.png");
  assert.equal(t.imageLabelOf({ imageName: "", attachmentId: "sha256:3f1628eb609f321d" }), "附件 3f1628eb");
  assert.equal(t.imageLabelOf({}), "(未命名)");

  assert.equal(t.formatDuration(0), "0 ms");
  assert.equal(t.formatDuration(850), "850 ms");
  assert.equal(t.formatDuration(1500), "1.50 s");
  assert.equal(t.formatDuration(-1), "—");
  assert.equal(t.formatPercent(0), "0.0%");
  assert.equal(t.formatPercent(0.727), "72.7%");
  assert.equal(t.formatPercent("x"), "—");

  assert.equal(t.HISTORY_ROWS, 20);
  assert.equal(t.HISTORY_ROUTE, "api/auto-vision-bridge.history");
  assert.equal(t.HISTORY_PANEL_ID, "auto-vision-bridge-history");
});


/**
 * 把 React 元素树摊平成节点数组，方便断言某个 type 的 props。
 * 只处理测试里用到的 jsx/jsxs 结果形态。
 */
function collectNodes(tree, out = []) {
  if (Array.isArray(tree)) {
    for (const item of tree) collectNodes(item, out);
    return out;
  }
  if (!tree || typeof tree !== "object") return out;
  out.push(tree);
  collectNodes(tree.props?.children, out);
  return out;
}

test("设置节的每个渲染字段都在 SettingsFormModel 注册列表里（宿主 spec() 对未知字段抛错）", async () => {
  const { exports, models } = await loadClient();
  const { ctx, registrations } = settingsContext();
  exports.apply(ctx);
  const model = models[0];

  // 先证明 mock 与宿主同构：未注册字段必须抛，否则本用例就是空转。
  assert.throws(() => model.field("historyRetentionDaysX"), /plugin card has no field/);
  // P1 回归：historyRetentionDays 之前只在渲染列表里、没进注册列表，
  // 宿主 spec() 一抛整个设置节就崩，编辑一次后再也保存不了。
  assert.equal(model.fields.some((item) => item.field === "historyRetentionDays"), true);

  const state = registrations[0].inject().hooks.autoVision.getSnapshot();
  // projection() 已经把所有注册字段都读了一遍；能走到这里说明没有漏注册。
  assert.equal(typeof state.historyRetentionDays?.text, "string");

  const tree = registrations[0].component({ ...registrations[0].inject(), useAutoVision: (select) => select(state) });
  const registered = new Set(model.fields.map((item) => item.field));
  const rendered = collectNodes(tree)
    .filter((node) => node.type?.name === "SettingsValueField")
    .map((node) => node.props.id);
  assert.equal(rendered.length, 8);
  for (const id of rendered) {
    // valueField 的 id 形如 auto-vision-timeoutMs，回推字段名后必须已注册。
    const field = String(id).replace(/^auto-vision-/, "");
    assert.equal(registered.has(field), true, `渲染字段 ${field} 未注册，宿主会抛 plugin card has no field`);
  }
});

test("样式只用宿主真实存在的设计 token", async () => {
  const code = await readFile(new URL("../client.js", import.meta.url), "utf8");
  // 这三个 token 在宿主（dsh-client-ui-theme / dsh-web-frontend）任何 CSS 里都不存在：
  // 引用它们等于背景透明、焦点环完全消失。
  for (const dead of [
    "var(--dsw-alias-background-primary",
    "var(--dsw-alias-background-secondary",
    "var(--dsw-alias-focus"
  ]) {
    assert.equal(code.includes(dead), false, `${dead}) 用的 token 未在宿主 CSS 中定义`);
  }
  // 真实存在且带 fallback 的替身。
  assert.ok(code.includes("var(--dsw-alias-bg-layer-1,"));
  assert.ok(code.includes("var(--dsw-alias-bg-layer-2,"));
  assert.ok(code.includes("var(--dsw-focus-ring-width,2px) solid var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary))"));
  // 旧的 :focus 简写没有走 focus-visible，鼠标点击也会留下焦点环。
  assert.equal(code.includes(".avb-prompt-input:focus{"), false);
});

test("模型池的优先级与并发上限数字框有唯一可访问名", async () => {
  const { exports } = await loadClient();
  const state = {
    writable: true,
    saving: false,
    entries: [
      { provider: "c2a", model: "vision", priority: 1, maxConcurrent: 2 },
      { provider: "c2a", model: "paid", priority: 3, maxConcurrent: 1 },
    ],
    catalogGroups: [],
    catalogStatus: "idle",
    catalogFailure: "",
  };
  const tree = exports.__test.PoolEditor({
    useAutoVision: (select) => select(state),
    addEntry() {},
    removeEntry() {},
    editEntry() {},
    loadCatalog() {},
    clearPool() {},
  });
  const nodes = collectNodes(tree);
  const inputs = nodes.filter((node) => node.type === "input");
  // 两个条目 × 两个数字框。
  assert.equal(inputs.length, 4);

  const labelled = new Set(nodes.filter((node) => node.type === "label").map((node) => node.props.htmlFor));
  const ids = inputs.map((node) => node.props.id);
  assert.equal(new Set(ids).size, 4, "数字框 id 必须唯一，否则 label 会指错条目");
  for (const node of inputs) {
    assert.equal(typeof node.props.id, "string");
    assert.ok(node.props.id.includes("-"), "id 必须带字段名与条目序号");
    assert.equal(labelled.has(node.props.id), true, `${node.props.id} 没有对应的 label`);
  }
  // 序号跟着条目走，池里多条目时不会串。
  assert.deepEqual(ids, [
    "avb-pool-priority-0",
    "avb-pool-limit-0",
    "avb-pool-priority-1",
    "avb-pool-limit-1",
  ]);
});

test("识图历史展示层：无耗时样本显示「—」，保留 0 天显示「永久保留」", async () => {
  const { exports } = await loadClient();
  const t = exports.__test;

  // 后端没有样本时给 null；Number(null) 是 0，旧实现会显示成「0 ms」。
  assert.equal(t.formatDuration(null), "—");
  assert.equal(t.formatDuration(undefined), "—");
  assert.equal(t.formatDuration(0), "0 ms");

  assert.equal(t.retentionText({ retentionDays: 0 }), "每张图一条记录，永久保留");
  assert.equal(t.retentionText({ retentionDays: 7 }), "每张图一条记录，保留 7 天");
  assert.equal(t.retentionText({}), "每张图一条记录，保留若干天");
  assert.equal(t.retentionText(null), "每张图一条记录，保留若干天");

  assert.equal(t.HISTORY_TIMEOUT_MS, 15000);
  assert.equal(t.HISTORY_POLL_MS, 30000);
  assert.equal(t.formatClock(0), "—");
  assert.equal(t.formatClock(new Date(2024, 0, 2, 3, 4, 5).getTime()), "03:04:05");
});

test("识图历史首帧是「读取中」而不是「暂无识图记录」", async () => {
  const { exports } = await loadClient();
  const source = exports.__test.createHistorySource({ timeoutMs: 50 });
  // 浏览器首帧：还没发起请求，但也不能先报空表。
  const first = source.getSnapshot();
  assert.equal(first.snapshot, null);
  assert.equal(first.error, null);
  assert.equal(first.loading, true);
  assert.equal(first.updatedAt, 0);
  source.dispose();
});

test("识图历史取数超时置错误态并解锁重试，旧的那轮结果被丢弃", async () => {
  const pending = [];
  const makeFetch = () => (url, options) => new Promise((resolve, reject) => {
    const signal = options?.signal;
    const entry = { url, signal, resolve, reject };
    pending.push(entry);
    if (signal?.aborted) {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
      return;
    }
    signal?.addEventListener?.("abort", () => {
      const error = new Error("aborted");
      error.name = "AbortError";
      reject(error);
    });
  });

  const { exports } = await loadClient({ fetch: makeFetch(), AbortController });
  const source = exports.__test.createHistorySource({ timeoutMs: 10 });

  source.load();
  assert.equal(source.getSnapshot().loading, true);
  await new Promise((resolve) => setTimeout(resolve, 30));

  const timedOut = source.getSnapshot();
  assert.equal(timedOut.loading, false, "超时后必须解锁刷新按钮");
  assert.equal(timedOut.snapshot, null);
  assert.match(timedOut.error, /超时/, "超时必须落到错误态，不能静默留着读取中");

  // 超时后可以再来一轮：这是「解锁」的实际含义。
  pending.length = 0;
  source.load();
  assert.equal(source.getSnapshot().loading, true);
  pending[0].resolve({ ok: true, json: async () => ({ summary: { total: 1 }, records: [] }) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  const recovered = source.getSnapshot();
  assert.equal(recovered.error, null);
  assert.equal(recovered.loading, false);
  assert.equal(recovered.snapshot.summary.total, 1);
  assert.ok(recovered.updatedAt > 0, "成功一轮要记下更新时刻");

  // 上一轮晚到的结果不能再覆盖新数据。
  source.load();
  const stale = pending.at(-1);
  await new Promise((resolve) => setTimeout(resolve, 0));
  source.load();
  const fresh = pending.at(-1);
  fresh.resolve({ ok: true, json: async () => ({ summary: { total: 9 }, records: [] }) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  stale.resolve({ ok: true, json: async () => ({ summary: { total: 2 }, records: [] }) });
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(source.getSnapshot().snapshot.summary.total, 9, "作废的那轮结果必须被丢弃");
  source.dispose();
});

test("识图历史页面：刷新按钮、更新时刻与截断提示", async () => {
  const { exports } = await loadClient();
  const records = Array.from({ length: 25 }, (_, index) => ({
    time: 1700000000000 + index,
    sessionId: "session-abcdef12-0000",
    provider: "c2a",
    model: "vision",
    ok: true,
    durationMs: 10
  }));
  const state = {
    snapshot: {
      summary: { total: 25, successRate: 1, failed: 0, avgDurationMs: null, cacheRate: 0, models: [] },
      records,
      retentionDays: 0
    },
    error: null,
    loading: false,
    updatedAt: new Date(2024, 0, 2, 3, 4, 5).getTime()
  };
  let refreshed = 0;
  const tree = exports.__test.HistoryPage({
    useHistory: () => state,
    refresh: () => { refreshed += 1; }
  });
  const nodes = collectNodes(tree);

  const refreshButton = nodes.find((node) => node.type === "button" && node.props["data-avbhist-refresh"] === true);
  assert.ok(refreshButton, "标题行必须有刷新按钮");
  assert.equal(refreshButton.props.disabled, false);
  refreshButton.props.onClick();
  assert.equal(refreshed, 1);

  const stamp = nodes.find((node) => String(node.props?.className).includes("avbhist-stamp"));
  assert.equal(stamp.props.children, "更新于 03:04:05");
  // 保留 0 天不能显示成「保留 0 天」。
  assert.equal(nodes.find((node) => String(node.props?.className).includes("avbhist-desc")).props.children,
    "每张图一条记录，永久保留");

  // 默认只渲染 20 行明细，并在下方说清被截断。
  const table = nodes.find((node) => node.type?.name === "HistoryTable");
  assert.equal(table.props.rows.length, 20);
  const count = nodes.find((node) => String(node.props?.className).includes("avbhist-rowsCount"));
  assert.equal(count.props.children, "仅显示最近 20 条 / 共 25 条");
  const showAll = nodes.find((node) => node.type === "button" && node.props["data-avbhist-showall"] === "true");
  assert.ok(showAll, "被截断时必须提供「显示全部」");
  assert.equal(showAll.props.children, "显示全部");
  // 没有耗时样本时不能显示「0 ms」。
  assert.equal(nodes.filter((node) => node.props?.label === "平均耗时")[0].props.value, "—");
});

test("识图历史页面卸载时清掉 30 秒轮询定时器", async () => {
  const intervals = [];
  const cleared = [];
  const effects = [];
  const { exports } = await loadClient({
    setInterval(handler, ms) {
      const handle = { handler, ms };
      intervals.push(handle);
      return handle;
    },
    clearInterval(handle) { cleared.push(handle); },
    // 取数挂在 pending 上即可：本用例只关心轮询与清理。
    fetch: () => new Promise(() => {}),
    AbortController,
    reactHooks: {
      useState: (init) => [typeof init === "function" ? init() : init, () => {}],
      useEffect(fn) { effects.push(fn()); }
    }
  });
  const { ctx, registrations } = settingsContext();
  exports.apply(ctx);

  const history = registrations.find((item) => item.name === "main");
  const useHistory = history.inject().useHistory;
  const state = useHistory();
  assert.equal(state.loading, true, "首帧应处于读取中");

  assert.equal(intervals.length, 1, "页面挂载后只挂一个轮询定时器");
  assert.equal(intervals[0].ms, 30000);

  // 卸载：定时器必须被清掉，同时在途请求也要作废。
  effects[0]();
  assert.deepEqual(cleared, [intervals[0]], "卸载必须清掉自己的轮询定时器");
});


test("已脱离文档的文本节点不写入，交给 React 自己收尾", async () => {
  const marked = legacyMarked("隐藏");
  // 流式输出时 text node 可能刚被 React 创建、还没挂进文档：
  // 写它的 data 只会被下一次重渲染覆盖，还可能和 React 的内部状态打架。
  const nodes = [{ data: `前文${marked}后文`, isConnected: false }];
  const document = {
    body: {},
    createTreeWalker() {
      let index = -1;
      return {
        currentNode: null,
        nextNode() {
          index += 1;
          while (index < nodes.length && !nodes[index].data.includes(BRIDGE_START)) index += 1;
          if (index >= nodes.length) return false;
          this.currentNode = nodes[index];
          return true;
        },
      };
    },
  };
  const { exports } = await loadClient({ document, NodeFilter: { SHOW_TEXT: 4, FILTER_ACCEPT: 1, FILTER_REJECT: 2 } });
  const { ctx } = settingsContext();
  exports.apply(ctx);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(nodes[0].data, `前文${marked}后文`, "脱离文档的节点必须原样留着");
  ctx.disposers.at(-1)();
});


test("模型目录读取挂死时超时置错误态并解锁刷新按钮", async () => {
  const timers = [];
  const { exports } = await loadClient({
    setTimeout(callback, ms) {
      const handle = { callback, ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeout(handle) { if (handle) handle.cleared = true; },
  });
  const { ctx, registrations } = settingsContext();
  // 目录读取永不 resolve：旧实现会让 catalogStatus 永远停在 loading，
  // 「刷新模型目录」按钮从此点不动。
  ctx.remote.session.modelCatalog = () => new Promise(() => {});
  exports.apply(ctx);

  const face = registrations[0].inject();
  assert.equal(face.hooks.autoVision.getSnapshot().catalogStatus, "loading");
  // 重复 inject 不应再发一次请求：判重入看在途标记。
  registrations[0].inject();

  const timer = timers.find((item) => item.ms === 15000 && !item.cleared);
  assert.ok(timer, "目录读取必须挂 15 秒兜底定时器");
  timer.callback();

  const timedOut = face.hooks.autoVision.getSnapshot();
  assert.equal(timedOut.catalogStatus, "error", "超时必须落到错误态，否则按钮永久禁用");
  assert.match(timedOut.catalogFailure, /超时/);

  // 超时后允许重试：在途标记已清空。
  ctx.remote.session.modelCatalog = async () => ({
    ok: true,
    value: { groups: [{ id: "c2a", name: "c2a", models: [{ id: "vision", name: "vision", inputModalities: ["image"] }] }], failures: [] },
  });
  face.loadCatalog();
  assert.equal(face.hooks.autoVision.getSnapshot().catalogStatus, "loading");
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const recovered = face.hooks.autoVision.getSnapshot();
  assert.equal(recovered.catalogStatus, "ready");
  assert.equal(recovered.catalogGroups.length, 1);
});

test("0.3.0：优先走 remote.models.catalog（models/catalog RPC）", async () => {
  let modelsCalls = 0;
  const { exports } = await loadClient();
  const modelsCatalog = {
    catalog() {
      modelsCalls += 1;
      return Promise.resolve({
        ok: true,
        value: {
          groups: [{ id: "c2a", name: "c2a", models: [{ id: "vision-030", name: "v", inputModalities: ["image"] }] }],
          failures: [],
        },
      });
    },
  };
  const { ctx, registrations } = settingsContext({ modelsCatalog });
  // 0.3.0 的 remote.session 没有 modelCatalog 了：留着一条会抛的实现，
  // 确保走的确实是新通道而不是旧通道。
  ctx.remote.session.modelCatalog = () => { throw new Error("0.3.0 已移除 session.modelCatalog"); };
  exports.apply(ctx);
  const face = registrations[0].inject();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const snapshot = face.hooks.autoVision.getSnapshot();
  assert.equal(modelsCalls, 1, "0.3.0 上应调 remote.models.catalog");
  assert.equal(snapshot.catalogStatus, "ready");
  // 投影里 catalogGroups 是「候选行」形态：{ id, name, rows:[{provider,model,vision}] }。
  assert.equal(snapshot.catalogGroups[0].rows[0].model, "vision-030");
});

test("0.2.2：remote.models 缺失时退回 remote.session.modelCatalog", async () => {
  const { exports } = await loadClient();
  const { ctx, registrations } = settingsContext();
  assert.equal(ctx.get("remote.models"), undefined, "0.2.2 上 ctx.get('remote.models') 返回 undefined");
  exports.apply(ctx);
  const face = registrations[0].inject();
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  const snapshot = face.hooks.autoVision.getSnapshot();
  assert.equal(snapshot.catalogStatus, "ready");
  assert.equal(snapshot.catalogGroups[0].id, "c2a");
});
