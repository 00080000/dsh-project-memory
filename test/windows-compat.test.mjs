// Windows 语义回归：node test/windows-compat.test.mjs
//
// 这里的判据都能在 Linux/macOS 上跑：Windows 的路径形态、命令形态与"重启后 pid 被复用"
// 都是**字符串/时间**层面的事实，不需要真的在 win32 上执行。
//
// 覆盖的是 2026-10-28 审计里的四条：
//   1. 锁的 pid 复用检测只读 `/proc`（Windows 恒为 null）→ 重启后残留锁被当成活锁，写入永久静默失败；
//   2. `when.writes` / `guard.paths` 只认 `/` 与"项目相对"，Windows 的 `D:\…` / `src\…` 一律不命中；
//   3. 动作面认不出 `npm.cmd` / `node scripts\bench.mjs` / `del` / `copy` / `pwsh -Command` / `cmd /c`，
//      全部退化成兜底 op `shell-run`；
//   4. 原生 Windows 的 `pwsh.exe` / `cmd.exe` 被标成 `hosts: ['wsl']`（guard.hosts 收窄反了）。
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir, uptime } from 'node:os'
import path from 'node:path'

import { acquireDirLock, inspectDirLock, listProjectFiles, storeKey } from '../src/util/fs.js'
import { extractPathTokens } from '../src/util/path-token.js'
import { buildReadinessContext, matchTrigger } from '../src/readiness.js'
import { classifyShellCommand, classifyToolCall } from '../src/ops.js'
import { ProjectMemoryStore, _storeCacheKeysForTest } from '../src/store.js'
import { WatchManager } from '../src/watch.js'
import { parseSkillFile } from '../src/skill.js'

let passed = 0
const ok = (name) => {
  passed++
  console.log('  ok', name)
}
const tmp = () => mkdtempSync(path.join(tmpdir(), 'wincompat-'))
const lockFile = (d) => path.join(d, '.write.lock')
const bootMs = () => Date.now() - uptime() * 1000
const writeLock = (d, meta, ageMs = 0) => {
  mkdirSync(d, { recursive: true })
  writeFileSync(lockFile(d), JSON.stringify(meta))
  if (ageMs > 0) {
    const t = new Date(Date.now() - ageMs)
    utimesSync(lockFile(d), t, t)
  }
}

// --- 1. 跨开机的残留锁：pid 存活也不再等于"持有者还在" -------------------------------
// Windows 没有 /proc，processStartMs() 恒为 null；重启后旧 pid 会被系统服务复用，
// 旧实现于是把几小时前的锁当成活锁，一直拒绝写入。
{
  const d = tmp()
  writeLock(d, {
    pid: process.ppid, // 一个确定存活的 pid（父进程）
    host: hostname(),
    token: 'from-previous-boot',
    at: new Date(bootMs() - 3 * 3600_000).toISOString(),
  })
  const started = Date.now()
  const release = acquireDirLock(d, { timeoutMs: 600 })
  assert.ok(release, '写于上次开机之前的锁必须立即回收（哪怕 pid 还活着）')
  assert.ok(Date.now() - started < 400, '回收应当立即发生，而不是等满 timeout')
  release()
  ok('跨开机残留锁：pid 存活也回收（Windows 无 /proc 的兜底）')
}

// --- 1b. 锁自带 boot 标记与本次不符：时钟被改过时 at 不可信，boot 仍可判 --------------
{
  const d = tmp()
  writeLock(d, {
    pid: process.ppid,
    host: hostname(),
    token: 'other-boot',
    at: new Date().toISOString(),
    boot: bootMs() - 6 * 3600_000,
  })
  assert.equal(inspectDirLock(d).stale, true, 'boot 标记不符应判 stale')
  const release = acquireDirLock(d, { timeoutMs: 600 })
  assert.ok(release, 'boot 标记不符的锁必须能回收')
  release()
  ok('boot 标记不符的锁判 stale（防系统时钟回拨）')
}

