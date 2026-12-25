// 团队任务作记忆作用域：node test/team-task.test.mjs
//
// 背景：任务级记忆挂在 tasks.json 某条任务的 insights[] 上，只有"会话绑定"
// 才看得见；绑定原本只认本地 tsk_ 任务。团队模式下 lead 与队友是两个会话，唯一公共的任务身份
// 是宿主的团队任务板（task-<n>）。这里钉住四件事：
//   1. select_task 接受 task-<n> → 映射成同一条本地记忆记录（team:team-root:task-2）并绑定本会话；
//   2. lead 写的 scope=task 经验，队友绑定同一 id 后 recall 能读到；记录落盘带 teamTaskId；
//   3. 团队锚点不推宿主 todo（队友自己的清单不该被空锚点清掉）；
//   4. 软依赖：没有 agentTeams 服务 / 别的团队 / 软删任务 / 改名 → 行为与错误文案可判定。
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { ProjectMemoryStore } from '../src/store.js'
import { saveInsight } from '../src/insight-store.js'
import { recallItems } from '../src/recall.js'
import { listTasksTool, selectTaskTool } from '../src/tools/task-tools.js'
import { renderTaskSnapshot, tasksCommandDefinition } from '../src/commands/tasks.js'
import { onSessionEvent } from '../src/setup/taskbridge.js'
import { taskCommandDefinition } from '../src/commands/task-actions.js'
import { buildEntryContent } from '../src/auto-inject.js'
import { archiveTaskTool } from '../src/tools/task-tools.js'
import { lessonTool } from '../src/tools/lesson-tools.js'
import { queryMemoryTool } from '../src/tools/query-memory.js'
import { forgetTool } from '../src/tools/forget.js'
import { insightCommandDefinition } from '../src/commands/insight-actions.js'
import { isTeamTaskId, resolveTeamTask, teamMemoryTaskId } from '../src/setup/team-task.js'

const config = { memoryDir: '.dsh-project-memory', tasklist: { enabled: true } }
let passed = 0
const ok = (name) => { passed++; console.log('  ok', name) }

/** 新建项目根（带 package.json 标记），返回落盘路径。 */
function newProject() {
  const root = mkdtempSync(path.join(tmpdir(), 'pm-team-'))
  writeFileSync(path.join(root, 'package.json'), '{"name":"demo"}')
  const dir = path.join(root, '.dsh-project-memory')
  return { root, dir, tasksFile: path.join(dir, 'tasks.json') }
}

/** 假 agentTeams 服务：同一棵树的 lead/队友读同一块板；未知 id 按宿主契约抛 TEAM_TASK_NOT_FOUND。 */
function teamService(views, { fail, failUpdate, applyDeleteOnFail = false } = {}) {
  const calls = []
  return {
    calls,
    getTask(_caller, id) {
      if (fail) throw fail
      const view = views[id]
      if (!view) {
        const err = new Error(`team task "${id}" not found`)
        err.code = 'TEAM_TASK_NOT_FOUND'
        throw err
      }
      return view
    },
    async updateTask(_caller, request) {
      calls.push(request)
      if (failUpdate) {
        if (applyDeleteOnFail && request.action === 'delete' && views[request.taskId]) {
          if (applyDeleteOnFail === 'remove') delete views[request.taskId]
          else {
            views[request.taskId] = {
              ...views[request.taskId],
              revision: views[request.taskId].revision + 1,
              status: 'deleted',
            }
          }
        }
        throw failUpdate
      }
      const view = views[request.taskId]
      if (!view) {
        const err = new Error(`team task "${request.taskId}" not found`)
        err.code = 'TEAM_TASK_NOT_FOUND'
        throw err
      }
      if (typeof request.expectedRevision === 'number' && request.expectedRevision !== view.revision) {
        const err = new Error(`stale team task "${request.taskId}" revision ${request.expectedRevision}`)
        err.code = 'TEAM_TASK_STALE_REVISION'
        throw err
      }
      const next = {
        ...view,
        revision: view.revision + 1,
        ...(request.action === 'delete' ? { status: 'deleted' } : {}),
      }
      views[request.taskId] = next
      return next
    },
  }
}

function teamView(id, subject, extra = {}) {
  return {
    id, revision: 1, subject, description: '', status: 'in_progress',
    blockedBy: [], writeScopes: [], ownerId: 's_mate', ownerName: 'mate',
    ready: true, writeScopeWarnings: [], ...extra,
  }
}

/** 工具执行上下文：agent 是调用者（getTask 的 caller），ctx 只提供 agentTeams。 */
function makeExec(root, id, team, teamRoot = 'team-root') {
  const appended = []
  const followed = []
  const agent = {
    id,
    session: { id, header: { cwd: root }, append: (...args) => appended.push(args) },
    followup: (message) => followed.push(message),
  }
  if (team) {
    agent.ctx = {
      get: (name) => {
        if (name === 'agentTeams') return team
        // TeamService 依赖 subagents；团队树根会话 id 就是宿主 TeamId。
        if (name === 'subagents') return { rootOf: () => ({ session: { id: teamRoot } }) }
        return undefined
      },
    }
  }
  return { exec: { agent }, appended, followed }
}

const loadStore = (dir) => new ProjectMemoryStore(dir).load()
const readTasks = (file) => (existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : [])

/** 反思用的假 LLM：记录调用并返回一份可解析的草稿。 */
function reflector() {
  const calls = []
  const body = JSON.stringify({
    lessons: [{ pattern: '切走前的教训', fix: '记下来', confidence: 0.8 }],
    decisions: [],
  })
  return {
    calls,
    llm: {
      async *stream(options) {
        calls.push(options)
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text: body }
        yield { type: 'block-end', index: 0, block: { type: 'text', text: body } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    },
  }
}

async function waitFor(predicate, label, timeoutMs = 5000) {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  throw new Error(`timeout waiting for ${label}`)
}

// ---- 1. id 形状与映射 ----
{
  assert.equal(isTeamTaskId('task-2'), true)
  assert.equal(isTeamTaskId('task-0'), true)
  assert.equal(isTeamTaskId('task-abc'), false, '只认数字后缀')
  assert.equal(isTeamTaskId('tsk_x'), false, '本地任务不是团队任务')
  assert.equal(isTeamTaskId('task-2-1'), false)
  assert.equal(isTeamTaskId(42), false)
  assert.equal(teamMemoryTaskId('team-root', 'task-2'), 'team:team-root:task-2')
  ok('团队任务 id 形状与本地记忆键映射')
}

// ---- 2. lead 绑定 task-2：映射成本地记录 + 绑定 + 落盘 + 不推宿主清单 ----
{
  const { root, dir, tasksFile } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const lead = makeExec(root, 's_lead', teamService(views))
  const card = JSON.parse(await selectTaskTool(config, {}).execute({ taskId: 'task-2' }, lead.exec))

  assert.equal(card.taskId, 'team:team-root:task-2')
  assert.equal(card.team.id, 'task-2')
  assert.equal(card.team.status, 'in_progress')
  assert.deepEqual(card.team.writeScopes, [])
  assert.equal(card.title, '迁移鉴权', '标题取团队任务 subject')
  assert.match(card.hint, /团队任务/)
  assert.doesNotMatch(card.hint, /todo_write/, '团队锚点不吸收步骤，不能再让模型用 todo_write 重建清单')

  const store = loadStore(dir)
  const rec = store.getTask('team:team-root:task-2')
  assert.ok(rec, '团队任务映射成本地记忆任务记录')
  assert.equal(rec.teamTaskId, 'task-2', '记录带 teamTaskId，供再次绑定复用')
  assert.equal(store.getBoundTaskId('s_lead'), 'team:team-root:task-2')

  const disk = readTasks(tasksFile)
  assert.equal(disk.length, 1)
  assert.equal(disk[0].teamTaskId, 'task-2', 'teamTaskId 必须落进 tasks.json（自定义字段不丢）')
  assert.equal(disk[0].id, 'team:team-root:task-2')

  assert.equal(lead.appended.filter((a) => a[0] === 'todo/write').length, 0,
    '团队锚点只做记忆作用域：不把空清单推成宿主 todo（否则会清掉队友自己的清单）')
  ok('lead 绑定 task-2：本地记录 + 绑定 + 落盘，且不动宿主 todo')
}

// ---- 3. lead 写 scope=task → 队友绑定同一 id 后 recall 能读到 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const team = teamService(views)
  const lead = makeExec(root, 's_lead', team)
  const tool = selectTaskTool(config, {})
  await tool.execute({ taskId: 'task-2' }, lead.exec)

  const store = loadStore(dir)
  const saved = saveInsight({
    store,
    raw: { kind: 'lesson', title: 'JWT 迁移先双写', fix: '先双写再切读，回滚只切 flag' },
    scope: 'task',
    taskId: 'team:team-root:task-2',
  })
  assert.equal(saved.ok, true)
  store.save()

  const mate = makeExec(root, 's_mate', team)
  const card = JSON.parse(await tool.execute({ taskId: 'task-2' }, mate.exec))
  assert.equal(card.taskId, 'team:team-root:task-2', '队友绑定到同一条记忆记录')
  assert.ok(card.insights.some((i) => i.title === 'JWT 迁移先双写'), '任务卡带回共享的任务级经验')

  const store2 = loadStore(dir)
  assert.equal(store2.getBoundTaskId('s_mate'), 'team:team-root:task-2')
  const { flat } = recallItems({
    store: store2,
    queries: ['JWT 双写 回滚'],
    boundTaskId: store2.getBoundTaskId('s_mate'),
    layers: ['insight'],
  })
  assert.ok(flat.some((hit) => hit.item.title === 'JWT 迁移先双写'),
    '队友按绑定任务 recall 能看到 lead 写的任务级经验（不需要 promote 到 project）')
  ok('lead 写任务级经验 → 队友 claim 后绑定同一任务即可召回')
}

