/**
 * 任务步骤的读取与展示（纯函数，零依赖，commands/ 与 tools/ 共用）。
 *
 * 步骤在数据里出现过三种形状：早期裸字符串、`{ text }` 时代、现在的 `{ content, status }`。
 * 「取文本 / 归一状态 / 数完成度 / 取 exec 会话 id」这几件事原本在
 * commands/tasks.js、commands/task-actions.js、tools/query-memory.js、tools/task-tools.js、
 * tools/lesson-tools.js、setup/taskbridge.js、auto-inject.js、reflection-pipeline.js 里各抄了一份，
 * 并且已经漂移成两种取文本语义（`??` 与 `||`）和三种状态归一（无校验 / Set 白名单 / 数组白名单）。
 * 收敛到这里，只保留一个事实：
 *   - 文本：content 优先，缺失才回退 text；**content 为空串不再回退**（显式清空的步骤不该顶出旧 text）；
 *   - 状态：只认宿主 todo/write 的三个合法值，其余（含裸字符串步骤）一律 pending。
 */

import { isoMs } from './value.js'

/** 宿主 todo/write 认得的三个状态。 */
export const STEP_STATUSES = new Set(['pending', 'in_progress', 'completed'])

/**
 * 步骤文本。字符串步骤原样返回；对象步骤按 `content ?? text ?? ''` 读。
 * @param {string | { content?: unknown, text?: unknown } | null | undefined} step
 * @returns {string} 非字符串的 content/text（手改 tasks.json 的脏数据）也转成字符串
 */
export function stepContent(step) {
  if (typeof step === 'string') return step
  const value = step?.content ?? step?.text
  if (typeof value === 'string') return value
  return value == null ? '' : String(value)
}

/**
 * 步骤状态：非法值、缺失值、以及无状态信息的裸字符串步骤一律归一到 `pending`。
 * @param {string | { status?: unknown } | null | undefined} step
 * @returns {'pending' | 'in_progress' | 'completed'}
 */
export function stepStatus(step) {
  if (typeof step === 'string') return 'pending'
  const status = step?.status
  return STEP_STATUSES.has(status) ? status : 'pending'
}

/**
 * 任务进度：已完成步数 / 总步数。
 * @param {{ steps?: unknown[] } | null | undefined} task
 * @returns {{ done: number, total: number }}
 */
export function stepProgress(task) {
  const steps = task?.steps || []
  let done = 0
  for (const step of steps) {
    if (stepStatus(step) === 'completed') done++
  }
  return { done, total: steps.length }
}

/**
 * 一条任务的"最近活跃"时刻（毫秒）：与展示的 timeAgo 同口径，非法时间按 0。
 *
 * 逐字段兜底（`lastActiveAt` → `updatedAt` → `createdAt`）是刻意的：某个字段被手改成脏值
 * （`"unknown"`）时**不占位**，退到下一个可解析的值。`store.pruneTasks()` 的归档裁剪与
 * 空团队锚点回收也读这一份——原先各抄了一份 `new Date(x || y || z || 0).getTime()`，
 * 脏字段会变成 NaN 让排序顺序未定义，与面板展示的先后对不上。
 * @param {{lastActiveAt?: unknown, updatedAt?: unknown, createdAt?: unknown}} task
 * @returns {number} 毫秒时间戳；全部缺失/非法时为 0。
 */
export function recencyMs(task) {
  return isoMs(task?.lastActiveAt) || isoMs(task?.updatedAt) || isoMs(task?.createdAt)
}

/**
 * 任务列表的展示顺序：最近活跃的在前。面板、`/tasks`、`list_tasks` 共用这一份，
 * 否则同一批任务在三处排序不同。并列按 id 升序，保证刷新/分页稳定。
 * @param {Array<object>} tasks
 * @returns {Array<object>} 新数组（不改入参）。
 */
export function sortTasksByRecency(tasks) {
  const list = Array.isArray(tasks) ? [...tasks] : []
  return list.sort((a, b) => recencyMs(b) - recencyMs(a) || String(a?.id ?? '').localeCompare(String(b?.id ?? '')))
}

// 相对时间已移到 ./relative-time.js：客户端面板也要用同一份实现（原先是第二份副本，
// 非法时间在面板渲染成 "NaN天前"）。这里转出以保持 commands/ 与 tools/ 的既有导入不变。
export { timeAgo } from './relative-time.js'

/** 工具执行上下文里的会话 id：agent.session 优先，退化到 ctx.session。 */
export function sessionIdOf(exec) {
  return exec?.agent?.session?.id || exec?.ctx?.session?.id
}
