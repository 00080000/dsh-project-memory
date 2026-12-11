// 静默失败的三条「把用户记忆弄没」的路径：
// 1) `shards/` 读不到（EACCES/EMFILE/EIO）不能被当成空库——那会让查询全空、还会按 files=0 裁剪任务；
// 2) `insights.json` 形状不对（items 不是数组）不能静默重置为空——下一次 save 会覆盖唯一副本；
// 3) 0 字节的 JSON 不能挪成空备份——那是断电残留，必须保留现场并禁止覆盖。
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ProjectMemoryStore } from '../src/store.js'

const ok = (name) => console.log(`  ok ${name}`)

// ---- 1. shards/ 不可读：置只读、不覆盖、不裁剪 ----
if (process.platform !== 'win32' && process.getuid?.() !== 0) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-shards-eacces-'))
  mkdirSync(path.join(dir, 'shards'), { recursive: true })
  writeFileSync(path.join(dir, 'shards', 'bucket-00000.json'), JSON.stringify({ items: [] }))
  writeFileSync(path.join(dir, 'tasks.json'), JSON.stringify([
    { id: 't1', title: 't1', steps: [], archived: false },
  ]))
  chmodSync(path.join(dir, 'shards'), 0o000)
  const store = new ProjectMemoryStore(dir).load()
  assert.equal(store.files && Object.keys(store.files).length, 0, '读不到时内存里没有条目')
  assert.equal(store._shardsDirError !== null, true, '目录级读失败要被记住')
  assert.equal(store.save(), false, '读不到时必须拒绝落盘（否则空库会覆盖真实分片）')
  assert.equal(store.pruneTasks(), 0, '没有条目基数时不能裁任务')
  chmodSync(path.join(dir, 'shards'), 0o755)
  assert.equal(store.save(), true, '权限恢复后同一进程能补写')
  ok('shards/ 读不到：只读 + 恢复后补写，不覆盖不裁剪')
}

// ---- 2. insights.json 形状不对：先备份再重来 ----
{
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-insights-shape-'))
  const file = path.join(dir, 'insights.json')
  writeFileSync(file, '{"version":3,"items":{}}')
  const store = new ProjectMemoryStore(dir).load()
  const backups = readdirSync(dir).filter((n) => /^insights\.json\.\d+\.corrupt$/.test(n))
  assert.equal(backups.length, 1, '形状不对的文件必须先备份')
  assert.equal(readFileSync(path.join(dir, backups[0]), 'utf8'), '{"version":3,"items":{}}', '备份里必须是原文')
  assert.deepEqual(store.insights.items, [], '内存里从空开始')
  ok('insights 形状不对：备份原文，不静默覆盖')
}

// ---- 3. 0 字节 tasks.json：保留现场并拒绝覆盖 ----
{
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-empty-json-'))
  const file = path.join(dir, 'tasks.json')
  writeFileSync(file, '')
  const store = new ProjectMemoryStore(dir).load()
  assert.equal(store.tasks.length, 0)
  assert.equal(store.save(), false, '空文件仍是空文件时必须继续拒绝落盘')
  assert.equal(readFileSync(file, 'utf8'), '', '空文件不能被覆盖（也不能被挪走）')
  writeFileSync(file, '[]')
  assert.equal(store.save(), true, '文件恢复成合法 JSON 后允许落盘')
  ok('0 字节 JSON：保留现场，恢复前拒绝覆盖')
}

// ---- 4. updateTask 不能改写任务原型 ----
{
  const dir = mkdtempSync(path.join(tmpdir(), 'pm-proto-'))
  const store = new ProjectMemoryStore(dir).load()
  store.addTask({ id: 't1', title: 't1', steps: [], archived: false })
  store.updateTask('t1', JSON.parse('{"__proto__":{"steps":["hacked"]},"title":"renamed"}'))
  const task = store.tasks.find((t) => t.id === 't1')
  assert.equal(task.title, 'renamed', '普通字段照常更新')
  assert.deepEqual(task.steps, [], '`__proto__` 不能造出继承来的 steps')
  assert.equal(Object.getPrototypeOf(task), Object.prototype, '任务对象的原型不能被改写')
  ok('updateTask：挡掉原型键，普通字段照常更新')
}
