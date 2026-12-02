// 识图历史的文件存储。
//
// 为什么不用 DSH 的 storageDomain：
//   storageDomain 每次 put 都会 ctx.emit("domain/changed")，前端收到就重渲染
//   消息列表，图片组件被销毁重建、重新 createObjectURL、浏览器重新解码——
//   用户看到的就是「转写完成后整张图闪一下」。实测：跳过写历史后 2 秒内
//   图片 DOM 变化次数从 1 降到 0。所以改成本模块直接落盘，不触发任何事件。
//
// 落盘格式（与 storageDomain 时代一致，可混读）：
//   { "version": 1, "record": { time, provider, model, ... } }
//   - 缺 version 的是更早的老文件，格式相同，按 legacy 兼容读；
//   - version > STORE_VERSION 的属于未来版本，跳过并 warn（不崩）；
//   - 读不出 JSON、缺 time 的坏文件只跳过该条，不影响其他记录。
//
// 原子性与持久性（storageDomain 原本自带，这里自己实现）：
//   - 原子写：先写 `<name>.json.tmp`，flush 文件内容（fh.sync）后再 rename。
//     rename 在同一文件系统上是原子的，读端看不到半个 JSON。
//   - rename 之后再对目录 fsync 一次，让「新文件名」也真正落盘；平台不支持时忽略。
//   - 写失败的残留 `<name>.json.tmp` 不进 entries()，由 cleanupTemps() 在启动时清掉。
//
// 读并发：entries() 一次要扫几百个文件，逐条串行读会让取数路由随历史增长
// 线性变慢；这里按 READ_CONCURRENCY 并发批量读，返回前按时间降序排好，顺序稳定。

import { mkdir, open, readdir, readFile, rename, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

/** 落盘文件的版本号。与 storageDomain 时代的格式保持一致，便于混读。 */
export const STORE_VERSION = 1;

/** 只在文件名里接受这种键，挡掉路径穿越。 */
const KEY_PATTERN = /^[0-9]+-[a-z0-9]+$/;

/** 临时文件后缀：原子写的中间态，任何时刻都可能残留（进程被杀、磁盘满）。 */
const TEMP_SUFFIX = ".json.tmp";

/** entries() 的读并发上限：太大反而抢 IO，太小则大目录明显变慢。 */
const READ_CONCURRENCY = 16;

/**
 * 把 key 映射成文件名。
 *
 * @param {string} key - 记录键。
 * @returns {string} 文件名。
 */
function fileNameOf(key) {
  return `${key}.json`;
}

/**
 * 对目录做一次 fsync。
 *
 * rename 只改目录项，不 fsync 目录的话断电后新文件名可能丢；但不少平台
 * （Windows、部分网络盘）不允许对目录 sync，所以失败一律忽略。
 *
 * @param {string} dir - 目录。
 * @returns {Promise<void>}
 */
async function syncDir(dir) {
  let handle;
  try {
    handle = await open(dir, "r");
    await handle.sync();
  } catch {
    // 目录 fsync 只是持久性加固，失败不影响正确性。
  } finally {
    try {
      await handle?.close();
    } catch {
      // 关闭失败同样忽略。
    }
  }
}

/**
 * 从一个文件里解出记录内容。
 *
 * @param {string} path - 文件绝对路径。
 * @param {(message: string) => void} [onWarn] - 版本过新等需要提示的情况。
 * @returns {Promise<object|undefined>} 记录对象；文件损坏或格式不符时为 undefined。
 */
async function readRecordFile(path, onWarn) {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object") return undefined;
    const version = parsed.version;
    // 比当前版本更高的文件属于未来版本：字段含义可能已变，跳过而不是猜。
    if (typeof version === "number" && version > STORE_VERSION) {
      onWarn?.(`识图历史文件版本过新（version ${version} > ${STORE_VERSION}），已跳过：${path}`);
      return undefined;
    }
    // 缺 version 的是老文件（storageDomain 早期写入），格式相同，直接兼容读。
    const record = parsed.record ?? parsed;
    if (!record || typeof record !== "object") return undefined;
    if (typeof record.time !== "number") return undefined;
    return record;
  } catch {
    // 坏文件、半截文件、权限问题一律跳过：历史记录是旁路，不能因为一条坏数据影响整页。
    return undefined;
  }
}

/**
 * 列出目录里所有合法的记录文件名。
 *
 * @param {string} dir - 目录。
 * @returns {Promise<string[]>} 文件名数组；目录不存在时为空数组。
 */
async function listRecordFiles(dir) {
  let names;
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  return names.filter((name) => {
    if (!name.endsWith(".json")) return false;
    return KEY_PATTERN.test(name.slice(0, -".json".length));
  });
}

/**
 * 创建一个基于目录的文件存储，接口与 storageDomain 的 table 一致。
 *
 * @param {object} options - 选项。
 * @param {string} options.dir - 主目录（写入这里）。
 * @param {string[]} [options.readDirs] - 额外只读目录（用于兼容旧数据）。
 * @param {(message: string) => void} [options.onWarn] - 存储层警告（读版本、删除失败等）。
 * @returns {object} store。
 */
