// /task <verb> <taskId> 用户命令：Task Panel 卡片动作（不经模型）。
//   switch  <taskId>  — 绑定当前会话到该任务（自动解归档）；团队任务还会把任务信息交给模型
//   archive <taskId>  — 归档该任务；团队任务走宿主共享任务板的 delete（tombstone）
// 返回值与 /tasks 同一快照文本（含 JSON 载荷），面板解析后即时刷新，无需再跑一次 /tasks。
import { taskStoreFor, projectRootFor, NO_PROJECT_ROOT_NOTE, adoptStepsToSession, shouldAdoptToHost } from '../setup/taskbridge.js'
import { renderTaskSnapshot, buildTaskPayload } from './tasks.js'
import { fireReflect } from '../reflection-pipeline.js'
import { resolveRoute } from '../llm-route.js'
import { fencedJson, invocationContext } from './invocation.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import {
  ensureTeamTaskRecord,
  isTeamTaskId,
  recheckTeamAnchor,
  resolveTeamTask,
  taskVisibility,
  taskVisibleTo,
  teamIdOf,
  teamMemoryTaskId,
  teamServiceOf,
} from '../setup/team-task.js'
import { STEP_STATUSES, sortTasksByRecency, stepContent, stepProgress, stepStatus } from '../util/task-view.js'
import { buildTeamView } from '../team-view.js'

/**
 * 团队任务的步骤不是本地数据：锚点只存任务级记忆，步骤属于宿主团队任务板。
 * 面板的单步编辑/整份回写都走这里拒绝，避免把某个成员的清单写进共享锚点。
 */
function teamStepsError(task) {
  return { kind: 'error', text: `[task] 「${task.title}」是团队任务：步骤由宿主团队任务板维护，记忆锚点只存任务级记忆` }
}

function describeTask(t) {
  const { done, total } = stepProgress(t)
  return `「${t.title}」（步骤 ${done}/${total}）`
}

const TEAM_PROMPT_DESCRIPTION_MAX = 4000
const TEAM_STATUS_LABELS = { pending: '待处理', in_progress: '进行中', completed: '已完成' }

function oneLine(value, max = 500) {
  const text = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  return text.length > max ? `${text.slice(0, max)}…` : text
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item) : []
}

/**
 * 团队任务的“切换到此任务”= 把任务信息交给模型，由模型自己重建待办。
 * 团队任务没有本地步骤，锚点只承载任务级记忆；不要在这里伪造步骤或推空宿主 todo。
 * @param {object} view - 宿主 TeamTaskView，或降级时由本地锚点拼出的同形对象。
 * @param {{hostAvailable?: boolean}} [opts]
 * @returns {string} 作为 user 消息发给模型的任务切换说明。
 */
export function teamSwitchPrompt(view, { hostAvailable = true } = {}) {
  const id = typeof view?.id === 'string' ? view.id : ''
  const subject = oneLine(view?.subject, 500) || id
  const status = typeof view?.status === 'string' ? view.status : 'pending'
  const owner = oneLine(view?.ownerName || view?.ownerId, 200)
  const description = typeof view?.description === 'string' ? view.description.trim() : ''
  const blockedBy = stringList(view?.blockedBy)
  const writeScopes = stringList(view?.writeScopes)
  const warnings = stringList(view?.writeScopeWarnings)
  const lines = [
    `请切换到团队任务 ${id}「${subject}」，并基于以下信息继续推进。`,
    '',
    `任务 id：${id}`,
    `状态：${TEAM_STATUS_LABELS[status] || status}（${status}）`,
    `负责人：${owner || '未分配'}`,
  ]
  if (blockedBy.length) lines.push(`阻塞于：${blockedBy.join(', ')}`)
  if (writeScopes.length) lines.push(`写域：${writeScopes.join(', ')}`)
  if (warnings.length) lines.push(`写域提示：${warnings.join('；')}`)
  if (description) {
    const truncated = description.length > TEAM_PROMPT_DESCRIPTION_MAX
    lines.push('', '任务描述：', truncated ? `${description.slice(0, TEAM_PROMPT_DESCRIPTION_MAX)}…` : description)
    if (truncated) lines.push('（描述已截断，完整内容请用 team_task_get 查看。）')
  }
  lines.push('')
  if (hostAvailable) {
    lines.push(
      '当前会话已绑定该团队任务的记忆作用域。请先用 team_task_get 读取最新状态与修订，'
      + '再用 todo_write 重建 todo 清单并继续执行；任务状态、负责人和步骤以共享任务板为准，不要依赖本地任务步骤。'
      + '任务尚未分配且可开始时可以自行认领；若被依赖阻塞或已有人负责，先等待或协调。',
    )
  } else {
    lines.push('团队任务服务暂时不可用，以上信息来自本地任务记忆锚点。请按现有信息判断能否继续；需要访问共享任务板时向用户说明。')
  }
  return lines.join('\n')
}