// ---- 4. 幂等：再次 select 复用记录、不重建；改名不被 subject 覆盖 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const lead = makeExec(root, 's_lead', teamService(views))
  const tool = selectTaskTool(config, {})
  await tool.execute({ taskId: 'task-2' }, lead.exec)
  await tool.execute({ taskId: 'task-2', title: '鉴权迁移（人工名）' }, lead.exec)
  const card = JSON.parse(await tool.execute({ taskId: 'task-2' }, lead.exec))

  assert.equal(card.title, '鉴权迁移（人工名）', '再次 select 不把标题覆写回 host subject')
  assert.match(card.hint, /沿用已有任务记忆/, '复用时说明沿用了已有记忆')
  const store = loadStore(dir)
  assert.equal(store.getTasks().filter((t) => t.teamTaskId === 'task-2').length, 1, '同一个团队任务只有一条记录')

  // 本地归档过的锚点再 select 要解归档（与本地任务同一语义）
  store.updateTask('team:team-root:task-2', { archived: true })
  store.save()
  const restored = JSON.parse(await tool.execute({ taskId: 'task-2' }, lead.exec))
  assert.equal(restored.taskId, 'team:team-root:task-2')
  assert.equal(loadStore(dir).getTask('team:team-root:task-2').archived, false)
  assert.match(restored.hint, /团队任务/, '解归档不能把"已关联团队任务"的提示冲掉')
  assert.match(restored.hint, /已解归档/)
  ok('幂等复用 + 人工改名保留 + 解归档（提示不丢）')
}

// ---- 5. 软依赖：没有团队服务 → 与"找不到任务"一致，且不建记录 ----
{
  const { root, dir } = newProject()
  const plain = makeExec(root, 's_plain')
  const res = JSON.parse(await selectTaskTool(config, {}).execute({ taskId: 'task-2' }, plain.exec))
  assert.equal(res.success, false)
  assert.match(res.error, /Task not found: task-2/)
  assert.match(res.error, /团队服务/)
  assert.equal(loadStore(dir).getTasks().length, 0, '无团队服务时不留下空锚点')
  ok('无 agentTeams 服务：按找不到处理，不建记录')
}

// ---- 6. 别的团队 / 软删任务 / 服务异常 的错误可判定 ----
{
  const { root, dir } = newProject()
  const tool = selectTaskTool(config, {})
  const noSuch = makeExec(root, 's_x', teamService({}))
  const missing = JSON.parse(await tool.execute({ taskId: 'task-9' }, noSuch.exec))
  assert.match(missing.error, /不存在或不属于本团队/)

  const deleted = makeExec(root, 's_y', teamService({ 'task-3': teamView('task-3', '已删除', { status: 'deleted' }) }))
  const gone = JSON.parse(await tool.execute({ taskId: 'task-3' }, deleted.exec))
  assert.match(gone.error, /不存在或不属于本团队/)

  const broken = makeExec(root, 's_z', teamService({}, { fail: new Error('journal unavailable') }))
  const failed = JSON.parse(await tool.execute({ taskId: 'task-2' }, broken.exec))
  assert.match(failed.error, /读取团队任务失败: journal unavailable/)

  assert.equal(loadStore(dir).getTasks().length, 0)
  ok('未知 / 软删 / 服务异常：错误文案可判定，且不建记录')
}

// ---- 7. writeScopes / warnings 带进任务卡；宿主快照变化同步到锚点（完成不归档、删除才归档解绑） ----
{
  const { root, dir } = newProject()
  const views = {
    'task-4': teamView('task-4', '鉴权中间件', {
      writeScopes: ['src/auth/'],
      writeScopeWarnings: ['overlaps task-1: src/auth/'],
    }),
  }
  const lead = makeExec(root, 's_lead', teamService(views))
  const tool = selectTaskTool(config, {})
  const card = JSON.parse(await tool.execute({ taskId: 'task-4' }, lead.exec))
  assert.deepEqual(card.team.writeScopes, ['src/auth/'], 'advisory 写作用域随卡片带给模型')
  assert.deepEqual(card.team.warnings, ['overlaps task-1: src/auth/'], '宿主算好的作用域冲突告警一并带上')
  const boundRecord = loadStore(dir).getTask('team:team-root:task-4')
  assert.equal(boundRecord.teamWriteScopes[0], 'src/auth/', '写作用域落盘，后续 list_tasks 也能看到')
  assert.equal('teamWriteScopeWarnings' in boundRecord, false,
    '冲突告警是视图值：快照里没有它，落盘只会在下一次任务变更后过期')

  const session = { id: 's_lead', header: { cwd: root } }
  const meta = new Map()
  onSessionEvent(config, session, {
    type: 'team/task',
    data: { version: 2, teamId: 'team-root', task: { ...views['task-4'], revision: 2, status: 'completed' } },
  }, meta)
  const done = loadStore(dir).getTask('team:team-root:task-4')
  assert.equal(done.teamTaskStatus, 'completed', '宿主快照同步任务状态')
  assert.equal(done.archived, false, '完成不等于归档：任务做完，任务级记忆仍然有用')
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), 'team:team-root:task-4', '完成不解绑')

  onSessionEvent(config, session, {
    type: 'team/task',
    data: {
      version: 2,
      teamId: 'team-root',
      task: { ...views['task-4'], revision: 3, status: 'pending', ownerId: undefined, ownerName: undefined },
    },
  }, meta)
  const released = loadStore(dir).getTask('team:team-root:task-4')
  assert.equal(released.teamOwnerName, undefined, 'release 后当前 owner 必须清空')
  assert.equal(released.teamLastOwnerName, 'mate', '最后 owner 保留，团队页才有历史可显示')

  onSessionEvent(config, session, {
    type: 'team/task',
    data: { version: 2, teamId: 'team-root', task: { ...views['task-4'], revision: 4, status: 'deleted' } },
  }, meta)
  const gone = loadStore(dir).getTask('team:team-root:task-4')
  assert.equal(gone.archived, true, '团队任务被删（tombstone）→ 本地锚点归档')
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), undefined, '删除时解绑所有会话（与 archive_task 同语义）')
  ok('写作用域进卡片；团队快照同步状态，删除才归档 + 解绑')
}

// ---- 8. 面板文案：`/tasks` 与 list_tasks 都标出团队任务，不和自建任务混为一谈 ----
{
  const { root } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const lead = makeExec(root, 's_lead', teamService(views))
  await selectTaskTool(config, {}).execute({ taskId: 'task-2' }, lead.exec)

  // 真实命令调用带 agent.ctx（团队树映射要用）；委托的 agent 必须带同一份服务，否则会被当成"看不到团队"。
  const invocation = (rawInput) => ({ agent: lead.exec.agent, rawInput })
  const snapshot = tasksCommandDefinition(config, {}).handler(invocation('/tasks'))
  assert.equal(snapshot.kind, 'success')
  assert.match(snapshot.text, /团队任务 1 套在「团队」页/, '/tasks 总览把团队任务指向团队页')
  assert.doesNotMatch(snapshot.text, /● 迁移鉴权/, '/tasks 的工作流清单不再混入团队任务')
  assert.match(snapshot.text, /当前绑定团队任务 task-2/, '/tasks 标出当前绑定的是团队任务')

  const listed = await listTasksTool(config).execute({}, lead.exec)
  assert.match(listed, /团队任务 task-2/, 'list_tasks 同样标出团队任务（不会误认成自建任务）')
  ok('/tasks 与 list_tasks 的团队任务标注')
}

// ---- 9. 团队锚点不吸收成员的步骤：共享记忆键不是某个人的 todo 清单 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const team = teamService(views)
  const lead = makeExec(root, 's_lead', team)
  const mate = makeExec(root, 's_mate', team)
  const tool = selectTaskTool(config, {})
  await tool.execute({ taskId: 'task-2' }, lead.exec)
  await tool.execute({ taskId: 'task-2' }, mate.exec)

  const session = { id: 's_mate', header: { cwd: root } }
  onSessionEvent(config, session, {
    type: 'todo/write',
    data: { todos: [{ content: '队友自己的步骤', status: 'in_progress' }] },
  }, new Map())

  const anchor = loadStore(dir).getTask('team:team-root:task-2')
  assert.equal(anchor.steps, null, '队友写 todo 不改共享锚点的步骤（否则会覆盖 lead 的清单）')
  assert.equal(anchor.lastTodoAt, undefined, 'lastTodoAt 属于单个会话：写进共享锚点会让任务卡回声判据失效')
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), 'team:team-root:task-2', '绑定关系不受影响')
  ok('团队锚点不吸收成员步骤 / 自维护时刻')
}

