// 只读团队视图：node test/team-view.test.mjs
//
// 钉住面板团队页的数据边界：
//   1. 任务状态 / 标题 / owner / 依赖 / 写域以宿主 listTasks 为准；
//   2. 本地锚点只补 task insights 与“最后 owner”，draft/archived 不算记忆；
//   3. 没有本地锚点的宿主任务也要出现，memoryCount 为 0；
//   4. 宿主不可用时退回本地锚点并标 degraded；别的团队、没有团队根的会话不出现；
//   5. /tasks 载荷把团队任务从工作流任务数组里移走，单独放进 team。
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ProjectMemoryStore } from '../src/store.js'
import { buildTeamView } from '../src/team-view.js'
import { renderTaskSnapshot } from '../src/commands/tasks.js'
import { teamMemoryTaskId } from '../src/setup/team-task.js'

let passed = 0
const ok = (name) => {
  passed++
  console.log('  ok', name)
}

const NOW = '2026-12-14T12:00:00.000Z'
const TEAM = 'team-root'

function taskView(id, patch = {}) {
  return {
    id,
    revision: 1,
    subject: `宿主标题 ${id}`,
    description: `描述 ${id}`,
    status: 'pending',
    blockedBy: [],
    writeScopes: [],
    ready: true,
    writeScopeWarnings: [],
    ...patch,
  }
}

function anchor(id, patch = {}) {
  return {
    id: teamMemoryTaskId(TEAM, id),
    teamId: TEAM,
    teamTaskId: id,
    title: `本地标题 ${id}`,
    steps: null,
    files: [],
    fileMeta: {},
    archived: false,
    insights: [],
    createdAt: NOW,
    updatedAt: NOW,
    lastActiveAt: NOW,
    ...patch,
  }
}

function makeAgent({ views = [], team = true, enabled = true, listThrows = false, listError = null, root = TEAM } = {}) {
  const service = team
    ? {
        isEnabled: () => enabled,
        listTasks: () => {
          if (listError) throw listError
          if (listThrows) throw new Error('journal unavailable')
          return views
        },
      }
    : null
  return {
    id: 's_mate',
    session: { id: 's_mate' },
    ctx: {
      get(name) {
        if (name === 'agentTeams') return service
        if (name === 'subagents') return root ? { rootOf: () => ({ session: { id: root } }) } : undefined
        return undefined
      },
    },
  }
}

const storeOf = (tasks) => ({ getTasks: () => tasks })

// ---- 1. 宿主任务 + 本地锚点合并：宿主字段优先、记忆只补本地事实 ----
{
  const tasks = [
    anchor('task-1', {
      title: '本地旧标题',
      teamOwnerName: 'mate',
      teamLastOwnerName: 'mate',
      insights: [
        { id: 'ins_live', kind: 'lesson', title: '活记忆', fix: 'x' },
        { id: 'ins_draft', kind: 'lesson', title: '草稿', draft: true },
        { id: 'ins_old', kind: 'lesson', title: '归档', archived: true },
      ],
    }),
    anchor('task-2', { teamOwnerName: undefined, teamLastOwnerName: 'old-owner' }),
    anchor('task-5', { teamId: 'other-team', teamTaskId: 'task-1', title: '别的团队' }),
  ]
  const views = [
    taskView('task-1', { status: 'in_progress', ownerId: 's_mate', ownerName: 'mate', writeScopes: ['src/a.js'] }),
    taskView('task-2', { status: 'pending', ready: false, blockedBy: ['task-1'] }),
    taskView('task-3', { status: 'completed', ownerName: 'lead' }),
  ]
  const team = buildTeamView({
    store: storeOf(tasks),
    agent: makeAgent({ views }),
    boundTaskId: teamMemoryTaskId(TEAM, 'task-1'),
  })

  assert.equal(team.available, true)
  assert.equal(team.enabled, true)
  assert.equal(team.degraded, false)
  assert.deepEqual(team.counts, { pending: 1, in_progress: 1, completed: 1 })
  assert.equal(team.totals.tasks, 3)
  assert.equal(team.totals.insights, 1, 'draft / archived 不计入任务记忆')

  const one = team.tasks.find((task) => task.id === 'task-1')
  assert.equal(one.subject, '宿主标题 task-1', '标题以宿主任务板为准')
  assert.equal(one.ownerName, 'mate')
  assert.equal(one.memoryCount, 1)
  assert.deepEqual(one.insights.map((item) => item.id), ['ins_live'])
  assert.equal(one.current, true)
  assert.deepEqual(one.writeScopes, ['src/a.js'])

  const two = team.tasks.find((task) => task.id === 'task-2')
  assert.equal(two.ownerName, null)
  assert.equal(two.lastOwnerName, 'old-owner', '宿主清空 owner 后仍显示最后 owner')
  assert.deepEqual(two.blockedBy, ['task-1'])

  const three = team.tasks.find((task) => task.id === 'task-3')
  assert.equal(three.memoryCount, 0, '没有本地锚点的宿主任务也要出现')
  assert.equal(three.insights.length, 0)
  assert.ok(!team.tasks.some((task) => task.id === 'task-5' && task.subject === '别的团队'),
    '别的团队的本地锚点不能混进来')
  ok('宿主任务 + 本地记忆合并：宿主字段优先，draft/archived 不计，其他团队隔离')
}

