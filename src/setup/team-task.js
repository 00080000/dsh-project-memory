/**
 * 宿主团队任务（`task-<n>`）→ 本地记忆任务键的唯一映射。
 *
 * 为什么需要这一层：任务级记忆（`save_lesson` 的 `scope: 'task'`）挂在 `tasks.json` 某条任务
 * 记录的 `insights[]` 上，只有**会话绑定到该任务、或本次调用显式传 `task_id`** 时才看得见它；
 * 而绑定原本只认本地 `tsk_…` 任务。团队模式下 lead 与队友是两个会话，它们唯一的公共任务身份
 * 是宿主的团队任务板（`TeamTaskId` 形如 `task-<n>`）。不做映射，lead 写在任务上的经验队友就
 * 看不到，只能 promote 到 project —— 一个任务的经验被抬成全项目知识，作用域丢失。
 *
 * 软依赖：`ctx.get('agentTeams')` 缺失（没装团队插件 / 老宿主）、调用者不是团队会话、对端任务
 * 不存在或属于别的团队时，这里只返回 `unavailable` / `not-found`，`select_task` 维持原行为。
 * 记录是**记忆挂载点**：镜像宿主的 status / owner / writeScopes（只做展示与提示），
 * 但不吸收某个成员的步骤/自维护时刻（那是单个 agent 的清单，见 taskbridge 的 todo/write 分支）；
 * 冲突告警由宿主的视图现算，不落盘（快照里没有它，存下来只会过期）。
 * 它也不进 taskbridge 的自动建档路径（子代理仍不建档；绑定只能由显式 `select_task` 建立，
 * 而锚点另有"任务级 `save_lesson` 懒建"这一个入口）。
 */
import { hash8 } from '../util/hash.js'

/** 宿主 `TeamTaskId` 的形状：`task-<n>`。 */
const TEAM_TASK_ID_RE = /^task-\d+$/

/** 这个 id 是不是宿主的团队任务 id。 */
export function isTeamTaskId(value) {
  return typeof value === 'string' && TEAM_TASK_ID_RE.test(value)
}

/** 团队任务 → 本地记忆任务记录的 id。
 *
 * **必须带团队树**：宿主 `TeamTaskId` 是团队内编号（`task-1`、`task-2`…），同一个项目里
 * 两个顶层会话各自开团队时编号会重复；只用任务 id 会让两个团队的记忆/状态互相覆盖。
 * @param {string} teamId - 团队树根会话 id（宿主把 `TeamId` 定义为 root session id）。
 * @param {string} teamTaskId - `task-<n>`。
 * @returns {string} `team:<teamId>:task-<n>`。
 */
export function teamMemoryTaskId(teamId, teamTaskId) {
  return `team:${teamId}:${teamTaskId}`
}

/**
 * 调用者所属团队树的 id（root session id）。`getTask` 用它把团队内任务编号变成全局唯一键。
 * 软探测 `subagents` 服务（团队插件本身依赖它），拿不到就返回 null，由调用方当作"无法解析"。
 * @param {object} exec - 工具执行上下文。
 * @returns {string|null}
 */
export function teamIdOf(exec) {
  const caller = exec?.agent
  const ctx = hostCtxOf(exec)
  if (!caller || !ctx || typeof ctx.get !== 'function') return null
  try {
    const subagents = ctx.get('subagents')
    const root = subagents && typeof subagents.rootOf === 'function' ? subagents.rootOf(caller) : null
    const id = root?.session?.id
    return typeof id === 'string' && id ? id : null
  } catch {
    return null
  }
}

function hostCtxOf(exec) {
  return exec?.agent?.ctx || exec?.ctx || null
}

/**
 * 软探测 `ctx.get('agentTeams')`。cordis 里读它不需要 inject；没有 `ctx.get`（老宿主）
 * 或服务未装配时返回 null，整条团队路径因此不存在。
 */
export function teamServiceOf(exec) {
  const ctx = hostCtxOf(exec)
  if (!ctx || typeof ctx.get !== 'function') return null
  try {
    return ctx.get('agentTeams') || null
  } catch {
    return null
  }
}

