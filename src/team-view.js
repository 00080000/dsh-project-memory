/**
 * 团队视图载荷：把宿主团队任务板与本地记忆锚点合并成一份面板数据。
 *
 * 这份数据只服务展示，不参与任务状态变更：
 *   - 任务状态 / 标题 / owner / 依赖 / 写域以宿主 `agentTeams.listTasks()` 为准；
 *   - 本地只补 `insights`、最后 owner、最后活跃时间这些宿主没有的事实；
 *   - 宿主不可用时退回本地锚点并标 `degraded`，绝不把别的团队混进来。
 *
 * 团队锚点按 `teamId`（团队树根会话 id）过滤；任务 id 只在团队内唯一，
 * 不能只按 `task-<n>` 查，否则同一个项目的两个团队会串。
 */
import { teamIdOf, teamServiceOf } from './setup/team-task.js'

/** 面板一次最多展示多少条任务；超出只影响展示，`totals` 仍报真实数。 */
const MAX_TEAM_TASKS = 50
/** 一次最多带多少条任务记忆正文；`memoryCount` 仍是真实条数。 */
const MAX_TEAM_INSIGHTS = 40
/** 单条任务最多带多少条记忆正文，避免一个任务撑爆整页。 */
const MAX_INSIGHTS_PER_TASK = 4
/** 描述是宿主给的自由文本，截断只影响展示，不写回。 */
const MAX_DESCRIPTION_CHARS = 4000

const STATUSES = new Set(['pending', 'in_progress', 'completed'])

function text(value, max = MAX_DESCRIPTION_CHARS) {
  return typeof value === 'string' ? value.slice(0, max) : ''
}

function stringList(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : []
}

function statusOf(value) {
  return STATUSES.has(value) ? value : 'pending'
}

function insightRows(anchor, budget) {
  const all = (anchor?.insights || []).filter((item) => item && !item.archived && !item.draft)
  const rows = []
  for (const item of all) {
    if (rows.length >= budget) break
    rows.push({
      id: typeof item.id === 'string' ? item.id : '',
      kind: typeof item.kind === 'string' ? item.kind : 'lesson',
      title: text(item.title, 200),
    })
  }
  return { count: all.length, rows }
}

function ownerOf(view, anchor) {
  const current = typeof view?.ownerName === 'string' && view.ownerName
    ? view.ownerName
    : typeof view?.ownerId === 'string' && view.ownerId
      ? view.ownerId
      : null
  // 宿主 release 后 owner 会消失；本地留一份“最后 owner”，卡片才有东西可显示。
  const last = typeof anchor?.teamLastOwnerName === 'string' && anchor.teamLastOwnerName
    ? anchor.teamLastOwnerName
    : typeof anchor?.teamOwnerName === 'string' && anchor.teamOwnerName
      ? anchor.teamOwnerName
      : null
  return { ownerName: current, lastOwnerName: last }
}

function rowFromView(view, anchor, boundTaskId, insightBudget) {
  const { ownerName, lastOwnerName } = ownerOf(view, anchor)
  const memory = insightRows(anchor, Math.min(MAX_INSIGHTS_PER_TASK, insightBudget))
  return {
    id: view.id,
    subject: text(view.subject, 500) || text(anchor?.title, 500),
    description: text(view.description),
    status: statusOf(view.status),
    ownerName,
    lastOwnerName,
    lastActiveAt: typeof anchor?.updatedAt === 'string' ? anchor.updatedAt : null,
    ready: view.ready === true,
    blockedBy: stringList(view.blockedBy),
    writeScopes: stringList(view.writeScopes),
    memoryCount: memory.count,
    memoryTruncated: memory.count > memory.rows.length,
    insights: memory.rows,
    anchorId: typeof anchor?.id === 'string' ? anchor.id : null,
    current: Boolean(anchor && boundTaskId && anchor.id === boundTaskId),
  }
}

function rowFromAnchor(anchor, boundTaskId, insightBudget) {
  const memory = insightRows(anchor, Math.min(MAX_INSIGHTS_PER_TASK, insightBudget))
  return {
    id: anchor.teamTaskId,
    subject: text(anchor.title, 500) || anchor.teamTaskId,
    description: '',
    status: statusOf(anchor.teamTaskStatus),
    ownerName: typeof anchor.teamOwnerName === 'string' ? anchor.teamOwnerName : null,
    lastOwnerName: typeof anchor.teamLastOwnerName === 'string' ? anchor.teamLastOwnerName : null,
    lastActiveAt: typeof anchor.updatedAt === 'string' ? anchor.updatedAt : null,
    ready: false,
    blockedBy: [],
    writeScopes: stringList(anchor.teamWriteScopes),
    memoryCount: memory.count,
    memoryTruncated: memory.count > memory.rows.length,
    insights: memory.rows,
    anchorId: typeof anchor.id === 'string' ? anchor.id : null,
    current: Boolean(anchor.id && boundTaskId && anchor.id === boundTaskId),
  }
}

