import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileStore, defaultHistoryDir, legacyHistoryDir } from "../lib/history-store.js";

/**
 * 文件存储是识图历史的落盘层，替代了 DSH 的 storageDomain。
 *
 * 换掉的动机：storageDomain 每次 put 都 emit("domain/changed")，前端收到会重渲染
 * 消息列表，图片组件被重建、重新 createObjectURL，用户看到「整张图闪一下」。
 * 因此这里必须保证：写入只碰文件，不产生任何事件（也没有事件可产生）。
 *
 * 代价是自己实现 storageDomain 原本自带的两件事：原子写、坏记录隔离。下面的
 * 用例就是盯这两点。
 */

async function withStore(fn) {
  const dir = await mkdtemp(join(tmpdir(), "avb-store-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const sample = (overrides = {}) => ({
  time: 1700000000000,
  provider: "c2a",
  model: "vision",
  ok: true,
  error: "",
  durationMs: 1234,
  cached: false,
  attachmentId: "sha256:abc",
  imageName: "a.png",
  source: "bridge",
  sessionId: "s1",
  attempt: 1,
  ...overrides,
});

test("文件存储：写入后可读回，落盘格式与 storageDomain 时代一致", async () => {
  await withStore(async (dir) => {
    const store = createFileStore({ dir });
    await store.put("1700000000000-abc", sample());
    const names = await readdir(dir);
    assert.deepEqual(names, ["1700000000000-abc.json"]);
    const raw = JSON.parse(await readFile(join(dir, "1700000000000-abc.json"), "utf8"));
    assert.equal(raw.version, 1);
    assert.equal(raw.record.model, "vision");

    const got = await store.get("1700000000000-abc");
    assert.equal(got.provider, "c2a");
    const rows = await store.entries();
    assert.equal(rows.length, 1);
    assert.equal(rows[0][0], "1700000000000-abc");
  });
});

test("文件存储：写到一半不留残骸（先写 .tmp 再 rename）", async () => {
  await withStore(async (dir) => {
    const store = createFileStore({ dir });
    await store.put("1700000000001-tmp", sample());
    // 成功后不应留下 .tmp 文件，且读目录只看到正式的 .json。
    const names = await readdir(dir);
    assert.deepEqual(names, ["1700000000001-tmp.json"]);
  });
});

test("文件存储：坏文件只跳过该条，不影响其他记录", async () => {
  await withStore(async (dir) => {
    const store = createFileStore({ dir });
    await store.put("1700000000002-ok1", sample({ model: "good" }));
    // 半截 JSON：模拟写到一半断电
    await writeFile(join(dir, "1700000000003-bad.json"), '{"version":1,"record":{"time":', "utf8");
    // 字段缺失：没有 time
    await writeFile(join(dir, "1700000000004-nokey.json"), JSON.stringify({ version: 1, record: { model: "x" } }), "utf8");

    const rows = await store.entries();
    assert.equal(rows.length, 1);
    assert.equal(rows[0][1].model, "good");
  });
});

test("文件存储：只读目录里的旧数据也能读到，且写只落到主目录", async () => {
  await withStore(async (dir) => {
    const legacy = await mkdtemp(join(tmpdir(), "avb-legacy-"));
    try {
      await writeFile(
        join(legacy, "1600000000000-old.json"),
        JSON.stringify({ version: 1, record: sample({ time: 1600000000000, model: "legacy" }) }),
        "utf8",
      );
      const store = createFileStore({ dir, readDirs: [legacy] });
      const rows = await store.entries();
      assert.equal(rows.length, 1);
      assert.equal(rows[0][1].model, "legacy");

      await store.put("1700000000005-new", sample({ model: "fresh" }));
      assert.deepEqual(await readdir(dir), ["1700000000005-new.json"]);
      assert.deepEqual(await readdir(legacy), ["1600000000000-old.json"]);
    } finally {
      await rm(legacy, { recursive: true, force: true });
    }
  });
});

test("文件存储：拒绝含路径成分的键，不会写到目录外", async () => {
  await withStore(async (dir) => {
    const store = createFileStore({ dir });
    await assert.rejects(() => store.put("../../etc/passwd", sample()), /非法记录键/);
    assert.equal(await store.get("../../etc/passwd"), undefined);
    assert.equal(await store.delete("../../etc/passwd"), false);
  });
});

test("文件存储：不存在的主目录被自动创建，删除返回是否真的删掉", async () => {
  await withStore(async (dir) => {
    const nested = join(dir, "deep", "history");
    const store = createFileStore({ dir: nested });
    await store.put("1700000000006-new", sample());
    assert.equal((await store.entries()).length, 1);
    assert.equal(await store.delete("1700000000006-new"), true);
    assert.equal(await store.delete("1700000000006-new"), false);
    assert.equal((await store.entries()).length, 0);
  });
});

test("目录常量指向插件自己的地盘，旧目录只读兼容", () => {
  assert.match(defaultHistoryDir(), /\/\.dsh\/auto-vision-bridge\/history$/);
  assert.match(legacyHistoryDir(), /\/\.dsh\/storages\/auto_vision_bridge\/events$/);
});

test("文件存储：cleanupTemps 清掉写失败残留的 .json.tmp（主目录与旧目录都扫）", async () => {
  await withStore(async (dir) => {
    const legacy = await mkdtemp(join(tmpdir(), "avb-legacy-tmp-"));
    try {
      const store = createFileStore({ dir, readDirs: [legacy] });
      await store.put("1700000000010-ok", sample());
      // 模拟写入中断/磁盘满留下的残骸：它们不是合法记录，entries() 看不见。
      await writeFile(join(dir, "1700000000011-dead.json.tmp"), '{"version":1,"record":{"time":', "utf8");
      await writeFile(join(legacy, "1600000000012-dead.json.tmp"), "半截", "utf8");

      assert.equal((await store.entries()).length, 1, "残骸不应出现在 entries() 里");
      const removed = await store.cleanupTemps();
      assert.equal(removed, 2);
      assert.deepEqual(await readdir(dir), ["1700000000010-ok.json"]);
      assert.deepEqual(await readdir(legacy), []);
    } finally {
      await rm(legacy, { recursive: true, force: true });
    }
  });
});

test("文件存储：读端校验 version —— 过新跳过并 warn，缺失按 legacy 兼容读", async () => {
  await withStore(async (dir) => {
    const warnings = [];
    const store = createFileStore({ dir, onWarn: (message) => warnings.push(message) });
    // 正常版本。
    await writeFile(
      join(dir, "1700000000020-v1.json"),
      JSON.stringify({ version: 1, record: sample({ time: 1700000000020 }) }),
      "utf8",
    );
    // 未来版本：字段含义未知，必须跳过而不是猜。
    await writeFile(
      join(dir, "1700000000021-future.json"),
      JSON.stringify({ version: 99, record: sample({ time: 1700000000021 }) }),
      "utf8",
    );
    // 缺 version 的 legacy 文件：生产数据里存在，必须还能读。
    await writeFile(
      join(dir, "1600000000022-legacy.json"),
      JSON.stringify({ record: sample({ time: 1600000000022, model: "legacy" }) }),
      "utf8",
    );

    const rows = await store.entries();
    assert.deepEqual(rows.map(([key]) => key), ["1700000000020-v1", "1600000000022-legacy"]);
    assert.equal(rows[1][1].model, "legacy");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /版本过新.*99/);
    // 单条 get 也要按同样的规则跳过未知版本。
    assert.equal(await store.get("1700000000021-future"), undefined);
  });
});

test("文件存储：并发批量读保持顺序稳定（time 降序）", async () => {
  await withStore(async (dir) => {
    const store = createFileStore({ dir });
    const base = 1700000000000;
    // 故意把时间戳打乱写入，读取结果必须按 time 降序，与写入顺序/完成顺序无关。
    const times = Array.from({ length: 40 }, (_, index) => base + index);
    const shuffled = [...times].sort(() => Math.random() - 0.5);
    await Promise.all(shuffled.map((time) => store.put(`${time}-k`, sample({ time }))));
    const rows = await store.entries();
    assert.equal(rows.length, 40);
    assert.deepEqual(rows.map(([, record]) => record.time), [...times].reverse());
  });
});
