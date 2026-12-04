/**
 * 跨进程按 id 合并同一份条目列表（project/global insights 与任务内嵌 insights 共用一份实现）。
 *
 * 这套判据原先在 `store.js` 的 insights 合并、`insight-store.js` 的 global 合并与 `store.js`
 * 的 `mergeTaskInsights` 里各抄一份，而 in-memory 守卫已经漂移（两份用 `isRecord`、一份只判
 * `?.id`）。三处必须对同一份历史给出同一个结果：磁盘缺条目到底是"对方删了"还是"我还没写"，
 * 判错的代价分别是**复活已删记忆**与**静默丢一次写入**，都不是展示问题。
 *
 * 三条判据，按顺序：
 *   1. 墓碑：本进程删掉的 id 一律不写回——磁盘上的副本也不能让它复活；
 *   2. 磁盘缺、本地有：只有**本进程新建**的条目才补写；否则是对方删了，丢掉本地旧副本；
 *   3. 两边都有：`updatedAt` 新者胜，**平手取本地**（`>=`）。本地刚改的条目与磁盘同毫秒时
 *      相信本进程的改动；反过来会在"写盘前又读回旧值"时静默覆盖刚做的修改。
 *
 * 脏数据（null / 数组 / 无 id）两边都跳过：一次合并不该把脏值写进磁盘，也不该让整次合并
 * 抛错；正常条目都带字符串 id 与 ISO `updatedAt`，不受影响。
 *
 * 顺序：磁盘条目在前（Map 保持插入序），本进程新建的按本地顺序追加。
 * @module dsh-project-memory/util/merge-by-id
 */

import { isRecord, newerIso } from './value.js'

const NONE = new Set()

/**
 * 合并磁盘与内存里的条目列表。
 * @param {object} args
 * @param {unknown} args.diskItems - 磁盘上读到的数组；非数组（文件缺失/损坏/旧形状）返回 null，
 *   由调用方决定"保留内存副本"还是"过滤脏值后写回"——两种 fail-safe 由各自的存储语义决定。
 * @param {unknown} args.localItems - 本进程内存里的数组；非数组按空处理。
 * @param {Set<string>} [args.deletedIds] - 本进程删掉的 id（墓碑）。
 * @param {Set<string>} [args.createdIds] - 本进程新建的 id（磁盘缺失时允许补写）。
 * @returns {object[] | null} 合并结果；`diskItems` 不是数组时为 null。
 */
export function mergeById({ diskItems, localItems, deletedIds = NONE, createdIds = NONE }) {
  if (!Array.isArray(diskItems)) return null
  const deleted = deletedIds || NONE
  const created = createdIds || NONE
  const byId = new Map()
  for (const item of diskItems) if (isRecord(item) && item.id) byId.set(item.id, item)
  for (const item of Array.isArray(localItems) ? localItems : []) {
    if (!isRecord(item) || !item.id) continue
    if (deleted.has(item.id)) continue
    const prev = byId.get(item.id)
    if (!prev) {
      // 磁盘没有：本进程新建的才补写；否则是**对方删了**，丢掉内存里的旧副本。
      if (created.has(item.id)) byId.set(item.id, item)
      continue
    }
    if (newerIso(item.updatedAt, prev.updatedAt) >= 0) byId.set(item.id, item)
  }
  // 墓碑最后统一删：本地数组里已经移除的条目（原地 splice）不会出现在上面的循环里。
  for (const id of deleted) byId.delete(id)
  return [...byId.values()]
}

/**
 * 维护「本进程相对上次落盘基线」的 id 变更集，供 {@link mergeById} 的 `deletedIds` / `createdIds`。
 *
 * 规则：基线里有、现在没有 → 进墓碑；现在有、基线里没有 → 进新建集；仍在的 id 从墓碑里撤回
 * （删了又加回来不算删除，否则合并会把这条记忆抹掉）。
 *
 * 这套 bookkeeping 原先在 project store 的 `replaceInsightItems` / `_mergeAuxFromDisk` 与
 * global store 的 `commit` 里各抄一份，落盘前那份只补了墓碑、少了新建分支。新建分支只在
 * 「条目在磁盘上缺失」时决定补写还是当对方删了；少记一次的代价是该条新记忆在落盘时被
 * 静默丢掉。三处现在共用这一份，`created` 传 null 表示调用方只维护墓碑。
 *
 * 入参是调用方跨多次 save 长期持有的 Set，所以这里就地更新；id 由调用方先用 `.filter(Boolean)`
 * 收敛过（空 id 写进墓碑只会白白占一个键），这里不再逐条判类型。非 Set 的 iterable 会被
 * 拷成 Set（测试与旧调用方便利），不改入参。
 * @param {Iterable<string>} baseIds - 上次成功落盘时的 id 集合
 * @param {Iterable<string>} currentIds - 当前内存里的 id 集合
 * @param {{ deleted: Set<string>, created?: Set<string>|null }} sets - 要就地更新的墓碑/新建集合
 * @returns {void}
 */
export function trackIdChanges(baseIds, currentIds, { deleted, created = null }) {
  const base = baseIds instanceof Set ? baseIds : new Set(baseIds || [])
  const current = currentIds instanceof Set ? currentIds : new Set(currentIds || [])
  for (const id of base) if (!current.has(id)) deleted.add(id)
  for (const id of current) {
    deleted.delete(id)
    if (created !== null && !base.has(id)) created.add(id)
  }
}
