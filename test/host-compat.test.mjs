// 清单兼容护栏：node test/host-compat.test.mjs
// DSH 0.3.0 的插件页与激活前检查：清单没有顶层 engines.dsh 时，会逐个检查
// peerDependencies 里的 @deepseek-ai/dsh* 范围；漏写一个 minor 就让整个插件显示
// 「不兼容 / 未运行」。这里把「支持到哪、从哪拒绝」钉在测试里，避免下次只改一半。
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import semver from 'semver'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const manifest = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))

let passed = 0
const ok = (name) => {
  passed++
  console.log('  ok', name)
}

// 已经出过问题的版本都要在名单里：0.4.0-rc.1 是当前实测运行时；0.3.0-rc.1 是 issue #13；
// 0.2.2-rc.5 是更早一轮实测版本。
const supported = ['0.0.1-rc.1', '0.1.0-rc.1', '0.2.0-rc.1', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0', '0.3.7', '0.4.0-rc.1', '0.4.0', '0.4.9']
const unsupported = ['0.0.1-rc.0', '0.4.0-rc.0', '0.5.0-rc.1', '0.5.0', '1.0.0']
const satisfies = (version, range) => semver.satisfies(version, range, { includePrerelease: true })

// ---- 1. 顶层 engines.dsh：宿主的首选判据，声明后 peer 检查被整体跳过 ----
{
  const range = manifest.engines?.dsh
  assert.equal(typeof range, 'string', 'engines.dsh 必须是字符串')
  for (const v of supported) assert.ok(satisfies(v, range), `engines.dsh 应接受 ${v}`)
  for (const v of unsupported) assert.ok(!satisfies(v, range), `engines.dsh 应拒绝 ${v}`)
  ok('engines.dsh 覆盖 0.0.1–0.4.x，并从 0.5 起拒绝')
}

// ---- 2. 插件页/市场读 dsh.engines.dsh，两份声明必须同源 ----
{
  assert.equal(manifest.dsh?.engines?.dsh, manifest.engines.dsh)
  ok('dsh.engines.dsh 与顶层 engines.dsh 一致')
}

// ---- 3. 旧宿主没有 engines.dsh 判据时回退 peer：每个 @deepseek-ai/dsh* peer 都要接受同一批版本 ----
{
  const peers = Object.entries(manifest.peerDependencies ?? {})
    .filter(([name]) => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
  assert.ok(peers.length > 0)
  for (const [name, range] of peers) {
    for (const v of supported) assert.ok(satisfies(v, range), `${name} 应接受 ${v}`)
    for (const v of unsupported) assert.ok(!satisfies(v, range), `${name} 应拒绝 ${v}`)
  }
  ok(`peer 回退判据同样覆盖 ${peers.length} 个 dsh 包`)
}

// ---- 4. 开发依赖必须是这批范围里的真实版本：只改范围、不改实测对象等于没测 ----
{
  for (const [name, declared] of Object.entries(manifest.devDependencies ?? {})) {
    if (!name.startsWith('@deepseek-ai/')) continue
    const version = JSON.parse(readFileSync(path.join(root, 'node_modules', name, 'package.json'), 'utf8')).version
    assert.ok(satisfies(version, declared), `${name}@${version} 应满足 devDependencies ${declared}`)
    if (manifest.peerDependencies?.[name]) {
      assert.ok(satisfies(version, manifest.peerDependencies[name]), `${name}@${version} 应落在声明的 peer 范围内`)
    }
  }
  ok('@deepseek-ai 开发依赖的实测版本满足声明（有 peer 的同时落在 peer 范围内）')
}

console.log(`host-compat: ${passed} passed`)
