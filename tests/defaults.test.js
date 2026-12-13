import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Config, resolveConfig } from "../index.js";
import { DEFAULT_PROMPT } from "../lib/vision-client.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));

/** 收集仓库里的运行时代码（不含测试与 node_modules），用于「依赖零引用」断言。 */
function runtimeSources() {
  const files = ["index.js", "client.js"];
  for (const name of readdirSync(join(ROOT, "lib"))) {
    if (name.endsWith(".js")) files.push(join("lib", name));
  }
  return files.map((rel) => ({ rel, text: readFileSync(join(ROOT, rel), "utf8") }));
}

/**
 * 默认值这一层最容易静默失效：改了 schema 里的 .default()，看着像改了，
 * 运行时却根本没套上。这一组测试把「默认值必须真的到达运行时」锁住。
 */

test("volatile schema 不填默认值——所以运行时必须走 resolveConfig", () => {
  // 这是本插件所有默认值问题的根源，写成测试免得以后有人把 resolveConfig 拆掉。
  assert.equal(Config({}).timeoutMs, undefined, "volatile 调用拿不到默认值");
  const resolved = resolveConfig({});
  assert.equal(resolved.timeoutMs, 180000);
});

test("resolveConfig({}) 给出完整的运行期默认值", () => {
  const config = resolveConfig({});
  // 视觉请求实测成功耗时 15.5s–117.2s，60s 会稳定卡掉大图。
  assert.equal(config.timeoutMs, 180000);
  // 视觉失败以超时为主，重试一次常能过。
  assert.equal(config.retries, 1);
  assert.equal(config.retryDelayMs, 500);
  assert.equal(config.maxConcurrent, 6);
  assert.equal(config.failureThreshold, 3);
  assert.equal(config.cooldownMs, 60000);
  assert.equal(config.enabled, true);
  assert.equal(config.prompt, DEFAULT_PROMPT);
  assert.deepEqual(config.pool, []);
  assert.equal(config.providerBridge, undefined, "桥接默认关闭");
});

test("截断配置已废弃：转写全文进上下文，不再落盘", () => {
  // 2026-11-10 起转写全文进会话事件，不再截断、不再落盘，
  // dumpThreshold / summaryLength 两个配置项随之删除。
  const config = resolveConfig({});
  assert.equal(config.dumpThreshold, undefined, "截断阈值配置已删除");
  assert.equal(config.summaryLength, undefined, "摘要长度配置已删除");
});

test("显式配置优先，未配的字段才补默认", () => {
  const config = resolveConfig({
    timeoutMs: 300000,
    retries: 0,
    pool: [{ provider: "c2a", model: "vision", priority: 1, maxConcurrent: 6 }],
  });
  assert.equal(config.timeoutMs, 300000);
  assert.equal(config.retries, 0, "显式 0 不能被默认值顶掉");
  assert.equal(config.pool.length, 1);
  assert.equal(config.pool[0].maxConcurrent, 6);
  assert.equal(config.pool[0].priority, 1);
});

test("池条目的子字段也有默认值", () => {
  const config = resolveConfig({ pool: [{ provider: "c2a", model: "vision" }] });
  assert.equal(config.pool[0].maxConcurrent, 1);
  assert.equal(config.pool[0].priority, 1);
});

test("默认提示词要求结构化转写、禁止复述任务、末尾给摘要", () => {
  // 复述任务的开头会被 stripModelPrelude 剥掉，等于白花 token。
  assert.match(DEFAULT_PROMPT, /不要复述任务/);
  // 表格不还原成表格，模型读到的行列关系就丢了。
  assert.match(DEFAULT_PROMPT, /Markdown 表格/);
  // 数字被「换算」「补零」过就不可引用。
  assert.match(DEFAULT_PROMPT, /原样照抄/);
  // 不确定就得标出来，不能让模型猜。
  assert.match(DEFAULT_PROMPT, /\[\?\]/);
  // 摘要落在末尾 —— 转写超阈值时摘要保留头尾，末尾这条正好保住。
  assert.match(DEFAULT_PROMPT, /摘要：/);
  assert.ok(DEFAULT_PROMPT.length < 500, "提示词别长到喧宾夺主");
});

