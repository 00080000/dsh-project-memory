// 任务列表的展示顺序：node test/task-order.test.mjs
//
// 顺序是展示契约：面板、`/tasks`、`list_tasks` 必须用同一份（最近活跃在前），
// 否则同一批任务在三处排序不同，用户会以为数据不一致。
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ProjectMemoryStore } from '../src/store.js'
import { recencyMs, sortTasksByRecency } from '../src/util/task-view.js'
import { listTasksTool } from '../src/tools/task-tools.js'
import { tasksCommandDefinition } from '../src/commands/tasks.js'

let passed = 0
const ok = (name) => { passed++; console.log('  ok', name) }

// ---- 1. 纯函数：最近活跃在前；lastActiveAt → updatedAt → createdAt 兜底；并列按 id ----
{
  const tasks = [
    { id: 'b', lastActiveAt: '2026-01-01T00:00:00.000Z' },
    { id: 'a', lastActiveAt: '2026-03-01T00:00:00.000Z' },
    { id: 'c', updatedAt: '2026-02-01T00:00:00.000Z' },
    { id: 'd' },
    { id: 'e', createdAt: '2026-01-15T00:00:00.000Z' },
    { id: 'a2', lastActiveAt: '2026-03-01T00:00:00.000Z' },
  ]
  const sorted = sortTasksByRecency(tasks)
  assert.deepEqual(sorted.map((t) => t.id), ['a', 'a2', 'c', 'e', 'b', 'd'],
    '最近活跃在前；lastActiveAt 缺失用 updatedAt/createdAt；并列按 id 升序')
  assert.equal(tasks[0].id, 'b', '不改入参顺序')
  assert.deepEqual(sortTasksByRecency(null), [], '非数组按空处理')
  assert.deepEqual(sortTasksByRecency([{ id: 'x', lastActiveAt: 'not-a-date' }]).map((t) => t.id), ['x'],
    '非法时间有兜底，不抛错')
  ok('sortTasksByRecency：最近活跃在前，非法值不崩')
}

// ---- 1b. recencyMs：脏时间不占位（逐字段兜底），排序与归档裁剪共读这一份 ----
{
  const base = Date.parse('2026-02-01T00:00:00.000Z')
  assert.equal(recencyMs({}), 0, '三个字段全缺失按 0')
  assert.equal(recencyMs({ lastActiveAt: 'not-a-date' }), 0, '非法时间按 0，不抛错')
  assert.equal(recencyMs({ lastActiveAt: 'not-a-date', updatedAt: '2026-02-01T00:00:00.000Z' }), base,
    '脏 lastActiveAt 不占位，退到 updatedAt')
  assert.equal(recencyMs({ lastActiveAt: '', createdAt: '2026-02-01T00:00:00.000Z' }), base,
    '空串同样不占位')
  assert.equal(recencyMs({ lastActiveAt: 1700000000000, updatedAt: '2026-02-01T00:00:00.000Z' }), base,
    '数字时间戳不认（与 isoMs 的约定一致，避免 x || y 把数字当有效值）')
  ok('recencyMs：缺失/非法/数字时间不占位，逐字段兜底')
}