export function createFileStore({ dir, readDirs = [], onWarn } = {}) {
  const allDirs = () => [dir, ...readDirs];

  const ensureDir = async () => {
    await mkdir(dir, { recursive: true });
  };

  return {
    /** 主目录，供调用方记录或诊断。 */
    dir,

    /**
     * 原子写入一条记录。
     *
     * @param {string} key - 记录键。
     * @param {object} value - 记录内容。
     * @returns {Promise<void>}
     */
    async put(key, value) {
      if (!KEY_PATTERN.test(String(key))) throw new Error(`非法记录键：${key}`);
      await ensureDir();
      const target = join(dir, fileNameOf(key));
      const temp = `${target}.tmp`;
      const body = JSON.stringify({ version: STORE_VERSION, record: value });
      try {
        const handle = await open(temp, "w");
        try {
          await handle.writeFile(body, "utf8");
          // 先 flush 内容再 rename：否则 rename 之后断电可能留下「名字对、内容空」的文件。
          await handle.sync();
        } finally {
          await handle.close();
        }
        await rename(temp, target);
      } catch (error) {
        // 写失败就地清残骸；清不掉也无所谓，cleanupTemps() 启动时会扫掉。
        await unlink(temp).catch(() => {});
        throw error;
      }
      // rename 只改目录项；对目录 fsync 才能让新文件名真正落盘。失败忽略。
      await syncDir(dir);
    },

    /**
     * 清理写失败的临时文件残留（`*.json.tmp`）。
     *
     * 这些文件既不是合法记录（entries()/prune 都看不到），也永远不会被 rename
     * 覆盖成正式名，只能主动扫掉。进程被杀、磁盘写满都会留下它们。
     *
     * @returns {Promise<number>} 删掉的残骸数量。
     */
    async cleanupTemps() {
      let removed = 0;
      for (const scanDir of allDirs()) {
        let names;
        try {
          names = await readdir(scanDir);
        } catch {
          continue;
        }
        for (const name of names) {
          if (!name.endsWith(TEMP_SUFFIX)) continue;
          try {
            await unlink(join(scanDir, name));
            removed += 1;
          } catch (error) {
            onWarn?.(`清理识图历史临时文件失败：${error?.message ?? error}`);
          }
        }
      }
      return removed;
    },

    /**
     * 遍历所有记录，接口与 Map.entries() 一致。
     *
     * storageDomain 的 entries() 是同步的内存镜像；文件实现做不到同步，
     * 所以这里返回 Promise。调用方一律 await，两种实现都成立。
     *
     * 返回顺序固定为 time 降序（新的在前），同一时间戳按 key 兜底，
     * 便于取数路由直接切片，也便于测试断言。
     *
     * @returns {Promise<Array<[string, object]>>} 键值对数组。
     */
    async entries() {
      // 先把「要读哪些文件」按目录顺序收集好，再并发读；只读目录里
      // 与主目录同 key 的记录以主目录为准（seen 去重）。
      const refs = [];
      const seen = new Set();
      for (const scanDir of allDirs()) {
        const names = await listRecordFiles(scanDir);
        for (const name of names) {
          const key = name.slice(0, -".json".length);
          if (seen.has(key)) continue;
          seen.add(key);
          refs.push({ key, path: join(scanDir, name) });
        }
      }
      // 固定并发池：worker 各自从共享游标取下一个下标，读完后按原下标回填，
      // 因此顺序与 refs 一致（不受完成先后影响）。
      const records = new Array(refs.length);
      let cursor = 0;
      const worker = async () => {
        while (cursor < refs.length) {
          const index = cursor;
          cursor += 1;
          records[index] = await readRecordFile(refs[index].path, onWarn);
        }
      };
      const workerCount = Math.min(READ_CONCURRENCY, refs.length);
      await Promise.all(Array.from({ length: workerCount }, worker));
      const rows = [];
      for (let index = 0; index < refs.length; index += 1) {
        const record = records[index];
        if (record) rows.push([refs[index].key, record]);
      }
      rows.sort((left, right) => {
        const diff = (right[1]?.time ?? 0) - (left[1]?.time ?? 0);
        if (diff !== 0) return diff;
        // 同一毫秒的记录（多图并发）用 key 兜底，保证顺序确定。
        return left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0;
      });
      return rows;
    },

    /**
     * 读取单条记录。
     *
     * @param {string} key - 记录键。
     * @returns {Promise<object|undefined>} 记录内容。
     */
    async get(key) {
      if (!KEY_PATTERN.test(String(key))) return undefined;
      for (const scanDir of allDirs()) {
        const record = await readRecordFile(join(scanDir, fileNameOf(key)), onWarn);
        if (record) return record;
      }
      return undefined;
    },

    /**
     * 删除单条记录（不区分目录）。
     *
     * @param {string} key - 记录键。
     * @returns {Promise<boolean>} 是否删掉了文件。
     */
    async delete(key) {
      if (!KEY_PATTERN.test(String(key))) return false;
      let removed = false;
      for (const scanDir of allDirs()) {
        try {
          await unlink(join(scanDir, fileNameOf(key)));
          removed = true;
        } catch {
          // 不存在就是没删到，继续下一个目录。
        }
      }
      return removed;
    },

    /**
     * 批量删除。
     *
     * @param {Iterable<string>} keys - 记录键集合。
     * @returns {Promise<number>} 实际删除的条数。
     */
    async deleteMany(keys) {
      const list = [...keys];
      let count = 0;
      for (const key of list) {
        try {
          if (await this.delete(key)) count += 1;
        } catch (error) {
          onWarn?.(`删除识图历史记录失败：${error?.message ?? error}`);
        }
      }
      return count;
    },
  };
}

/**
 * 新数据目录：插件自己的地盘，不再经过 storages/ 下的 storageDomain 区域。
 *
 * @returns {string} 绝对路径。
 */
export function defaultHistoryDir() {
  return join(homedir(), ".dsh", "auto-vision-bridge", "history");
}

/**
 * 旧 storageDomain 时代的目录，只读兼容（格式相同，可直接混读）。
 *
 * @returns {string} 绝对路径。
 */
export function legacyHistoryDir() {
  return join(homedir(), ".dsh", "storages", "auto_vision_bridge", "events");
}