/**
 * 清单契约：依赖、兼容矩阵与脚本。
 *
 * 这三样都不影响单次识图的行为，但会随宿主发版腐烂：
 * 枚举式 rc 列表每出一个 rc 就要手改一次，忘改的后果是插件被宿主判成不兼容而装不上；
 * 零 import 的依赖只会白占安装体积、拖长安装时间，还多一个供应链面。
 * 所以在这里把它们锁住。
 */

test("zod 零 import：不得出现在 dependencies 里", () => {
  // schema 全走 @deepseek-ai/schemastery；zod 写在这里但没人 import 过。
  assert.equal(manifest.dependencies?.zod, undefined, "zod 已无引用，不应再声明");
  const offenders = runtimeSources().filter(({ text }) => /from\s+["']zod["']|require\(["']zod["']\)/.test(text));
  assert.deepEqual(offenders.map((item) => item.rel), [], "有文件重新 import zod 了");
});

test("storage-domain 已由自管文件存储取代：不得出现在 peerDependencies 里", () => {
  // 0.5.0 起落盘改 lib/history-store.js 的 createFileStore，插件不再读它的 API。
  // 声明成 peer 会让宿主把它纳入兼容性校验，白白多一条会腐烂的版本约束。
  assert.equal(
    manifest.peerDependencies?.["@deepseek-ai/dsh-storage-domain"],
    undefined,
    "storage-domain 已无引用，不应再声明 peer",
  );
  const offenders = runtimeSources().filter(({ text }) => text.includes("@deepseek-ai/dsh-storage-domain"));
  assert.deepEqual(offenders.map((item) => item.rel), [], "有文件重新 import storage-domain 了");
});

test("兼容矩阵用区间而不是 rc 枚举", () => {
  // 宿主只读 engines.dsh 与 peerDependencies（dsh-app-boot/lib/index.js:1102-1123 的 unmetRequirements），
  // dsh.compatibility.dsh 不参与任何校验；它唯一的用途是可读性，
  // 写成枚举就每发一个 rc 都要改，且漏改一次就再也对不上。
  const compat = manifest.dsh?.compatibility?.dsh;
  assert.equal(typeof compat, "string");
  assert.doesNotMatch(compat, /\|\|/, "兼容范围不应是离散枚举的并集");
  // 0.3.0 适配：上界从 <0.3.0 放宽到 <0.4.0。
  // 宿主判定用 semver.satisfies(runtime, range, { includePrerelease: true })，
  // 实测 <0.3.0 在 includePrerelease 下已放过 0.3.0-rc.1，但会拒绝 0.3.0 正式版，
  // 所以放宽到 <0.4.0 才是「0.2.2 与 0.3.x 都收」的正确写法。
  assert.match(compat, /^>=0\.2\.2-rc\.1 <0\.4\.0$/, "应收敛成「0.2.2-rc.1 起、0.4.0 之前」一个区间");
  // dsh-* 的 peer 与它同风格：宿主对每个 @deepseek-ai/dsh-* peer 做同一套 semver 判定。
  const tools = manifest.peerDependencies?.["@deepseek-ai/dsh-tools"];
  assert.equal(tools, ">=0.2.2-rc.1 <0.4.0", "dsh-tools peer 应与 compatibility.dsh 同风格区间");
  // 不要顺手加 engines.dsh：宿主一旦看到它，就只认它、完全忽略 peer，
  // 而它的语义没有在本机宿主上实测过，赌错的后果是插件被判不兼容。
  assert.equal(manifest.engines?.dsh, undefined, "未实测的 engines.dsh 不要加");
});

test("npm run check 逐个语法校验 index/client/lib", () => {
  const check = manifest.scripts?.check;
  assert.equal(typeof check, "string", "缺少 npm run check");
  // node --check 一次只校验一个文件（实测多参数时后面的错误被静默忽略），
  // 所以脚本必须是「显式两次 + 循环拷 lib」的形状，不能是 node --check a b c。
  assert.match(check, /node --check index\.js/);
  assert.match(check, /node --check client\.js/);
  assert.match(check, /lib\//);
});