// --- 1c. 同一次启动内的活锁：默认仍然不被抢（不能误伤真正在写的进程） ----------------
{
  const d = tmp()
  writeLock(d, { pid: process.ppid, host: hostname(), token: 'live-now', at: new Date().toISOString() })
  assert.equal(inspectDirLock(d).stale, false)
  assert.equal(acquireDirLock(d, { timeoutMs: 120 }), null, '刚写的活锁不能被抢')
  // 显式给了持有上限：超过上限才回收（store.save() 传 10 分钟）
  assert.equal(inspectDirLock(d, { maxHoldMs: 60_000 }).stale, false)
  const aged = tmp()
  writeLock(aged, { pid: process.ppid, host: hostname(), token: 'live-old', at: new Date().toISOString() }, 5 * 60_000)
  assert.equal(inspectDirLock(aged, { maxHoldMs: 60_000 }).stale, true, '超过 maxHoldMs 就视为残留')
  const release = acquireDirLock(aged, { timeoutMs: 600, maxHoldMs: 60_000 })
  assert.ok(release, 'maxHoldMs 到期的活锁必须能回收')
  release()
  ok('同一次启动内的活锁默认不被抢；maxHoldMs 到期才回收')
}

// --- 1d. 新锁带 boot 字段，跨重启可判 ------------------------------------------------
{
  const d = tmp()
  const release = acquireDirLock(d, { timeoutMs: 500 })
  assert.ok(release, '空目录应能拿到锁')
  const meta = JSON.parse(readFileSync(lockFile(d), 'utf8'))
  assert.ok(Number.isFinite(meta.boot), '锁内容必须带本次开机时刻')
  assert.ok(Math.abs(meta.boot - bootMs()) < 60_000, 'boot 应等于本次开机时刻')
  release()
  ok('锁内容带 boot 标记（跨重启判定的事实来源）')
}

// --- 1e. 不得把"开机时刻"判据套到跨机锁上（既有设计：宁可等也不能双写） --------------
// 网络盘上另一台机器持锁时，它的 `at` 早于本机本次开机是常态。拿它当证据会抢掉一台真正
// 在写的机器——这条是作者刻意的取舍，窗口只对"本机写的锁"成立。
{
  const d = tmp()
  writeLock(d, {
    pid: process.ppid,
    host: 'another-machine',
    token: 'remote-live',
    at: new Date(bootMs() - 3 * 3600_000).toISOString(),
  })
  assert.equal(inspectDirLock(d).stale, false, '跨机锁 mtime 还新时不能判 stale')
  assert.equal(acquireDirLock(d, { timeoutMs: 120 }), null, '不能抢另一台机器的活锁')

  const aged = tmp()
  writeLock(aged, { pid: process.ppid, host: 'another-machine', token: 'remote-old', at: new Date().toISOString() }, 60_000)
  assert.equal(inspectDirLock(aged, { staleMs: 10_000 }).stale, true, '跨机锁仍按 mtime 过期')
  ok('跨机锁仍按 mtime 判过期，没被"开机时刻"判据误伤')
}

// --- 2. when.writes / guard.paths：反斜杠与绝对候选都要命中 ---------------------------
{
  const trig = { when: { writes: ['src/util/fs.js'] } }
  for (const cand of ['src/util/fs.js', 'src\\util\\fs.js', 'D:\\project\\demo\\src\\util\\fs.js', 'D:/project/demo/src/util/fs.js']) {
    assert.match(
      matchTrigger(trig, buildReadinessContext({ targets: [cand] })) || '',
      /^write:/,
      `writes 应命中 ${cand}`,
    )
  }
  // 路径边界不能被放宽：`notlib/a.ts` 不是 `lib/a.ts`
  assert.equal(
    matchTrigger({ when: { writes: ['lib/a.ts'] } }, buildReadinessContext({ targets: ['D:\\proj\\notlib\\a.ts'] })),
    null,
  )
  // glob 同样按分段匹配
  assert.match(
    matchTrigger({ when: { writes: ['src/*.ts'] } }, buildReadinessContext({ targets: ['D:\\proj\\src\\a.ts'] })) || '',
    /^write:/,
  )
  // 人类消息里的反斜杠路径也算"动手前的写意图"（guard 用同一份写目标）
  const human = buildReadinessContext({ humanText: '重构一下 src\\util\\fs.js 的注入逻辑' })
  assert.match(matchTrigger({ when: { intents: ['重构'] }, guard: { paths: ['src/util/fs.js'] } }, human) || '', /^intent:/)
  assert.equal(matchTrigger({ when: { intents: ['重构'] }, guard: { not_paths: ['src/util/fs.js'] } }, human), null)
  ok('when.writes / guard.paths：反斜杠与绝对路径候选都命中，且不放宽路径边界')
}