/**
 * 读一个团队任务并确认归属。`getTask(caller, id)` 按 caller 所在的 subagent 树取板，
 * 所以不存在的 id、别的团队的任务都会抛 `TEAM_TASK_NOT_FOUND` —— 这里归一成 `not-found`，
 * 让模型看到的错误与本地任务一致；软删（`status: 'deleted'`）同样按找不到处理。
 *
 * `disabled` 必须单独保留：团队模式关闭时宿主抛 `TEAM_DISABLED`，它不是"服务坏了"，
 * 归档/切换若把它当离线降级，就会在共享任务板上什么都没做时误报成功。
 * `includeDeleted` 只给归档后的复读用（`TEAM_TASK_PERSISTENCE_UNCONFIRMED` 时删除可能已可见）。
 * @param {object} exec - 工具执行上下文。
 * @param {string} teamTaskId - `task-<n>`。
 * @param {{includeDeleted?: boolean}} [options]
 * @returns {{ok: true, view: object} | {ok: false, reason: 'unavailable'|'no-caller'|'not-found'|'disabled'|'error', error?: string}}
 */
export function resolveTeamTask(exec, teamTaskId, { includeDeleted = false } = {}) {
  const service = teamServiceOf(exec)
  const caller = exec?.agent
  if (!service || typeof service.getTask !== 'function') return { ok: false, reason: 'unavailable' }
  // 宿主契约要求 caller 是 live Agent；PTC/嵌套调用可能没有 agent，这时不是"没装团队插件"。
  if (!caller || typeof caller !== 'object') return { ok: false, reason: 'no-caller' }
  try {
    const view = service.getTask(caller, teamTaskId)
    if (!view || typeof view !== 'object') return { ok: false, reason: 'not-found' }
    if (!includeDeleted && view.status === 'deleted') return { ok: false, reason: 'not-found' }
    return { ok: true, view }
  } catch (err) {
    if (err?.code === 'TEAM_TASK_NOT_FOUND') return { ok: false, reason: 'not-found' }
    if (err?.code === 'TEAM_DISABLED') return { ok: false, reason: 'disabled', error: err?.message || String(err) }
    return { ok: false, reason: 'error', error: err?.message || String(err) }
  }
}

/** 宿主视图里随任务变化、需要带给模型看的那几个字段（advisory，不参与准入判定）。 */
function teamFieldsOf(view) {
  const fields = {}
  if (typeof view.status === 'string') fields.teamTaskStatus = view.status
  if (typeof view.ownerName === 'string') fields.teamOwnerName = view.ownerName
  if (Array.isArray(view.writeScopes)) {
    fields.teamWriteScopes = view.writeScopes.filter((p) => typeof p === 'string')
  }
  return fields
}

/**
 * 把工具参数里的任务引用归一成本地记忆任务 id：本地 id 原样返回；宿主团队 id（`task-<n>`）
 * 如果已经有锚点，返回 `team:task-<n>`；没有锚点则原样返回，由调用方按"找不到"给出可执行的错误。
 * 只做映射，不创建锚点 —— 创建需要宿主视图，入口是 `select_task` 或任务级 `save_lesson`。
 * @param {object} store - 项目 store。
 * @param {unknown} taskId - 工具参数里的任务 id。
 * @param {string|null} teamId - 调用者所属团队树（`teamIdOf`）；团队 id 缺省时不做映射。
 * @returns {unknown} 归一后的 id。
 */
export function memoryTaskIdFor(store, taskId, teamId) {
  if (typeof taskId !== 'string' || !taskId) return taskId
  if (store.getTask(taskId)) return taskId
  if (!isTeamTaskId(taskId) || !teamId) return taskId
  const anchor = teamMemoryTaskId(teamId, taskId)
  return store.getTask(anchor) ? anchor : taskId
}

/**
 * 这条本地记录是不是**别的团队**的锚点。
 *
 * 团队锚点自带 `teamId`（团队树根会话 id）。显式传原始锚点 id（`team:<root>:task-<n>`，
 * 也就是 `select_task` 回给模型的那个"记忆任务 id"）时，必须和调用者所在团队一致——
 * 否则同一项目里两个团队的私有任务记忆会被一个猜到的 id 串读。本地任务（无 `teamId`）恒可见。
 * @param {object} record - 本地任务记录（可能不是团队锚点）。
 * @param {string|null} teamId - 调用者所属团队树；拿不到时团队锚点按不可见处理。
 * @returns {boolean} true = 可以访问。
 */