/** 宿主更新团队任务失败时的可读错误；归属/依赖/修订错误直接告诉用户怎么办。 */
function teamArchiveError(err, subject) {
  switch (err?.code) {
    case 'TEAM_TASK_NOT_FOUND':
      return `[task] 团队任务已不存在: ${subject}`
    case 'TEAM_TASK_DELETED':
      return `[task] 团队任务已归档: ${subject}`
    case 'TEAM_TASK_HAS_DEPENDENTS':
      return `[task] 无法归档「${subject}」：仍有其他任务依赖它`
    case 'TEAM_TASK_UNAUTHORIZED':
    case 'TEAM_LEAD_REQUIRED':
      return `[task] 无法归档「${subject}」：只有任务负责人或 lead 可以归档`
    case 'TEAM_TASK_STALE_REVISION':
      return `[task] 归档失败：「${subject}」刚刚被更新，请重试`
    case 'TEAM_DISABLED':
      return `[task] 团队模式已关闭，无法归档团队任务「${subject}」`
    case 'TEAM_TASK_PERSISTENCE_UNCONFIRMED':
      return `[task] 归档团队任务「${subject}」后持久化未确认，重试前先读取该任务`
    default:
      return `[task] 归档团队任务失败「${subject}」: ${err?.message || err}`
  }
}

/** 异步团队动作的兜底：把 reject 归一成与同步分支一致的错误结果（外层 try/catch 接不到 Promise）。 */
function asTaskError(promise) {
  return promise.catch((err) => ({ kind: 'error', text: `[task] ${err?.message || err}` }))
}

/** 只归档本地记忆锚点并解绑；用于宿主服务不可用时的兜底与宿主删除后的幂等收尾。 */
function archiveLocalTeamAnchor(store, anchor) {
  if (!anchor) return false
  let changed = false
  if (!anchor.archived) {
    anchor.archived = true
    changed = true
  }
  if (store.removeBindingsForTask(anchor.id)) changed = true
  if (changed) {
    anchor.updatedAt = new Date().toISOString()
    store.markTasksDirty()
    store.save()
  }
  return changed
}

/**
 * 切换团队任务：解析宿主任务 → 建/复用本地记忆锚点 → 绑定本会话 → 给模型发一条
 * 含任务信息的消息（觉醒下一轮），由模型自己重建 todo 并推进。
 */
