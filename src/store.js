import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { tokenizeRaw, makeSearchText } from './util/search.js'
import { LOCK_RETRY_DELAYS, acquireDirLock, canonicalPathKey, ensureSelfIgnoreDir, readJsonFile, unlinkWithRetry, writeJsonAtomic } from './util/fs.js'
import { debugPersistence } from './util/persist.js'
import { trackDirty, untrackDirty } from './util/flush.js'
import { backfillDerivedTriggers } from './readiness.js'
import { isRecord, isoMs, newerIso } from './util/value.js'
import { mergeById, trackIdChanges } from './util/merge-by-id.js'
import { recencyMs } from './util/task-view.js'

const FORMAT_FILE = 'format.json'
// 桶重排的暂存/交换目录与提交标记。重排先整体写 `shards.next/`，再记录标记、两次 rename
// 交换目录、最后写 format 并清标记；任何一步崩溃，load 都能从"旧目录 + 暂存目录 + 标记"恢复。
const SHARDS_STAGING = 'shards.next'
const SHARDS_OLD = 'shards.old'
const REWRITE_MARKER = '.rewrite.pending'
const INDEX_FILE = 'index.json'
const ENTRIES_FILE = 'entries.json'
const EXPERIENCE_FILE = 'experience.json'
const TASKS_FILE = 'tasks.json'
const BINDING_FILE = 'binding.json'
const WATCH_FILE = 'watch.json'
const INSIGHTS_FILE = 'insights.json'
const SHARDS_DIR = 'shards'
/** ≤0.5.10 的 TS 增强结果缓存目录；0.5.11 起废弃并自愈清理。 */
const LEGACY_TYPE_CACHE_DIR = 'type-cache'
/**
 * 空团队锚点的回收期。团队锚点镜像宿主任务，但"空壳"（没有任何任务级记忆）只是写入被
 * 去重/提升后留下的残迹：宿主的删除事件不一定能到达每个进程（lead 离线、团队插件卸载），
 * 超过这个时间、没有绑定、也没有记忆，就回收；有记忆的锚点一律保留（那是知识，不是镜像垃圾）。
 */
const STALE_TEAM_ANCHOR_MS = 30 * 24 * 60 * 60 * 1000

const storeCache = new Map()
/**
 * `canonicalPathKey(store 目录)`（realpath + 平台大小写归一）→ `storeCache` 里实际使用的键。
 * junction / 符号链接与大小写不敏感别名都命中同一实例：
 * `D:\proj\.dsh-project-memory` 与 `d:\PROJ\.DSH-PROJECT-MEMORY` 是同一个目录，但字符串不同。
 * 没有这层别名就会给同一个物理 store 建两份实例——双份内存，且一边未落盘的条目另一边看不见
 * （`load()` 是从盘上读的）。缓存键本身仍保持"真实解析路径"形态：它会出现在告警文案和诊断输出里，
 * 统一改成小写会让这些输出与用户看到的路径不一致。
 */
const storeCacheAlias = new Map()
/** 单实例超预算的告警只打一次（key = 解析后的 store 目录）。 */
const warnedOverBudget = new Set()
/** 条目数上限（兜底）。 */
const STORE_CACHE_MAX = 32
/**
 * 驻留内存的预算上限。单个大仓库 store 实测驻留 68MB（`load()` 后）～110MB（物化
 * `searchText` + 建索引后），32 个就是几 GB。口径见 `_estimateResidentBytes`。
 */
let STORE_CACHE_MAX_BYTES = 256 * 1024 * 1024
/** 每轮 save 最多补写多少个待压实的老分片（有界，避免升级后一次重写整库）。 */
const COMPACT_BATCH = 200

/** 解析后的真实目录 + 它在缓存里的键（大小写别名命中时是**先插入**的那份写法）。 */
function cacheKeyFor(dir) {
  const resolved = path.resolve(dir)
  // 缓存别名按物理路径（realpath）判等：Windows junction / POSIX 符号链接是同一目录的另一种
  // 入口，只按 path.resolve + 大小写归一仍会为同一个 store 建两份互不可见的内存实例。
  const alias = canonicalPathKey(resolved)
  return { resolved, alias, key: storeCacheAlias.get(alias) ?? resolved }
}

/**
 * 一个值的驻留字节：形状开销 + 字符串的**编码字节数**。用 `Buffer.byteLength()` 而非
 * `String.length`：UTF-8 对 CJK 偏高（3 字节 vs 内存 2 字节），对 ASCII 精确，实测两端 ±13%。
 * 递归用深度上限而非 `Set` 去环：对象图来自 `JSON.parse` 本就无环，且快 ~30%
 * （70119 条目实测 36ms vs 52ms）。
 */
const RESIDENT_OBJ_BYTES = 60
const RESIDENT_ARR_BYTES = 40
const RESIDENT_KEY_BYTES = 40
const RESIDENT_STR_BYTES = 16
const RESIDENT_MAX_DEPTH = 8

/**
 * 精确计量的版本戳：entries 构成 + `searchText` 物化状态 + 辅助集合内容，三维缺一不可。
 */
function residentStampOf(store) {
  return `${store._entriesVersion}:${store._materializeVersion}:${store._auxVersion}`
}

/**
 * 精确计量的**触发上界**：文本字符数 × 4 + 骨架常数。精确计量要遍历全库字符串（80k 条目
 * 实测 ~40ms），而多数加载离 256MB 预算很远、逐出不可能发生，所以先算上界。
 * 系数取保守：宁可多走一次精确计量也不能把预算算松（真实语料上界/精确值 1.16~1.74×）。
 * 两条腿：`_textChars`（entries，替换式累计）与 `auxCharsOf()`（辅助集合，`load()` 后还会写大）。
 */
const RESIDENT_BOUND_PER_CHAR = 4
const RESIDENT_SKELETON_BYTES = 1024

function residentBoundBytes(store) {
  const stamp = residentStampOf(store)
  if (store._residentStamp === stamp) return store._residentBytes
  return RESIDENT_SKELETON_BYTES + (store._textChars + auxCharsOf(store)) * RESIDENT_BOUND_PER_CHAR
}

/**
 * 写路径的文本量估计（只用于上界）：`searchText` + 不在其内的字段 + 每条的键/JSON 开销；
 * 已在 `searchText` 里的字段不重复计。
 */
function entryTextChars(entries) {
  let sum = 0
  for (const entry of entries) {
    sum += 160
    sum += (entry.searchText || '').length
    sum += (entry.text || '').length
    sum += (entry.id || '').length + (entry.relPath || '').length
  }
  return sum
}

/** 仅供测试与标定：上界口径（必须 ≥ `_estimateResidentBytes`，否则字节预算会被算松）。 */
export function _residentBoundBytesForTest(store) {
  return residentBoundBytes(store)
}

/**
 * 驻留量的对象图遍历。精确口径与上界口径**共用这一份**，避免两份实现漂移。
 * `charsOnly` 为真时只取 `length` 字符数，是安全的上界：×4 后仍 ≥ UTF-8 真字节数
 * （一个 UTF-16 码元最多 3 字节，代理对 2 码元 / 4 字节）。
 */
function residentSizeOf(value, charsOnly, depth = 0) {
  if (depth > RESIDENT_MAX_DEPTH) return 0
  const type = typeof value
  if (type === 'string') return RESIDENT_STR_BYTES + (charsOnly ? value.length : Buffer.byteLength(value))
  if (type === 'number' || type === 'bigint') return 16
  if (type === 'boolean' || value === null) return 8
  if (Array.isArray(value)) {
    let sum = RESIDENT_ARR_BYTES
    for (const item of value) sum += 8 + residentSizeOf(item, charsOnly, depth + 1)
    return sum
  }
  if (type === 'object') {
    let sum = RESIDENT_OBJ_BYTES
    for (const key in value) sum += RESIDENT_KEY_BYTES + residentSizeOf(value[key], charsOnly, depth + 1)
    return sum
  }
  return 0
}

/** 精确口径：内存里留下的对象图，按真字节数（`_estimateResidentBytes` 用）。 */
function residentBytesOf(value) {
  return residentSizeOf(value, false, 0)
}

/**
 * 上界口径：只数字符（`auxCharsOf` 用）。辅助集合条目数小，逐节点求和的代价可忽略；
 * entries 有几万条，仍走增量记账的 `_textChars`。
 */
function residentCharsOf(value) {
  return residentSizeOf(value, true, 0)
}

/**
 * 辅助集合的文本量（上界口径），按 `_auxVersion` 记忆化。`_textChars` 只跟 entries，
 * 而辅助集合在 `load()` 之后还会被写大，不进上界就会在已超预算时跳过计量与逐出
 * （实测单 store 上界 1024 B、实际 19.08 MB）。`evictStoreCache` 对整个缓存逐 store
 * 求和，不记忆化等于每次冷加载重算一遍。
 */
function auxCharsOf(store) {
  if (store._auxStamp === store._auxVersion) return store._auxChars
  store._auxChars =
    residentCharsOf(store.insights) +
    residentCharsOf(store.tasks) +
    residentCharsOf(store.binding) +
    residentCharsOf(store.watchlist)
  store._auxStamp = store._auxVersion
  return store._auxChars
}

/**
 * 单个 store 的驻留估算：数**内存里留下的对象图**，按版本记忆化。不用读盘文本量换算——
 * `searchText` 要到 `allEntries()` 才物化，前后估出两个数（实测 76MB → 107MB），且被
 * `withoutPersistedDerived` 删掉的字段也会被算进去。`_entriesVersion` 与 `_materializeVersion`
 * 都参与失效；一次全量遍历 70119 条目 ~40ms，逐出又会遍历整个缓存，所以必须记忆化。
 */
export function _estimateResidentBytes(store) {
  const stamp = residentStampOf(store)
  if (store._residentStamp !== stamp) {
    store._residentBytes =
      residentBytesOf(store.entries) +
      residentBytesOf(store.files) +
      residentBytesOf(store.tasks) +
      residentBytesOf(store.insights) +
      residentBytesOf(store.watchlist) +
      residentBytesOf(store.binding)
    store._residentStamp = stamp
  }
  return store._residentBytes
}

/** 按 LRU 逐出，直到同时满足条数与字节预算；刚加入的 keepKey 即使超预算也保留。 */
function evictStoreCache(keepKey) {
  // 条数超上限或上界已超字节预算才做精确计量；宽裕时一次对象图遍历都不做。
  let exact = storeCache.size > STORE_CACHE_MAX
  if (!exact) {
    let bound = 0
    for (const store of storeCache.values()) bound += residentBoundBytes(store)
    exact = bound > STORE_CACHE_MAX_BYTES
  }
  let total = 0
  if (exact) for (const store of storeCache.values()) total += _estimateResidentBytes(store)
  while (storeCache.size > STORE_CACHE_MAX || (exact && total > STORE_CACHE_MAX_BYTES)) {
    const oldest = storeCache.keys().next().value
    if (oldest === undefined || oldest === keepKey) break
    if (exact) total -= _estimateResidentBytes(storeCache.get(oldest))
    // 逐出前先落盘：任务热点/人类消息延迟到回合结束才 flush，直接丢实例会丢未落盘的变更。
    const evicted = storeCache.get(oldest)
    if (evicted && evicted.hasDirty()) {
      try {
        evicted.save()
      } catch (err) {
        console.error(`[dsh-project-memory] evicted store save failed: ${err?.message || err}`)
      }
    }
    storeCache.delete(oldest)
    // 别名跟着一起删：留着会让下一次 `load()` 命中一个已经不存在的键。
    for (const [alias, key] of storeCacheAlias) if (key === oldest) storeCacheAlias.delete(alias)
  }
  // 没做精确计量就不报单实例超预算：真超预算时下一次加载会走到这里并如实告警。
  if (!exact) return
  // keepKey 豁免是有意的（刚加载的 store 必须立刻可用）；代价是单实例超预算时预算不再是
  // 上界，所以每个这样的 store 每 root 告警一次。
  const kept = _estimateResidentBytes(storeCache.get(keepKey))
  if (kept > STORE_CACHE_MAX_BYTES && !warnedOverBudget.has(keepKey)) {
    warnedOverBudget.add(keepKey)
    console.error(
      `[dsh-project-memory] store ${keepKey} 单实例驻留约 ${Math.round(kept / 1048576)}MB，` +
        `超过 storeCache 预算 ${Math.round(STORE_CACHE_MAX_BYTES / 1048576)}MB；` +
        '刚加载的 store 不逐出（有意豁免），多 root 场景下其他 store 会被更频繁地逐出。',
    )
  }
}

/** 仅供测试：临时收窄字节预算（返回恢复函数），免得测试真去分配 256MB 字符串。 */
export function _setStoreCacheBudgetForTest(bytes) {
  const previous = STORE_CACHE_MAX_BYTES
  STORE_CACHE_MAX_BYTES = bytes
  return () => {
    STORE_CACHE_MAX_BYTES = previous
  }
}

/** 仅供测试：当前缓存 key 的 LRU 顺序（最旧在前）。 */
export function _storeCacheKeysForTest() {
  return [...storeCache.keys()]
}

/** 仅供测试：清空进程内 store 缓存，让下一次 load 真的走磁盘。 */
export function _clearStoreCacheForTest() {
  storeCache.clear()
  storeCacheAlias.clear()
}