function taskNumber(id) {
  const match = /^task-(\d+)$/.exec(String(id || ''))
  return match ? Number(match[1]) : Number.MAX_SAFE_INTEGER
}

function compareRows(left, right) {
  const rank = { in_progress: 0, pending: 1, completed: 2 }
  const byStatus = rank[left.status] - rank[right.status]
  if (byStatus !== 0) return byStatus
  // pending 里 ready 的排在被阻塞的前面；其他状态保持稳定。
  if (left.status === 'pending' && left.ready !== right.ready) return left.ready ? -1 : 1
  return taskNumber(left.id) - taskNumber(right.id)
}

/**
 * 构造当前会话所在团队的视图。
 *
 * 返回 `null` 表示这个会话没有团队身份（没有 subagents 根 / 没有 team id），
 * 面板应直接隐藏团队页。返回对象的 `available` 才表示“有没有内容可展示”：
 * 团队模式开着但一条任务也没有时仍然是 false。
 *
 * @param {object} opts
 * @param {object} opts.store - ProjectMemoryStore（读 task insights）
 * @param {object} [opts.agent] - 当前 live Agent；缺失时无法读宿主任务板
 * @param {string|null} [opts.boundTaskId] - 当前会话绑定的本地锚点 id
 * @returns {object|null}
 */
export function buildTeamView({ store, agent = null, boundTaskId = null } = {}) {
  if (!store || typeof store.getTasks !== 'function' || !agent) return null
  const teamId = teamIdOf({ agent })
  if (!teamId) return null

  const service = teamServiceOf({ agent })
  let enabled = true
  let degraded = false
  if (service && typeof service.isEnabled === 'function') {
    try {
      enabled = service.isEnabled(agent) === true
    } catch {
      degraded = true
    }
  } else if (service && typeof service.listTasks === 'function') {
    // 老宿主没有 isEnabled：有团队服务就按开启处理，别把历史任务藏起来。
    enabled = true
  } else {
    degraded = true
  }

  const anchors = store.getTasks().filter((task) =>
    task && task.teamId === teamId && typeof task.teamTaskId === 'string' && !task.archived)
  const anchorByTask = new Map(anchors.map((task) => [task.teamTaskId, task]))

  let views = null
  if (service && typeof service.listTasks === 'function') {
    try {
      const listed = service.listTasks(agent)
      if (Array.isArray(listed)) views = listed
      else degraded = true
    } catch (err) {
      // 团队模式关闭不是服务降级：宿主同样会抛 TEAM_DISABLED，展示历史锚点即可，
      // 不要同时挂出“服务不可用”的告警（操作按钮按 enabled=false 禁用）。
      if (err?.code === 'TEAM_DISABLED') enabled = false
      else degraded = true
    }
  }

  const rows = []
  let insightBudget = MAX_TEAM_INSIGHTS
  if (views) {
    for (const view of views) {
      if (!view || typeof view.id !== 'string' || view.status === 'deleted') continue
      const anchor = anchorByTask.get(view.id) || null
      const row = rowFromView(view, anchor, boundTaskId, insightBudget)
      insightBudget -= row.insights.length
      rows.push(row)
      anchorByTask.delete(view.id)
    }
  } else {
    for (const anchor of anchorByTask.values()) {
      const row = rowFromAnchor(anchor, boundTaskId, insightBudget)
      insightBudget -= row.insights.length
      rows.push(row)
    }
  }

  rows.sort(compareRows)
  const counts = { pending: 0, in_progress: 0, completed: 0 }
  let insightTotal = 0
  for (const row of rows) {
    counts[row.status] += 1
    insightTotal += row.memoryCount
  }
  const tasks = rows.slice(0, MAX_TEAM_TASKS)
  return {
    enabled,
    degraded,
    available: rows.length > 0,
    counts,
    totals: { tasks: rows.length, insights: insightTotal },
    tasks,
  }
}