// ---- 10. 没有本地锚点时，team/task 事件不碰 store（纯团队项目不留 .dsh-project-memory） ----
{
  const { root } = newProject()
  const dir = path.join(root, '.dsh-project-memory')
  onSessionEvent(config, { id: 's_x', header: { cwd: root } }, {
    type: 'team/task',
    data: { version: 2, teamId: 'team-root', task: teamView('task-7', '与我无关') },
  }, new Map())
  assert.equal(existsSync(dir), false, '没有锚点就不该为一次团队任务变更触发 store.commit / 建目录')
  ok('无锚点的 team/task 事件不碰磁盘')
}

// ---- 11. 非团队任务不带团队标注（标注必须是条件式的，不能污染普通项目输出） ----
{
  const { root } = newProject()
  const plain = makeExec(root, 's_plain')
  const plainCard = JSON.parse(await selectTaskTool(config, {}).execute({ title: '普通任务' }, plain.exec))
  assert.match(plainCard.hint, /todo_write/, '本地任务的清单接管提示保持不变')
  const listed = await listTasksTool(config).execute({}, plain.exec)
  assert.doesNotMatch(listed, /团队任务/, '普通任务不该出现团队标注')
  const invocation = (rawInput) => ({
    agent: { id: 's_plain', session: { id: 's_plain', header: { cwd: root }, append() {} } },
    rawInput,
  })
  const snapshot = tasksCommandDefinition(config, {}).handler(invocation('/tasks'))
  assert.doesNotMatch(snapshot.text, /团队任务/, '/tasks 对普通项目输出保持原样')
  assert.doesNotMatch(snapshot.text, /含团队任务/, '/tasks 总览不为 0 套团队任务加噪音')
  ok('普通任务的输出与团队标注互不污染')
}

// ---- 12. 稀疏视图不冲掉已有字段（老宿主/局部视图不能把 owner 写成 null） ----
{
  const { root, dir } = newProject()
  const view = teamView('task-2', '迁移鉴权', { ownerName: 'mate' })
  const views = { 'task-2': view }
  const lead = makeExec(root, 's_lead', teamService(views))
  const tool = selectTaskTool(config, {})
  await tool.execute({ taskId: 'task-2' }, lead.exec)
  delete view.ownerName
  delete view.writeScopes
  await tool.execute({ taskId: 'task-2' }, lead.exec)
  const anchor = loadStore(dir).getTask('team:team-root:task-2')
  assert.equal(anchor.teamOwnerName, 'mate', '视图没给 ownerName 时保留已有值')
  assert.deepEqual(anchor.teamWriteScopes, [], '首次视图给了空作用域；这次没给就保持原值')
  ok('稀疏视图不冲掉团队任务字段')
}

// ---- 13. 缺少 agent 上下文与"没装团队插件"是两种错误 ----
{
  const { root } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const noCaller = { ctx: { get: () => teamService(views) } }
  const res = JSON.parse(await selectTaskTool(config, {}).execute({ taskId: 'task-2', root }, noCaller))
  assert.equal(res.success, false)
  assert.match(res.error, /没有 agent 上下文/)
  assert.doesNotMatch(res.error, /没有团队服务/, '有团队服务、只是没有 caller，不能归错因')
  ok('no-caller 与 no-service 的错误可区分')
}

// ---- 14. 已归档但仍有绑定时，删除事件也要解绑 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const lead = makeExec(root, 's_lead', teamService(views))
  await selectTaskTool(config, {}).execute({ taskId: 'task-2' }, lead.exec)
  const store = loadStore(dir)
  store.updateTask('team:team-root:task-2', { archived: true })
  store.save()
  assert.equal(store.getBoundTaskId('s_lead'), 'team:team-root:task-2', '手改归档不会自动解绑')

  onSessionEvent(config, { id: 's_lead', header: { cwd: root } }, {
    type: 'team/task',
    data: { version: 2, teamId: 'team-root', task: { ...views['task-2'], status: 'deleted' } },
  }, new Map())
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), undefined, '删除事件即使已归档也必须解绑')
  ok('删除事件：已归档仍解绑')
}

// ---- 15. save_lesson/archive_task 接受宿主 id（锚点存在时），无锚点给可执行错误 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const lead = makeExec(root, 's_lead', teamService(views))
  await selectTaskTool(config, {}).execute({ taskId: 'task-2' }, lead.exec)
  const cfg = { memoryDir: '.dsh-project-memory', insight: { globalFile: path.join(root, 'global.json') } }

  const saved = await lessonTool(cfg).execute({ title: '宿主 id 也能写', fix: '先映射到锚点', task_id: 'task-2' }, lead.exec)
  assert.match(saved, /^Saved insight/, '显式传宿主 task-<n> 的写入要成功')
  assert.ok(loadStore(dir).getTask('team:team-root:task-2').insights.some((i) => i.title === '宿主 id 也能写'),
    '写入落到共享锚点，而不是静默改写成 project scope')

  await archiveTaskTool(cfg, {}).execute({ taskId: 'task-2' }, lead.exec)
  assert.equal(loadStore(dir).getTask('team:team-root:task-2').archived, true, 'archive_task 同样接受宿主 id')
  // 归档任务写入保持 `Failed:` 形状（与密文预检 / saveInsight 一致），不因早退改成另一种可解析性。
  const archivedSave = await lessonTool(cfg).execute({ title: 'x', fix: 'y', task_id: 'task-2' }, lead.exec)
  assert.match(archivedSave, /^Failed: 任务已归档/)
  ok('save_lesson / archive_task 接受宿主团队 id')

  // 没有锚点也不再要求先 select_task：显式 task_id 就是"要写这条任务"，按宿主视图懒建锚点。
  const lazy = newProject()
  const lazyViews = { 'task-2': teamView('task-2', '迁移鉴权') }
  const lazyCfg = { memoryDir: '.dsh-project-memory', insight: { globalFile: path.join(lazy.root, 'global.json') } }
  const mate = makeExec(lazy.root, 's_mate', teamService(lazyViews))
  const lazySaved = await lessonTool(lazyCfg).execute({ title: '队友按 id 写', fix: '不绑定会话', task_id: 'task-2' }, mate.exec)
  assert.match(lazySaved, /^Saved insight/)
  assert.match(lazySaved, /已新建团队任务记忆锚点（未绑定会话）/)
  const lazyStore = loadStore(lazy.dir)
  assert.equal(lazyStore.getBoundTaskId('s_mate'), undefined, '按 id 写入不建立会话绑定')
  assert.ok(lazyStore.getTask('team:team-root:task-2')?.insights.some((i) => i.title === '队友按 id 写'),
    '写入落在共享锚点，而不是静默改写成 project scope')
  const lazyDisk = readTasks(lazy.tasksFile).find((t) => t.id === 'team:team-root:task-2')
  assert.ok(lazyDisk, '懒建的锚点随这次 save 落盘')
  assert.ok(lazyDisk.insights.some((i) => i.title === '队友按 id 写'), '锚点里的 insights 也真的落盘（不只是记录 id）')
  const bindingFile = path.join(lazy.dir, 'binding.json')
  const bindingDoc = existsSync(bindingFile) ? JSON.parse(readFileSync(bindingFile, 'utf8')) : {}
  assert.equal(bindingDoc['s_mate'], undefined, '磁盘上没有绑定记录（按 id 写入不建绑定）')

  const ghost = await lessonTool(lazyCfg).execute({ title: 'x', task_id: 'task-99' }, mate.exec)
  assert.match(ghost, /Task not found: task-99/)
  assert.match(ghost, /不存在或不属于本团队/, '团队服务在、任务不存在：按找不到处理，不建锚点')
  assert.equal(loadStore(lazy.dir).getTask('team:team-root:task-99'), undefined, '未知团队 id 不建锚点')

  // 显式 project/global 不解析 task_id（它不是任务级写入），更不能顺手建任务锚点。
  const beforeTasks = loadStore(lazy.dir).getTasks().length
  const projectSaved = await lessonTool(lazyCfg).execute(
    { title: '项目级写入不碰任务树', fix: '以显式 scope 为准', scope: 'project', task_id: 'task-99' }, mate.exec)
  assert.match(projectSaved, /\[scope=project\]/, '显式 scope 优先于 task_id 推导的默认值')
  assert.equal(loadStore(lazy.dir).getTasks().length, beforeTasks, '显式 project 不解析/创建任务锚点')

  // 写入被拒（密钥 / 内容校验）时不能说"已新建锚点"，更不能真的建：预检在懒建之前。
  lazyViews['task-8'] = teamView('task-8', '密钥拒绝')
  const invalid = await lessonTool(lazyCfg).execute({ task_id: 'task-8' }, mate.exec)
  assert.match(invalid, /需要 title \/ pattern \/ choice/)
  assert.equal(loadStore(lazy.dir).getTask('team:team-root:task-8'), undefined, '内容校验失败不建锚点')
  const secret = await lessonTool(lazyCfg).execute(
    { title: '带密钥', fix: 'api_key: sk-1234567890abcdef1234567890abcdef', task_id: 'task-8' }, mate.exec)
  assert.match(secret, /^Failed:/)
  assert.doesNotMatch(secret, /已新建团队任务记忆锚点/)
  assert.equal(loadStore(lazy.dir).getTask('team:team-root:task-8'), undefined, '被拒的写入不建锚点（预检在懒建之前）')
  assert.equal(readTasks(lazy.tasksFile).some((t) => t.id === 'team:team-root:task-8'), false, '被拒的写入不落盘锚点')

  // 空白 task_id 等同没给：不会走到"任务不存在"，按未给处理。
  const blankSaved = await lessonTool(lazyCfg).execute({ title: '空白 id 当没给', fix: 'x', task_id: '   ' }, mate.exec)
  assert.match(blankSaved, /^Saved insight/)

  const bare = newProject()
  const bareCfg = { memoryDir: '.dsh-project-memory', insight: { globalFile: path.join(bare.root, 'global.json') } }
  const missing = await lessonTool(bareCfg).execute({ title: 'x', task_id: 'task-9' }, makeExec(bare.root, 's_bare').exec)
  assert.match(missing, /Task not found: task-9/)
  assert.match(missing, /团队服务/, '无团队服务与"任务不存在"要能区分')
  ok('未绑定也能按宿主 id 写（懒建锚点）；未知 id / 无团队服务仍报可判定的错')
}