/** 已就"无法迁移的旧 store"告警过的目录：避免每次 load() 都刷一行。 */
const migrationWarned = new Set()

/**
 * 跨进程任务合并时的文件热点并集：两侧各自累加计数，整条任务二选一会把另一侧新增的文件静默回滚。
 * 计数取 max（同一文件两边各加一次时无法区分重试与真实两次，宁可少记不可回滚），时间取最新。
 */
function mergeTaskFileState(a, b) {
  const meta = {}
  for (const task of [a, b]) {
    if (!task || !isRecord(task)) continue
    const src = isRecord(task.fileMeta) ? task.fileMeta : {}
    for (const rel of Array.isArray(task.files) ? task.files : []) {
      if (typeof rel !== 'string' || !rel) continue
      const prev = meta[rel] || { n: 0, writes: 0, reads: 0 }
      const cur = isRecord(src[rel]) ? src[rel] : {}
      const next = {
        ...prev,
        ...cur,
        n: Math.max(prev.n || 0, cur.n || 0),
        writes: Math.max(prev.writes || 0, cur.writes || 0),
        reads: Math.max(prev.reads || 0, cur.reads || 0),
      }
      // 不能先 `...cur` 再条件覆盖：条件为假时留下的正是 cur 的旧时间。时间取最新必须显式计算。
      const writeAt = newerIso(cur.lastWriteAt, prev.lastWriteAt) >= 0
        ? (cur.lastWriteAt || prev.lastWriteAt)
        : (prev.lastWriteAt || cur.lastWriteAt)
      const readAt = newerIso(cur.lastReadAt, prev.lastReadAt) >= 0
        ? (cur.lastReadAt || prev.lastReadAt)
        : (prev.lastReadAt || cur.lastReadAt)
      if (writeAt) next.lastWriteAt = writeAt
      else delete next.lastWriteAt
      if (readAt) next.lastReadAt = readAt
      else delete next.lastReadAt
      meta[rel] = next
    }
  }
  const files = Object.keys(meta).sort((x, y) => {
    const A = meta[x]
    const B = meta[y]
    const aw = A.lastWriteAt ? 1 : 0
    const bw = B.lastWriteAt ? 1 : 0
    if (aw !== bw) return bw - aw
    if (aw) return String(B.lastWriteAt).localeCompare(String(A.lastWriteAt))
    return String(B.lastReadAt || '').localeCompare(String(A.lastReadAt || ''))
  }).slice(0, 100)
  const trimmed = {}
  for (const rel of files) trimmed[rel] = meta[rel]
  return { files, fileMeta: trimmed }
}

/**
 * 合并同一任务在两份快照里的 `insights`：以**上次落盘的 id 基线**做三方判断，基线没有、
 * 本地有 → 本地新增；基线有、本地没有 → 本地删除（不复活）；两边都有 → `updatedAt` 新者胜。
 * 不能只按任务 `updatedAt` 选一侧：任务条目写入不 bump 任务时间戳，会整段覆盖另一边。
 * @param {object} local
 * @param {object} disk
 * @param {Set<string>} base
 * @returns {object[]}
 */
function mergeTaskInsights(local, disk, base) {
  const localItems = Array.isArray(local?.insights) ? local.insights : []
  // 三方判断折成两份 id 集合交给 mergeById：基线有、本地没有 = 本地删了（墓碑）；
  // 本地有、基线没有 = 本次新建（磁盘缺失时允许补写）；两边都有时按 updatedAt 取新。
  const localIds = new Set(localItems.map((it) => it?.id).filter(Boolean))
  const baseIds = base || new Set()
  return mergeById({
    diskItems: Array.isArray(disk?.insights) ? disk.insights : [],
    localItems,
    deletedIds: new Set([...baseIds].filter((id) => !localIds.has(id))),
    createdIds: new Set([...localIds].filter((id) => !baseIds.has(id))),
  }) || []
}

/**
 * 落盘的 entry 只保留**不可推导的事实**，三个派生字段永不写盘：`linkedSymbols` 是跨实体
 * 派生（取决于符号表当前状态，读取期由 src/link.js 解算），`searchText` 是自派生（只依赖
 * 本 entry，由 `allEntries()` 在内存里物化），`typeSig` 是增强器的实现细节。旧 store 的
 * 这些字段加载时剥掉，下次写盘自然压实。
 */
const PERSISTED_DERIVED = ['linkedSymbols', 'searchText', 'typeSig']
const PERSISTED_DERIVED_SET = new Set(PERSISTED_DERIVED)

/** 有没有派生字段要剥。没有就走零分配路径（绝大多数条目、以及所有新写的分片）。 */
function hasPersistedDerived(entry) {
  for (const key of PERSISTED_DERIVED) if (key in entry) return true
  return false
}

/**
 * 按**非派生键重建**一个对象。不用 `delete`：删除属性会把 entry 推进 V8 字典模式，
 * 之后每个属性都变成哈希表项。本仓库真实条目形状实测 `delete` 后 1196 B/条、重建后
 * 436 B/条（20k 条 / --expose-gc）。`undefined` 值的键也不复制（`typeSig` 是 enhancer
 * 的实现细节，JSON 里本就不存在）。
 */
function rebuildWithoutDerived(entry) {
  const out = {}
  for (const key of Object.keys(entry)) {
    if (PERSISTED_DERIVED_SET.has(key)) continue
    const value = entry[key]
    if (value === undefined) continue
    // JSON.parse 可以把 `__proto__` 变成自有属性，而赋值会去改原型 —— 显式定义。
    if (key === '__proto__') Object.defineProperty(out, key, { value, enumerable: true, writable: true, configurable: true })
    else out[key] = value
  }
  return out
}

/**
 * 返回不含派生字段的条目（加载/写盘共用）。没有派生字段时**原对象返回**（零分配热路径），
 * 有派生字段时重建而不是 `delete`（避免 V8 字典模式）。加载路径复用返回值即可，写盘路径
 * 不能动内存对象。
 */
function withoutPersistedDerived(entry) {
  if (!entry || typeof entry !== 'object') return entry
  if (!hasPersistedDerived(entry)) return entry
  return rebuildWithoutDerived(entry)
}

/** 仅供测试：加载/写盘路径的剥离实现（内存形状由测试用 --expose-gc 度量）。 */
export function _stripPersistedDerivedForTest(entry) {
  return withoutPersistedDerived(entry)
}

// 读盘判据（ENOENT / 读失败 / 损坏隔离）只在 util/fs.js 的 readJsonFile 里定义一次；
// 这里只接本 store 的两件副作用：读错误进 `_readErrors`（触发只读降级）与读盘字符数计量。
function loadJson(filePath, fallback, counter, errorSink) {
  return readJsonFile(filePath, fallback, {
    onReadError: (err) => {
      errorSink?.add(filePath)
      debugPersistence(`[dsh-project-memory] cannot read ${filePath}: ${err?.code || err?.message || err}`)
    },
    // 只供 `residentBoundBytes` 判断要不要精确计量。
    onChars: (chars) => { if (counter) counter.chars += chars },
  })
}

function shardRelPath(dir, rel) {
  return path.join(dir, SHARDS_DIR, createHash('sha256').update(rel).digest('hex') + '.json')
}

const BUCKET_TARGET_BYTES = 32 * 1024
const BUCKET_COUNT_MAX = 4096

/** 目标尺寸桶的路径；`bucketCount` 变化时索引会整体重排。 */
function bucketRelPath(dir, index) {
  return path.join(dir, SHARDS_DIR, `bucket-${String(index).padStart(5, '0')}.json`)
}

/** 源文件 → 唯一桶：sha256(relPath) 前 4 字节 mod bucketCount。 */
function bucketIndexOf(rel, count) {
  if (count <= 1) return 0
  const digest = createHash('sha256').update(rel).digest()
  return digest.readUInt32BE(0) % count
}

function chooseBucketCount(bytes) {
  return Math.max(1, Math.min(BUCKET_COUNT_MAX, Math.ceil(bytes / BUCKET_TARGET_BYTES)))
}

/** 全量重排时的体积估计（只在迁移/扩容时跑一次，不进出日常 save）。 */
function estimateShardBytes(files, entries) {
  let total = 0
  for (const rel of Object.keys(files)) {
    total += 96 + rel.length + JSON.stringify(files[rel]).length
    total += JSON.stringify((entries[rel] || []).map(withoutPersistedDerived)).length
  }
  return total
}

/**
 * watch.json 去重：Windows/macOS 上 `D:\proj` 与 `d:\PROJ` 是同一个物理目录，字符串却不同。
 * 同一目录写两条会让 watch 每轮扫两遍、`watch_repo({watch:false})` 也只删掉其中一条（另一条
 * 下次启动又复活）。保留第一次出现的写法（用户看到的形态不变）。
 * @param {unknown} list
 * @returns {string[]}
 */
function watchRootKey(root) {
  // 大小写之外，`/` 与 `\\`、尾随分隔符也是同一路径的不同写法；`watch_repo` 正常会先
  // path.resolve，但旧 watch.json、手改文件与测试直接调 addWatch 时仍可能混入这些形态。
  return canonicalPathKey(root)
}

function dedupeWatchRoots(list) {
  const seen = new Set()
  const out = []
  for (const root of Array.isArray(list) ? list : []) {
    if (typeof root !== 'string' || !root) continue
    const key = watchRootKey(root)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(root)
  }
  return out
}

/** 数条目但**不**物化 searchText：stats/overview 只报数量，不该为一次统计把整库检索文本建出来。 */
function countEntries(store) {
  let n = 0
  const entries = store?.entries
  if (!entries || typeof entries !== 'object') return n
  for (const list of Object.values(entries)) if (Array.isArray(list)) n += list.length
  return n
}

export class ProjectMemoryStore {
  constructor(memoryDir) {
    this.dir = memoryDir
    this.files = {}
    this.entries = {}
    this.experience = []
    this.insights = { version: 1, migratedAt: null, items: [] }
    this.tasks = []
    this.binding = {}
    this.watchlist = []
    this._dirtyShards = new Set()
    this._removedShards = new Set()
    /** 分片布局：v3 = 目标尺寸哈希桶；v2 = 一文件一 shard（迁移期）。 */
    this._layout = 'v3'
    this._bucketCount = 0
    this._bucketSize = BUCKET_TARGET_BYTES
    this._needsShardRewrite = false
    this._formatDoc = null
    this._formatDirty = false
    /** 非 ENOENT 读失败：整库置只读，任何 save 都不写，避免把“读不到”当空库覆盖。 */
    this._readErrors = new Set()
    this._readOnly = false
    this._readOnlyWarned = false
    // `shards/` 目录级读失败（EACCES/EMFILE/EIO）：与单文件读错误分开记，恢复判据是 readdir 能过。
    this._shardsDirError = null
    // 形态损坏且备份失败：禁止落盘，否则空文档会覆盖唯一副本。
    this._writeBlocked = false
    /** 距上次桶数校准累计的 shard 变更数：避免每次 save 都做 O(N) 体积估算。 */
    this._shardOpsSinceResize = 0
    /** 加载时的分片 hash：跨进程写冲突检测的基准。 */
    this._baseFileSha = new Map()
    /** 本地删除留痕：合并另一进程的磁盘状态时不能把它们复活。 */
    this._deletedInsightIds = new Set()
    this._deletedTaskIds = new Set()
    this._deletedBindings = new Set()
    /** 加载/上次成功落盘时的会话绑定：跨进程合并时区分“本地改过”与“只是旧快照”。 */
    this._baseBinding = new Map()
    this._removedWatch = new Set()
    /** 上次落盘/加载时的 insight id 集合：原地 splice 的删除也要能被合并逻辑看见。 */
    this._baseInsightIds = new Set()
    /** task.id → 上次落盘/加载时该任务的 insight id 集合（任务级条目的合并基线，见 mergeTaskInsights）。 */
    this._baseTaskInsightIds = new Map()
    /** task.id → 加载/上次落盘时的 archived：只看 updatedAt 会把显式归档/解归档回滚。 */
    this._baseTaskArchived = new Map()
    /**
     * 本进程**新建**的条目。"磁盘没有但内存有"可能是新建（要补写）也可能是**对方删了**
     * （不能写回）；没有这个集合，后者会被复活。
     */
    this._createdInsightIds = new Set()
    this._createdTaskIds = new Set()
    /** 待回收的过期空团队锚点：只在写盘合并后确认"另一进程也没写过"才移除（见 _pruneStaleTeamAnchors）。 */
    this._staleAnchorIds = new Set()
    /** 上一次 save 是否真的落到盘上（锁竞争/权限失败时为 false）。 */
    this.lastSaveOk = true
    /** `shards/` 的 `.tmp` 清扫节流：NTFS 上 readdir(数千分片) 不便宜，不能每次 save 都扫。 */
    this._lastShardTmpSweep = 0
    /** store 目录 / shards 目录已确认存在：首次写之后不再每次 save 都 mkdir（9p 上每次 ~4ms）。 */
    this._storeDirReady = false
    this._shardsDirReady = false
    this._lockWarned = false
    this._conflictWarned = new Set()
    /** 锁竞争跳过落盘后的有限次延迟重试；unref，避免拖住进程退出。 */
    this._saveRetryTimer = null
    this._saveRetryAttempts = 0
    this._dirtyInsights = false
    this._dirtyTasks = false
    this._dirtyBinding = false
    this._dirtyWatch = false
    this._formatWritten = false
    /**
     * 旧库迁移被保护性跳过（entries.json 有数据但 index.json 缺失/损坏）。
     * 置位后 save() 不允许写 format.json：那个标记会让下一次 load 把旧文件当迁移残留删掉。
     */
    this._legacyBlocked = false
    this._idfCache = null
    /** entries 的变更计数：IDF 缓存与符号索引（读取期链接）都据此失效。 */
    this._entriesVersion = 0
    /** 待压实的老分片（≤0.5.10 落盘时带 linkedSymbols/searchText）；save() 每轮有界补写。 */
    this._compactQueue = new Set()
    /** 驻留字节估算的记忆化结果与版本戳（见 `_estimateResidentBytes`）。 */
    this._residentBytes = 0
    this._residentStamp = ''
    /**
     * entries 的文本字符数累计（读盘 + 写条目 + 物化 `searchText`），按文件**替换式**记。
     * **只**供 `residentBoundBytes` 判断要不要精确计量；精确估算数的是对象图。
     */
    this._textChars = 0
    /** 每个文件当前的文本字符数，写入时按文件替换，避免重写同一文件被算两遍。 */
    this._fileTextChars = new Map()
    /**
     * `searchText` 的物化计数：物化只改 entry 对象、不改 entries 构成，不 bump
     * `_entriesVersion`，所以驻留估算的失效键要单独带上它。
     */
    this._materializeVersion = 0
    /**
     * 辅助集合（experience / insights / tasks / binding / watch）的内容版本：它们不在 entries
     * 的记账面里，靠它让精确估算失效、`auxCharsOf` 重算。每个改到它们的写口都要 bump。
     */
    this._auxVersion = 0
    this._auxChars = 0
    this._auxStamp = ''
  }