// ---- 1c. 归档裁剪读同一份 recency：脏 lastActiveAt 不会被当成"最旧"误裁 ----
{
  const root = mkdtempSync(path.join(tmpdir(), 'pm-prune-'))
  mkdirSync(path.join(root, '.dsh-project-memory'), { recursive: true })
  const store = new ProjectMemoryStore(path.join(root, '.dsh-project-memory')).load()
  const task = (id, at, extra = {}) => ({
    id, title: id, projectRoot: root, steps: [], files: [], fileMeta: {},
    archived: false, createdAt: at, updatedAt: at, lastActiveAt: at, ...extra,
  })
  // 容量上限随索引体积走：100 个文件 → clamp(floor(100/20), 5, 100) = 5；7 条非归档 → 裁 2 条最旧。
  // （文件数为 0 时不再按 5 条裁：没有索引基数就没有容量基数，见下面的空库用例。）
  for (let i = 0; i < 100; i++) store.files[`f${i}.js`] = { sha256: 'x', size: 1, type: 'code' }
  for (const day of [1, 2, 3, 4, 5]) store.addTask(task(`tsk_${day}`, `2026-01-0${day}T00:00:00.000Z`))
  // 脏 lastActiveAt、但 updatedAt 最新：展示上算"最新"，裁剪也必须当最新，而不是以 NaN 顺序丢掉。
  store.addTask(task('tsk_dirty_1', '2026-03-01T00:00:00.000Z', { lastActiveAt: 'unknown' }))
  store.addTask(task('tsk_dirty_2', '2026-03-02T00:00:00.000Z', { lastActiveAt: 'unknown' }))

  assert.equal(store.pruneTasks(), 2, '只裁掉超出的条数')
  assert.deepEqual(
    store.tasks.filter((t) => t.archived).map((t) => t.id).sort(),
    ['tsk_1', 'tsk_2'],
    '按 updatedAt 兜底参与排序：脏时间戳任务被保留，最旧的两条被归档',
  )
  ok('pruneTasks：归档裁剪与 recencyMs 同一口径')
}

// ---- 1d. 空库不裁：files=0（未索引 / 全隐藏 / shards 暂时读不到）不是"项目很小"的证据 ----
{
  const root = mkdtempSync(path.join(tmpdir(), 'pm-prune-empty-'))
  mkdirSync(path.join(root, '.dsh-project-memory'), { recursive: true })
  const store = new ProjectMemoryStore(path.join(root, '.dsh-project-memory')).load()
  const task = (id) => ({
    id, title: id, projectRoot: root, steps: [], files: [], fileMeta: {},
    archived: false, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
  })
  for (let i = 0; i < 10; i++) store.addTask(task(`tsk_${i}`))
  assert.equal(store.pruneTasks(), 0, '没有索引基数时不能按 5 条上限静默归档真实任务')
  assert.equal(store.tasks.filter((t) => t.archived).length, 0)
  ok('pruneTasks：空库不裁（files=0 不推断容量）')
}

// ---- 2. 集成：list_tasks 与 /tasks 输出同一顺序（新的在前） ----
{
  const root = mkdtempSync(path.join(tmpdir(), 'pm-order-'))
  writeFileSync(path.join(root, 'package.json'), '{"name":"demo"}')
  const config = { memoryDir: '.dsh-project-memory', tasklist: { enabled: true, syncHostOnAdopt: false } }
  const store = new ProjectMemoryStore(path.join(root, '.dsh-project-memory')).load()
  const task = (id, title, at) => ({
    id, title, projectRoot: root, steps: [{ content: '一步', status: 'pending' }], files: [], fileMeta: {},
    archived: false, createdAt: at, updatedAt: at, lastActiveAt: at,
  })
  store.addTask(task('tsk_old', '旧任务', '2026-01-01T00:00:00.000Z'))
  store.addTask(task('tsk_new', '新任务', '2026-03-01T00:00:00.000Z'))
  store.addTask(task('tsk_mid', '中间任务', '2026-02-01T00:00:00.000Z'))
  store.save()

  const exec = { agent: { id: 's_order', session: { id: 's_order', header: { cwd: root }, append() {} } } }
  const listed = await listTasksTool(config).execute({}, exec)
  assert.ok(listed.indexOf('新任务') < listed.indexOf('中间任务') && listed.indexOf('中间任务') < listed.indexOf('旧任务'),
    'list_tasks 最近活跃在前')

  const snapshot = tasksCommandDefinition(config, {}).handler({
    agent: exec.agent,
    rawInput: '/tasks',
  })
  assert.ok(snapshot.text.indexOf('新任务') < snapshot.text.indexOf('中间任务')
    && snapshot.text.indexOf('中间任务') < snapshot.text.indexOf('旧任务'),
  '/tasks 与 list_tasks 同序')
  ok('list_tasks / /tasks：同一份最近活跃在前的顺序')
}

console.log(`\ntask-order: ${passed} 项通过`)