// --- 3. 动作面：Windows 命令形态 ------------------------------------------------------
{
  const cases = [
    ['npm.cmd run bench', ['run-bench']],
    ['node scripts\\bench.mjs', ['run-bench']],
    ['del src\\util\\fs.js', ['file-delete']],
    ['erase old.txt', ['file-delete']],
    ['copy a.md b.md', ['file-write']],
    ['move old.ts new.ts', ['file-write']],
    ['Set-Content -Path out.txt -Value x', ['file-write']],
    ['Remove-Item -Recurse dist', ['file-delete']],
    ['pwsh -Command "git push origin main"', ['git-push']],
    ['cmd /c npm publish', ['npm-publish']],
    ['"C:\\Program Files\\nodejs\\npm.cmd" publish', ['npm-publish']],
    ['D:\\tools\\git.exe -C D:\\work push', ['git-push']],
  ]
  for (const [cmd, want] of cases) {
    assert.deepEqual(classifyShellCommand(cmd).ops, want, `ops(${cmd})`)
  }
  // 写目标：反斜杠路径归一成 `/`，`nul` 不当文件
  assert.ok(classifyShellCommand('del src\\util\\fs.js').targets.includes('src/util/fs.js'))
  assert.ok(!classifyShellCommand('git commit -m x 2>nul').targets.some((t) => /^nul$/i.test(t)))
  ok('Windows 命令形态：.cmd/.exe、反斜杠路径、del/copy/move、PowerShell/cmd 包装都能识别')
}

// --- 3b. 主机面：原生 Windows 壳不再是 wsl -----------------------------------------
{
  assert.deepEqual(classifyShellCommand('pwsh.exe -Command "npm publish"').hosts, ['windows'])
  assert.deepEqual(classifyShellCommand('pwsh -Command "git push"').hosts, ['windows'])
  assert.deepEqual(classifyShellCommand('cmd.exe /c npm publish').hosts, ['windows'])
  assert.deepEqual(classifyShellCommand('cd /mnt/c/proj && npm publish').hosts, ['wsl'])
  assert.deepEqual(classifyShellCommand('npm publish').hosts, [])
  // 正文里提到 `cmd` 不是壳签名：hosts 只用于收窄，误判会放行本该被挡住的条目
  assert.deepEqual(classifyShellCommand('grep -rn cmd README.md').hosts, [])
  ok('hosts：pwsh/cmd 标 windows，/mnt/ 路径标 wsl，正文提到 cmd 不算')
}

// --- 3c. 路径 token：反斜杠路径不再只剩裸文件名 -------------------------------------
{
  assert.deepEqual(extractPathTokens('src\\util\\fs.js'), ['src/util/fs.js'])
  assert.deepEqual(extractPathTokens('D:\\proj\\src\\a.ts'), ['proj/src/a.ts'])
  assert.deepEqual(extractPathTokens('看一下 src/util/fs.js'), ['src/util/fs.js'])
  const tool = classifyToolCall('edit', JSON.stringify({ file_path: 'D:\\proj\\src\\a.ts' }))
  assert.ok(tool.targets.includes('proj/src/a.ts'), '结构化写调用的 targets 也要有归一后的相对路径')
  ok('extractPathTokens：反斜杠按分隔符处理并归一成 /')
}

// --- 4. store 缓存键大小写归一 --------------------------------------------------------
{
  const proj = path.join(tmp(), 'Proj')
  mkdirSync(proj, { recursive: true })
  const a = new ProjectMemoryStore(path.join(proj, '.dsh-project-memory')).load()
  const b = new ProjectMemoryStore(path.join(proj.toUpperCase(), '.DSH-PROJECT-MEMORY')).load()
  const caseInsensitive = process.platform === 'win32' || process.platform === 'darwin'
  if (caseInsensitive) {
    assert.equal(a, b, '同一物理目录的不同大小写写法必须命中同一个实例')
    const keys = _storeCacheKeysForTest().filter((k) => k.includes('proj'))
    assert.equal(new Set(keys).size, keys.length, '同一个 store 不能有两个缓存键')
  } else {
    assert.notEqual(a, b, '大小写敏感平台上它们是两个目录（键不同才对）')
    assert.equal(storeKey('/A/B'), '/A/B', '大小写敏感平台上 storeKey 不改写')
  }
  ok(`store 缓存键按 storeKey() 归一（本平台${caseInsensitive ? '' : '大小写敏感，'}'同实例'只在 win32/darwin 断言）`)
}