  load() {
    // 大小写归一（仅用于命中缓存）：Windows/macOS 上同一个物理目录可能有多种写法，
    // 不归一就会并存两个实例；缓存键本身保持真实解析路径（见 `cacheKeyFor`）。
    const { resolved, alias, key } = cacheKeyFor(this.dir)
    const hot = storeCache.get(key)
    // 缓存命中即返回：`hot === this` 时再读一遍盘会静默丢弃本实例尚未 save 的变更。
    if (hot) {
      // LRU：命中挪到队尾，避免"热的先被逐出、冷的常驻"。
      storeCache.delete(key)
      storeCache.set(key, hot)
      return hot
    }
    this._migrateLegacyIfNeeded()
    this._loadSharded()
    this._loadInsights()
    this._pruneBindings()
    this._resetTaskInsightBases()
    this._removeLegacyTypeCache()
    // 有些路径只读不写（审计 jsonl 直接写在 store 目录里），这里补一次自我忽略兜底。
    this.ensureSelfIgnore()
    storeCache.set(key, this)
    storeCacheAlias.set(alias, key)
    evictStoreCache(key)
    return this
  }

  /** 迁移保护：置位后 save() 不写 format.json，下一次 load 会重试迁移而不是删旧文件。 */
  _markLegacyBlocked(message) {
    this._legacyBlocked = true
    if (migrationWarned.has(this.dir)) return
    migrationWarned.add(this.dir)
    console.error(`[dsh-project-memory] ${message}`)
  }

  _warnReadOnly() {
    if (this._readOnlyWarned) return
    this._readOnlyWarned = true
    console.error(
      `[dsh-project-memory] store ${this.dir} has unreadable files; writes are disabled until permissions are fixed and dsh restarts. ` +
      'Nothing was overwritten.',
    )
  }

  _migrateLegacyIfNeeded() {
    const formatPath = path.join(this.dir, FORMAT_FILE)
    const formatDoc = loadJson(formatPath, null)
    if (formatDoc?.version === 2) {
      // 危险组合：format.json 已经写了，但 entries.json 还有数据/读不出来。正常迁移的标记带
      // `migratedFrom`；没有它就是"某次 save() 在迁移被跳过后补写了 format"（旧版只把
      // !formatWritten 当脏）。这时绝不能把 entries.json 当迁移残留删掉——那正是整库静默消失的路径。
      const legacyEntriesPathV2 = path.join(this.dir, ENTRIES_FILE)
      let legacyV2 = null
      if (existsSafe(legacyEntriesPathV2)) legacyV2 = loadJson(legacyEntriesPathV2, null)
      const legacyHasPayload = isRecord(legacyV2) && Object.keys(legacyV2).length > 0
      const legacyUnreadable = existsSafe(legacyEntriesPathV2) && !isRecord(legacyV2)
      if (formatDoc.migratedFrom !== 'legacy' && (legacyHasPayload || legacyUnreadable)) {
        this._markLegacyBlocked(
          `legacy ${ENTRIES_FILE} still exists next to a non-migration ${FORMAT_FILE}; keeping it (delete the stale ${FORMAT_FILE} after migrating manually)`,
        )
        return
      }
      // 迁移在“写完标记、删旧文件前”崩溃会留下死文件；这里顺手清掉
      for (const stale of [path.join(this.dir, ENTRIES_FILE), path.join(this.dir, INDEX_FILE)]) {
        if (existsSafe(stale)) {
          try {
            unlinkSync(stale)
            console.error(`[dsh-project-memory] removed leftover legacy file ${path.basename(stale)} after migration`)
          } catch {
            // locked or gone; will be retried next load
          }
        }
      }
      return
    }
    const legacyEntriesPath = path.join(this.dir, ENTRIES_FILE)
    if (!existsSafe(legacyEntriesPath)) return
    const legacyIndexPath = path.join(this.dir, INDEX_FILE)
    // 先读两份旧文件：损坏的那份会在这里被 loadJson 备份为 .corrupt（保留现场）。
    const index = loadJson(legacyIndexPath, null)
    const entries = loadJson(legacyEntriesPath, null)
    if (!isRecord(index) || !isRecord(entries)) {
      const hasEntries = isRecord(entries) && Object.keys(entries).length > 0
      // entries.json 读不出来但文件仍在（loadJson 的备份也失败了）：同样按"有数据"保护。
      const unreadableEntries = !isRecord(entries) && existsSafe(legacyEntriesPath)
      if (!hasEntries && !unreadableEntries) {
        // entries 损坏（已备份）或本就是空的：没有可保护的数据，按空旧库收尾。
        writeJsonAtomic(formatPath, { version: 2, layout: 'sharded' })
        for (const stale of [legacyEntriesPath, legacyIndexPath]) {
          try {
            unlinkSync(stale)
          } catch {
            // already renamed away by corrupt backup, or gone; nothing to do
          }
        }
        return
      }
      // index.json 是 entries.json → rel 的唯一映射；它缺失时继续迁移会写出 0 个 shard 再删掉
      // 完好的 entries.json，等于静默清空。保留现场，不写 format 标记，等修好后再迁。
      this._markLegacyBlocked(
        unreadableEntries
          ? `legacy ${ENTRIES_FILE} is unreadable and could not be backed up; migration skipped to protect it`
          : `legacy store at ${this.dir} has ${ENTRIES_FILE} but no readable ${INDEX_FILE}; migration skipped to protect it`,
      )
      return
    }
    if (!isRecord(index.files)) {
      // 与"index.json 缺失"同等对待：entries 非空而 files 不是对象时继续迁移会写出 0 个 shard
      // 再把两个旧文件删掉（只留两行日志）。
      if (Object.keys(entries).length > 0) {
        this._markLegacyBlocked(
          `legacy store at ${this.dir} has ${ENTRIES_FILE} but ${INDEX_FILE} has no readable files map; migration skipped to protect it`,
        )
        return
      }
    }
    const files = isRecord(index.files) ? index.files : {}
    const orphans = Object.keys(entries).filter((rel) => !(rel in files))
    if (orphans.length) {
      console.error(
        `[dsh-project-memory] migration dropped ${orphans.length} entry group(s) with no index record: ${orphans.slice(0, 3).join(', ')}${orphans.length > 3 ? ' …' : ''}`,
      )
    }
    for (const rel of Object.keys(files)) {
      // 父目录由 writeJsonAtomic 保证。legacy 的每个组都可能是手改/损坏的形状；不是数组就
      // 跳过该组（与 `_loadSharded` 对畸形 shard 的处理一致），不能让一个坏组拖垮整次迁移。
      const group = entries[rel]
      const list = Array.isArray(group) ? group : []
      if (group !== undefined && !Array.isArray(group)) {
        console.error(`[dsh-project-memory] migration skipped malformed entry group for ${rel} (expected an array)`)
      }
      writeJsonAtomic(shardRelPath(this.dir, rel), { relPath: rel, record: files[rel], entries: list.map(withoutPersistedDerived) })
    }
    writeJsonAtomic(formatPath, { version: 2, layout: 'sharded', migratedFrom: 'legacy' })
    for (const stale of [legacyEntriesPath, path.join(this.dir, INDEX_FILE)]) {
      try {
        unlinkSync(stale)
      } catch {
        // already renamed away by corrupt backup, or gone; nothing to do
      }
    }
    console.error(`[dsh-project-memory] migrated legacy store at ${this.dir} to sharded layout (${Object.keys(files).length} files)`)
  }

  /**
   * 读一个辅助集合文件（experience / tasks / insights / binding / watch）。它们的文本量
   * **不进** `_textChars`（那份账只跟 entries），交给 `auxCharsOf` 按对象图直接算。
   */
  _loadJson(filePath, fallback) {
    const before = this._readErrors.size
    const value = loadJson(filePath, fallback, undefined, this._readErrors)
    if (this._readErrors.size > before) this._readOnly = true
    return value
  }

  /** 按文件记文本量：替换而不是累加，重写同一个文件不会算两遍。 */
  _setFileTextChars(relPath, chars) {
    const prev = this._fileTextChars.get(relPath) || 0
    if (chars > 0) this._fileTextChars.set(relPath, chars)
    else this._fileTextChars.delete(relPath)
    this._textChars += chars - prev
  }