// ---- 16. query_memory 的 task_id：不绑定会话也能按 id 读任务级记忆（团队 + 本地） ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const team = teamService(views)
  const cfg = {
    memoryDir: '.dsh-project-memory',
    llmQueryExpansion: false,
    insight: { globalFile: path.join(root, 'global.json') },
  }
  const writer = makeExec(root, 's_writer', team)
  // 写：直接按宿主 id 写，不绑定（懒建锚点）。
  const saved = await lessonTool(cfg).execute({ title: '任务级：先双写再切读', fix: '回滚只切 flag', task_id: 'task-2' }, writer.exec)
  assert.match(saved, /^Saved insight/)

  // 本地任务同样按 id 直读（不经过团队路径）。
  const store = loadStore(dir)
  const now = new Date().toISOString()
  store.addTask({ id: 'tsk_local', title: '本地任务', projectRoot: root, steps: null, files: [], archived: false, createdAt: now, updatedAt: now, lastActiveAt: now })
  saveInsight({ store, raw: { kind: 'lesson', title: '本地任务经验', fix: '按 id 读' }, scope: 'task', taskId: 'tsk_local' })
  store.save()

  const reader = makeExec(root, 's_reader', team) // 另一个未绑定会话
  const query = queryMemoryTool({}, cfg)
  const hit = await query.execute({ query: '双写 回滚', type: 'insight', task_id: 'task-2' }, reader.exec)
  assert.match(hit, /任务级：先双写再切读/, '未绑定的会话按 task-<n> 能读任务级经验')

  const local = await query.execute({ query: '本地任务经验', type: 'insight', task_id: 'tsk_local' }, reader.exec)
  assert.match(local, /本地任务经验/, '本地任务同样按 id 直读')

  // 对照组：不给 task_id 且未绑定 → 任务级条目不出现（任务私有性不变）。
  const control = await query.execute({ query: '双写 回滚', type: 'insight' }, reader.exec)
  assert.doesNotMatch(control, /任务级：先双写再切读/, '没有 task_id 时任务级不泄露给未绑定会话')

  // 团队任务存在但还没有锚点 → 一行提示，不崩、不阻断其他层。
  views['task-7'] = teamView('task-7', '还没有记忆')
  const noMem = await query.execute({ query: '双写', type: 'insight', task_id: 'task-7' }, reader.exec)
  assert.match(noMem, /还没有任务级记忆/)
  assert.equal(loadStore(dir).getTask('team:team-root:task-7'), undefined, '只读路径不建锚点')

  // doc/symbol 层不查 task insight：作用域提示不该占它们的首行。
  const docNoise = await query.execute({ query: '迁移', type: 'doc', task_id: 'task-7' }, reader.exec)
  assert.doesNotMatch(docNoise, /还没有任务级记忆/)

  // type:'task' 列任务记录，与 task_id（任务级记忆）不是一回事：同时给要明确拒绝而不是静默忽略。
  const both = await query.execute({ query: '任意', type: 'task', task_id: 'task-2' }, reader.exec)
  assert.match(both, /lists task records/)

  // 未知 / 别的团队的 id → 可判定的错误，而不是静默空作用域。
  const ghost = await query.execute({ query: 'x', type: 'insight', task_id: 'task-99' }, reader.exec)
  assert.match(ghost, /Task not found: task-99/)
  const badLocal = await query.execute({ query: 'x', type: 'insight', task_id: 'tsk_nope' }, reader.exec)
  assert.match(badLocal, /任务不存在: tsk_nope/)

  // 原始锚点 id 也不能跨团队读（显式传 team:<other>:task-2）。
  const nowIso = new Date().toISOString()
  const otherStore = loadStore(dir)
  otherStore.addTask({
    id: 'team:other-team:task-2', teamId: 'other-team', teamTaskId: 'task-2', title: '别队任务',
    steps: null, files: [], fileMeta: {}, archived: false,
    insights: [{ id: 'ins_secret_other', kind: 'lesson', scope: 'task', title: '别队的秘密', fix: 'x', createdAt: nowIso, updatedAt: nowIso }],
    createdAt: nowIso, updatedAt: nowIso, lastActiveAt: nowIso,
  })
  otherStore.save()
  const cross = await query.execute({ query: '别队的秘密', type: 'insight', task_id: 'team:other-team:task-2' }, reader.exec)
  assert.match(cross, /不属于本团队/, 'raw 锚点 id 也要过团队归属')

  // 空白 task_id 等同没给：不能把已绑定会话的任务级可见性静默清空。
  const bound = makeExec(root, 's_bound', team)
  await selectTaskTool(config, {}).execute({ taskId: 'task-2' }, bound.exec)
  const blankBound = await query.execute({ query: '双写 回滚', type: 'insight', task_id: '   ' }, bound.exec)
  assert.match(blankBound, /任务级：先双写再切读/, '空白 task_id 回退到会话绑定')

  // 归档任务：任务级记忆不再参与召回（与注入/绑定同一判据），并明确说明原因。
  const archived = loadStore(dir)
  archived.updateTask('team:team-root:task-2', { archived: true })
  archived.save()
  const afterArchive = await query.execute({ query: '双写 回滚', type: 'insight', task_id: 'task-2' }, reader.exec)
  assert.doesNotMatch(afterArchive, /任务级：先双写再切读/)
  assert.match(afterArchive, /已归档/)

  // 宿主软删（锚点还在、事件可能没到）：有团队服务时回查宿主，不能继续读旧记忆。
  delete views['task-2']
  const softDeleted = await query.execute({ query: '双写 回滚', type: 'insight', task_id: 'task-2' }, reader.exec)
  assert.match(softDeleted, /Task not found: task-2/)
  ok('query_memory task_id：团队/本地按 id 直读；未绑定对照不泄露；未建锚点/未知/归档/软删可判定')
}

// ---- 17. 同一项目的两个团队：task-<n> 编号会重复，记忆与状态必须按团队树隔离 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '同名任务') }
  const service = teamService(views)
  const teamA = makeExec(root, 's_a', service, 'team-a')
  const teamB = makeExec(root, 's_b', service, 'team-b')
  const tool = selectTaskTool(config, {})
  await tool.execute({ taskId: 'task-2' }, teamA.exec)
  await tool.execute({ taskId: 'task-2' }, teamB.exec)

  const store = loadStore(dir)
  assert.deepEqual(store.getTasks().map((t) => t.id).sort(),
    ['team:team-a:task-2', 'team:team-b:task-2'], '同一任务编号在两个团队里是两条锚点')

  saveInsight({ store, raw: { kind: 'lesson', title: 'A 队的任务经验' }, scope: 'task', taskId: 'team:team-a:task-2' })
  store.save()
  const bCard = JSON.parse(await tool.execute({ taskId: 'task-2' }, teamB.exec))
  assert.equal(bCard.insights.length, 0, '两个团队的 task-2 不共享任务级记忆')

  onSessionEvent(config, { id: 's_a', header: { cwd: root } }, {
    type: 'team/task',
    data: { version: 2, teamId: 'team-a', task: { ...views['task-2'], status: 'completed' } },
  }, new Map())
  const after = loadStore(dir)
  assert.equal(after.getTask('team:team-a:task-2').teamTaskStatus, 'completed', 'A 的状态事件只同步 A')
  assert.notEqual(after.getTask('team:team-b:task-2').teamTaskStatus, 'completed', 'B 的同名任务不受影响')
  ok('同一项目的两个团队：同名 task-<n> 的记忆与状态互不串台')
}

// ---- 18. 缺少 subagents（推导不出团队树）：拒绝绑定，不建可能跨团队歧义的锚点 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const agent = {
    id: 's_nosub',
    session: { id: 's_nosub', header: { cwd: root }, append() {} },
    ctx: { get: (name) => (name === 'agentTeams' ? teamService(views) : undefined) },
  }
  const res = JSON.parse(await selectTaskTool(config, {}).execute({ taskId: 'task-2', root }, { agent }))
  assert.equal(res.success, false)
  assert.match(res.error, /无法确定所属团队树/)
  assert.equal(loadStore(dir).getTasks().length, 0, '不建跨团队歧义的锚点')
  ok('缺少 subagents：拒绝绑定而不是猜团队')
}

