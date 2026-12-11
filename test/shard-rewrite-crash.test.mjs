// 数据安全的两个「窗口」回归：
// 1) 桶重排不再是"就地覆盖"：新布局先写 `shards.next/`，提交标记 + 目录交换 + 写 format。
//    这里手工摆出两个最危险的崩溃态，要求 load 恢复后条目一条不少。
// 2) 衰减与容量清理不能在同一次调用里"先归档、后物理删除"：本轮新归档的必须留下。
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ProjectMemoryStore } from '../src/store.js'
import { applyDecay, pruneItems } from '../src/insight-store.js'

const ok = (name) => console.log(`  ok ${name}`)

const rel = (i) => `src/f${String(i).padStart(3, '0')}.js`
const entry = (i) => ({
  id: `${rel(i)}#1`, type: 'code', sourcePath: rel(i), sourceLine: 1,
  title: `fn${i}`, text: `export function fn${i}() {}`, keywords: ['fn'],
})

function seed(dir, count = 80) {
  const store = new ProjectMemoryStore(dir).load()
  const at = new Date().toISOString()
  for (let i = 0; i < count; i++) {
    store.markFile(rel(i), { sha256: `h${i}`, size: 1, type: 'code', indexedAt: at })
    store.setEntries(rel(i), [entry(i)])
  }
  assert.equal(store.save(), true)
  return count
}

// ---- 1a. 交换还没开始就崩：暂存目录 + 标记都在，正式目录仍是旧布局 ----
{
  const base = mkdtempSync(path.join(tmpdir(), 'pm-rewrite-a-'))
  const count = seed(path.join(base, 'mem'))
  // 同一进程里 store 有实例缓存：换一个路径加载，才真的走磁盘（崩溃恢复只发生在 load）。
  const dir = path.join(base, 'crash')
  cpSync(path.join(base, 'mem'), dir, { recursive: true })
  mkdirSync(path.join(dir, 'shards.next'))
  writeFileSync(path.join(dir, 'shards.next', 'bucket-00000.json'), '{"items":[]}')
  writeFileSync(path.join(dir, '.rewrite.pending'), '1')
  const loaded = new ProjectMemoryStore(dir).load()
  assert.equal(Object.keys(loaded.files).length, count, '条目一条不少')
  assert.equal(existsSync(path.join(dir, 'shards.next')), false, '暂存目录被清掉')
  assert.equal(existsSync(path.join(dir, '.rewrite.pending')), false, '标记被清掉')
  ok('重排崩溃（交换前）：读旧布局，条目完整')
}

// ---- 1b. 交换完成但 format 还没写：正式目录是新桶，format 还是旧的 ----
{
  const base = mkdtempSync(path.join(tmpdir(), 'pm-rewrite-b-'))
  const count = seed(path.join(base, 'mem'))
  const dir = path.join(base, 'crash')
  cpSync(path.join(base, 'mem'), dir, { recursive: true })
  const format = JSON.parse(readFileSync(path.join(dir, 'format.json'), 'utf8'))
  // 交换后的现场：shards/ 里带一份本次重排的布局描述，shards.old/ 是旧桶。
  cpSync(path.join(dir, 'shards'), path.join(dir, 'shards.old'), { recursive: true })
  writeFileSync(path.join(dir, 'shards', 'format.json'), JSON.stringify(format))
  // format.json 仍是"旧布局"（这里用 1 个桶表示更早的布局，足以让按旧桶数读取时丢掉大部分桶）
  writeFileSync(path.join(dir, 'format.json'), JSON.stringify({ version: 3, layout: 'bucket', bucketSize: format.bucketSize, bucketCount: 1 }))
  writeFileSync(path.join(dir, '.rewrite.pending'), '1')
  const loaded = new ProjectMemoryStore(dir).load()
  assert.equal(Object.keys(loaded.files).length, count, '恢复后条目一条不少（旧格式只认 1 个桶时曾丢一大半）')
  assert.equal(JSON.parse(readFileSync(path.join(dir, 'format.json'), 'utf8')).bucketCount, format.bucketCount, 'format 用重排目标布局补齐')
  assert.equal(existsSync(path.join(dir, 'shards.old')), false, '旧目录被清掉')
  assert.equal(existsSync(path.join(dir, '.rewrite.pending')), false)
  ok('重排崩溃（交换后、format 前）：用桶内布局描述补齐，条目完整')
}

// ---- 2. 衰减归档 + 容量清理同一次调用：本轮归档的不许被物理删除 ----
{
  const now = '2026-06-01T00:00:00.000Z'
  const old = '2025-01-01T00:00:00.000Z'
  const items = Array.from({ length: 6 }, (_, i) => ({ id: `ins_${i}`, kind: 'lesson', scope: 'project', title: `t${i}`, createdAt: old, updatedAt: old }))
  const cfg = { decayDays: 90 }
  const archivedIds = new Set()
  const archived = applyDecay(items, cfg, now, { archivedIds })
  assert.equal(archived, 6, '全部超期 → 归档')
  const res = pruneItems(items, 3, now, { protectedIds: archivedIds })
  assert.equal(items.length, 6, '同一次调用里不能把刚归档的条目删掉')
  assert.equal(res.removed, 0)
  assert.equal(items.every((i) => i.archived), true, '仍然都是软删状态，可找回')
  // 下一次调用（时间往前走）才允许回收已归档的
  const res2 = pruneItems(items, 3, '2026-06-02T00:00:00.000Z')
  assert.equal(res2.removed, 3)
  assert.equal(items.length, 3)
  ok('衰减与容量清理分两轮：先软删、下一轮才回收')
}