export function teamAnchorVisible(record, teamId) {
  if (!record || !record.teamId) return true
  return teamId != null && record.teamId === teamId
}

/**
 * 任务记录对调用者是否可用：本地任务恒可见；团队锚点只对所属团队树可见。
 * 拿不到团队树时团队锚点按不可见处理（fail-closed）——访问判定宁可报"找不到"，
 * 也不能让一个猜到的 id / 标题串到别的团队的私有记忆。
 * @param {object} record - 本地任务记录。
 * @param {object} exec - 工具执行上下文或命令调用（需要 `agent`）。
 * @returns {boolean}
 */
export function taskVisibleTo(record, exec) {
  return teamAnchorVisible(record, teamIdOf(exec))
}

/**
 * 生成"这条任务对该会话是否可见"的判定函数：团队树只解析一次，适合在任务池 / 任务列表
 * 的循环里反复判定（每次 `taskVisibleTo` 都会重新探测 subagents 服务）。
 * @param {object} exec - 工具执行上下文或命令调用（需要 `agent`）。
 * @returns {(record: object) => boolean}
 */
export function taskVisibility(exec) {
  const teamId = teamIdOf(exec)
  return (record) => teamAnchorVisible(record, teamId)
}

/**
 * 已落盘团队锚点的宿主复核：只有宿主**明确**说"没有这个任务"才算失效；拿不到宿主
 * （`unavailable` / `no-caller` / RPC 失败）是离线降级，不能据此把已有记忆判死。
 * 用于显式原始锚点、会话绑定这两条不经过宿主视图解析的路径。
 * @param {object} exec - 工具执行上下文。
 * @param {object} record - 本地任务记录（可带 `teamTaskId`）。
 * @returns {{ok: true, degraded?: string} | {ok: false, reason: 'not-found'|'error', error?: string}}
 */
export function recheckTeamAnchor(exec, record) {
  if (!record || !record.teamTaskId) return { ok: true }
  const resolved = resolveTeamTask(exec, record.teamTaskId)
  if (resolved.ok) return { ok: true }
  if (resolved.reason === 'not-found') return { ok: false, reason: 'not-found' }
  if (resolved.reason === 'error' || resolved.reason === 'disabled') {
    return { ok: false, reason: 'error', error: resolved.error }
  }
  return { ok: true, degraded: resolved.reason }
}

/**
 * 团队任务对应的本地记忆任务记录：已有就复用，没有就按宿主视图懒建一条。
 *
 * 标题只在新建时取宿主的 `subject`；之后不跟着变 —— 用户可能已经用 `select_task` 的 `title`
 * 改过名，每次 select 都覆盖会把人工命名冲掉。缺 subject 时用 `团队任务 <id>` 占位。
 * status / owner / writeScopes 每次都从视图刷新（它们是宿主的运行时事实，本地不持有判断）。
 * 复用分支只改内存、不标脏：调用方（select_task）随后统一 `markTasksDirty()` + save。
 * @returns {{task: object, created: boolean}}
 */
export function ensureTeamTaskRecord(store, view, { teamId, root, sid, now }) {
  const id = teamMemoryTaskId(teamId, view.id)
  const existing = store.getTask(id)
  if (existing) {
    Object.assign(existing, teamFieldsOf(view))
    return { task: existing, created: false }
  }
  const subject = typeof view.subject === 'string' ? view.subject.trim() : ''
  const task = {
    id,
    teamId,
    teamTaskId: view.id,
    projectHash: hash8(root),
    projectRoot: root,
    title: subject || `团队任务 ${view.id}`,
    steps: null,
    files: [],
    fileMeta: {},
    archived: false,
    insights: [],
    lastSessionId: sid || null,
    createdAt: now,
    updatedAt: now,
    lastActiveAt: now,
    ...teamFieldsOf(view),
  }
  store.addTask(task)
  return { task, created: true }
}