// --- 5. SKILL.md 的 UTF-8 BOM（记事本保存） ------------------------------------------
{
  const { meta, body } = parseSkillFile('\uFEFF---\nname: project-memory\ndescription: demo\n---\n正文\n')
  assert.equal(meta.name, 'project-memory', 'BOM 不得让 frontmatter 失效')
  assert.equal(meta.description, 'demo')
  assert.equal(body.trim(), '正文')
  ok('带 BOM 的 SKILL.md 仍能解析 frontmatter')
}

// --- 6. 大小写不同的同一目录只能登记一次（大小写不敏感文件系统） ----------------------
// 判据用 existsSync(upper) 而不是 platform：macOS 也有 case-sensitive 卷，Windows/WSL 互挂时同理。
{
  const proj = path.join(tmp(), 'CaseWatch')
  mkdirSync(proj, { recursive: true })
  const upper = proj.toUpperCase()
  const sameDir = existsSync(upper)
  const wm = new WatchManager({}, { memoryDir: '.dsh-project-memory' })
  assert.equal(wm.addRoot(proj), true)
  if (sameDir) {
    assert.equal(wm.addRoot(upper), false, '同一目录的另一种大小写不能重复登记')
    assert.equal(wm.roots.size, 1, '只应有一个轮询根（否则每轮扫两遍）')
    assert.equal(wm.hasRoot(upper), true)
    assert.equal(wm.removeRoot(upper), true, '用另一种大小写也能停掉')
    assert.equal(wm.roots.size, 0)
    assert.equal(wm.hasRoot(proj), false)
  } else {
    assert.equal(wm.addRoot(upper), false, '大写路径在这台机器上不存在')
    assert.equal(wm.roots.size, 1)
    assert.equal(wm.removeRoot(upper), false)
  }
  ok(`watch 根按大小写归一（本机文件系统${sameDir ? '不敏感' : '敏感'}）`)

  // watch.json：同一目录两种写法只落一条；用另一种写法删除后不得在下次 save 复活。
  const mem = path.join(proj, '.dsh-project-memory')
  const store = new ProjectMemoryStore(mem).load()
  assert.equal(store.addWatch(proj), true)
  if (sameDir) {
    assert.equal(store.addWatch(upper), false, '同一目录的另一种大小写不能重复入 watchlist')
    assert.equal(store.watchlist.length, 1)
  }
  store.save()
  if (sameDir) {
    assert.equal(store.removeWatch(upper), true, '另一种大小写也能移除')
    assert.equal(store.watchlist.length, 0)
    store.save()
    const onDisk = JSON.parse(readFileSync(path.join(mem, 'watch.json'), 'utf8'))
    assert.deepEqual(onDisk, [], '删除后另一种写法的根不得在下一次 save 复活')
  }
  ok('watch.json 按大小写归一：不重复、删除不复活')
}

// --- 7. 目录链接不进语料（walk 分支） -------------------------------------------------
// Dirent 对目录链接也报 `!isDirectory()`：当文件收下会读成 EISDIR；git 分支已过滤，walk 同口径。
{
  const root = path.join(tmp(), 'dirlink')
  mkdirSync(path.join(root, 'real-dir'), { recursive: true })
  writeFileSync(path.join(root, 'real-dir', 'x.md'), '# x\n')
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  let madeDirLink = false
  try {
    symlinkSync(path.join(root, 'real-dir'), path.join(root, 'notes.md'), linkType)
    madeDirLink = true
  } catch {
    // 没有创建链接的权限（Windows 普通用户建 symlink 需要开发者模式）：跳过本段断言
  }
  if (madeDirLink) {
    const res = listProjectFiles(root, { gitAware: false, config: {} })
    const rels = res.files.map((f) => path.relative(root, f).split(path.sep).join('/'))
    assert.ok(!rels.includes('notes.md'), '目录链接不能被当成文件收进语料')
    assert.ok(rels.includes('real-dir/x.md'), '链接指向的真实目录本身仍要被扫描')
    ok('walk：目录链接（junction / dir symlink）当目录而不是文件')
  } else {
    console.log('  skip 目录链接（本机无创建链接权限）')
  }

  // 指向文件的链接仍要收：断掉它会让"仓库里用软链共享的配置"静默消失
  let madeFileLink = false
  try {
    writeFileSync(path.join(root, 'real.txt'), 'linked content\n')
    symlinkSync(path.join(root, 'real.txt'), path.join(root, 'alias.txt'), 'file')
    madeFileLink = true
  } catch {
    // 同上：无权限就跳过
  }
  if (madeFileLink) {
    const res = listProjectFiles(root, { gitAware: false, config: {} })
    const rels = res.files.map((f) => path.relative(root, f).split(path.sep).join('/'))
    assert.ok(rels.includes('alias.txt'), '指向文件的链接仍应进语料')
    ok('walk：文件链接仍被索引（只排除目录链接）')
  } else {
    console.log('  skip 文件链接（本机无创建链接权限）')
  }
}