async function switchTeamTask({ config, cwd, sid, store, agent, taskId, localRecord = null, session = null, llm = null }) {
  const now = new Date().toISOString()
  const root = projectRootFor(cwd, config)
  const prevBound = sid ? store.getBoundTaskId(sid) : null
  let anchor = localRecord
  let hostTaskId = null
  let teamId = null
  if (isTeamTaskId(taskId)) {
    hostTaskId = taskId
    teamId = teamIdOf({ agent })
    if (!teamId) return { kind: 'error', text: `[task] 无法确定所属团队，不能切换团队任务: ${taskId}` }
    anchor = store.getTask(teamMemoryTaskId(teamId, taskId)) || null
  } else {
    teamId = localRecord?.teamId || teamIdOf({ agent })
    hostTaskId = localRecord?.teamTaskId || null
    if (!hostTaskId) return { kind: 'error', text: `[task] 团队任务记录缺少宿主任务 id: ${taskId}` }
  }

  const resolved = resolveTeamTask({ agent }, hostTaskId)
  let view = null
  let degraded = false
  if (resolved.ok) view = resolved.view
  else if (resolved.reason === 'not-found') {
    return { kind: 'error', text: `[task] 团队任务已不存在: ${anchor?.title || hostTaskId}` }
  } else if (resolved.reason === 'disabled') {
    return { kind: 'error', text: `[task] 团队模式已关闭，无法切换团队任务「${anchor?.title || hostTaskId}」` }
  } else {
    degraded = true
  }

  if (view) {
    const ensured = ensureTeamTaskRecord(store, view, { teamId, root, sid, now })
    anchor = ensured.task
    if (anchor.archived) anchor.archived = false
  } else if (!anchor || anchor.archived) {
    return { kind: 'error', text: `[task] 读取团队任务失败，且没有可用的本地记忆锚点: ${hostTaskId}` }
  }

  const notify = typeof agent?.followup === 'function'
    ? (message) => agent.followup(message)
    : typeof agent?.steer === 'function'
      ? (message) => agent.steer(message)
      : null
  if (!notify) {
    return { kind: 'error', text: '[task] 当前宿主不支持向模型发送任务信息，未切换团队任务' }
  }

  if (sid) store.setBinding(sid, anchor.id)
  anchor.updatedAt = now
  anchor.lastActiveAt = now
  if (sid) anchor.lastSessionId = sid
  store.markTasksDirty()
  store.save()
  // 反思钩子：切走旧任务异步收割（默认关）；团队目标此前被提前分流，钩子不能丢。
  if (prevBound && prevBound !== anchor.id) {
    fireReflect(config, { llm }, root, prevBound, 'switch-away', resolveRoute(session ? { agent: { session } } : undefined, config))
  }

  const promptView = view || {
    id: hostTaskId,
    subject: anchor.title,
    status: anchor.teamTaskStatus || 'pending',
    ownerName: anchor.teamOwnerName || null,
    description: '',
    blockedBy: [],
    writeScopes: stringList(anchor.teamWriteScopes),
    writeScopeWarnings: [],
  }
  const note = `已切换到团队任务 ${hostTaskId}「${anchor.title}」，任务信息已交给模型，由模型重建待办并继续。`
    + `${degraded ? '（宿主团队服务不可用，使用本地记忆锚点）' : ''}`
    + `${sid ? '' : '（拿不到会话 id，未持久绑定）'}`
  const result = withTaskSnapshot(config, cwd, sid, store, note, agent ? { agent } : null)
  try {
    notify(createUserMessage({
      content: [{ type: 'text', text: teamSwitchPrompt(promptView, { hostAvailable: !degraded }) }],
      source: { kind: 'user' },
    }))
  } catch (err) {
    return { kind: 'error', text: `[task] 已绑定团队任务，但通知模型失败: ${err?.message || err}` }
  }
  return result
}

/**
 * 归档团队任务：宿主共享任务板执行 delete（tombstone，实际上就是团队任务的归档语义），
 * 随后幂等归档本地记忆锚点并解绑。宿主服务不可用或任务已不在时只归档本地锚点。
 */