// ---- 2. 宿主服务抛错 / 缺失：退回本地锚点并标 degraded ----
{
  const tasks = [anchor('task-1', { teamTaskStatus: 'in_progress', teamOwnerName: 'mate' })]
  const broken = buildTeamView({ store: storeOf(tasks), agent: makeAgent({ views: [], listThrows: true }) })
  assert.equal(broken.available, true)
  assert.equal(broken.degraded, true)
  assert.equal(broken.tasks[0].id, 'task-1')
  assert.equal(broken.tasks[0].subject, '本地标题 task-1')

  const missing = buildTeamView({ store: storeOf(tasks), agent: makeAgent({ team: false }) })
  assert.equal(missing.available, true)
  assert.equal(missing.degraded, true)
  assert.equal(missing.tasks[0].status, 'in_progress')
  ok('宿主不可用：退回本地锚点并标 degraded，不抛错')
}

// ---- 3. 团队模式关闭、没有团队根、空任务 ----
{
  const tasks = [anchor('task-1')]
  const off = buildTeamView({ store: storeOf(tasks), agent: makeAgent({ views: [taskView('task-1')], enabled: false }) })
  assert.equal(off.enabled, false)
  assert.equal(off.available, true)

  assert.equal(buildTeamView({ store: storeOf(tasks), agent: makeAgent({ root: null }) }), null,
    '没有团队树根的会话没有团队页')
  assert.equal(buildTeamView({ store: storeOf(tasks), agent: null }), null)

  const empty = buildTeamView({ store: storeOf([]), agent: makeAgent({ views: [] }) })
  assert.equal(empty.available, false)
  ok('团队模式关闭标 enabled=false；无团队根/无 agent 返回 null；空板 available=false')
}

// ---- 3b. listTasks 抛 TEAM_DISABLED：历史锚点照常显示，不标 degraded ----
{
  const tasks = [anchor('task-1')]
  const disabled = Object.assign(new Error('enable Agent Teams for this Session before using the task board'), { code: 'TEAM_DISABLED' })
  const off = buildTeamView({ store: storeOf(tasks), agent: makeAgent({ enabled: false, listError: disabled }) })
  assert.equal(off.enabled, false)
  assert.equal(off.degraded, false, '模式关闭不是服务降级，不应同时挂“服务不可用”告警')
  assert.equal(off.available, true)
  assert.equal(off.tasks[0].id, 'task-1')
  assert.equal(off.tasks[0].subject, '本地标题 task-1')
  ok('TEAM_DISABLED：enabled=false 且不标 degraded，退回本地锚点')
}

// ---- 4. /tasks 载荷：工作流只留本地任务，团队任务进 team；绑定团队任务有 current ----
{
  const root = mkdtempSync(path.join(tmpdir(), 'pm-team-view-'))
  writeFileSync(path.join(root, 'package.json'), '{"name":"fixture"}')
  const store = new ProjectMemoryStore(path.join(root, '.dsh-project-memory')).load()
  const now = new Date().toISOString()
  store.addTask({
    id: 'tsk_local', title: '本地任务',
    steps: [{ content: '步骤一', status: 'pending' }],
    files: [], fileMeta: {}, archived: false, insights: [],
    createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  store.addTask(anchor('task-1', {
    teamOwnerName: 'mate',
    teamLastOwnerName: 'mate',
    insights: [{ id: 'ins_team', kind: 'lesson', title: '团队记忆', fix: '先双写' }],
  }))
  store.setBinding('s_lead', teamMemoryTaskId(TEAM, 'task-1'))
  store.save()

  const views = [taskView('task-1', { status: 'in_progress', ownerId: 's_mate', ownerName: 'mate' })]
  const snapshot = renderTaskSnapshot(
    { memoryDir: '.dsh-project-memory' },
    root,
    's_lead',
    { agent: makeAgent({ views }) },
  )
  assert.equal(snapshot.kind, 'success')
  const payload = JSON.parse(snapshot.text.match(/```json\n([\s\S]*?)\n```/)[1])
  assert.deepEqual(payload.tasks.map((task) => task.id), ['tsk_local'], '工作流载荷不含团队锚点')
  assert.equal(payload.team.tasks.length, 1)
  assert.equal(payload.team.tasks[0].current, true)
  assert.equal(payload.team.tasks[0].memoryCount, 1)
  assert.match(snapshot.text, /团队任务 1 套在「团队」页/)
  assert.match(snapshot.text, /当前绑定团队任务 task-1/)
  ok('/tasks 载荷：工作流只剩本地任务，团队任务进 team，绑定任务标记 current')
}

// ---- 5. 客户端接线：模式关闭或服务降级时，切换/归档按钮必须禁用 ----
{
  const source = readFileSync(new URL('../src/client/TeamView.tsx', import.meta.url), 'utf8')
  assert.match(source, /const actionsBlocked = !team\.enabled \|\| team\.degraded/)
  assert.match(source, /disabled=\{actionsBlocked \|\| task\.current \|\| syncing\}/, '切换按钮在模式关闭/降级时禁用')
  assert.match(source, /disabled=\{actionsBlocked \|\| syncing\}/, '归档按钮在模式关闭/降级时禁用')
  assert.doesNotMatch(source, /disabled=\{task\.current \|\| syncing\}/, '不得留下不判断 enabled/degraded 的切换按钮')
  ok('客户端：模式关闭或服务降级时，切换/归档按钮禁用')
}

console.log(`\nteam-view tests: ${passed} passed`)
