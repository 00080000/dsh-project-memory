// 扫描与匹配期的入口闸门：
// 1) 符号链接只认「解析后仍在根内的普通文件」——`readFileSync` 会跟随链接，根外内容会被读进 store；
// 2) FIFO / 设备 / 套接字一律不进清单，读路径也要拒绝——同步读在 FIFO 上永远不返回；
// 3) 写目标 glob 用 DP 匹配，星号再多也不回溯——一条 trigger 就能卡死每个 pre-step。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { listProjectFiles, readFileForIndex, walkDir } from '../src/util/fs.js'
import { matchTrigger } from '../src/readiness.js'

const base = mkdtempSync(path.join(tmpdir(), 'pm-entry-guards-'))
const root = path.join(base, 'root')
const outside = path.join(base, 'outside')
mkdirSync(path.join(root, 'sub'), { recursive: true })
mkdirSync(outside)
writeFileSync(path.join(outside, 'secret.txt'), 'TOP-SECRET\n')
writeFileSync(path.join(root, 'sub', 'inside.md'), '# inside\n')
writeFileSync(path.join(root, 'normal.md'), '# normal\n')

const unsupportedLinks = process.platform === 'win32'
if (!unsupportedLinks) {
  symlinkSync(path.join(outside, 'secret.txt'), path.join(root, 'leak.md'))
  symlinkSync(path.join(root, 'sub', 'inside.md'), path.join(root, 'alias.md'))
  symlinkSync(outside, path.join(root, 'outdir'))
}

const rel = (f) => path.relative(root, f).split(path.sep).join('/')

const walked = walkDir(root, { config: {} }).files.map(rel).sort()
assert.ok(!walked.includes('leak.md'), '指向根外的符号链接不能进语料（否则根外文件正文会变成 doc 条目）')
assert.ok(!walked.includes('outdir'), '指向根外目录的链接不能被当成目录下钻')
assert.ok(walked.includes('normal.md'))
if (!unsupportedLinks) assert.ok(walked.includes('alias.md'), '根内链接是常见布局，应当照常索引')
assert.ok(walked.includes('sub/inside.md'))
console.log('  ok walkDir 只收普通文件与根内链接')

// git 清单分支同一口径：被跟踪的路径在工作区里可能已经被换成链接。
const listed = listProjectFiles(root, { maxFiles: 100, maxDepth: 10, gitAware: false }).files.map(rel).sort()
assert.deepEqual(listed, walked, 'walk 与 git 回退路径必须给出同一份清单')
console.log('  ok listProjectFiles 回退路径与 walkDir 同口径')

// `roots.exclude` 不能被符号链接绕过：链接指向被排除子树里的文件时，解析后也要再判一次。
if (!unsupportedLinks) {
  mkdirSync(path.join(root, 'excluded'))
  writeFileSync(path.join(root, 'excluded', 'notes.md'), '# excluded\n')
  symlinkSync(path.join(root, 'excluded', 'notes.md'), path.join(root, 'sneaky.md'))
  const excludedRels = walkDir(root, {
    config: { roots: { exclude: [path.join(root, 'excluded')] } },
  }).files.map(rel)
  assert.ok(!excludedRels.includes('excluded/notes.md'), '被排除子树不进语料')
  assert.ok(!excludedRels.includes('sneaky.md'), '指向被排除文件的链接不能绕过去')
  console.log('  ok roots.exclude 对符号链接目标同样生效')
}

// FIFO：扫描期跳过，读路径必须抛错而不是挂住（本测试若挂住说明闸门失效，用超时兜底）。
if (process.platform !== 'win32') {
  const fifo = path.join(root, 'pipe.md')
  execFileSync('mkfifo', [fifo])
  assert.ok(!walkDir(root, { config: {} }).files.map(rel).includes('pipe.md'), 'FIFO 不能进语料')
  assert.throws(() => readFileForIndex(fifo), /not a regular file/, '读路径必须拒绝非常规文件')
  console.log('  ok FIFO 不进清单且读路径拒绝')
}

// 灾难回溯：旧实现把每个 `*` 展开成 `.*`，8 个星号 + 34 字符候选就要 1.3s，50 字符 >12s。
const started = Date.now()
const hit = matchTrigger({ when: { writes: ['********zzz'] } }, { targets: ['a'.repeat(50)] })
const elapsed = Date.now() - started
assert.equal(hit, null)
assert.ok(elapsed < 100, `星号通配必须线性完成，实测 ${elapsed}ms`)
console.log('  ok 星号爆炸不再回溯（' + elapsed + 'ms）')

// 语义不能因为换实现而漂移：整串命中、分段后缀、`?` 是字面量、大小写不敏感。
const m = (pattern, target) => !!matchTrigger({ when: { writes: [pattern] } }, { targets: [target] })
assert.equal(m('src/*.md', 'src/a.md'), true)
assert.equal(m('src/*.md', 'D:/proj/src/a.md'), true, '绝对路径按分段后缀命中')
assert.equal(m('lib/a.ts', 'notlib/a.ts'), false, '边界必须是路径分段，不是子串')
assert.equal(m('src/**/a.md', 'src/x/y/a.md'), true, '连续星号与单个星号等价')
assert.equal(m('a?b', 'a?b'), true, '`?` 是字面量，不是通配符')
assert.equal(m('a?b', 'axb'), false)
assert.equal(m('README.md', 'readme.md'), true, '大小写不敏感')
console.log('  ok glob 语义与旧实现一致')