// ---- 19. 面板动作（/tasks switch|todos|step|rename|archive）与注入卡：团队锚点不接受步骤 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const lead = makeExec(root, 's_lead', teamService(views))
  await selectTaskTool(config, {}).execute({ taskId: 'task-2' }, lead.exec)
  const anchorId = 'team:team-root:task-2'

  const appended = []
  const invocation = (rawInput) => ({
    // 复用真实 agent 的 ctx（团队树映射要用），只替换 session 以便收集 append。
    agent: { ...lead.exec.agent, session: { id: 's_lead', header: { cwd: root }, append: (...args) => appended.push(args) } },
    rawInput,
  })
  const handler = taskCommandDefinition(config, {}).handler

  const switched = await handler(invocation(`switch ${anchorId}`))
  assert.equal(switched.kind, 'success')
  assert.equal(appended.filter((a) => a[0] === 'todo/write').length, 0,
    '面板 switch 团队锚点也不能推空清单（否则清掉成员自己的 todo）')
  assert.equal(lead.followed.length, 1, '切换团队任务给模型发一条任务信息')
  const switchMessage = lead.followed[0]
  assert.equal(switchMessage.role, 'user')
  assert.equal(switchMessage.source.kind, 'user')
  assert.match(switchMessage.content[0].text, /请切换到团队任务 task-2「迁移鉴权」/)
  assert.match(switchMessage.content[0].text, /todo_write 重建 todo 清单/)
  assert.match(switched.text, /已切换到团队任务 task-2「迁移鉴权」/)
  assert.match(switched.text, /任务信息已交给模型/)

  const todos = handler(invocation('todos [{"content":"成员清单","status":"pending"}]'))
  assert.equal(todos.kind, 'error')
  assert.match(todos.text, /团队任务/)
  assert.deepEqual(loadStore(dir).getTask(anchorId).steps || [], [], '整份回写被拒绝，锚点不存步骤')

  assert.equal(handler(invocation(`step ${anchorId} 0 completed`)).kind, 'error')
  assert.equal(handler(invocation(`step-text ${anchorId} 0 "x"`)).kind, 'error')

  const renamed = handler(invocation(`rename ${anchorId} "新名"`))
  assert.match(renamed.text, /宿主团队任务未变/)
  const listed = await listTasksTool(config).execute({}, lead.exec)
  assert.match(listed, /进度: 见宿主团队任务板/, 'list_tasks 不显示 0/0 的空进度')
  const snapshot = tasksCommandDefinition(config, {}).handler(invocation('/tasks'))
  assert.doesNotMatch(snapshot.text, /● .*新名/, '/tasks 工作流清单不渲染团队锚点')
  assert.match(snapshot.text, /当前绑定团队任务 task-2/, '/tasks 仍标出当前绑定的团队任务')
  const card = buildEntryContent(loadStore(dir).getTask(anchorId), {})
  assert.match(card, /进度: 见宿主团队任务板/, '注入卡也不留空的“进度:”')

  const archived = await handler(invocation(`archive ${anchorId}`))
  assert.equal(archived.kind, 'success')
  assert.match(archived.text, /已归档团队任务 task-2「新名」/)
  assert.match(archived.text, /宿主共享任务板已移除/)
  assert.equal(views['task-2'].status, 'deleted', '归档走宿主共享任务板的 delete（tombstone）')
  assert.equal(loadStore(dir).getTask(anchorId).archived, true, '本地记忆锚点同步归档')
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), undefined, '归档同时解绑当前会话')
  ok('面板动作与注入卡：团队锚点不接受步骤编辑，切换通知模型、归档同步宿主')
}

// ---- 19b. 团队页动作：raw task-<n> 切换（无锚点懒建）与归档（含无锚点任务/依赖错误） ----
{
  const { root, dir } = newProject()
  const views = {
    'task-3': teamView('task-3', '接入团队任务', {
      status: 'pending',
      ownerId: undefined,
      ownerName: undefined,
      description: '先在面板里切换，再由模型重建 todo。',
      blockedBy: ['task-2'],
      writeScopes: ['src/team-view.js'],
      writeScopeWarnings: ['写域与 task-2 重叠'],
    }),
    'task-4': teamView('task-4', '没有本地锚点的任务'),
  }
  const service = teamService(views)
  const lead = makeExec(root, 's_lead', service)
  const handler = taskCommandDefinition(config, {}).handler
  const inv = (rawInput) => ({ agent: lead.exec.agent, rawInput })

  const switched = await handler(inv('switch task-3'))
  assert.equal(switched.kind, 'success')
  assert.equal(lead.followed.length, 1, '切换给模型发一条消息')
  const msg = lead.followed[0].content[0].text
  assert.match(msg, /请切换到团队任务 task-3「接入团队任务」/)
  assert.match(msg, /状态：待处理（pending）/)
  assert.match(msg, /负责人：未分配/)
  assert.match(msg, /阻塞于：task-2/)
  assert.match(msg, /写域：src\/team-view\.js/)
  assert.match(msg, /写域提示：写域与 task-2 重叠/)
  assert.match(msg, /先在面板里切换，再由模型重建 todo/)
  assert.match(msg, /team_task_get/)
  const anchorId = 'team:team-root:task-3'
  const store = loadStore(dir)
  assert.equal(store.getBoundTaskId('s_lead'), anchorId, 'raw 团队 id 会懒建记忆锚点并绑定本会话')
  assert.equal(store.getTask(anchorId).teamTaskId, 'task-3')
  assert.equal(lead.appended.filter((a) => a[0] === 'todo/write').length, 0, '团队任务不推空 todo')
  const snapshot = tasksCommandDefinition(config, {}).handler(inv('/tasks'))
  assert.match(snapshot.text, /当前绑定团队任务 task-3/, '快照标出已切换的团队任务')
  const payload = JSON.parse(snapshot.text.match(/```json\n([\s\S]*?)\n```/)[1])
  assert.equal(payload.team.tasks.find((task) => task.id === 'task-3')?.current, true)

  const archived = await handler(inv('archive task-3'))
  assert.equal(archived.kind, 'success')
  assert.match(archived.text, /已归档团队任务 task-3「接入团队任务」/)
  assert.match(archived.text, /宿主共享任务板已移除/)
  assert.deepEqual(service.calls[0], { taskId: 'task-3', expectedRevision: 1, action: 'delete' })
  assert.equal(views['task-3'].status, 'deleted')
  assert.equal(loadStore(dir).getTask(anchorId).archived, true, '归档同步本地锚点')
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), undefined, '归档解绑当前会话')

  // 没有本地锚点的宿主任务也可以直接归档：只删宿主任务，不为它凭空建锚点。
  const archived4 = await handler(inv('archive task-4'))
  assert.equal(archived4.kind, 'success')
  assert.equal(service.calls[1].taskId, 'task-4')
  assert.equal(views['task-4'].status, 'deleted')
  assert.equal(loadStore(dir).getTask('team:team-root:task-4'), undefined, '归档不凭空建锚点')
  ok('团队页 raw 任务：切换懒建锚点并通知模型；归档删宿主任务并清理锚点')
}

// ---- 19c. 团队归档失败要原样挡回，不能把本地锚点偷偷归档成“看起来成功” ----
{
  const { root, dir } = newProject()
  const views = {
    'task-6': teamView('task-6', '仍被后续任务依赖', { revision: 2 }),
  }
  const service = teamService(views, {
    failUpdate: Object.assign(new Error('still blocks task-7'), { code: 'TEAM_TASK_HAS_DEPENDENTS' }),
  })
  const lead = makeExec(root, 's_lead', service)
  const anchorId = 'team:team-root:task-6'
  const store = loadStore(dir)
  store.addTask({
    id: anchorId, teamId: 'team-root', teamTaskId: 'task-6', title: '仍被后续任务依赖',
    steps: null, files: [], fileMeta: {}, archived: false, insights: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), lastActiveAt: new Date().toISOString(),
  })
  store.setBinding('s_lead', anchorId)
  store.save()

  const res = await taskCommandDefinition(config, {}).handler({ agent: lead.exec.agent, rawInput: 'archive task-6' })
  assert.equal(res.kind, 'error')
  assert.match(res.text, /仍有其他任务依赖它/)
  assert.equal(loadStore(dir).getTask(anchorId).archived, false, '宿主拒绝时本地锚点保持未归档')
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), anchorId, '宿主拒绝时绑定保持不变')
  ok('团队归档失败：依赖错误直接回报，本地锚点不误归档')
}