async function archiveTeamTask({ config, cwd, sid, store, agent, taskId, localRecord = null, session = null, llm = null }) {
  const root = projectRootFor(cwd, config)
  let anchor = localRecord
  let hostTaskId = null
  if (isTeamTaskId(taskId)) {
    hostTaskId = taskId
    const teamId = teamIdOf({ agent })
    if (teamId) anchor = store.getTask(teamMemoryTaskId(teamId, taskId)) || null
  } else {
    hostTaskId = localRecord?.teamTaskId || null
  }
  if (!hostTaskId) return { kind: 'error', text: `[task] 无法归档团队任务: ${taskId}` }
  const title = anchor?.title || hostTaskId
  const anchorWasArchived = Boolean(anchor?.archived)

  let hostDeleted = false
  let persistenceUnconfirmed = false
  let degradeNote = ''
  if (agent) {
    const resolved = resolveTeamTask({ agent }, hostTaskId)
    if (resolved.ok) {
      const service = teamServiceOf({ agent })
      if (!service || typeof service.updateTask !== 'function') {
        degradeNote = '宿主不支持修改团队任务，仅归档本地记忆锚点'
      } else {
        try {
          await service.updateTask(agent, {
            taskId: hostTaskId,
            expectedRevision: resolved.view.revision,
            action: 'delete',
          })
          hostDeleted = true
        } catch (err) {
          if (err?.code === 'TEAM_TASK_PERSISTENCE_UNCONFIRMED') {
            // 删除事件可能已经追加、在投影里可见，只是刷盘未确认；重读确认已删就仍收尾本地锚点，
            // 否则会留下“团队页看不到任务、记忆锚点却仍挂着”的残留。
            const after = resolveTeamTask({ agent }, hostTaskId, { includeDeleted: true })
            if (after.ok && after.view.status === 'deleted') {
              hostDeleted = true
              persistenceUnconfirmed = true
            } else {
              return { kind: 'error', text: teamArchiveError(err, resolved.view.subject || title) }
            }
          } else if (err?.code === 'TEAM_TASK_DELETED'
            || err?.code === 'TEAM_TASK_NOT_FOUND'
            || err?.code === 'TEAM_TASK_STALE_REVISION') {
            // 读取后、删除前任务被并发删掉：重读墓碑/不存在，按“宿主任务已不存在”收尾本地锚点；
            // 修订过期但任务仍在时仍报错，避免把真正的并发修改当删除吞掉。
            const after = resolveTeamTask({ agent }, hostTaskId, { includeDeleted: true })
            const gone = (after.ok && after.view.status === 'deleted') || after.reason === 'not-found'
            if (!gone) {
              return { kind: 'error', text: teamArchiveError(err, resolved.view.subject || title) }
            }
            degradeNote = '宿主团队任务已不存在'
          } else {
            return { kind: 'error', text: teamArchiveError(err, resolved.view.subject || title) }
          }
        }
      }
    } else if (resolved.reason === 'not-found') {
      degradeNote = '宿主团队任务已不存在'
    } else if (resolved.reason === 'disabled') {
      // 团队模式已关闭：宿主没有删除任务，不能把本地锚点归档成“假成功”。
      return { kind: 'error', text: teamArchiveError({ code: 'TEAM_DISABLED', message: resolved.error }, title) }
    } else {
      degradeNote = '宿主团队服务不可用，仅归档本地记忆锚点'
    }
  } else {
    degradeNote = '当前没有可用会话，仅归档本地记忆锚点'
  }

  if (!hostDeleted && (!anchor || anchor.archived)) {
    return { kind: 'error', text: anchor ? `[task] 已归档: ${title}` : `[task] 找不到团队任务: ${taskId}` }
  }
  archiveLocalTeamAnchor(store, anchor)
  // 反思钩子：归档即收割；团队动作此前绕过了通用 archive 分支。
  if (anchor && !anchorWasArchived) {
    fireReflect(config, { llm }, root, anchor.id, 'archive', resolveRoute(session ? { agent: { session } } : undefined, config))
  }
  const note = hostDeleted
    ? (persistenceUnconfirmed
      ? `已归档团队任务 ${hostTaskId}「${title}」（宿主任务已删除，但持久化未确认；重试前先读取该任务）`
      : `已归档团队任务 ${hostTaskId}「${title}」（宿主共享任务板已移除）`)
    : `已归档团队任务 ${hostTaskId}「${title}」（${degradeNote || '仅本地记忆锚点'}）`
  return withTaskSnapshot(config, cwd, sid, store, note, agent ? { agent } : null)
}

/**
 * raw 去掉前 n 个空白分隔 token 后的**原始剩余文本**（保留内部空白与引号）。
 * 旧写法 `raw.split(/\s+/).slice(n).join(' ')` 会把标题/JSON 里的连续空格压成一个，
 * `/tasks rename <id> "a  b"` 于是改名成 "a b"。
 */
function restAfter(raw, n) {
  let i = 0
  let seen = 0
  while (i < raw.length && seen < n) {
    while (i < raw.length && /\s/.test(raw[i])) i++
    if (i >= raw.length) break
    while (i < raw.length && !/\s/.test(raw[i])) i++
    seen++
  }
  return raw.slice(i).replace(/^\s+/, '')
}

function withTaskSnapshot(config, cwd, sid, store, note, exec = null) {
  // 快照会写进会话历史：团队锚点只保留本会话可见的那些（与 /tasks 同一判据）。
  const visible = exec ? taskVisibility(exec) : null
  const allTasks = visible ? store.getTasks().filter(visible) : store.getTasks()
  const localTasks = allTasks.filter((task) => !task.teamTaskId)
  const active = sortTasksByRecency(localTasks.filter((t) => !t.archived))
  const archived = localTasks.filter((t) => t.archived).length
  const boundId = sid ? store.getBoundTaskId(sid) : null
  const team = buildTeamView({ store, agent: exec?.agent || null, boundTaskId: boundId })
  const root = projectRootFor(cwd, config)
  const teamNote = team?.available ? `；团队任务 ${team.totals.tasks} 套在「团队」页` : ''
  const human = `项目 ${root}\n${note}\n任务: ${active.length} 套${archived ? `（归档 ${archived}）` : ''}${teamNote}`
    + (store.lastSaveOk === false ? '\n⚠ tasks.json 未落盘（权限/磁盘/锁）；内存已变更，退出前会重试。' : '')
  const payload = buildTaskPayload(active, boundId, archived, root, team)
  return { kind: 'success', text: fencedJson(human, payload) }
}

