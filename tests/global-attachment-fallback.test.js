import test, { after, before } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadAttachmentById, sniffMediaType } from "../lib/image-source.js";
import { testConfig } from "./helpers.js";

/**
 * 全局对象库回落：宿主把附件按 sha256 落在
 * ~/.dsh/attachments/v1/objects/<前2位>/<完整hex>，跨会话、跨重启都在。
 * 只查会话的话，换个会话就再也看不到旧图（实测踩过）。
 *
 * 这里必须 hermetic：库路径由 homedir() 解析，所以把 HOME 指到临时目录、
 * 自己造一个假对象再断言。早先写死真实库并「空库就 skip」，结果同一份测试
 * 在装了图的机器上跑一套、在干净机器/CI 上跑另一套（直接跳过），既不可复现，
 * 也会读到用户真实附件。做法与 tests/attachment-prefix.test.js 对齐。
 */
let sandbox;
let originalHome;
let objectsDir;

/** 假对象内容：只要 PNG 文件头能被 sniffMediaType 认成 image/png 就够了。 */
const PNG = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("avb-global-object"),
]);

/** 造进全局库的那个对象：完整 64 位小写 hex。 */
const HEX = "b72ce640f2d6b6762efa429866ca7c8d560a1eba6e60fed2b1ba8eb809c67602";

/** 同样是完整 ID，但全局库里没有这个对象。 */
const ABSENT_HEX = "0123456789abcdef".repeat(4);

/** 全局库里放一个「不是图片」的对象：回落只认图片，必须拒绝它。 */
const NOT_IMAGE_HEX = "c3".repeat(32);

/** 往全局对象库写一个对象（<前2位>/<完整hex>）。 */
function putObject(hex, data) {
  const bucket = join(objectsDir, hex.slice(0, 2));
  mkdirSync(bucket, { recursive: true });
  writeFileSync(join(bucket, hex), data);
}

before(() => {
  originalHome = process.env.HOME;
  sandbox = mkdtempSync(join(tmpdir(), "avb-global-attachment-"));
  process.env.HOME = sandbox;
  // 库目录形状与宿主一致：$HOME/.dsh/attachments/v1/objects/<前2位>/<完整hex>
  objectsDir = join(sandbox, ".dsh", "attachments", "v1", "objects");
  putObject(HEX, PNG);
  putObject(NOT_IMAGE_HEX, Buffer.from("这不是图片"));
});

after(() => {
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
  if (sandbox) rmSync(sandbox, { recursive: true, force: true });
});

const emptySession = { id: "session-empty", events: [] };

test("会话里没有时从全局对象库补读（完整 ID）", async () => {
  // 先确认假对象确实是「图片」，否则下面的回落断言不成立。
  assert.equal(sniffMediaType(PNG), "image/png");
  const got = await loadAttachmentById({}, emptySession, `sha256:${HEX}`, testConfig());
  assert.equal(got.attachmentId, `sha256:${HEX}`);
  assert.equal(got.mediaType, "image/png");
  assert.deepEqual(got.data, PNG);
});

test("全局库里不是图片的对象不会被当成附件读回来", async () => {
  await assert.rejects(
    () => loadAttachmentById({}, emptySession, `sha256:${NOT_IMAGE_HEX}`, testConfig()),
    /未找到图片附件/,
  );
});

test("会话里没有时，短前缀被直接拒绝（不猜前缀，避免静默读错图）", async () => {
  await assert.rejects(
    () => loadAttachmentById({}, emptySession, `sha256:${HEX.slice(0, 8)}`, testConfig()),
    /不完整/,
  );
});

test("全局库里也没有时报「未找到」", async () => {
  await assert.rejects(
    () => loadAttachmentById({}, emptySession, `sha256:${ABSENT_HEX}`, testConfig()),
    /未找到图片附件/,
  );
});

test("非十六进制 ID 不会被当成路径去扫", async () => {
  // 不完整 / 非 hex 一律在进入文件系统之前被拒，永远走不到拼路径那一步。
  await assert.rejects(
    () => loadAttachmentById({}, emptySession, "sha256:../../etc/passwd", testConfig()),
    /不完整/,
  );
  // 长度补齐但含非 hex 字符的，也不能被拼成路径。
  await assert.rejects(
    () => loadAttachmentById({}, emptySession, `sha256:${"z".repeat(64)}`, testConfig()),
    /不完整/,
  );
});