// ---- 19d. 宿主团队服务不可用：切换与归档退回本地记忆锚点，不假装完成宿主操作 ----
{
  const { root, dir } = newProject()
  const now = new Date().toISOString()
  const anchorId = 'team:team-root:task-8'
  const store = loadStore(dir)
  store.addTask({
    id: anchorId, teamId: 'team-root', teamTaskId: 'task-8', title: '离线任务',
    teamTaskStatus: 'in_progress', teamOwnerName: 'mate', teamWriteScopes: ['docs'],
    steps: null, files: [], fileMeta: {}, archived: false, insights: [],
    createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  store.save()
  const followed = []
  const agent = {
    id: 's_off',
    session: { id: 's_off', header: { cwd: root }, append() {} },
    followup: (message) => followed.push(message),
    ctx: {
      get(name) {
        if (name === 'agentTeams') return { getTask() { throw new Error('journal unavailable') } }
        if (name === 'subagents') return { rootOf: () => ({ session: { id: 'team-root' } }) }
        return undefined
      },
    },
  }
  const handler = taskCommandDefinition(config, {}).handler

  const switched = await handler({ agent, rawInput: 'switch task-8' })
  assert.equal(switched.kind, 'success')
  assert.match(switched.text, /宿主团队服务不可用，使用本地记忆锚点/)
  assert.equal(followed.length, 1)
  assert.match(followed[0].content[0].text, /团队任务服务暂时不可用/)
  assert.match(followed[0].content[0].text, /写域：docs/)

  const archived = await handler({ agent, rawInput: 'archive task-8' })
  assert.equal(archived.kind, 'success')
  assert.match(archived.text, /仅归档本地记忆锚点/)
  assert.equal(loadStore(dir).getTask(anchorId).archived, true)
  assert.equal(loadStore(dir).getBoundTaskId('s_off'), undefined)
  ok('宿主团队服务不可用：切换/归档退回本地记忆锚点，消息说明降级')
}

// ---- 19e. 团队模式关闭：归档/切换必须报错，不能当离线降级误归档或给模型发错提示 ----
{
  const { root, dir } = newProject()
  const anchorId = 'team:team-root:task-5'
  const now = new Date().toISOString()
  const store = loadStore(dir)
  store.addTask({
    id: anchorId, teamId: 'team-root', teamTaskId: 'task-5', title: '关闭模式下的任务',
    steps: null, files: [], fileMeta: {}, archived: false, insights: [],
    createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  store.setBinding('s_lead', anchorId)
  store.save()

  const disabled = Object.assign(new Error('enable Agent Teams for this Session before using the task board'), { code: 'TEAM_DISABLED' })
  const service = teamService({ 'task-5': teamView('task-5', '关闭模式下的任务') }, { fail: disabled })
  const lead = makeExec(root, 's_lead', service)
  const handler = taskCommandDefinition(config, {}).handler

  const resolved = resolveTeamTask({ agent: lead.exec.agent }, 'task-5')
  assert.equal(resolved.ok, false)
  assert.equal(resolved.reason, 'disabled', 'TEAM_DISABLED 不能被折叠成通用 error')

  const archived = await handler({ agent: lead.exec.agent, rawInput: 'archive task-5' })
  assert.equal(archived.kind, 'error')
  assert.match(archived.text, /团队模式已关闭/)
  assert.match(archived.text, /无法归档团队任务「关闭模式下的任务」/)
  assert.equal(service.calls.length, 0, '模式关闭时不调宿主 updateTask')
  assert.equal(loadStore(dir).getTask(anchorId).archived, false, '本地锚点不归档')
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), anchorId, '绑定保持不变')

  const switched = await handler({ agent: lead.exec.agent, rawInput: 'switch task-5' })
  assert.equal(switched.kind, 'error')
  assert.match(switched.text, /团队模式已关闭/)
  assert.match(switched.text, /无法切换团队任务「关闭模式下的任务」/)
  assert.equal(lead.followed.length, 0, '模式关闭时不向模型发团队任务提示')
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), anchorId, '切换失败不改绑定')
  ok('团队模式关闭：归档/切换报错，不误归档、不改绑定、不发错提示')
}

