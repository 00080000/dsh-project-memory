import { defineTool } from '@deepseek-ai/dsh-tools'
import { TEXT_OUTPUT, persistenceNote, rootParam } from './output.js'
import { openProjectContext } from './context.js'
import { normalizeCitationFiles } from '../util/fs.js'
import { truncate } from '../util/text.js'
import { saveInsight, containsSecretFields, defaultGlobalFile, GlobalStore } from '../insight-store.js'
import { ensureGlobalInit } from '../global-seed.js'
import { INSIGHT_KINDS, INSIGHT_SCOPES } from '../insight-store.js'
import { sessionIdOf } from '../util/task-view.js'
import { ensureTeamTaskRecord, isTeamTaskId, memoryTaskIdFor, recheckTeamAnchor, resolveTeamTask, taskVisibility, teamIdOf } from '../setup/team-task.js'
import { createVectorRerank, vectorItemsFrom } from '../vector-index.js'
import { createWriteCosine } from '../auto-inject.js'

export function lessonTool(config) {
  const kindDesc = 'lesson | decision | procedure | experience; default lesson.'
  const scopeDesc = 'task | project | global; default: bound task, else project.'
  return defineTool({
    name: 'save_lesson',
    description:
      'Save one insight (lesson / decision / procedure / experience); pass an existing `id` to update '
      + 'in place. Details: project-memory skill.',
    parameters: {
      id: { type: 'string', description: 'existing entry id (in-place update)' },
      title: { type: 'string', description: 'one-line title' },
      kind: { type: 'string', enum: INSIGHT_KINDS, description: kindDesc },
      scope: { type: 'string', enum: INSIGHT_SCOPES, description: scopeDesc },
      pattern: { type: 'string', description: 'error pattern' },
      fix: { type: 'string', description: 'corrected practice' },
      choice: { type: 'string', description: 'what was chosen' },
      reason: { type: 'string', description: 'why' },
      steps: { type: 'array', items: { type: 'string' }, description: 'ordered steps' },
      trigger: {
        type: 'object',
        additionalProperties: false,
        properties: {
          when: {
            type: 'object',
            additionalProperties: false,
            properties: {
              ops: { type: 'array', items: { type: 'string' }, description: 'action names (see project-memory skill)' },
              writes: { type: 'array', items: { type: 'string' }, description: 'project-relative paths; `*` wildcards allowed' },
              intents: { type: 'array', items: { type: 'string' }, description: 'intent words (see project-memory skill)' },
            },
          },
          guard: {
            type: 'object',
            additionalProperties: false,
            properties: {
              paths: { type: 'array', items: { type: 'string' } },
              not_paths: { type: 'array', items: { type: 'string' } },
              hosts: { type: 'array', items: { type: 'string' } },
              tags: { type: 'array', items: { type: 'string' } },
            },
            description: 'narrowing conditions: all must hold.',
          },
          prevents: { type: 'string', description: 'what breaks without this entry' },
          // 旧字段：历史条目与旧调用仍可能带它们，保留形状但不占描述预算。
          keywords: { type: 'array', items: { type: 'string' } },
          symbols: { type: 'array', items: { type: 'string' } },
          actions: { type: 'array', items: { type: 'string' } },
          paths: { type: 'array', items: { type: 'string' } },
          scope: { type: 'array', items: { type: 'string' } },
        },
        description: 'injects before acting when matched; when is the only trigger surface.',
      },
      task_id: { type: 'string', description: 'target task id (local, or host team task-<n>)' },
      files: { type: 'array', items: { type: 'string' }, description: 'related files (project-relative)' },
      symbols: { type: 'array', items: { type: 'string' }, description: 'related symbols' },
      confidence: { type: 'number', description: '0..1' },
      root: rootParam(),
    },
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const { root, memoryDir, store, cfg } = openProjectContext(exec, args, config)
      // 写入期约束：files 只收项目内相对路径（schema 早就这么承诺，此前没有校验）。
      const citationFiles = normalizeCitationFiles(args.files, root)
      const raw = {
        id: args.id,
        title: args.title,
        kind: args.kind,
        pattern: args.pattern,
        fix: args.fix,
        choice: args.choice,
        reason: args.reason,
        steps: args.steps,
        trigger: args.trigger,
        files: citationFiles.files,
        symbols: args.symbols,
        confidence: args.confidence,
      }
      // 内容与密文校验放在"懒建团队锚点"之前：被拒绝的写入不该在任务树里留下没人写过的空锚点。
      // 用 saveInsight 同一个 containsSecretFields 判据预检（它内部仍会再查一次，防御）。
      if (!args.id && !raw.title && !raw.pattern && !raw.choice) {
        return truncate(JSON.stringify({ success: false, error: '需要 title / pattern / choice 之一（或给 id 做就地更新）' }), config.maxOutputChars || 8000)
      }
      const secretField = containsSecretFields(raw)
      if (secretField) {
        // 保持与 saveInsight 拒绝时同一条输出形状（`Failed: …`），别让预检改变旧调用的可解析性。
        return truncate(`Failed: 内容疑似包含密钥/token/私钥形态数据（字段: ${secretField}），已拒绝写入`, config.maxOutputChars || 8000)
      }
      // 只有新建才补默认 kind；带 id 的就地更新必须“只覆盖传了的字段”，
      // 否则一次改 fix/reason 会把 decision/procedure 静默降级成 lesson。
      if (!args.id && !INSIGHT_KINDS.includes(raw.kind)) raw.kind = 'lesson'

      const sid = sessionIdOf(exec)
      const now = new Date().toISOString()
      const boundTaskId = sid ? store.getBoundTaskId(sid) : undefined
      // 空白 task_id 等同没给：否则它会被当成合法 id 一路走到"任务不存在"，或者（读路径）
      // 把会话绑定顶掉。任务 id 的形状是 tsk_… / task-<n> / team:…，都不含空白。
      const explicitTaskId = typeof args.task_id === 'string' ? args.task_id.trim() : args.task_id
      // 团队树只解析一次：下面的准入判定、按 id 更新与跨任务去重共用同一份可见性。
      const taskVisible = taskVisibility(exec)
      let taskId = explicitTaskId || boundTaskId
      let anchorNote = ''
      // 本次调用是否已经问过宿主这个团队任务还在不在：team id 的解析/懒建本身会问一次，
      // 原始锚点 id 与会话绑定这两条路径没问过，后面统一补一次复核。
      let hostChecked = false
      // 团队任务 id（task-<n>）不是本地任务 id：已有锚点就复用，没有就按宿主视图**懒建**。
      // 显式 task_id 本身已经表达了"要写这条任务"，不再要求先 select_task —— 队友 claim 后
      // 直接按宿主 id 写，lead 也能按同一个 id 读（读路径见 query_memory 的 task_id）。
      // 只有"确实要写任务级"时才解析/建锚点：显式 project/global 或带 id 的就地更新不碰任务树，
      // 否则一次 project 写入会顺手建出一条没人写的任务记录。
      const wantsTaskScope = !args.id && (!args.scope || args.scope === 'task')
      if (taskId && wantsTaskScope && isTeamTaskId(taskId)) {
        const teamId = teamIdOf(exec)
        const existing = memoryTaskIdFor(store, taskId, teamId)
        if (existing !== taskId) {
          // 锚点可能比宿主的删除事件活得久（team/task 只追加到 lead 会话）：软删 / 换了团队时
          // 不能再往旧锚点写。unavailable / no-caller 是离线降级，允许继续用已有锚点。
          const resolved = resolveTeamTask(exec, taskId)
          hostChecked = true
          if (!resolved.ok && resolved.reason === 'not-found') {
            return truncate(JSON.stringify({ success: false, error: `Task not found: ${taskId}（团队任务不存在或不属于本团队）` }), config.maxOutputChars || 8000)
          }
          taskId = existing
        } else {
          const resolved = resolveTeamTask(exec, taskId)
          hostChecked = true
          if (!resolved.ok) {
            // 宿主 RPC 失败不是"任务不存在"：分开报，模型才知道该重试而不是改写 id。
            if (resolved.reason === 'error' || resolved.reason === 'disabled') {
              return truncate(JSON.stringify({ success: false, error: `读取团队任务失败: ${resolved.error}` }), config.maxOutputChars || 8000)
            }
            const why = resolved.reason === 'unavailable'
              ? '当前宿主没有团队服务；团队任务只在安装了团队插件的会话里可写'
              : resolved.reason === 'no-caller'
                ? '这次调用没有 agent 上下文，无法解析团队任务'
                : '团队任务不存在或不属于本团队'
            return truncate(JSON.stringify({ success: false, error: `Task not found: ${taskId}（${why}）` }), config.maxOutputChars || 8000)
          }
          // 团队任务编号只在团队内唯一：拿不到团队树就拒绝，别写出可能串台的锚点。
          if (!teamId) {
            return truncate(JSON.stringify({
              success: false,
              error: `Task not found: ${taskId}（无法确定所属团队树：subagents 服务不可用，团队任务无法写入）`,
            }), config.maxOutputChars || 8000)
          }
          const ensured = ensureTeamTaskRecord(store, resolved.view, { teamId, root, sid, now })
          taskId = ensured.task.id
          anchorNote = '；已新建团队任务记忆锚点（未绑定会话）'
          // 去重若把条目并到 project / 别的任务，这条锚点会以空 insights 落盘。不删：它是宿主任务的
          // 镜像（select_task 也会建），且按 id 删盘可能误删并发进程刚写进同一锚点的条目；
          // 输出侧只在 created 且落进本任务时才说"已新建"，不会骗模型。
        }
      }

      // 任务级写入的准入：可见性对所有来源（显式 id / 原始锚点 / 会话绑定）一致；
      // 原始锚点与绑定不经过宿主视图，还要补一次宿主复核——删除事件不一定能到达每个进程。
      // 归档守卫 saveInsight 里也会查，但那里拿到的是解析后的锚点键（team:…）；对调用方要报
      // 它传进来的 id，模型才知道该解归档哪一条。
      if (!args.id && wantsTaskScope && taskId) {
        const target = store.getTask(taskId)
        if (target && !taskVisible(target)) {
          return truncate(JSON.stringify({
            success: false,
            error: `Task not found: ${explicitTaskId || taskId}（团队任务不存在或不属于本团队）`,
          }), config.maxOutputChars || 8000)
        }
        if (target && !hostChecked) {
          const check = recheckTeamAnchor(exec, target)
          if (!check.ok && check.reason === 'not-found') {
            return truncate(JSON.stringify({
              success: false,
              error: `Task not found: ${explicitTaskId || taskId}（团队任务不存在或不属于本团队）`,
            }), config.maxOutputChars || 8000)
          }
          if (!check.ok) {
            return truncate(JSON.stringify({ success: false, error: `读取团队任务失败: ${check.error}` }), config.maxOutputChars || 8000)
          }
        }
        if (target && target.archived) {
          // 与 saveInsight / 密文预检同一条失败形状：`Failed:`，别让归档提示变成另一种可解析性。
          return truncate(`Failed: 任务已归档: ${explicitTaskId || taskId}（先 select_task 解归档再写入）`, config.maxOutputChars || 8000)
        }
      }

      let scope = args.scope
      if (!scope) scope = taskId ? 'task' : 'project'
      if (!args.id && scope === 'task' && !taskId) {
        return truncate(JSON.stringify({ success: false, error: 'task 级写入需要 task_id（或先 select_task 绑定会话）' }), config.maxOutputChars || 8000)
      }

      ensureGlobalInit(config) // 幂等确保 global 文件结构就绪
      const globalStore = new GlobalStore(cfg.globalFile || defaultGlobalFile()).load()

      // 可选向量层：**没装/没配就是 null**，此时 saveInsight 逐字段退回原来的纯词法行为。
      // 就地更新（给了 id）不需要比对，跳过它可以省掉一次模型加载（~118ms / ~120MB）。
      let cosine = null
      if (!args.id) {
        cosine = await createWriteCosine(config, { storeDir: memoryDir, items: vectorItemsFrom(store, globalStore) })
      }

      let result
      // 就地更新按 id 找条目、跨任务去重扫任务池，都要过同一道团队可见性：别队的私有条目
      // 既不能被这条写入改写，也不能在 hint 里被回显出来。
      store.commit((s) => {
        result = saveInsight({ store: s, globalStore, raw, scope, taskId, cfg, source: 'agent', cosine, taskVisible })
        return result
      })
      // global 变更（global scope 直写或 project 自动提升）单独落盘
      globalStore.commit()
      if (!result) result = { ok: false, error: '写入未完成' }
      const body = result.ok
        ? `Saved insight ${result.id} [scope=${result.scope || scope}] action=${result.action}${result.hint ? ` — ${result.hint}` : ''}`
        : `Failed: ${result.error}`
      // 丢弃必须说出来：静默少几行引用，事后只能靠审计发现"查不到"。
      const note = citationFiles.dropped.length
        ? `\n（${citationFiles.dropped.length} 个 files 既不是项目内相对路径也不是项目内绝对路径，已丢弃：${citationFiles.dropped.slice(0, 3).join(', ')}${citationFiles.dropped.length > 3 ? ' …' : ''}）`
        : ''
      // 只在写入确实落进这条任务时才报告建锚点：密钥/校验失败、或去重把条目并到 project /
      // 别的任务时，说"已新建锚点"会让模型以为任务级记忆已经写好（实际没有）。
      const anchorSuffix = result.ok && result.action === 'created' && result.taskId === taskId ? anchorNote : ''
      return truncate(body + anchorSuffix + note + persistenceNote(store, globalStore), config.maxOutputChars || 8000)
    },
  })
}