// --- 8. git 清单包含 >260 字符的未跟踪路径 -------------------------------------------
// 默认 MAX_PATH 下 git 会漏列它们且退出码仍为 0；修复是 `-c core.longpaths=true`（仅 win32）。
{
  const root = path.join(tmp(), 'longpath')
  mkdirSync(root, { recursive: true })
  writeFileSync(path.join(root, 'package.json'), '{}')
  let gitOk = true
  try {
    execFileSync('git', ['init', '-q', root], { stdio: 'ignore', windowsHide: true })
  } catch {
    gitOk = false
  }
  if (gitOk) {
    let dir = root
    while (path.join(dir, 'a.md').length < 300) dir = path.join(dir, 'x'.repeat(30))
    let made = true
    try {
      mkdirSync(dir, { recursive: true })
      writeFileSync(path.join(dir, 'a.md'), '# deep\n')
    } catch {
      made = false // 文件系统不肯建超长路径：本机无法验证
    }
    if (made) {
      const deepFile = path.join(dir, 'a.md')
      const res = listProjectFiles(root, { config: {} })
      assert.ok(
        res.files.includes(deepFile),
        `git 清单漏掉了 ${deepFile.length} 字符的未跟踪文件（需要 -c core.longpaths=true）`,
      )
      assert.equal(res.truncated, false, '这不是截断，不能拿它当"扫描不完整"')
      ok(`git 清单收录 >260 字符路径（实测 ${deepFile.length} 字符）`)
    } else {
      console.log('  skip 超长路径（文件系统拒绝创建）')
    }
  } else {
    console.log('  skip 超长路径（git 不可用）')
  }
}

// --- 9. git 清单跳过链接目录（junction 会被 git 当普通目录跟着列） --------------------
// 指向祖先时同一批文件成倍重复（还会把扫描顶到 maxDepth），指向项目外时会把外部内容拉进语料。
{
  const root = path.join(tmp(), 'gitlink')
  mkdirSync(path.join(root, 'src'), { recursive: true })
  writeFileSync(path.join(root, 'package.json'), '{}')
  writeFileSync(path.join(root, 'src', 'a.js'), 'export const a = 1\n')
  const outside = path.join(tmp(), 'outside')
  mkdirSync(outside, { recursive: true })
  writeFileSync(path.join(outside, 'secret.md'), '# outside\n')

  let ready = process.platform === 'win32'
  try {
    execFileSync('git', ['init', '-q', root], { stdio: 'ignore', windowsHide: true })
  } catch {
    ready = false
  }
  if (ready) {
    try {
      symlinkSync(root, path.join(root, 'loop'), 'junction')
      symlinkSync(outside, path.join(root, 'assets'), 'junction')
    } catch {
      ready = false
    }
  }
  if (ready) {
    const res = listProjectFiles(root, { config: {} })
    const rels = res.files.map((f) => path.relative(root, f).split(path.sep).join('/'))
    assert.ok(rels.includes('src/a.js'), '普通文件仍要被列出')
    assert.ok(!rels.some((r) => r === 'loop' || r.startsWith('loop/')), '指向祖先的链接不得被跟随')
    assert.ok(!rels.some((r) => r === 'assets' || r.startsWith('assets/')), '指向项目外的链接不得被跟随')
    assert.equal(res.truncated, false, '链接子树不该把扫描顶到截断')
    assert.deepEqual(res.skipped, [], '链接子树不该被报成嵌套子根')
    ok('git：junction 子树整体跳过（不重复、不收项目外内容）')
  } else {
    console.log('  skip 链接目录（非 win32 / git 或链接不可用）')
  }
}

console.log(`\nwindows-compat tests: ${passed} passed`)