// ---- 19f. TEAM_TASK_PERSISTENCE_UNCONFIRMED：重读已是 deleted 时仍归档本地锚点并提示 ----
{
  const { root, dir } = newProject()
  const anchorId = 'team:team-root:task-6'
  const views = { 'task-6': teamView('task-6', '删除已可见但刷盘失败', { revision: 4 }) }
  const unconfirmed = Object.assign(
    new Error('task "task-6" revision 5 is visible, but persistence was not confirmed; read the task before retrying'),
    { code: 'TEAM_TASK_PERSISTENCE_UNCONFIRMED' },
  )
  const service = teamService(views, { failUpdate: unconfirmed, applyDeleteOnFail: true })
  const lead = makeExec(root, 's_lead', service)
  const now = new Date().toISOString()
  const store = loadStore(dir)
  store.addTask({
    id: anchorId, teamId: 'team-root', teamTaskId: 'task-6', title: '删除已可见但刷盘失败',
    steps: null, files: [], fileMeta: {}, archived: false, insights: [],
    createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  store.setBinding('s_lead', anchorId)
  store.save()

  const res = await taskCommandDefinition(config, {}).handler({ agent: lead.exec.agent, rawInput: 'archive task-6' })
  assert.equal(res.kind, 'success')
  assert.match(res.text, /已归档团队任务 task-6「删除已可见但刷盘失败」/)
  assert.match(res.text, /持久化未确认/)
  assert.equal(service.calls.length, 1, '不重复 updateTask')
  assert.equal(views['task-6'].status, 'deleted')
  const after = loadStore(dir)
  assert.equal(after.getTask(anchorId).archived, true, '重读已删除后照常归档本地锚点')
  assert.equal(after.getBoundTaskId('s_lead'), undefined, '归档同时解绑')
  ok('持久化未确认但删除已可见：归档本地锚点并明确提示')
}

// ---- 19g. 本地任务切团队任务：旧任务的 switch-away 反思钩子照常触发 ----
{
  const { root, dir } = newProject()
  const views = { 'task-9': teamView('task-9', '团队目标') }
  const lead = makeExec(root, 's_lead', teamService(views))
  const now = new Date().toISOString()
  const store = loadStore(dir)
  store.addTask({
    id: 'tsk_old', title: '旧本地任务', projectRoot: root,
    steps: [{ content: '旧步骤', status: 'in_progress' }], files: ['src/old.js'], archived: false,
    createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  store.setBinding('s_lead', 'tsk_old')
  store.save()

  const refl = reflector()
  const reflectConfig = {
    ...config,
    reflection: { enabled: true, cooldownMs: 0 },
    llm: { provider: 'test', model: 'test-model' },
  }
  const res = await taskCommandDefinition(reflectConfig, { llm: refl.llm }).handler({
    agent: lead.exec.agent, rawInput: 'switch task-9',
  })
  assert.equal(res.kind, 'success')
  assert.equal(loadStore(dir).getBoundTaskId('s_lead'), 'team:team-root:task-9')
  await waitFor(() => refl.calls.length > 0, 'switch-away reflection call')
  assert.equal(refl.calls.length, 1, '只反思切走的旧任务一次')
  const prompt = JSON.stringify(refl.calls[0].messages)
  assert.match(prompt, /旧本地任务/, '反思对象是被切走的旧任务')
  assert.match(prompt, /switch-away/, '触发原因是 switch-away')
  await waitFor(() => Boolean(loadStore(dir).getTask('tsk_old').reflection?.lastAt), 'switch-away reflection write')
  assert.ok((loadStore(dir).getTask('tsk_old').insights || []).some((i) => i.source === 'reflect' && i.draft === true),
    '旧任务的反思草稿落盘')
  ok('本地任务切团队任务：旧任务 switch-away 反思照常触发')
}

// ---- 19h. 归档团队任务：archive 反思钩子照常触发，草稿确实写到归档锚点上 ----
{
  const { root, dir } = newProject()
  const anchorId = 'team:team-root:task-10'
  const views = { 'task-10': teamView('task-10', '待归档团队任务') }
  const lead = makeExec(root, 's_lead', teamService(views))
  const now = new Date().toISOString()
  const store = loadStore(dir)
  store.addTask({
    id: anchorId, teamId: 'team-root', teamTaskId: 'task-10', title: '待归档团队任务',
    steps: null, files: [], fileMeta: {}, archived: false, insights: [],
    createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  store.setBinding('s_lead', anchorId)
  store.save()

  const refl = reflector()
  const reflectConfig = {
    ...config,
    reflection: { enabled: true, cooldownMs: 0 },
    llm: { provider: 'test', model: 'test-model' },
  }
  const res = await taskCommandDefinition(reflectConfig, { llm: refl.llm }).handler({
    agent: lead.exec.agent, rawInput: 'archive task-10',
  })
  assert.equal(res.kind, 'success')
  assert.equal(views['task-10'].status, 'deleted')
  await waitFor(() => refl.calls.length > 0, 'archive reflection call')
  assert.equal(refl.calls.length, 1)
  const prompt = JSON.stringify(refl.calls[0].messages)
  assert.match(prompt, /待归档团队任务/)
  assert.match(prompt, /archive/)
  await waitFor(() => Boolean(loadStore(dir).getTask(anchorId).reflection?.lastAt), 'archive reflection write')
  const stored = loadStore(dir).getTask(anchorId)
  assert.equal(stored.archived, true, '归档后锚点归档')
  assert.ok(stored.reflection?.lastAt, '反思进度已记录')
  assert.ok((stored.insights || []).some((i) => i.source === 'reflect' && i.draft === true && i.pattern === '切走前的教训'),
    '归档锚点收到反思草稿（不再空转后只记已反思）')
  ok('团队任务归档：archive 反思钩子触发且草稿落盘')
}

// ---- 19i. 本地任务归档：反思草稿同样写到归档任务上 ----
{
  const { root, dir } = newProject()
  const lead = makeExec(root, 's_lead')
  const now = new Date().toISOString()
  const store = loadStore(dir)
  store.addTask({
    id: 'tsk_arc', title: '待归档本地任务', projectRoot: root,
    steps: [{ content: '做完了', status: 'completed' }], files: ['src/a.js'], archived: false,
    createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  store.setBinding('s_lead', 'tsk_arc')
  store.save()

  const refl = reflector()
  const reflectConfig = {
    ...config,
    reflection: { enabled: true, cooldownMs: 0 },
    llm: { provider: 'test', model: 'test-model' },
  }
  const res = await taskCommandDefinition(reflectConfig, { llm: refl.llm }).handler({
    agent: lead.exec.agent, rawInput: 'archive tsk_arc',
  })
  assert.equal(res.kind, 'success')
  await waitFor(() => refl.calls.length > 0, 'local archive reflection call')
  assert.equal(refl.calls.length, 1)
  assert.match(JSON.stringify(refl.calls[0].messages), /archive/)
  await waitFor(() => Boolean(loadStore(dir).getTask('tsk_arc').reflection?.lastAt), 'local archive reflection write')
  const stored = loadStore(dir).getTask('tsk_arc')
  assert.equal(stored.archived, true)
  assert.ok((stored.insights || []).some((i) => i.source === 'reflect' && i.draft === true),
    '归档本地任务也收到反思草稿')
  ok('本地任务归档：反思草稿写入归档任务')
}

// ---- 19j. 归档并发删除：DELETED / NOT_FOUND / 修订过期但已删，都要收尾本地锚点 ----
{
  const cases = [
    { code: 'TEAM_TASK_DELETED', apply: true, message: 'team task "task-11" is deleted' },
    { code: 'TEAM_TASK_NOT_FOUND', apply: 'remove', message: 'team task "task-11" not found' },
    { code: 'TEAM_TASK_STALE_REVISION', apply: true, message: 'stale team task "task-11" revision 2; current revision is 3' },
  ]
  for (const c of cases) {
    const { root, dir } = newProject()
    const anchorId = 'team:team-root:task-11'
    const views = { 'task-11': teamView('task-11', '并发已删任务') }
    const err = Object.assign(new Error(c.message), { code: c.code })
    const service = teamService(views, { failUpdate: err, applyDeleteOnFail: c.apply })
    const lead = makeExec(root, 's_lead', service)
    const now = new Date().toISOString()
    const store = loadStore(dir)
    store.addTask({
      id: anchorId, teamId: 'team-root', teamTaskId: 'task-11', title: '并发已删任务',
      steps: null, files: [], fileMeta: {}, archived: false, insights: [],
      createdAt: now, updatedAt: now, lastActiveAt: now,
    })
    store.setBinding('s_lead', anchorId)
    store.save()

    const res = await taskCommandDefinition(config, {}).handler({ agent: lead.exec.agent, rawInput: 'archive task-11' })
    assert.equal(res.kind, 'success', `${c.code} 应确认宿主任务已不存在并成功收尾`)
    assert.match(res.text, /已归档团队任务 task-11「并发已删任务」/)
    assert.match(res.text, /宿主团队任务已不存在/)
    assert.equal(service.calls.length, 1)
    const after = loadStore(dir)
    assert.equal(after.getTask(anchorId).archived, true, `${c.code} 后归档本地锚点`)
    assert.equal(after.getBoundTaskId('s_lead'), undefined, `${c.code} 后解绑`)
  }

  // 对照：修订过期但任务仍存活（被并发编辑）→ 仍是可重试错误，不能误当删除归档。
  {
    const { root, dir } = newProject()
    const anchorId = 'team:team-root:task-11'
    const views = { 'task-11': teamView('task-11', '并发已编辑任务', { revision: 2 }) }
    const stale = Object.assign(new Error('stale team task "task-11" revision 1; current revision is 2'), { code: 'TEAM_TASK_STALE_REVISION' })
    const service = teamService(views, { failUpdate: stale })
    const lead = makeExec(root, 's_lead', service)
    const now = new Date().toISOString()
    const store = loadStore(dir)
    store.addTask({
      id: anchorId, teamId: 'team-root', teamTaskId: 'task-11', title: '并发已编辑任务',
      steps: null, files: [], fileMeta: {}, archived: false, insights: [],
      createdAt: now, updatedAt: now, lastActiveAt: now,
    })
    store.setBinding('s_lead', anchorId)
    store.save()

    const res = await taskCommandDefinition(config, {}).handler({ agent: lead.exec.agent, rawInput: 'archive task-11' })
    assert.equal(res.kind, 'error')
    assert.match(res.text, /归档失败.*刚刚被更新/)
    assert.equal(loadStore(dir).getTask(anchorId).archived, false, '任务仍存活时不归档')
    assert.equal(loadStore(dir).getBoundTaskId('s_lead'), anchorId, '任务仍存活时保留绑定')
  }
  ok('团队归档并发删除：重读确认后收尾本地锚点；任务仍存活时仍报重试')
}

// ---- 20. 容量 GC 不归档团队锚点：宿主生命周期管，不是本地容量 ----
{
  const { root, dir } = newProject()
  const store = loadStore(dir)
  const now = new Date().toISOString()
  store.addTask({
    id: 'team:team-root:task-2', teamId: 'team-root', teamTaskId: 'task-2', title: '团队锚点',
    steps: null, files: [], fileMeta: {}, archived: false,
    insights: [{ id: 'ins_t', kind: 'lesson', scope: 'task', title: '任务经验', fix: 'x', createdAt: now, updatedAt: now }],
    createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  // 容量基数取索引体积：100 个文件 → maxTasks 5；再放 6 条**更新的**本地未绑定任务，逼 pruneTasks 归档。
  // （files=0 时不再按 5 条裁：没有索引基数就没有容量基数，见 task-order 的空库用例。）
  for (let i = 0; i < 100; i++) store.files[`f${i}.js`] = { sha256: 'x', size: 1, type: 'code' }
  for (let i = 0; i < 6; i++) {
    store.addTask({
      id: `tsk_${i}`, title: `本地 ${i}`, projectRoot: root, steps: null, files: [], fileMeta: {}, archived: false,
      createdAt: now, updatedAt: now, lastActiveAt: new Date(Date.now() + 1000 * (i + 1)).toISOString(),
    })
  }
  store.commit(() => {})
  const after = loadStore(dir)
  assert.equal(after.getTask('team:team-root:task-2').archived, false, '团队锚点不被本地容量 GC 归档')
  assert.ok(after.getTasks().some((t) => t.id.startsWith('tsk_') && t.archived), '本地未绑定任务仍按容量归档')
  ok('容量 GC 不归档团队锚点')
}

// ---- 21. 团队锚点按会话隔离：所有按 id / 标题的入口都不串队 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', 'A 队专属任务') }
  const service = teamService(views)
  const a = makeExec(root, 's_a', service, 'team-a')
  const b = makeExec(root, 's_b', service, 'team-b')
  const cfg = { memoryDir: '.dsh-project-memory', llmQueryExpansion: false, insight: { globalFile: path.join(root, 'global.json') } }
  const anchor = 'team:team-a:task-2'
  await selectTaskTool(config, {}).execute({ taskId: 'task-2' }, a.exec)
  const store = loadStore(dir)
  saveInsight({ store, raw: { kind: 'lesson', title: 'A 队私有经验', fix: '只给 A 看' }, scope: 'task', taskId: anchor })
  store.save()
  const insId = loadStore(dir).getTask(anchor).insights[0].id

  // 列表与面板：B 看不到 A 的团队任务，A 自己能看到（面板载荷会写进会话历史）
  assert.doesNotMatch(await listTasksTool(config).execute({}, b.exec), /A 队专属任务/)
  assert.match(await listTasksTool(config).execute({}, a.exec), /A 队专属任务/)
  assert.doesNotMatch(renderTaskSnapshot(cfg, root, 's_b', b.exec).text, /A 队专属任务/)
  assert.match(renderTaskSnapshot(cfg, root, 's_a', a.exec).text, /A 队专属任务/)

  // 原始锚点 id：别队拒绝，本队仍可绑定
  const bSel = JSON.parse(await selectTaskTool(config, {}).execute({ taskId: anchor }, b.exec))
  assert.equal(bSel.success, false, '别队的原始锚点 id 不能绑定')
  assert.match(bSel.error, /Task not found/)
  const aSel = JSON.parse(await selectTaskTool(config, {}).execute({ taskId: anchor }, a.exec))
  assert.equal(aSel.taskId, anchor, '本队的原始锚点 id 仍可绑定')

  // 归档：别队不能归档本队锚点
  const bArch = JSON.parse(await archiveTaskTool(config, {}).execute({ taskId: anchor }, b.exec))
  assert.equal(bArch.success, false, '别队不能归档本队锚点')

  // 按 id 更新 / 删除：别队不可见，A 的条目原样
  const bUpd = await lessonTool(cfg).execute({ id: insId, fix: 'B 改写' }, b.exec)
  assert.match(bUpd, /^Failed:/, '按 id 更新不能跨队命中')
  const bDel = await forgetTool(cfg).execute({ id_or_query: insId }, b.exec)
  assert.match(bDel, /No matching memory found/, '按 id 删除不能跨队命中')
  const kept = loadStore(dir).getTask(anchor).insights[0]
  assert.equal(kept.fix, '只给 A 看', 'A 的条目没有被别队改写或删除')

  // 标题匹配：B 不能借同名绑到 A 的锚点（会新建自己的本地任务）
  const bTitle = JSON.parse(await selectTaskTool(config, {}).execute({ title: 'A 队专属任务' }, b.exec))
  assert.notEqual(bTitle.taskId, anchor, '标题匹配不得选中别队团队锚点')
  assert.equal(bTitle.team, undefined, '匹配到的是本地任务，不是别队锚点')

  // 记忆面板（/tasks insight …）：task 列表与按 id 动作同样只认本会话可见的任务
  const insightCmd = insightCommandDefinition(cfg, {}).handler
  const bListPanel = insightCmd({ agent: b.exec.agent, rawInput: 'list task' })
  assert.doesNotMatch(bListPanel.text, /A 队私有经验/, '记忆面板不列别队任务级条目')
  const aListPanel = insightCmd({ agent: a.exec.agent, rawInput: 'list task' })
  assert.match(aListPanel.text, /A 队私有经验/, '本队仍能在记忆面板里看到')
  const bAct = insightCmd({ agent: b.exec.agent, rawInput: `delete task ${insId}` })
  assert.equal(bAct.kind, 'error', '按 id 操作别队条目要报错')
  assert.equal(loadStore(dir).getTask(anchor).insights.length, 1, '面板动作没有删掉别队条目')
  ok('团队锚点按会话隔离：select/archive/更新/删除/列表/面板都不串队')
}

// ---- 22. 宿主说任务已删（删除事件没到本进程）：绑定与原始锚点都不能再读写 ----
{
  const { root, dir } = newProject()
  const views = { 'task-2': teamView('task-2', '迁移鉴权') }
  const service = teamService(views)
  const a = makeExec(root, 's_a', service, 'team-a')
  const cfg = { memoryDir: '.dsh-project-memory', llmQueryExpansion: false, insight: { globalFile: path.join(root, 'global.json') } }
  const anchor = 'team:team-a:task-2'
  await selectTaskTool(config, {}).execute({ taskId: 'task-2' }, a.exec)
  const saved = await lessonTool(cfg).execute({ title: '删除前的经验', fix: 'x', task_id: 'task-2' }, a.exec)
  assert.match(saved, /^Saved insight/)

  delete views['task-2'] // 宿主软删，但 team/task 事件还没到这个进程
  const q = queryMemoryTool({}, cfg)

  // 显式 host id / 原始锚点 / 会话绑定：三条写入路径都要被宿主复核挡住
  const byHost = await lessonTool(cfg).execute({ title: '删后写 host', fix: 'x', task_id: 'task-2' }, a.exec)
  assert.match(byHost, /Task not found/)
  const byAnchor = await lessonTool(cfg).execute({ title: '删后写锚点', fix: 'x', task_id: anchor }, a.exec)
  assert.match(byAnchor, /Task not found/)
  const byBinding = await lessonTool(cfg).execute({ title: '删后写绑定', fix: 'x' }, a.exec)
  assert.match(byBinding, /Task not found/)
  assert.equal(loadStore(dir).getTask(anchor).insights.length, 1, '被拒的写入没有落进已删任务的锚点')

  // 读：任务级记忆不再召回并说明原因；显式 id 仍按找不到报
  const hit = await q.execute({ query: '删除前的经验', type: 'insight' }, a.exec)
  assert.doesNotMatch(hit, /## Insights/, '已删任务的条目不再作为命中返回')
  assert.match(hit, /不参与召回/)
  const explicit = await q.execute({ query: '删除前的经验', type: 'insight', task_id: 'task-2' }, a.exec)
  assert.match(explicit, /Task not found/)
  const rawSel = JSON.parse(await selectTaskTool(config, {}).execute({ taskId: anchor }, a.exec))
  assert.equal(rawSel.success, false, '宿主已删的锚点不能再绑进会话')
  ok('宿主说任务已删：绑定/原始锚点/显式 id 都不再读写')
}

// ---- 23. 过期空团队锚点回收：有记忆 / 新 / 绑定的都保留 ----
{
  const { root, dir } = newProject()
  const store = loadStore(dir)
  const now = new Date()
  const old = new Date(now.getTime() - 31 * 24 * 60 * 60 * 1000).toISOString()
  const fresh = now.toISOString()
  const anchor = (teamTaskId, extra = {}) => ({
    id: `team:t:${teamTaskId}`, teamId: 't', teamTaskId, title: teamTaskId,
    steps: null, files: [], fileMeta: {}, archived: false, insights: [],
    createdAt: old, updatedAt: old, lastActiveAt: old, ...extra,
  })
  store.addTask(anchor('task-1')) // 过期空壳 → 回收
  store.addTask(anchor('task-2', { createdAt: fresh, updatedAt: fresh, lastActiveAt: fresh })) // 新空壳 → 保留
  store.addTask(anchor('task-3', {
    insights: [{ id: 'ins_keep', kind: 'lesson', scope: 'task', title: '旧经验', fix: 'x', createdAt: old, updatedAt: old }],
  })) // 有记忆 → 保留
  const boundEmpty = anchor('task-4')
  store.addTask(boundEmpty)
  store.setBinding('s_bound', boundEmpty.id) // 绑定中 → 保留
  store.commit(() => {})
  const after = loadStore(dir)
  assert.equal(after.getTask('team:t:task-1'), undefined, '过期空锚点被回收')
  assert.ok(after.getTask('team:t:task-2'), '新空锚点保留（刚写入的镜像）')
  assert.ok(after.getTask('team:t:task-3'), '有记忆的锚点保留（知识不是镜像垃圾）')
  assert.ok(after.getTask('team:t:task-4'), '绑定中的锚点保留')
  ok('过期空团队锚点回收：有记忆/新/绑定的都保留')

  // 跨进程保护：本地仍看到空壳时，另一进程已经给这条锚点写了记忆 → 回收必须作废。
  const raceRoot = newProject()
  const race = loadStore(raceRoot.dir)
  const raceFresh = new Date().toISOString()
  race.addTask({
    id: 'team:t:task-9', teamId: 't', teamTaskId: 'task-9', title: '竞态锚点',
    steps: null, files: [], fileMeta: {}, archived: false, insights: [],
    createdAt: raceFresh, updatedAt: raceFresh, lastActiveAt: raceFresh,
  })
  race.commit(() => {}) // 空壳先落盘（此刻未过期，不登记回收）
  const disk = JSON.parse(readFileSync(raceRoot.tasksFile, 'utf8'))
  disk.find((t) => t.id === 'team:t:task-9').insights.push({
    id: 'ins_remote', kind: 'lesson', scope: 'task', title: '另一进程写的', fix: 'x', createdAt: old, updatedAt: old,
  })
  writeFileSync(raceRoot.tasksFile, JSON.stringify(disk)) // 另一进程写进了记忆
  // 本地这份还是旧快照：看不见那条记忆、时间戳也已过期 —— 回收必须按合并结果作废。
  const localAnchor = race.getTask('team:t:task-9')
  localAnchor.updatedAt = old
  localAnchor.lastActiveAt = old
  race.commit(() => {})
  const raced = loadStore(raceRoot.dir).getTask('team:t:task-9')
  assert.ok(raced, '合并后有条目的锚点不能被回收')
  assert.equal(raced.insights.length, 1, '另一进程刚写的记忆没有跟着空壳被删')
  ok('过期空锚点回收有跨进程保护：合并后有条目就不删')
}

// ---- 24. 跨任务去重只扫可见任务：别队私有条目不被合并 ----
{
  const { dir } = newProject()
  const store = loadStore(dir)
  const now = new Date().toISOString()
  const task = (id, teamId) => ({
    id, teamId, teamTaskId: 'task-1', title: teamId, steps: null, files: [], fileMeta: {},
    archived: false, insights: [], createdAt: now, updatedAt: now, lastActiveAt: now,
  })
  store.addTask(task('team:a:task-1', 'a'))
  store.addTask(task('team:b:task-1', 'b'))
  const raw = { kind: 'lesson', title: '同一条跨队经验', fix: '只应落在可见任务' }
  assert.equal(saveInsight({ store, raw, scope: 'task', taskId: 'team:a:task-1' }).ok, true)
  const bVisible = (t) => t.id.startsWith('team:b:')
  assert.equal(saveInsight({ store, raw, scope: 'task', taskId: 'team:b:task-1', taskVisible: bVisible }).ok, true)
  const aIns = store.getTask('team:a:task-1').insights
  const bIns = store.getTask('team:b:task-1').insights
  assert.equal(aIns.length, 1, 'A 的条目没有被 B 的写入合并')
  assert.equal(bIns.length, 1, 'B 自己新建一条（不跨队去重）')
  assert.notEqual(aIns[0].id, bIns[0].id, '两条互不覆盖')
  ok('跨任务去重只扫可见任务：别队私有条目不被合并')
}

console.log(`\nteam-task tests: ${passed} passed`)
