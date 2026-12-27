// WSL 兼容回归：node test/wsl-compat.test.mjs
// 重点验证 Windows 盘挂载路径的大小写别名与危险根护栏，不要求测试进程本身运行在 WSL。
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  canonicalPathKey,
  collectUnsafeRootSets,
  compileRootPolicy,
  excludedEntryForPath,
  rootRejection,
  storeKey,
} from '../src/util/fs.js'

let passed = 0
const ok = (name) => {
  passed++
  console.log('  ok', name)
}

const WSL = { platform: 'linux', pathApi: path.posix, home: '/home/me', tmp: '/tmp', env: {}, wsl: true }
const LINUX = { ...WSL, wsl: false }

// ---- 1. storeKey：只折叠 WSL Windows 盘路径 ----
{
  assert.equal(storeKey('/mnt/d/Proj/Alpha.js', 'linux', true), '/mnt/d/proj/alpha.js')
  assert.equal(storeKey('/mnt/D/Proj/Alpha.js', 'linux', true), '/mnt/d/proj/alpha.js')
  assert.equal(storeKey('/mnt/data/Proj/Alpha.js', 'linux', true), '/mnt/data/Proj/Alpha.js')
  assert.equal(storeKey('/home/me/Proj/Alpha.js', 'linux', true), '/home/me/Proj/Alpha.js')
  assert.equal(storeKey('/mnt/d/Proj/Alpha.js', 'linux', false), '/mnt/d/Proj/Alpha.js')
  ok('storeKey：WSL 盘符路径大小写归一，普通 Linux 路径保持敏感')
}

// ---- 2. canonicalPathKey：同一 DrvFs 目录的大小写别名命中同一键 ----
{
  const lower = canonicalPathKey('/mnt/d/Project/Demo', 'linux', true, path.posix)
  const upper = canonicalPathKey('/mnt/d/PROJECT/DEMO', 'linux', true, path.posix)
  assert.equal(lower, upper)
  assert.equal(lower, '/mnt/d/project/demo')
  assert.notEqual(
    canonicalPathKey('/mnt/d/Project/Demo', 'linux', false, path.posix),
    canonicalPathKey('/mnt/d/PROJECT/DEMO', 'linux', false, path.posix),
  )
  ok('canonicalPathKey：WSL 大小写别名同键，Linux 模式不受影响')
}

// ---- 3. 内置危险根集合：WSL Windows 盘根与系统目录 ----
{
  const { unsafe } = collectUnsafeRootSets(WSL)
  for (const p of [
    '/home/me', '/mnt/c', '/mnt/d',
    '/mnt/c/windows', '/mnt/c/program files', '/mnt/c/program files (x86)',
    '/mnt/c/programdata', '/mnt/c/users',
  ]) {
    assert.ok(unsafe.has(p), `WSL 危险根集合应包含 ${p}`)
  }
  assert.ok(!unsafe.has('/mnt/d/project'), '项目目录本身不能进危险根集合（精确匹配）')
  assert.ok(!unsafe.has('/mnt/data/project'), '普通 /mnt/data 不是 WSL 盘根')
  ok('collectUnsafeRootSets：WSL 盘根与系统目录进入内置拒绝集合')
}

// ---- 4. rootRejection：盘根永不可用，系统目录与 Windows 用户目录受保护 ----
{
  for (const p of ['/mnt/c', '/mnt/C', '/mnt/d', '/mnt/Z']) {
    assert.equal(rootRejection(p, {}, WSL)?.kind, 'filesystem-root', `${p} 应判文件系统根`)
    assert.equal(rootRejection(p, { allowUnsafeRoots: true }, WSL)?.kind, 'filesystem-root', `${p} allowUnsafe 也不得放开`)
  }
  for (const p of ['/mnt/c/Windows', '/mnt/c/Program Files', '/mnt/c/ProgramData', '/mnt/c/Users', '/mnt/c/Users/Alice']) {
    assert.equal(rootRejection(p, {}, WSL)?.kind, 'builtin', `${p} 应被内置护栏拒绝`)
  }
  assert.match(rootRejection('/mnt/c/Users/Alice', {}, WSL)?.reason || '', /Windows user profile/)
  assert.equal(rootRejection('/mnt/c/Users/Alice/project', {}, WSL), null, 'Windows 用户目录下的具体项目仍可用')
  assert.equal(rootRejection('/mnt/d/work/project', {}, WSL), null)
  assert.equal(rootRejection('/mnt/c/Users/Alice', { allowUnsafeRoots: true }, WSL), null, '用户目录仍可按既有规则显式放开')
  ok('rootRejection：WSL 盘根硬拒绝，系统目录与 Windows 用户目录受保护，项目子目录放行')
}

// ---- 5. roots.deny / exclude：WSL 大小写别名不能绕过 ----
{
  assert.equal(rootRejection('/mnt/d/PROJECT', { roots: { deny: ['/mnt/d/Project'] } }, WSL)?.kind, 'deny')
  assert.ok(excludedEntryForPath('/mnt/d/PROJECT/src/a.js', { roots: { exclude: ['/mnt/d/Project'] } }, WSL))
  assert.ok(excludedEntryForPath('/mnt/d/project/src/a.js', { roots: { exclude: ['/mnt/d/Project'] } }, WSL))
  assert.equal(rootRejection('/mnt/d/PROJECT', { roots: { deny: ['/mnt/d/Project'] } }, LINUX), null)
  assert.equal(excludedEntryForPath('/mnt/d/PROJECT/src/a.js', { roots: { exclude: ['/mnt/d/Project'] } }, LINUX), null)
  ok('roots.deny / exclude：WSL 大小写别名同样命中，原生 Linux 仍区分大小写')
}

// ---- 6. 已编译策略保留 WSL 判定，重复判定不需再传 opts ----
{
  const policy = compileRootPolicy({ roots: { exclude: ['/mnt/d/Project'] } }, WSL)
  assert.equal(policy.wsl, true)
  assert.ok(excludedEntryForPath('/mnt/d/PROJECT/src/a.js', policy))
  assert.equal(rootRejection('/mnt/c', policy)?.kind, 'filesystem-root')
  ok('compileRootPolicy：WSL 标志进入已编译策略，热路径沿用')
}

console.log(`\nwsl-compat tests: ${passed} passed`)