  /**
   * 清掉指向已删除/已归档任务的会话绑定，否则 binding.json 会永久留着条目（下一次 todo
   * 写入又会建新任务）。只标脏、不立刻落盘——读路径不应为清理额外写一次盘。
   */
  _pruneBindings() {
    // 旧 store/手工损坏的 JSON 可能不是期望形状；读路径不能因此抛错。
    const tasks = Array.isArray(this.tasks) ? this.tasks : []
    const binding = this.binding
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) return
    const byId = new Map(tasks.filter((t) => t && t.id).map((t) => [t.id, t]))
    let changed = false
    for (const sid of Object.keys(binding)) {
      const task = byId.get(binding[sid])
      if (task && !task.archived) continue
      delete binding[sid]
      this._deletedBindings.add(sid)
      changed = true
    }
    if (changed) {
      this._dirtyBinding = true
      this._auxVersion++
    }
  }

  _loadSharded() {
    this._recoverInterruptedRewrite()
    const formatDoc = loadJson(path.join(this.dir, FORMAT_FILE), null, undefined, this._readErrors)
    this._formatDoc = formatDoc
    if (formatDoc && typeof formatDoc.version === 'number' && formatDoc.version >= 3) {
      this._layout = 'v3'
      this._bucketCount = Number.isFinite(formatDoc.bucketCount)
        ? Math.max(1, Math.min(BUCKET_COUNT_MAX, Math.floor(formatDoc.bucketCount)))
        : 0
      this._bucketSize = Number.isFinite(formatDoc.bucketSize) ? formatDoc.bucketSize : BUCKET_TARGET_BYTES
    } else {
      this._layout = formatDoc ? 'v2' : 'v3'
      this._bucketCount = 0
      this._needsShardRewrite = formatDoc !== null
    }
    const shardsDir = path.join(this.dir, SHARDS_DIR)
    let shardNames = []
    try {
      shardNames = readdirSync(shardsDir).filter((n) => n.endsWith('.json'))
    } catch (err) {
      // ENOENT 是"这个 store 还没有分片"，属正常新建；其余（EACCES/EMFILE/EIO/ENOTDIR）才是
      // "读不到"——那不是空库：静默当空会让记忆「消失」，下一次 commit 还会按 files=0 裁剪任务。
      if (err?.code !== 'ENOENT') {
        this._shardsDirError = shardsDir
        console.error(`[dsh-project-memory] cannot list ${SHARDS_DIR}/ (${err?.code || err?.message}); no entries shown and writes disabled until it is readable`)
      }
      shardNames = []
    }
    let sawLegacy = false
    const sourceRank = new Map()
    for (const name of shardNames) {
      // v3 只认当前 bucketCount 内的桶：越界桶是缩桶后 cleanup 失败/崩溃的残留，
      // 读它会让已删除条目复活（cleanup 修复前尤其常见）。
      const bucketMatch = /^bucket-(\d{5})\.json$/.exec(name)
      if (bucketMatch && this._layout === 'v3' && this._bucketCount > 0
        && Number(bucketMatch[1]) >= this._bucketCount) continue
      const counter = { chars: 0 }
      const doc = loadJson(path.join(this.dir, SHARDS_DIR, name), null, counter, this._readErrors)
      if (!doc) continue
      // v3 是 { items: [...] }；v2 是一文件一 shard 的 { relPath, record, entries }。
      const isBucket = Array.isArray(doc.items)
      const items = isBucket ? doc.items : [doc]
      for (const item of items) {
        if (!item || typeof item.relPath !== 'string' || !isRecord(item.record)) continue
        // 迁移崩溃窗口里同一 rel 可能同时出现在旧分片与新桶：取 indexedAt 更新的一份；
        // 时间相同优先 v3 桶（新布局）。
        const prev = this.files[item.relPath]
        const prevAt = prev ? isoMs(prev.indexedAt) : -1
        const nextAt = isoMs(item.record.indexedAt)
        if (prev && prevAt > nextAt) continue
        if (prev && prevAt === nextAt && !isBucket && sourceRank.get(item.relPath) === 1) continue
        sourceRank.set(item.relPath, isBucket ? 1 : 0)
        this.files[item.relPath] = item.record
        this._baseFileSha.set(item.relPath, item.record.sha256 ?? null)
        // 畸形 shard（entries 不是数组）不能让 `for…of` 抛错，否则一个坏文件会拖垮每次读取。
        const list = Array.isArray(item.entries) ? item.entries.filter(isRecord) : []
        this._setFileTextChars(item.relPath, Array.isArray(doc.items) ? JSON.stringify(item).length : counter.chars)
        if (list.some((e) => PERSISTED_DERIVED.some((k) => k in e))) this._compactQueue.add(item.relPath)
        this.entries[item.relPath] = list.map(withoutPersistedDerived)
      }
      if (!isBucket) sawLegacy = true
    }
    // v2/混合布局/桶数缺失：下一次 save 做一次全量重排。
    if (sawLegacy || this._layout !== 'v3' || this._bucketCount === 0) {
      if (Object.keys(this.files).length > 0) this._needsShardRewrite = true
    }
    this._entriesVersion++
    this.experience = this._loadJson(path.join(this.dir, EXPERIENCE_FILE), [])
    // 辅助集合也可能被手改/旧版本写成别的形状。读路径不能因此抛错：tasks 里的 null 会让
    // `t.archived` / `.id` 崩，watchlist 不是数组则 `[...watchlist]` 直接 TypeError。
    const tasksDoc = this._loadJson(path.join(this.dir, TASKS_FILE), [])
    this.tasks = Array.isArray(tasksDoc) ? tasksDoc.filter(isRecord) : []
    if (tasksDoc !== null && !Array.isArray(tasksDoc)) {
      console.error(`[dsh-project-memory] ${TASKS_FILE} is not an array; starting with no tasks`)
    }
    // 任务级 insights 同样可能混进 null：`taskContaining()` / `removeMemory()` 直接读 `i.id`，
    // 一个 null 就能让 forget/去重整段抛错。只保留对象，非数组形状按空处理。
    // `files` / `fileMeta` 同理：taskbridge 的 `touchTaskFile()` 每读/写一个文件都会读它们，
    // 缺一个集合就等于这个任务的热点追踪从第一次工具调用起永久失效。
    for (const task of this.tasks) {
      if (Array.isArray(task.insights)) task.insights = task.insights.filter(isRecord)
      else if (task.insights !== undefined) task.insights = []
      if (Array.isArray(task.files)) task.files = task.files.filter((f) => typeof f === 'string' && f)
      else task.files = []
      // `steps` 是第三条：对象/字符串形状会让 `(task.steps || []).map` 与 `for...of` 抛错，
      // 而 pre-step 的 catch 会把整步注入降级（连 project/global insight 一起不注入）。
      if (!Array.isArray(task.steps)) task.steps = []
      if (!isRecord(task.fileMeta)) task.fileMeta = {}
      else {
        // 单个 rel 的值不是对象时 `touchTaskFile()` 会往字符串上写属性而抛错：按空对象归一。
        for (const rel of Object.keys(task.fileMeta)) {
          if (!isRecord(task.fileMeta[rel])) task.fileMeta[rel] = {}
        }
      }
    }
    const bindingDoc = this._loadJson(path.join(this.dir, BINDING_FILE), {})
    this.binding = isRecord(bindingDoc) ? bindingDoc : {}
    this._baseBinding = new Map(Object.entries(this.binding))
    const watchDoc = this._loadJson(path.join(this.dir, WATCH_FILE), [])
    const rawWatch = Array.isArray(watchDoc) ? watchDoc.filter((r) => typeof r === 'string' && r) : []
    // 老版本可能把同一个物理目录按不同大小写写了两条（Windows/macOS 大小写不敏感）：
    // 加载时归一，加载后下一次 save 顺手把 watch.json 也治好。
    this.watchlist = dedupeWatchRoots(rawWatch)
    if (this.watchlist.length !== rawWatch.length) this._dirtyWatch = true
    if (watchDoc !== null && !Array.isArray(watchDoc)) {
      console.error(`[dsh-project-memory] ${WATCH_FILE} is not an array; starting with no watch roots`)
    }
    // 这四个集合的内容刚刚被换掉，让 auxCharsOf/精确估算重算（而不是沿用上一份实例的账）。
    this._auxVersion++
    this._formatWritten = existsSafe(path.join(this.dir, FORMAT_FILE))
    this._readOnly = this._readErrors.size > 0 || this._shardsDirError !== null
    if (this._readOnly) this._warnReadOnly()
  }

  /**
   * 清掉 ≤0.5.10 留下的 `type-cache/`：三个增强入口都只在文件重新索引后触发，内容哈希
   * 必然是新值，缓存永远命中不了。实测本仓库残留 9827 个文件、`du` 41MB。
   */
  _removeLegacyTypeCache() {
    const dir = path.join(this.dir, LEGACY_TYPE_CACHE_DIR)
    if (!existsSafe(dir)) return
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      // 权限/占用导致删不掉也不影响 store 本身
    }
  }

  // ---- v0.5 insights：project 级 insight 文档（任务级在 task.insights[]） ----
  // insight 是**唯一**的记忆实体，`kind:'experience'` 就是 v0.4 的经验笔记。旧 store 的
  // experience.json 只导入一次，随后改名成 `experience.json.migrated` 只读归档（不删）。
  // 归档与导入必须分开判：老用户的 `migratedAt` 早已写上，只看它会让旧文件永远收不走。
  _loadInsights() {
    const file = path.join(this.dir, INSIGHTS_FILE)
    const doc = this._loadJson(file, null)
    // 形状不对（`items` 不是数组）不是"没有记忆"：直接换成空文档会在下一次 save 覆盖唯一副本。
    // 与解析失败同一处置——先备份再重来；备份失败就彻底禁止落盘（宁可这轮不写）。
    if (doc !== null && !(isRecord(doc) && Array.isArray(doc.items))) {
      const backup = `${file}.${Date.now()}.corrupt`
      try {
        renameSync(file, backup)
        console.error(`[dsh-project-memory] ${INSIGHTS_FILE} has an unexpected shape; moved to ${path.basename(backup)}`)
      } catch (err) {
        this._writeBlocked = true
        console.error(`[dsh-project-memory] ${INSIGHTS_FILE} has an unexpected shape and could not be backed up: ${err?.message || err}; writes disabled`)
      }
    }
    this.insights = isRecord(doc) && Array.isArray(doc.items)
      // items 里混进 null/非对象（手改或旧版写入）会让迁移与召回逐个 `.title` 抛错——过滤掉。
      ? { ...doc, items: doc.items.filter(isRecord) }
      : { version: 1, migratedAt: null, items: [] }
    this._migrateExperienceToInsights()
    // 懒回填派生 trigger（纯确定性、幂等；不调用模型，不改写已有字段）
    if (backfillDerivedTriggers(this.insights)) this._dirtyInsights = true
    // 迁移与回填都会改 items；换掉整个文档后让 auxCharsOf/精确估算重算。
    this._baseInsightIds = new Set(this.insights.items.map((it) => it?.id).filter(Boolean))
    this._auxVersion++
  }

  _migrateExperienceToInsights() {
    const legacyFile = path.join(this.dir, EXPERIENCE_FILE)
    const legacyOnDisk = existsSafe(legacyFile)
    const legacy = Array.isArray(this.experience) ? this.experience : []
    if (legacyOnDisk && !Array.isArray(this.experience)) {
      console.error(`[dsh-project-memory] ${EXPERIENCE_FILE} is not an array; importing nothing (file kept as-is)`)
      return
    }
    // 已经迁移过、或没有可导入的输入：只负责把残留的旧文件归档，然后清空内存副本。
    if (this.insights.migratedAt || (!legacyOnDisk && legacy.length === 0)) {
      if (legacyOnDisk) {
        try {
          renameSync(legacyFile, `${legacyFile}.migrated`)
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            console.error(`[dsh-project-memory] could not archive ${EXPERIENCE_FILE}: ${err.message}`)
          }
        }
      }
      this.experience = []
      return
    }
    // 需要导入：整段"读 insights → 合并 → 写回 → 归档旧文件"必须放在跨进程目录锁里。
    // 否则两个 dsh 同时升级同一个旧 store 时，后写的迁移会把另一个进程刚写入的 insight 覆盖掉。
    const release = acquireDirLock(this.dir, { timeoutMs: 2000, ensureDir: false, maxHoldMs: 10 * 60_000 })
    if (!release) {
      // 保持 experience 原样，下一次 load() 再试；本次查询暂时看不到旧笔记，但不丢数据。
      console.error(`[dsh-project-memory] ${EXPERIENCE_FILE} migration skipped: store is busy; will retry on next load`)
      return
    }
    let imported = 0
    try {
      // 等锁期间另一个进程可能已经迁移完：以磁盘为准，绝不能用等锁前的旧快照覆盖它。
      const insightsPath = path.join(this.dir, INSIGHTS_FILE)
      const diskDoc = this._loadJson(insightsPath, null)
      if (isRecord(diskDoc) && Array.isArray(diskDoc.items) && diskDoc.migratedAt) {
        this.insights = { ...diskDoc, items: diskDoc.items.filter(isRecord) }
      } else {
        const now = new Date().toISOString()
        // 锁内重读到的 diskDoc 可能已有另一个进程刚写入的条目（只是还没写 migratedAt）。
        // 不能拿等锁前的 this.insights 整份覆盖：那会把对方的条目静默丢掉。
        const baseDoc = isRecord(diskDoc) && Array.isArray(diskDoc.items)
          ? { ...diskDoc, items: diskDoc.items.filter(isRecord) }
          : this.insights
        const mergedItems = [...baseDoc.items]
        const known = new Set(mergedItems.map((it) => it.id))
        for (const item of legacy) {
          if (!item || !item.problem || known.has(item.id)) continue
          known.add(item.id)
          mergedItems.push({
            id: item.id,
            kind: 'experience',
            scope: 'project',
            title: String(item.problem).slice(0, 120),
            problem: item.problem,
            solution: item.solution,
            files: item.sourceFile ? [item.sourceFile] : [],
            symbols: [],
            sourceTaskIds: [],
            source: 'migrate',
            confidence: 1,
            hitCount: 0,
            createdAt: item.createdAt || now,
            updatedAt: item.updatedAt || now,
          })
          imported++
        }
        this.insights = { ...baseDoc, items: mergedItems, migratedAt: now }
        mkdirSync(this.dir, { recursive: true })
        writeJsonAtomic(insightsPath, this.insights, { ensureDir: false })
      }
      if (legacyOnDisk) {
        try {
          renameSync(legacyFile, `${legacyFile}.migrated`)
        } catch (err) {
          // 另一个进程可能已经归档走了；ENOENT 不算失败。
          if (err?.code !== 'ENOENT') {
            console.error(`[dsh-project-memory] could not archive ${EXPERIENCE_FILE} (imported ${imported} note(s)): ${err.message}`)
          }
        }
      }
      this.experience = []
    } catch (err) {
      // 没写进 insights.json 就**不能**把旧文件收走：那会真的丢数据。
      console.error(`[dsh-project-memory] insights migration write failed, keeping ${EXPERIENCE_FILE}: ${err.message}`)
    } finally {
      release()
    }
  }

  insightsDoc() {
    return this.insights
  }

  insightItems() {
    return this.insights.items
  }

  replaceInsightItems(items) {
    const next = new Set((items || []).map((it) => it?.id).filter(Boolean))
    // 与上次落盘的基线比，而不是与当前数组比：调用方经常先原地 splice 再调用这里。
    trackIdChanges(this._baseInsightIds, next, {
      deleted: this._deletedInsightIds,
      created: this._createdInsightIds,
    })
    this.insights.items = items
    this._baseInsightIds = next
    this._dirtyInsights = true
    this._auxVersion++
  }

  /**
   * 调用方**直接改过** task 内容（含 task 内条目）后的标脏入口：任务树不走 `addTask` /
   * `updateTask`，这里不 bump 内容版本的话精确估算会停在前一水位。
   */
  markTasksDirty() {
    this._dirtyTasks = true
    this._auxVersion++
  }

  cleanStaleTmp({ force = false } = {}) {
    // store 根目录只有几个文件，每次扫很便宜；`shards/` 是 O(N)（12k 分片时在 NTFS 上会卡），
    // 60s 扫一次足够，`force` 给测试/诊断用。
    const now = Date.now()
    const scanDirs = [this.dir]
    if (force || now - this._lastShardTmpSweep >= 60_000) {
      this._lastShardTmpSweep = now
      scanDirs.push(path.join(this.dir, SHARDS_DIR))
    }
    for (const dir of scanDirs) {
      let entries
      try {
        entries = readdirSync(dir)
      } catch {
        continue
      }
      for (const name of entries) {
        if (!name.endsWith('.tmp')) continue
        try {
          if (now - statSync(path.join(dir, name)).mtimeMs > 60000) unlinkSync(path.join(dir, name))
        } catch {
          // already gone or locked; skip
        }
      }
    }
  }

  /**
   * store 目录**自我忽略**：放一个内容为 `*` 的 `.gitignore`。不改用户的 `.gitignore`
   * （那是用户的文件，且"忘了加"的代价是误提交）；git 会读取任意子目录下的 `.gitignore`，
   * `*` 连它自己一起命中，整棵树不会进 `git status`。要随仓库提交用 `git add -f`。
   *
   * **不缓存"文件已存在"**：只省一次 stat，却会把外部删除（`git clean -fdx`）变成
   * 本进程剩余生命周期都不再自我忽略，store 可能被下一次 `git add` 带进提交。
   */
  ensureSelfIgnore() {
    ensureSelfIgnoreDir(this.dir)
  }

  /** 重新记下每个任务当前可见的 insight id：只在加载成功 / 整份 tasks 落盘成功后调用。 */
  _resetTaskInsightBases() {
    this._baseTaskInsightIds = new Map()
    this._baseTaskArchived = new Map()
    for (const task of Array.isArray(this.tasks) ? this.tasks : []) {
      if (!task?.id) continue
      const ids = Array.isArray(task.insights) ? task.insights.map((it) => it?.id).filter(Boolean) : []
      this._baseTaskInsightIds.set(task.id, new Set(ids))
      this._baseTaskArchived.set(task.id, task.archived === true)
    }
  }

  /** 是否有待落盘的变更；逐出缓存前用它避免为干净 store 触发 save 的旁路副作用。 */
  hasDirty() {
    return this._compactQueue.size > 0
      || this._needsShardRewrite
      || this._dirtyShards.size > 0
      || this._removedShards.size > 0
      || this._dirtyInsights
      || this._dirtyTasks
      || this._dirtyBinding
      || this._dirtyWatch
  }

  /**
   * @param {{ timeoutMs?: number }} [options] 等锁上限，默认 15s：写路径的正确性靠**同步等待**，
   *   用户结束对话就会关 dsh，不等后台重试；重试只是长驻进程的兜底。
   * @returns {boolean} 是否真的落盘（无脏数据也算成功）
   */
  save(options = {}) {
    // 没有脏数据就不落盘：watch 每轮对每个根都无条件 commit → save，否则末尾的 IDF 缓存失效
    // 会打在跨实例共享的 store 上，等于每轮清空一次复用。待压实队列不算脏，但也要有界推进。
    const compacting = this._compactQueue.size > 0
    // `!formatWritten` 只在**真有内容**时才算脏：否则一次空提交（或 global-only 写入后
    // 对 project store 的 commit）就会给没有记忆的项目造出 `.dsh-project-memory/format.json`，
    // 还会被 nestedStoreRoots 当成“自带 store 的嵌套项目”跳过整棵子树。
    const hasContent = this.hasContent
    const dirty =
      compacting ||
      this._needsShardRewrite ||
      this._dirtyShards.size > 0 ||
      this._removedShards.size > 0 ||
      this._dirtyInsights ||
      this._dirtyTasks ||
      this._dirtyBinding ||
      this._dirtyWatch ||
      (!this._formatWritten && !this._legacyBlocked && hasContent)
    if (this._writeBlocked) {
      // 形态损坏且备份失败：这一轮绝不落盘，否则空文档会覆盖唯一副本。
      this.lastSaveOk = false
      trackDirty(this)
      this._warnReadOnly()
      return false
    }
    if (this._readOnly) {
      // 目录级读失败单独重试：`readFileSync(目录)` 永远 EISDIR，不能混进文件集合。
      if (this._shardsDirError) {
        try {
          readdirSync(this._shardsDirError)
          this._shardsDirError = null
        } catch {
          this.lastSaveOk = false
          trackDirty(this)
          this._warnReadOnly()
          return false
        }
      }
      // 权限/瞬时占用修好后允许同一进程重试；只有全部读错误消失才解除只读。
      let recovered = true
      for (const file of this._readErrors) {
        try {
          // 读到空串不算恢复：0 字节是断电残留，覆盖它等于把唯一副本换成空文档。
          if (!readFileSync(file, 'utf8').trim()) {
            recovered = false
            break
          }
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            recovered = false
            break
          }
        }
      }
      if (recovered) {
        this._readErrors.clear()
        this._readOnly = false
      } else {
        this.lastSaveOk = false
        trackDirty(this)
        this._warnReadOnly()
        return false
      }
    }
    if (dirty) {
      // 目录可能在 load 之后被外部删掉：`_storeDirReady` 只当"上次写过"的快路径，命中时补一次
      // stat；失配就重建目录，并让分片/格式/忽略三处的已就绪状态一起失效。
      let dirReady = this._storeDirReady
      if (dirReady) {
        try {
          statSync(this.dir)
        } catch (err) {
          // 只有 ENOENT 才重建；EACCES / ENOTDIR 交给锁走原来的静默失败路径，不升级成抛错。
          if (err?.code === 'ENOENT') dirReady = false
        }
      }
      if (!dirReady) {
        try {
          mkdirSync(this.dir, { recursive: true })
        } catch {
          this.lastSaveOk = false
          trackDirty(this)
          this._scheduleSaveRetry()
          return false
        }
        this._storeDirReady = true
        this._shardsDirReady = false
        this._formatWritten = false
      }
    }
    // 崩溃遗留的 *.tmp 无论有没有脏数据都顺手清掉（两次 readdir，自带 try/catch）
    this.cleanStaleTmp()
    // 无脏数据也要补自我忽略：老版本建出来的 store 会在下一次 save 时补上。
    this.ensureSelfIgnore()
    if (!dirty) {
      this.lastSaveOk = true
      untrackDirty(this)
      return true
    }
    // 跨进程：整段读改写放进目录锁，默认同步等 15s。拿不到锁就保持脏状态并登记退出 flush，
    // 默认静默，不向用户/模型抛提示。
    const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 15000
    // `maxHoldMs`：同一次启动内 pid 被别的进程复用后，残留锁会一直被当成"活锁"（Windows 上
    // 没有 /proc，看不出 pid 复用）。一次写盘只在毫秒级持锁，超过 10 分钟就不可能是"正在写"。
    const release = acquireDirLock(this.dir, { timeoutMs, ensureDir: false, maxHoldMs: 10 * 60_000 })
    if (!release) {
      this.lastSaveOk = false
      trackDirty(this)
      if (!this._lockWarned) {
        this._lockWarned = true
        debugPersistence(`[dsh-project-memory] store ${this.dir} is busy (another dsh process is writing); this write is pending.`)
      }
      this._scheduleSaveRetry()
      return false
    }
    let removalFailed = false
    try {
      // 先合并另一进程已落盘的小文档，再写；分片按“加载时 hash”做冲突检测。
      // 合并中读到坏文件（EACCES/EISDIR）时绝不能继续写：那会用本进程旧快照覆盖读不出来的
      // 文件，恰好丢掉另一进程刚写的条目。
      if (!this._mergeAuxFromDisk()) {
        this.lastSaveOk = false
        trackDirty(this)
        this._warnReadOnly()
        this._scheduleSaveRetry()
        return false
      }
      const shardWork = this._dirtyShards.size > 0
        || this._removedShards.size > 0
        || this._needsShardRewrite
        || this._compactQueue.size > 0
        || !this._formatWritten
        || this._formatDirty
      if (shardWork && !this._saveShards()) removalFailed = true
      if (this._dirtyInsights) {
        // v2 → v3 是纯语义升级，形状不变；老版本读到 v3 仍按 v2 字段解析。
        if (this.insights && this.insights.version !== 3) this.insights.version = 3
        writeJsonAtomic(path.join(this.dir, INSIGHTS_FILE), this.insights, { ensureDir: false })
        this._dirtyInsights = false
        // 合并基线在**这一份写成功后**就推进：后面的 binding/watch 写失败时，
        // 不能让 insights 的基线停在旧水位，否则下一次删除新建条目可能算不出墓碑。
        this._baseInsightIds = new Set(this.insights.items.map((it) => it?.id).filter(Boolean))
        this._createdInsightIds.clear()
      }
      if (this._dirtyTasks) {
        writeJsonAtomic(path.join(this.dir, TASKS_FILE), this.tasks, { ensureDir: false })
        this._dirtyTasks = false
        this._createdTaskIds.clear()
        this._resetTaskInsightBases()
      }
      if (this._dirtyBinding) {
        writeJsonAtomic(path.join(this.dir, BINDING_FILE), this.binding, { ensureDir: false })
        this._dirtyBinding = false
        // 这份内容已经落盘：基线推进、tombstone 清空，否则旧墓碑会误杀对方之后的新绑定。
        this._baseBinding = new Map(Object.entries(this.binding))
        this._deletedBindings.clear()
      }
      if (this._dirtyWatch) {
        writeJsonAtomic(path.join(this.dir, WATCH_FILE), this.watchlist, { ensureDir: false })
        this._dirtyWatch = false
      }
    } catch (err) {
      // 非锁原因的写失败（ENOSPC / EISDIR / 只读挂载）也要置 lastSaveOk=false 并登记 flush。
      this.lastSaveOk = false
      trackDirty(this)
      throw err
    } finally {
      release()
    }
    if (removalFailed) {
      // 其它文件已经写成功，只是删除没做完：保持脏、留给后台/退出 flush 重试，并如实返回 false。
      this.lastSaveOk = false
      trackDirty(this)
      this._scheduleSaveRetry()
    } else {
      this._saveRetryAttempts = 0
      this.lastSaveOk = true
      untrackDirty(this)
    }
    return !removalFailed
  }

  /** 首次写分片前建一次 shards/；之后每次 save 都省掉一次 mkdir。 */
  _ensureShardsDir() {
    if (this._shardsDirReady) return
    mkdirSync(path.join(this.dir, SHARDS_DIR), { recursive: true })
    this._shardsDirReady = true
  }

  /** 锁内刷新磁盘布局：另一进程可能已迁移/扩桶，按持久化的 count 重排，避免写回旧桶号。 */
  _refreshLayoutFromDisk() {
    const before = this._readErrors.size
    const doc = loadJson(path.join(this.dir, FORMAT_FILE), null, undefined, this._readErrors)
    if (this._readErrors.size > before) {
      this._readOnly = true
      return false
    }
    if (!doc) return true
    const count = Number.isFinite(doc.bucketCount) ? Math.max(1, Math.min(BUCKET_COUNT_MAX, Math.floor(doc.bucketCount))) : 0
    if (doc.version >= 3 && count > 0) {
      if (this._layout !== 'v3' || count !== this._bucketCount) {
        this._bucketCount = count
        this._bucketSize = Number.isFinite(doc.bucketSize) ? doc.bucketSize : BUCKET_TARGET_BYTES
        this._layout = 'v3'
        this._needsShardRewrite = true
      }
      // 崩溃/并发迁移遗留的旧分片或越界桶：必须全量重排，否则 cleanup 会删掉尚未入桶的条目。
      let names = []
      try {
        names = readdirSync(path.join(this.dir, SHARDS_DIR))
      } catch {
        names = []
      }
      for (const name of names) {
        if (!name.endsWith('.json')) continue
        const match = /^bucket-(\d{5})\.json$/.exec(name)
        if (!match) {
          this._needsShardRewrite = true
          break
        }
        if (Number(match[1]) >= count) {
          this._needsShardRewrite = true
          break
        }
      }
    } else if (this._layout === 'v3') {
      // 迁移保护态下 format 仍是 v2（_writeFormat 拒绝写）。此时不要翻回 v2 触发全量重排：
      // 那会让每一次 save 都重写整库，直到用户手工修好旧文件。
      if (this._legacyBlocked) return true
      this._layout = 'v2'
      this._needsShardRewrite = true
    }
    return true
  }

  /** 清掉旧布局/越界/崩溃遗留的 shard 文件（当前 bucketCount 之外的 bucket-* 与 v2 的 64 位 hash 文件）。 */
  _cleanupShardFiles(writtenNames = null) {
    let names = []
    try {
      names = readdirSync(path.join(this.dir, SHARDS_DIR))
    } catch {
      return
    }
    // 全量重排必须用“实际写过的桶名”做 keep：缩桶后新下标收到 0 条目的同名旧桶不会被重写，
    // 按范围保留会让它活下来并在下次 load 把已删条目读回来。
    const keep = writtenNames || new Set(Array.from({ length: this._bucketCount }, (_, i) => `bucket-${String(i).padStart(5, '0')}.json`))
    for (const name of names) {
      if (!name.endsWith('.json') || keep.has(name)) continue
      try {
        unlinkWithRetry(path.join(this.dir, SHARDS_DIR, name))
      } catch (err) {
        if (err?.code !== 'ENOENT') console.error(`[dsh-project-memory] stale shard ${name} could not be removed: ${err?.message || err}`)
      }
    }
  }

  _readBucket(index) {
    const map = new Map()
    const file = bucketRelPath(this.dir, index)
    if (!existsSafe(file)) return map
    const before = this._readErrors.size
    const doc = loadJson(file, null, undefined, this._readErrors)
    if (this._readErrors.size > before) {
      this._readOnly = true
      return null
    }
    if (!doc || !Array.isArray(doc.items)) return map
    for (const item of doc.items) {
      if (!item || typeof item.relPath !== 'string' || !isRecord(item.record)) continue
      map.set(item.relPath, { record: item.record, entries: Array.isArray(item.entries) ? item.entries : [] })
    }
    return map
  }

  _writeBucket(index, map, { keepEmpty = false, dir = null, sync = true } = {}) {
    // `dir` 是"桶文件所在目录"（重排时是暂存目录），不能再过 `bucketRelPath` 的 SHARDS_DIR 拼接。
    const file = dir
      ? path.join(dir, `bucket-${String(index).padStart(5, '0')}.json`)
      : bucketRelPath(this.dir, index)
    if (!map.size && !keepEmpty) {
      try {
        unlinkWithRetry(file)
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err
      }
      return
    }
    if (!dir) this._ensureShardsDir()
    const items = [...map.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([relPath, item]) => ({ relPath, record: item.record, entries: (item.entries || []).map(withoutPersistedDerived) }))
    writeJsonAtomic(file, {
      version: 3,
      bucket: index,
      bucketSize: this._bucketSize,
      items,
    }, { ensureDir: false, sync })
  }

  _writeFormat() {
    if (this._legacyBlocked) return
    const doc = {
      version: 3,
      layout: 'bucket',
      bucketSize: this._bucketSize,
      bucketCount: this._bucketCount,
    }
    if (this._formatDoc?.migratedFrom) doc.migratedFrom = this._formatDoc.migratedFrom
    writeJsonAtomic(path.join(this.dir, FORMAT_FILE), doc, { ensureDir: false })
    this._formatDoc = doc
    this._formatWritten = true
    this._formatDirty = false
  }

  _adoptBucketItem(rel, item) {
    this.files[rel] = item.record
    this.entries[rel] = (item.entries || []).filter(isRecord).map(withoutPersistedDerived)
    this._setFileTextChars(rel, JSON.stringify({ record: item.record, entries: this.entries[rel] }).length)
    this._entriesVersion++
    this._baseFileSha.set(rel, item.record?.sha256 ?? null)
  }

  /** 全量重写前合并磁盘：按 (indexedAt, bucket) 选最新副本；磁盘已消失的旧文件不能被内存复活。 */
  _mergeShardDiskForRewrite() {
    if (this._readOnly) return false
    let names = []
    try {
      names = readdirSync(path.join(this.dir, SHARDS_DIR)).filter((n) => n.endsWith('.json'))
    } catch {
      return true
    }
    const disk = new Map()
    let complete = true
    for (const name of names) {
      const before = this._readErrors.size
      const doc = loadJson(path.join(this.dir, SHARDS_DIR, name), null, undefined, this._readErrors)
      if (this._readErrors.size > before) {
        this._readOnly = true
        return false
      }
      if (!doc) {
        complete = false
        continue
      }
      const isBucket = Array.isArray(doc.items)
      for (const item of isBucket ? doc.items : [doc]) {
        if (!item || typeof item.relPath !== 'string' || !isRecord(item.record)) continue
        const at = isoMs(item.record.indexedAt)
        const prev = disk.get(item.relPath)
        // 同 rel 多副本（崩溃/降级）：时间新者胜；同时间优先 v3 桶。
        if (!prev || at > prev.at || (at === prev.at && isBucket && !prev.bucket)) {
          disk.set(item.relPath, { item, at, sha: item.record.sha256 ?? null, bucket: isBucket })
        }
      }
    }
    if (!complete) return false
    for (const [rel, entry] of disk) {
      const base = this._baseFileSha.get(rel) ?? null
      if (this._removedShards.has(rel)) {
        if (entry.sha !== base) {
          this._adoptBucketItem(rel, entry.item)
          this._removedShards.delete(rel)
        }
        continue
      }
      if (this._dirtyShards.has(rel)) {
        const local = this.files[rel]
        if (!local) continue
        const localSha = local.sha256 ?? null
        if (entry.sha === base || entry.sha === localSha) continue
        const localAt = isoMs(local.indexedAt)
        if (localAt > entry.at) continue
        this._adoptBucketItem(rel, entry.item)
        this._dirtyShards.delete(rel)
        this._warnConflict(rel)
        continue
      }
      if (!(rel in this.files)) {
        this._adoptBucketItem(rel, entry.item)
        continue
      }
      if (entry.sha === base) continue
      const localAt = isoMs(this.files[rel].indexedAt)
      if (entry.at >= localAt) this._adoptBucketItem(rel, entry.item)
    }
    // 另一进程已删除、本地未删除且不是本进程新建的文件：从内存移除，避免 rewrite 复活。
    for (const rel of Object.keys(this.files)) {
      if (this._dirtyShards.has(rel) || this._removedShards.has(rel) || !this._baseFileSha.has(rel)) continue
      if (disk.has(rel)) continue
      delete this.files[rel]
      delete this.entries[rel]
      this._setFileTextChars(rel, 0)
      this._baseFileSha.delete(rel)
      this._entriesVersion++
    }
    return true
  }

  _rewriteAllBuckets() {
    const groups = new Map()
    for (const rel of Object.keys(this.files)) {
      const index = bucketIndexOf(rel, this._bucketCount)
      let map = groups.get(index)
      if (!map) {
        map = new Map()
        groups.set(index, map)
      }
      map.set(rel, { record: this.files[rel], entries: this.entries[rel] || [] })
    }
    // 缩桶时“新布局下应为空”的桶也必须落成空文件：只写非空桶再删旧桶，一旦 unlink
    // 失败/进程在窗口内退出，同名旧桶会活下来；它的下标仍在新 bucketCount 内，
    // 范围检查发现不了，下一次 load 就把已删条目读回来。先把所有现存 in-range 桶清空，
    // 再写 format（顺序不能反）。
    try {
      for (const name of readdirSync(path.join(this.dir, SHARDS_DIR))) {
        const match = /^bucket-(\d{5})\.json$/.exec(name)
        if (!match) continue
        const index = Number(match[1])
        if (index < this._bucketCount && !groups.has(index)) groups.set(index, new Map())
      }
    } catch {
      // shards/ 还不存在：groups 里的桶会在下面建目录
    }
    const written = new Set()
    const stagingDir = path.join(this.dir, SHARDS_STAGING)
    const shardsDir = path.join(this.dir, SHARDS_DIR)
    const oldDir = path.join(this.dir, SHARDS_OLD)
    const marker = path.join(this.dir, REWRITE_MARKER)
    // 先把新布局整体写进暂存目录：旧桶在这一步**完全不被动**，崩在这里等价于没发生。
    rmSync(stagingDir, { recursive: true, force: true })
    mkdirSync(stagingDir, { recursive: true })
    for (const [index, map] of groups) {
      // 暂存桶不逐个 fsync：一次重排可能写上千个桶，每个 fsync 都要数毫秒（实测 156 桶
      // 1.5s → 50ms）。掉电窗口的兜底是"提交点之前旧目录完好"；kill -9 不丢页缓存，
      // 崩溃恢复只看标记与目录，两种崩溃都不丢数据。
      this._writeBucket(index, map, { keepEmpty: true, dir: stagingDir, sync: false })
      written.add(`bucket-${String(index).padStart(5, '0')}.json`)
    }
    // 暂存目录里也放一份布局描述：交换后 format 还没写就崩时，靠它补齐。
    writeJsonAtomic(path.join(stagingDir, FORMAT_FILE), {
      version: 3,
      layout: 'bucket',
      bucketSize: this._bucketSize,
      bucketCount: this._bucketCount,
    }, { ensureDir: false })
    // 提交点：标记 → 换目录 → 写 format → 清标记。标记之后任何一步崩溃都由 load 的恢复路径收尾。
    writeFileSync(marker, String(Date.now()))
    rmSync(oldDir, { recursive: true, force: true })
    if (existsSafe(shardsDir)) renameSync(shardsDir, oldDir)
    renameSync(stagingDir, shardsDir)
    this._writeFormat()
    try {
      unlinkSync(marker)
    } catch {
      // 标记已不在：等价于已提交
    }
    rmSync(oldDir, { recursive: true, force: true })
    // 全量重排后重建冲突基线：否则后续 removeFile 会拿不到 base、误判成"对方更新"。
    this._baseFileSha = new Map(Object.keys(this.files).map((rel) => [rel, this.files[rel].sha256 ?? null]))
    return written
  }

  /**
   * 收尾被中断的桶重排。崩溃点由"标记 + 两个目录"唯一确定：
   *  - 暂存还在、正式目录仍是旧的 → 交换未开始：删暂存，继续用旧布局；
   *  - 正式目录已换、旧目录还在、暂存没了 → 交换完成但 format 未写：用桶内那份布局描述补齐 format；
   *  - 正式目录不在、暂存还在 → 死在两次 rename 之间：把暂存补成正式目录再补齐 format。
   * 三种情况都不会丢条目：旧桶要么没动过，要么完整躺在 `shards.old/` 里。
   */
  _recoverInterruptedRewrite() {
    const marker = path.join(this.dir, REWRITE_MARKER)
    if (!existsSafe(marker)) return
    const shardsDir = path.join(this.dir, SHARDS_DIR)
    const stagingDir = path.join(this.dir, SHARDS_STAGING)
    const oldDir = path.join(this.dir, SHARDS_OLD)
    // 另一个进程可能正在重排（标记已写、目录正在换）：load 不做加锁就动目录会把它拆掉。
    // 拿不到锁就认为"有人在做"，跳过恢复——下次启动再来（旧目录与暂存都还在，不会更糟）。
    const release = acquireDirLock(this.dir, { timeoutMs: 200, ensureDir: false, maxHoldMs: 10 * 60_000 })
    if (!release) return
    try {
      if (!existsSafe(shardsDir) && existsSafe(stagingDir)) renameSync(stagingDir, shardsDir)
      if (existsSafe(shardsDir) && existsSafe(oldDir) && !existsSafe(stagingDir)) {
        // 交换完成、format 未写：桶内那份描述就是本次重排的目标布局。
        const staged = loadJson(path.join(shardsDir, FORMAT_FILE), null, undefined, this._readErrors)
        if (staged && Number.isFinite(staged.bucketCount)) {
          writeJsonAtomic(path.join(this.dir, FORMAT_FILE), staged, { ensureDir: false })
          this._formatDoc = staged
        }
      }
      rmSync(stagingDir, { recursive: true, force: true })
      rmSync(oldDir, { recursive: true, force: true })
      try {
        unlinkSync(marker)
      } catch {
        // 已不在
      }
      console.error('[dsh-project-memory] recovered an interrupted shard rewrite; no entries were lost')
    } catch (err) {
      // 恢复失败：保留标记，下次启动再试；本轮按现有目录能读到什么算什么（不会更糟）。
      console.error(`[dsh-project-memory] shard rewrite recovery failed: ${err?.message || err}`)
    } finally {
      release()
    }
  }

  /** 写分片。返回 false 表示删除/写入有失败（保持脏状态，留给重试）。 */
  _saveShards() {
    if (this._readOnly) return false
    if (!this._refreshLayoutFromDisk()) return false
    // 存量压实：≤0.5.10 的分片带派生字段，每轮有界地把它们标脏重写。
    let compactBudget = COMPACT_BATCH
    for (const rel of this._compactQueue) {
      if (compactBudget-- <= 0) break
      this._compactQueue.delete(rel)
      if (this.files[rel]) this._dirtyShards.add(rel)
    }
    const hasFiles = Object.keys(this.files).length > 0
    let rewrite = this._needsShardRewrite || this._layout !== 'v3' || this._bucketCount === 0 || (!this._formatWritten && hasFiles)
    const ops = this._dirtyShards.size + this._removedShards.size
    this._shardOpsSinceResize += ops
    if (!rewrite && this._layout === 'v3') {
      // 批量变更每 2048 个文件校准一次；逐文件增量每 64 次校准一次，避免每次 save 做全库估算。
      const threshold = ops > 32 ? 2048 : 64
      if (this._shardOpsSinceResize >= threshold) {
        this._shardOpsSinceResize = 0
        const bytes = estimateShardBytes(this.files, this.entries)
        const target = this._bucketCount * this._bucketSize
        if (bytes > target * 1.5) {
          const next = Math.max(chooseBucketCount(bytes), Math.ceil(this._bucketCount * 1.5))
          if (next > this._bucketCount) {
            this._bucketCount = next
            rewrite = true
          }
        } else if (bytes < target * 0.5) {
          const next = chooseBucketCount(bytes)
          if (next < this._bucketCount) {
            this._bucketCount = next
            rewrite = true
          }
        }
      }
    }
    const needsFormat = (!this._formatWritten || this._formatDirty) && !this._legacyBlocked
    if (!rewrite && !hasFiles && this._dirtyShards.size === 0 && this._removedShards.size === 0) {
      if (needsFormat) {
        if (this._bucketCount === 0) this._bucketCount = 1
        this._writeFormat()
      }
      return true
    }
    if (rewrite) {
      if (!this._mergeShardDiskForRewrite()) return false
      if (this._layout !== 'v3' || this._bucketCount === 0) {
        this._bucketCount = chooseBucketCount(estimateShardBytes(this.files, this.entries))
      }
      const written = this._rewriteAllBuckets()
      this._writeFormat()
      this._layout = 'v3'
      this._needsShardRewrite = false
      this._compactQueue.clear()
      this._dirtyShards.clear()
      this._removedShards.clear()
      this._shardOpsSinceResize = 0
      this._cleanupShardFiles(written)
      return true
    }

    const touched = new Map()
    const add = (rel, kind) => {
      const index = bucketIndexOf(rel, this._bucketCount)
      let group = touched.get(index)
      if (!group) {
        group = { dirty: new Set(), removed: new Set() }
        touched.set(index, group)
      }
      group[kind].add(rel)
    }
    for (const rel of this._removedShards) add(rel, 'removed')
    for (const rel of this._dirtyShards) if (!this._removedShards.has(rel)) add(rel, 'dirty')

    let ok = true
    for (const [index, group] of touched) {
      const disk = this._readBucket(index)
      if (!disk) {
        ok = false
        continue
      }
      // 先采用磁盘上其他进程对“未触碰文件”的更新，避免整桶重写把它们覆盖掉。
      for (const [rel, item] of disk) {
        if (group.dirty.has(rel) || group.removed.has(rel)) continue
        const base = this._baseFileSha.get(rel) ?? null
        const diskSha = item.record?.sha256 ?? null
        if (diskSha !== base || !(rel in this.files)) this._adoptBucketItem(rel, item)
      }
      for (const rel of group.dirty) {
        const local = this.files[rel]
        if (!local) continue
        const diskItem = disk.get(rel)
        const base = this._baseFileSha.get(rel) ?? null
        const nextSha = local.sha256 ?? null
        const diskSha = diskItem?.record?.sha256 ?? null
        if (diskItem && diskSha !== base && diskSha !== nextSha) {
          const localAt = isoMs(local.indexedAt)
          const diskAt = isoMs(diskItem.record?.indexedAt)
          if (localAt <= diskAt) {
            this._adoptBucketItem(rel, diskItem)
            this._warnConflict(rel)
            disk.set(rel, diskItem)
            continue
          }
        }
        disk.set(rel, { record: local, entries: this.entries[rel] || [] })
        this._baseFileSha.set(rel, nextSha)
      }
      for (const rel of group.removed) {
        const diskItem = disk.get(rel)
        const base = this._baseFileSha.get(rel) ?? null
        if (diskItem && (diskItem.record?.sha256 ?? null) !== base) {
          this._adoptBucketItem(rel, diskItem)
          this._warnConflict(rel)
          continue
        }
        disk.delete(rel)
        this._baseFileSha.delete(rel)
      }
      try {
        this._writeBucket(index, disk)
      } catch (err) {
        ok = false
        console.error(`[dsh-project-memory] bucket ${index} write failed: ${err?.message || err}`)
        continue
      }
      for (const rel of group.dirty) this._dirtyShards.delete(rel)
      for (const rel of group.removed) this._removedShards.delete(rel)
    }
    if ((!this._formatWritten || this._formatDirty) && !this._legacyBlocked) {
      if (this._bucketCount === 0) this._bucketCount = 1
      this._writeFormat()
    }
    if (ok) this._cleanupShardFiles()
    return ok
  }

  /** 退出/卸载路径的同步兜底（见 util/flush.js）。 */
  flushPending(timeoutMs = 1500) {
    return this.save({ timeoutMs })
  }

  /** 锁竞争后的有限次延迟重试；失败仍保持脏状态，下一次写继续尝试。 */
  _scheduleSaveRetry() {
    // 间隔表与 staleMs 的耦合见 `LOCK_RETRY_DELAYS`（同机崩溃锁由 pid 判活立即回收，这里只兜跨机 stale 锁）。
    const delays = LOCK_RETRY_DELAYS
    if (this._saveRetryTimer || this._saveRetryAttempts >= delays.length) return
    const delay = delays[this._saveRetryAttempts++]
    this._saveRetryTimer = setTimeout(() => {
      this._saveRetryTimer = null
      try {
        this.save({ timeoutMs: 2000 })
      } catch (err) {
        console.error(`[dsh-project-memory] deferred save failed: ${err?.message || err}`)
      }
    }, delay)
    this._saveRetryTimer.unref?.()
  }

  /** 冲突只提示一次：这是“对方更新更晚”的正常并发结果，不是每轮刷屏的故障。 */
  _warnConflict(rel) {
    if (this._conflictWarned.has(rel)) return
    this._conflictWarned.add(rel)
    console.error(`[dsh-project-memory] ${rel} changed by another dsh process; this local copy was not written (it will be re-derived on the next scan).`)
  }

  /**
   * 写盘前把另一进程已落盘的小文档合并进来：同 id 取 `updatedAt` 新的一侧，本进程删掉的 id
   * 用墓碑挡住，避免"删了又被对方的旧副本复活"。分片不走这里（按 hash 冲突检测）。
   */
  _mergeAuxFromDisk() {
    const before = this._readErrors.size
    if (this._dirtyInsights) {
      // 先按“上次落盘基线”记墓碑：prune/applyDecay 等原地 splice 不经过 replaceInsightItems。
      // created 也一起补记：正常路径上 replaceInsightItems 已经把新 id 记过，这里是幂等的；
      // 少这一分支时，将来若有“直接 splice 新增”的写法，新条目会在落盘时被当成对端删除而丢掉。
      const current = new Set(this.insights.items.map((it) => it?.id).filter(Boolean))
      trackIdChanges(this._baseInsightIds, current, {
        deleted: this._deletedInsightIds,
        created: this._createdInsightIds,
      })
      const disk = this._loadJson(path.join(this.dir, INSIGHTS_FILE), null)
      const merged = mergeById({
        diskItems: isRecord(disk) && Array.isArray(disk.items) ? disk.items : null,
        localItems: this.insights.items,
        deletedIds: this._deletedInsightIds,
        createdIds: this._createdInsightIds,
      })
      if (merged) {
        this.insights = { ...this.insights, items: merged }
        this._baseInsightIds = new Set(this.insights.items.map((it) => it?.id).filter(Boolean))
        this._auxVersion++
      }
    }
    if (this._dirtyTasks) {
      const disk = this._loadJson(path.join(this.dir, TASKS_FILE), [])
      if (Array.isArray(disk)) {
        const byId = new Map()
        for (const t of disk) if (isRecord(t) && t.id) byId.set(t.id, t)
        for (const t of this.tasks) {
          if (!isRecord(t) || !t.id || this._deletedTaskIds.has(t.id)) {
            if (isRecord(t) && t.id) byId.delete(t.id)
            continue
          }
          const prev = byId.get(t.id)
          if (this._staleAnchorIds.has(t.id)) {
            this._staleAnchorIds.delete(t.id)
            // 按**合并后**的条目决定：另一进程可能刚给这条锚点写了记忆，不能跟着空壳一起删。
            const mergedInsights = prev
              ? mergeTaskInsights(t, prev, this._baseTaskInsightIds.get(t.id) || new Set())
              : (Array.isArray(t.insights) ? t.insights : [])
            if (mergedInsights.length === 0) {
              byId.delete(t.id)
              this._deletedTaskIds.add(t.id)
              this._createdTaskIds.delete(t.id)
              continue
            }
          }
          if (!prev) {
            // 同 insights：磁盘缺失 = 对方删了，只有本进程新建的任务才补写。
            if (this._createdTaskIds.has(t.id)) byId.set(t.id, t)
            continue
          }
          // 任务级条目单独合并：两边都可能新增/删除，按整条任务的时间戳选一侧会静默丢一边。
          const base = this._baseTaskInsightIds.get(t.id) || new Set()
          const mergedInsights = mergeTaskInsights(t, prev, base)
          // 步骤/标题以 `updatedAt` 为准（todo/write 与显式编辑都会刷新它）；文件热点只刷新
          // `lastActiveAt`，不能让它把另一进程刚写的步骤盖回旧值。
          const semanticLocal = newerIso(t.updatedAt, prev.updatedAt) >= 0
          const semantic = semanticLocal ? t : prev
          // 归档是语义状态，不能靠 updatedAt 猜：普通步骤/热点写也会刷新 updatedAt。
          // 只有本地相对基线**显式改过** archived 时才取本地，否则一律取磁盘。
          const baseArchived = this._baseTaskArchived.get(t.id)
          const archived = (t.archived === true) === baseArchived ? prev.archived === true : t.archived === true
          const merged = {
            ...semantic,
            archived,
            insights: mergedInsights,
            ...mergeTaskFileState(t, prev),
            updatedAt: newerIso(t.updatedAt, prev.updatedAt) >= 0 ? t.updatedAt : prev.updatedAt,
            lastActiveAt: newerIso(t.lastActiveAt, prev.lastActiveAt) >= 0 ? t.lastActiveAt : prev.lastActiveAt,
          }
          byId.set(t.id, merged)
        }
        // `removeTask` 已把它从内存数组移除，上面循环看不到；不在这里剔除会在同一次 save 里被写回。
        for (const id of this._deletedTaskIds) byId.delete(id)
        // 不在本地列表里的候选（已被删除/迁移）不再跟踪；下一轮 prune 会重新登记。
        this._staleAnchorIds.clear()
        this.tasks = [...byId.values()]
        this._auxVersion++
      }
    }
    if (this._dirtyBinding) {
      const disk = this._loadJson(path.join(this.dir, BINDING_FILE), {})
      if (isRecord(disk)) {
        // 只回写“相对加载基线有变化”的本地项。整份本地快照覆盖会把另一进程刚改的
        // 绑定回退成旧任务，也会让本地旧内存把对方刚删的会话复活。
        const merged = { ...disk }
        const sids = new Set([...Object.keys(this.binding), ...this._baseBinding.keys(), ...Object.keys(disk)])
        for (const sid of sids) {
          const localVal = this.binding[sid]
          const baseVal = this._baseBinding.get(sid)
          if (localVal !== baseVal) {
            if (localVal === undefined) delete merged[sid]
            else merged[sid] = localVal
          } else if (disk[sid] === undefined) {
            delete merged[sid]
          } else {
            merged[sid] = disk[sid]
          }
        }
        this.binding = merged
        this._auxVersion++
      }
    }
    if (this._dirtyWatch) {
      const disk = this._loadJson(path.join(this.dir, WATCH_FILE), [])
      if (Array.isArray(disk)) {
        // 跨进程合并也按归一键去重：另一进程可能写了同一目录的另一种大小写。
        const merged = dedupeWatchRoots([...disk, ...this.watchlist])
          .filter((r) => !this._removedWatch.has(watchRootKey(r)))
        this.watchlist = merged
        this._auxVersion++
      }
    }
    return this._readErrors.size === before
  }

  getIdfCache() {
    // IDF 只依赖 entries，按 entries 变更计数失效：只写经验/insight 或只做压实不会重建 IDF。
    if (this._idfCache && this._idfCache.version === this._entriesVersion) {
      return this._idfCache.idf
    }
    const idf = this._rebuildIdf()
    this._idfCache = { version: this._entriesVersion, idf }
    return idf
  }

  _rebuildIdf() {
    const entries = this.allEntries()
    const N = entries.length
    if (N === 0) return {}
    const df = {}
    for (const entry of entries) {
      // 语料必须与**检索**同源（search.js 的 weightedFieldText 含 title×5、keywords、summary、
      // terms、sourcePath）；手抄副本曾漏掉 terms/sourcePath，让只出现在 terms 里的词拿到虚高 IDF。
      const terms = tokenizeRaw(makeSearchText(entry))
      const seen = new Set(terms)
      for (const t of seen) {
        df[t] = (df[t] || 0) + 1
      }
    }
    const idf = {}
    for (const [t, df_t] of Object.entries(df)) {
      idf[t] = Math.log(1 + (N - df_t + 0.5) / (df_t + 0.5))
    }
    return idf
  }

  addWatch(root) {
    // 大小写不同的同一目录视为同一条：否则 `watch_repo` 传入不同大小写就登记两次，
    // 每轮扫两遍；`removeWatch` 还会漏掉另一条，重启后它又复活。
    const key = watchRootKey(root)
    if (!this.watchlist.some((r) => watchRootKey(r) === key)) {
      this.watchlist.push(root)
      this._dirtyWatch = true
      this._removedWatch.delete(key)
      this._auxVersion++
      return true
    }
    return false
  }

  removeWatch(root) {
    const key = watchRootKey(root)
    const before = this.watchlist.length
    this.watchlist = this.watchlist.filter((r) => watchRootKey(r) !== key)
    if (this.watchlist.length !== before) {
      // 墓碑按归一键记：磁盘上那条可能是另一种大小写的写法。
      this._removedWatch.add(key)
      this._dirtyWatch = true
      this._auxVersion++
    }
    return before !== this.watchlist.length
  }

  fileRecord(relPath) {
    return this.files[relPath]
  }

  markFile(relPath, record) {
    this.files[relPath] = record
    this._dirtyShards.add(relPath)
    this._removedShards.delete(relPath)
  }

  setEntries(relPath, entries) {
    if (entries.length) {
      // searchText 在内存里物化（写入/检索都靠它），但 save() 不会把它写盘。
      const enriched = entries.map((e) => {
        const out = withoutPersistedDerived({ ...e })
        out.searchText = makeSearchText(out)
        return out
      })
      this.entries[relPath] = enriched
      this._setFileTextChars(relPath, entryTextChars(enriched))
    } else {
      delete this.entries[relPath]
      this._setFileTextChars(relPath, 0)
    }
    this._entriesVersion++
    this._dirtyShards.add(relPath)
    this._removedShards.delete(relPath)
  }

  removeFile(relPath) {
    if (relPath in this.files) {
      delete this.files[relPath]
      delete this.entries[relPath]
      this._setFileTextChars(relPath, 0)
      this._entriesVersion++
      this._dirtyShards.add(relPath)
      this._removedShards.add(relPath)
    }
  }

  /** entries 的变更计数：派生缓存（符号索引）据此失效。 */
  get entriesVersion() {
    return this._entriesVersion
  }

  /**
   * 这个 store 里有没有任何"事实"。用于判断"值不值得为一条记账把它落盘"：从没被索引过、
   * 也没写过任何东西的根，不该因一次**全局** insight 命中就被建出目录（审计侧同理）。
   * 刻意不调 `stats()`——那个会 `allEntries()` 物化 `searchText`。
   */
  get hasContent() {
    return (
      Object.keys(this.files).length > 0 ||
      this.experience.length > 0 ||
      this.tasks.length > 0 ||
      this.insights.items.length > 0 ||
      Object.keys(this.binding).length > 0 ||
      this.watchlist.length > 0
    )
  }

  /** 还有多少个老分片等着被 save() 压实（0 = 存量已收敛）。 */
  get pendingCompaction() {
    return this._compactQueue.size
  }

  allEntries() {
    const out = []
    let materialized = 0
    for (const [relPath, list] of Object.entries(this.entries)) {
      let addedChars = 0
      for (const entry of list) {
        // searchText 不落盘，首次用到时按需物化并挂在对象上（同一 entry 只算一次）。
        if (entry.searchText === undefined) {
          entry.searchText = makeSearchText(entry)
          addedChars += entry.searchText.length
          materialized++
        }
        out.push(entry)
      }
      // 物化是实打实的内存增量（70119 条目实测 +34MB），必须进上界——按文件替换，与写路径同语义。
      if (addedChars) this._setFileTextChars(relPath, (this._fileTextChars.get(relPath) || 0) + addedChars)
    }
    // 物化只改 entry 对象、不改 entries 构成，`_entriesVersion` 不动，所以要单独的失效键。
    if (materialized) this._materializeVersion++
    return out
  }

  // v0.4 的 experience 读写入口已随统一存储删除：经验笔记现在是 `kind:'experience'` 的 insight，
  // `experience.json` 只剩 `_migrateExperienceToInsights` 的导入源这一个角色。

  stats() {
    return {
      files: Object.keys(this.files).length,
      entries: countEntries(this),
      // 经验笔记 = insight 里 kind:'experience' 的那些（含从 v0.4 导入的）。project 级为准。
      experience: this.insights.items.filter((it) => it && it.kind === 'experience').length,
      tasks: this.tasks.length,
      tasksActive: this.tasks.filter((t) => !t.archived).length,
      tasksArchived: this.tasks.filter((t) => t.archived).length,
    }
  }

  // ---- TaskBridge: task entities + per-session binding ----

  getTasks() {
    return this.tasks
  }

  getTask(id) {
    return this.tasks.find((t) => t.id === id)
  }

  addTask(task) {
    this.tasks.push(task)
    if (task?.id) {
      this._deletedTaskIds.delete(task.id)
      this._createdTaskIds.add(task.id)
    }
    this._dirtyTasks = true
    this._auxVersion++
  }

  updateTask(id, updates) {
    const task = this.tasks.find((t) => t.id === id)
    if (!task) return false
    // `updates` 可能来自 JSON.parse（宿主 / model 给的）：自有 `__proto__` 键会被 `Object.assign`
    // 按 Set 语义写进原型，凭空造出继承来的 archived/steps 等字段。逐键复制并挡掉原型键。
    for (const key of Object.keys(updates || {})) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      task[key] = updates[key]
    }
    task.updatedAt = new Date().toISOString()
    this._dirtyTasks = true
    this._auxVersion++
    return true
  }

  removeTask(id) {
    const idx = this.tasks.findIndex((t) => t.id === id)
    if (idx === -1) return false
    this.tasks.splice(idx, 1)
    this._deletedTaskIds.add(id)
    this.removeBindingsForTask(id)
    this._dirtyTasks = true
    this._auxVersion++
    return true
  }

  /**
   * 清掉所有指向该任务的会话绑定。任务已停用时绑定再留着，只会在下一次 todo 写入时被
   * 当成"没有任务"再建一条，旧条目却永远占着 binding.json。
   * @param {string} taskId
   * @returns {boolean} 是否真的删掉了绑定
   */
  removeBindingsForTask(taskId) {
    let changed = false
    for (const sid of Object.keys(this.binding)) {
      if (this.binding[sid] !== taskId) continue
      delete this.binding[sid]
      this._deletedBindings.add(sid)
      changed = true
    }
    if (changed) {
      this._dirtyBinding = true
      this._auxVersion++
    }
    return changed
  }

  setBinding(sessionId, taskId) {
    if (!sessionId) return
    this.binding[sessionId] = taskId
    this._deletedBindings.delete(sessionId)
    this._dirtyBinding = true
    this._auxVersion++
  }

  getBoundTaskId(sessionId) {
    return sessionId ? this.binding[sessionId] : undefined
  }

  removeBinding(sessionId) {
    if (sessionId && sessionId in this.binding) {
      delete this.binding[sessionId]
      this._deletedBindings.add(sessionId)
      this._dirtyBinding = true
      this._auxVersion++
    }
  }

  /**
   * 每项目任务数上限随项目体积自适应；超限按 lastActiveAt 归档最旧（只统计非归档）。
   * **仍被会话绑定的任务不参与裁剪**：绑定意味着"任务还没结束，某个会话随时会回来接着干"。
   * 一刀切会把长期挂着的绑定任务静默归档，会话回来写 todo 时会另建一条新任务，历史被拆成
   * 两条、原条目成归档孤儿。代价是活跃列表可能多出绑定任务数条——这是刻意取舍；想真正
   * 停掉一个任务，先解绑或显式归档。
   * @returns {number} 本轮归档的条数
   */
  pruneTasks() {
    const fileCount = Object.keys(this.files).length
    // 没有索引基数就没有容量基数：纯任务项目（未索引 / 全隐藏文件 / shards 暂时读不到）下
    // `max(5, 0)` 会把第 6 条起每条真实任务静默归档。宁可不裁，也不按猜出来的上限裁。
    // 注意不能直接 return：函数末尾还要跑废弃团队锚点的回收（那条与容量无关）。
    const maxTasks = fileCount === 0 ? Infinity : Math.min(100, Math.max(5, Math.floor(fileCount / 20)))
    const bound = new Set(Object.values(this.binding || {}))
    // 团队锚点是宿主任务的镜像，生命周期由宿主（team/task 快照）管：本地容量 GC 不该把它归档，
    // 否则"按 id 直读、从不绑定"的锚点会在任务一多时静默失效，把绑定要求从后门放回来。
    // 空壳锚点另有过期回收（_pruneStaleTeamAnchors），不靠容量兜底。
    const nonArchived = this.tasks.filter((t) => !t.archived && !bound.has(t.id) && !t.teamTaskId)
    // 与面板/`/tasks`/`list_tasks` 的排序、废弃锚点回收同一口径（见 `recencyMs`）：
    // 脏时间戳不再经 `new Date()` 变成 NaN 把 sort 顺序弄成未定义。
    const toArchive = nonArchived.length > maxTasks
      ? [...nonArchived].sort((a, b) => recencyMs(a) - recencyMs(b)).slice(0, nonArchived.length - maxTasks)
      : []
    for (const task of toArchive) {
      task.archived = true
      this._dirtyTasks = true
    }
    if (toArchive.length) this._auxVersion++
    this._pruneStaleTeamAnchors(bound)
    return toArchive.length
  }

  /**
   * 登记过期空团队锚点，等写盘合并时再回收。团队锚点镜像宿主任务，但没有任何任务级记忆的
   * 锚点只是写入被去重/提升后留下的残迹；宿主的删除事件不一定能到达每个进程（lead 离线、
   * 团队插件卸载、团队结束），没有本地回收就会永久留在 tasks.json 和面板里。
   *
   * 这里**只登记不删**：本地内存里的空不等于磁盘上也没人写过——另一进程可能刚给这条锚点
   * 存了记忆。真正移除在 `_mergeAuxFromDisk` 里按合并后的条目决定，避免把别人的写入一起删掉。
   * 有记忆、刚活动过、仍有会话绑定的锚点都不登记。
   * @param {Set<string>} bound - 仍有会话绑定的任务 id。
   * @returns {number} 本轮新登记的条数
   */
  _pruneStaleTeamAnchors(bound) {
    const now = Date.now()
    const stale = (t) => now - recencyMs(t) > STALE_TEAM_ANCHOR_MS
    let added = 0
    for (const t of this.tasks) {
      if (!t.teamTaskId || bound.has(t.id) || !stale(t)) continue
      // 形状异常（insights 不是数组）按"有内容"处理：宁可少回收，也不能把看不懂的数据删掉。
      if (!Array.isArray(t.insights) || t.insights.length) continue
      if (this._staleAnchorIds.has(t.id)) continue
      this._staleAnchorIds.add(t.id)
      added++
    }
    // 没有别的脏数据时 save() 会早退，合并逻辑就跑不到：标记一次脏，让这次 commit 真正落盘并回收。
    if (added) this._dirtyTasks = true
    return added
  }

  /**
   * @param {(store: ProjectMemoryStore) => any} fn 变更函数
   * @param {{save?: boolean}} [options] save=false 时只标脏，由调用方在回合结束统一 flush
   *   （文件工具每读一次都会更新任务热点，逐次落盘会把 tasks.json 写成每工具调用一次）。
   */
  commit(fn, options = {}) {
    const result = fn(this)
    this.pruneTasks()
    if (options.save !== false) this.save()
    // save:false 只推迟落盘，不能丢掉"还有脏数据"——否则回合结束前 cd 到无根目录或进程常驻，
    // 这次热点更新就永远只在内存里。
    else if (this.hasDirty()) trackDirty(this)
    return result
  }

  /**
   * 写入一条文件更新，以 expectedHash 做 CAS。
   * @returns {boolean} true = 已写入；false = 文件自扫描后又被改动，本次拒绝
   *   （调用方让该条目保持未落快照，下一轮重试）。
   * 移除条目不经过这里：调用方在 commit 里直接 removeFile（见 index-pipeline.js）。
   */
  applyFileUpdate(relPath, { expectedHash, hash, entries, type, size, mtimeMs }) {
    if ((this.fileRecord(relPath)?.sha256 ?? null) !== (expectedHash ?? null)) return false
    const previous = this.fileRecord(relPath)
    const record = {
      sha256: hash,
      size,
      type,
      indexedAt: new Date().toISOString(),
    }
    // `explicit` 是"这个文件不在扫描清单里（gitignore / roots.exclude），但作者显式索引过"的
    // 唯一凭证：watch/lazy 重新索引它时必须保留，否则下一次 index_repo 的 unseen 清理会把它删掉。
    if (previous?.explicit) record.explicit = true
    // mtime 是**加速用的缓存**，不是事实：缺了只是退化成每次整读 + 哈希（老 store 的条目就没有）。
    if (typeof mtimeMs === 'number' && Number.isFinite(mtimeMs)) record.mtimeMs = mtimeMs
    // 先写 entries 再写 files：`setEntries` 里 makeSearchText/内存分配可能抛（极端但存在）。
    // 顺序反过来的话，files 已指向新 hash、entries 还是旧的，下一次扫描会被 mtime/size 快路径
    // 当成"未变更"直接跳过，旧条目就永久留在库里。
    this.setEntries(relPath, entries)
    this.markFile(relPath, record)
    return true
  }

  /**
   * 内容没变、只是 mtime 变了（touch / checkout / 还原）时把新 mtime 记回去。
   * 不记回去的话 `planFileIndex` 的快路径永远命不中，每次扫描都要重新整读一遍这个文件。
   * 只标脏、不立刻落盘：调用方本来就在一次扫描/一批里，等那一次 save 一起写。
   * @returns {boolean} 是否真的改了（用于测试与诊断）
   */
  refreshMtime(relPath, mtimeMs) {
    const rec = this.files[relPath]
    if (!rec || typeof mtimeMs !== 'number' || !Number.isFinite(mtimeMs)) return false
    if (rec.mtimeMs === mtimeMs) return false
    this.files[relPath] = { ...rec, mtimeMs }
    this._dirtyShards.add(relPath)
    this._removedShards.delete(relPath)
    return true
  }
}

function existsSafe(p) {
  try {
    statSync(p)
    return true
  } catch {
    return false
  }
}

export function storeOverview(store) {
  let latest = null
  for (const rec of Object.values(store.files)) {
    if (rec.indexedAt && (!latest || rec.indexedAt > latest)) latest = rec.indexedAt
  }
  return {
    files: Object.keys(store.files).length,
    entries: countEntries(store),
    // 不调 store.stats()：overview 也会被喂裸桩（测试/子索引汇总），少一个必需方法就少一处崩点。
    experience: Array.isArray(store.insights?.items) ? store.insights.items.filter((it) => it && it.kind === 'experience').length : 0,
    latest,
  }
}