/**
 * 任务动作处理器。
 *
 * ⚠️ 这里返回的定义**不再作为宿主命令注册**：合并后唯一的用户命令是 `/tasks`
 * （见 workflow.js），本处理器是它的子动词分支（`/tasks switch|archive|unbind|rename|todos …`），
 * 由卡片按钮经 remote.commands.execute 驱动。`name` / `description` / `input` 因此只剩说明意义，
 * 真正被使用的是 `handler`——它读 `invocation.rawInput` 自行分词，合并前后一字未变。
 * @param {object} config - 插件配置
 * @param {object} ctx - 宿主上下文
 * @returns {{name: string, description: string, input: object, handler: Function}}
 */
export function taskCommandDefinition(config, ctx) {
  return {
    name: 'task',
    description: '任务面板动作：/tasks switch <任务id> 切换绑定，/tasks archive <任务id> 归档，/tasks unbind 取消当前任务绑定',
    input: { hint: 'switch|archive <任务id> | unbind' },
    handler: (invocation) => {
      try {
        const { agent, session, sid, cwd } = invocationContext(invocation)
        const raw = (invocation?.rawInput || '').trim()
        const [verb, taskId, ...rest] = raw.split(/\s+/)

        // 无参数：等同 /tasks（不报错、不强制输入任务 id）——
        // switch/archive/unbind 由卡片按钮自动调用，用户无需手敲。
        if (!verb) {
          const snap = renderTaskSnapshot(config, cwd, sid, agent ? { agent } : null)
          if (snap.kind === 'success') {
            snap.text = `[任务] 用法: /task switch|archive <任务id> | unbind（卡片按钮会自动调用；不带参数等同 /tasks）\n\n${snap.text}`
          }
          return snap
        }
        if (!['unbind', 'todos', 'rename', 'step', 'step-move', 'step-text'].includes(verb) && (!taskId || rest.length)) {
          return { kind: 'error', text: '[task] 用法: /task switch|archive <任务id> | unbind' }
        }
        const { root, store } = taskStoreFor(cwd, config)
        if (!store) return { kind: 'error', text: NO_PROJECT_ROOT_NOTE }

        if (verb === 'unbind') {
          if (sid) store.removeBinding(sid)
          store.save()
          // 推空 todo/write 清掉输入框上方的宿主任务清单（TaskBridge 空写=清空，不再自动建档）
          if (session && typeof session.append === 'function') {
            session.append('todo/write', { todos: [] })
          }
          const note = '已取消当前任务绑定并清空会话任务清单（需要时可让模型重新规划）'
          return withTaskSnapshot(config, cwd, sid, store, note, agent ? { agent } : null)
        }

        // 单步原子写：客户端不再回写整份 steps，避免两个并发动作互相覆盖。
        if (verb === 'step' || verb === 'step-move' || verb === 'step-text') {
          if (!taskId) return { kind: 'error', text: `[task] ${verb} 需要任务 id` }
          const task = store.getTask(taskId)
          if (!task || !taskVisibleTo(task, { agent })) return { kind: 'error', text: `[task] 找不到任务: ${taskId}` }
          if (task.teamTaskId) return teamStepsError(task)
          if (!Array.isArray(task.steps)) task.steps = []
          if (verb === 'step') {
            const index = Number(rest[0])
            const status = rest[1]
            if (!Number.isInteger(index) || !STEP_STATUSES.has(status) || !task.steps[index]) {
              return { kind: 'error', text: '[task] step 需要 <index> <pending|in_progress|completed>' }
            }
            const prev = task.steps[index]
            task.steps[index] = {
              ...(prev && typeof prev === 'object' ? prev : { content: stepContent(prev) }),
              status,
            }
          } else if (verb === 'step-move') {
            const from = Number(rest[0])
            const to = Number(rest[1])
            if (!Number.isInteger(from) || !Number.isInteger(to)
              || from < 0 || from >= task.steps.length || to < 0 || to > task.steps.length) {
              return { kind: 'error', text: '[task] step-move 需要合法的 from/to（0 ≤ to ≤ 步骤数）' }
            }
            const [moved] = task.steps.splice(from, 1)
            const target = to > from ? to - 1 : to
            task.steps.splice(Math.max(0, Math.min(target, task.steps.length)), 0, moved)
          } else {
            const index = Number(rest[0])
            const payload = restAfter(raw, 3).trim()
            let content = payload
            try {
              const parsed = JSON.parse(payload)
              if (typeof parsed === 'string') content = parsed
            } catch { /* 非 JSON 时按原样取 payload */ }
            if (!Number.isInteger(index) || !task.steps[index] || !content.trim()) {
              return { kind: 'error', text: '[task] step-text 需要 <index> <json文本>' }
            }
            const prev = task.steps[index]
            task.steps[index] = {
              ...(prev && typeof prev === 'object' ? prev : { content: stepContent(prev) }),
              content: content.trim(),
            }
          }
          const now = new Date().toISOString()
          task.updatedAt = now
          task.lastActiveAt = now
          store.markTasksDirty()
          store.save()
          if (shouldAdoptToHost(config)) adoptStepsToSession(session, task)
          return withTaskSnapshot(config, cwd, sid, store, `已更新「${task.title}」步骤`, agent ? { agent } : null)
        }

        // /task rename <任务id> <json标题> —— 双击任务标题改名
        if (verb === 'rename') {
          if (!taskId) return { kind: 'error', text: '[task] rename 需要任务 id（由卡片双击调用）' }
          const payload = restAfter(raw, 2).trim()
          let title = payload
          try {
            const parsed = JSON.parse(payload)
            if (typeof parsed === 'string') title = parsed
          } catch { /* 非 JSON 时按原样取 payload */ }
          title = title.trim()
          if (!title) return { kind: 'error', text: '[task] 标题不能为空' }
          const task = store.getTask(taskId)
          if (!task || !taskVisibleTo(task, { agent })) return { kind: 'error', text: `[task] 找不到任务: ${taskId}` }
          const oldTitle = task.title
          task.title = title
          task.updatedAt = new Date().toISOString()
          task.lastActiveAt = task.updatedAt
          // 直接改 task 内容 → 必须标脏：save() 没脏标记会早退（改动静默丢失），驻留账也停在旧水位。
          store.markTasksDirty()
          store.save()
          const teamNote = task.teamTaskId ? '（仅本地记忆标题，宿主团队任务未变）' : ''
          const note = `已改名「${oldTitle}」→「${title}」${teamNote}`
          return withTaskSnapshot(config, cwd, sid, store, note, agent ? { agent } : null)
        }

        // /task todos <json> —— 卡片双击编辑步骤后，把整份新清单写回绑定任务并推宿主
        // （与模型 todo_write 同一套数据，只是发起方是用户面板）
        if (verb === 'todos') {
          const rawJson = restAfter(raw, 1).trim()
          let todos
          try {
            todos = JSON.parse(rawJson)
          } catch {
            return { kind: 'error', text: '[task] todos 需要 JSON 数组参数（由面板自动生成）' }
          }
          if (!Array.isArray(todos)) {
            return { kind: 'error', text: '[task] todos 需要 JSON 数组参数（由面板自动生成）' }
          }
          const norm = todos
            .map((s) => ({ content: String(stepContent(s)).trim(), status: stepStatus(s) }))
            .filter((s) => s.content.length > 0)
          const boundId = sid ? store.getBoundTaskId(sid) : null
          if (!boundId) {
            return { kind: 'error', text: '[task] 未绑定任务，无法编辑步骤；先在卡片上“切换到此任务”' }
          }
          const task = store.getTask(boundId)
          if (!task || !taskVisibleTo(task, { agent })) return { kind: 'error', text: '[task] 绑定任务不存在' }
          if (task.teamTaskId) return teamStepsError(task)
          task.steps = norm
          task.updatedAt = new Date().toISOString()
          task.lastActiveAt = task.updatedAt
          store.markTasksDirty()
          store.save()
          if (shouldAdoptToHost(config)) {
            adoptStepsToSession(session, task, { force: true })
          }
          const note = `已更新「${task.title}」步骤（${norm.length} 条）`
          return withTaskSnapshot(config, cwd, sid, store, note, agent ? { agent } : null)
        }

        if (verb === 'switch') {
          if (isTeamTaskId(taskId)) {
            return asTaskError(switchTeamTask({ config, cwd, sid, store, agent, taskId, session, llm: ctx?.llm }))
          }
          const task = store.getTask(taskId)
          if (!task || !taskVisibleTo(task, { agent })) return { kind: 'error', text: `[task] 找不到任务: ${taskId}（/tasks 查看）` }
          if (task.teamTaskId) {
            return asTaskError(switchTeamTask({ config, cwd, sid, store, agent, taskId, localRecord: task, session, llm: ctx?.llm }))
          }
          // 原始锚点不经过宿主视图：绑定前补一次复核，宿主已删的任务不再切进来。
          const check = recheckTeamAnchor({ agent }, task)
          if (!check.ok && check.reason === 'not-found') return { kind: 'error', text: `[task] 团队任务已不存在: ${task.title}` }
          if (!check.ok) return { kind: 'error', text: `[task] 读取团队任务失败: ${check.error}` }
          const prevBound = sid ? store.getBoundTaskId(sid) : null
          if (task.archived) task.archived = false
          if (sid) {
            store.setBinding(sid, task.id)
          }
          task.updatedAt = new Date().toISOString()
          task.lastActiveAt = task.updatedAt
          store.markTasksDirty() // switch 会解归档：这条也要落进 tasks.json（不只是 binding）
          store.save()
          // 反思钩子：切走旧任务异步收割（默认关）
          if (prevBound && prevBound !== task.id) {
            fireReflect(config, { llm: ctx?.llm }, root, prevBound, 'switch-away', resolveRoute(session ? { agent: { session } } : undefined, config))
          }
          // 反向接管：切换成功后把任务步骤推成宿主 todo/write（dsh 清单跟随）；空步骤也要推空。
          // 团队锚点只共享记忆：推空清单会清掉当前成员自己的 todo，跳过。
          if (shouldAdoptToHost(config) && !task.teamTaskId) {
            adoptStepsToSession(session, task, { force: true })
          }
          const teamNote = task.teamTaskId ? '；团队任务只共享任务级记忆（步骤请用宿主团队任务板）' : ''
          const note = `已切换绑定: ${describeTask(task)}${sid ? '' : '（拿不到会话 id，未持久绑定）'}${teamNote}`
          return withTaskSnapshot(config, cwd, sid, store, note, agent ? { agent } : null)
        }

        if (verb === 'archive') {
          if (isTeamTaskId(taskId)) {
            return asTaskError(archiveTeamTask({ config, cwd, sid, store, agent, taskId, session, llm: ctx?.llm }))
          }
          const task = store.getTask(taskId)
          if (!task || !taskVisibleTo(task, { agent })) return { kind: 'error', text: `[task] 找不到任务: ${taskId}（/tasks 查看）` }
          if (task.teamTaskId) {
            return asTaskError(archiveTeamTask({ config, cwd, sid, store, agent, taskId, localRecord: task, session, llm: ctx?.llm }))
          }
          if (task.archived) return { kind: 'error', text: `[task] 已归档: ${task.title}` }
          task.archived = true
          task.updatedAt = new Date().toISOString()
          // 归档 = 停止续做：绑定一并清掉，否则 binding.json 会永久指向这条已归档任务。
          store.removeBindingsForTask(task.id)
          store.markTasksDirty()
          store.save()
          // 反思钩子：归档即收割（默认关）
          fireReflect(config, { llm: ctx?.llm }, root, taskId, 'archive', resolveRoute(session ? { agent: { session } } : undefined, config))
          const teamNote = task.teamTaskId ? '；仅本地记忆锚点，宿主团队任务未变' : ''
          const note = `已归档: ${describeTask(task)}（select_task 可恢复）${teamNote}`
          return withTaskSnapshot(config, cwd, sid, store, note, agent ? { agent } : null)
        }

        return { kind: 'error', text: `[task] 未知动作: ${verb}（switch|archive）` }
      } catch (err) {
        return { kind: 'error', text: `[task] ${err?.message || err}` }
      }
    },
  }
}
