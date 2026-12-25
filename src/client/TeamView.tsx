/**
 * 团队页：一个团队一张页，列出宿主共享任务板的任务。
 *
 * 页面只做三件事：切换（把任务信息交给模型，让模型自己重建待办）、查看原生详情、
 * 归档（从宿主任务板删除并归档本地记忆锚点）。展开行只放操作按钮，不重复官方原生
 * 任务板已经展示的信息。
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives'
import { IconChevronDownOutline14, IconChevronUpOutline14 } from './icons.ts'
import type { Translator } from './i18n.ts'
import type { TeamTaskRow, TeamViewData } from './task-data-store.ts'
import { insightKindLabel } from './kind-label.js'
import css from './TaskPanel.module.css'

interface TeamViewPageProps {
  team: TeamViewData | null
  t: Translator
  syncing: boolean
  onSwitch: (taskId: string) => void | Promise<void>
  onArchive: (taskId: string) => void | Promise<void>
}

function statusLabel(task: TeamTaskRow, t: Translator): string {
  return t(`team.status.${task.status}`)
}

/** 长描述默认折 4 行；只有真的被截断时才给展开/收起按钮。 */
function TaskDescription({ text, t }: { text: string; t: Translator }) {
  const [expanded, setExpanded] = useState(false)
  const [clamped, setClamped] = useState(false)
  const ref = useRef<HTMLParagraphElement>(null)

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    if (expanded) return
    // 直接比较自然高度与 4 行高度：不依赖 line-clamp 下 scrollHeight 的实现差异
    // （与 CSS 的 22px 行高、4 行上限保持一致）。
    const measure = () => {
      const className = el.className
      el.className = `${css.teamDescription} ${css.teamDescriptionExpanded}`
      const fullHeight = el.scrollHeight
      el.className = className
      setClamped(fullHeight > 22 * 4 + 1)
    }
    measure()
    if (typeof window === 'undefined') return
    window.addEventListener('resize', measure)
    return () => window.removeEventListener('resize', measure)
  }, [text, expanded])

  return (
    <>
      <p
        ref={ref}
        className={`${css.teamDescription}${expanded ? ` ${css.teamDescriptionExpanded}` : ''}`}
      >
        {text}
      </p>
      {clamped && (
        <button
          type="button"
          className={css.teamDescriptionToggle}
          aria-expanded={expanded}
          onClick={() => setExpanded((value) => !value)}
        >
          {expanded ? t('team.collapse') : t('team.expand')}
        </button>
      )}
    </>
  )
}

function TaskDetail({ task, t }: { task: TeamTaskRow; t: Translator }) {
  const blocked = task.status === 'pending' && !task.ready
  const owner = task.ownerName || task.lastOwnerName || ''
  const ownerKey = task.ownerName ? 'team.owner' : task.lastOwnerName ? 'team.lastOwner' : 'team.owner'
  return (
    <div className={css.teamDetail}>
      <h3 className={css.teamDetailTitle}>{task.subject || task.id}</h3>
      <div className={css.teamFacts}>
        <span className={css.teamFactLabel}>{t('team.status')}</span>
        <span className={css.teamFactValue}>
          <span
            className={css.teamStatusPill}
            data-status={task.status}
            data-blocked={blocked ? 'true' : undefined}
          >
            <span
              className={css.teamDot}
              data-status={task.status}
              data-blocked={blocked ? 'true' : undefined}
              aria-hidden="true"
            />
            {statusLabel(task, t)}
          </span>
        </span>
        <span className={css.teamFactLabel}>{t(ownerKey)}</span>
        <span className={css.teamFactValue}>{owner || t('team.unowned')}</span>
        <span className={css.teamFactLabel}>{t('team.taskId')}</span>
        <span className={css.teamFactValue}><span className={css.teamToken}>{task.id}</span></span>
        {task.blockedBy.length > 0 && (
          <>
            <span className={css.teamFactLabel}>{t('team.blockedBy')}</span>
            <span className={css.teamFactValue}>
              <span className={css.teamTokens}>
                {task.blockedBy.map((id) => <span key={id} className={css.teamToken}>{id}</span>)}
              </span>
            </span>
          </>
        )}
        {task.writeScopes.length > 0 && (
          <>
            <span className={css.teamFactLabel}>{t('team.writeScopes')}</span>
            <span className={css.teamFactValue}>
              <span className={css.teamTokens}>
                {task.writeScopes.map((scope) => <span key={scope} className={css.teamToken}>{scope}</span>)}
              </span>
            </span>
          </>
        )}
      </div>
      {task.description && (
        <div className={css.teamDetailSection}>
          <div className={css.teamSectionLabel}>{t('team.description')}</div>
          <TaskDescription text={task.description} t={t} />
        </div>
      )}
      {task.insights.length > 0 && (
        <div className={css.teamDetailSection}>
          <div className={css.teamSectionLabel}>
            {t('team.memory')}
            {task.memoryCount > 0 && <span className={css.sectionCount}>{task.memoryCount}</span>}
          </div>
          <ul className={css.teamMemory}>
            {task.insights.map((insight) => (
              <li key={insight.id} className={css.teamMemoryItem}>
                <span className={css.kindBadge}>{insightKindLabel(insight.kind, t)}</span>
                <span className={css.teamMemoryTitle}>{insight.title || insight.id}</span>
              </li>
            ))}
            {task.memoryTruncated && (
              <li className={css.teamMemoryMore}>
                {t('team.memoryCount', { count: task.memoryCount })}
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  )
}

export function TeamViewPage({ team, t, syncing, onSwitch, onArchive }: TeamViewPageProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null)
  const [detailId, setDetailId] = useState<string | null>(null)

  // 刷新后任务可能被删/被过滤；不要把展开或详情状态留在一个已经不存在的 id 上。
  useEffect(() => {
    if (!expandedId || !team?.tasks.some((task) => task.id === expandedId)) setExpandedId(null)
  }, [team, expandedId])
  useEffect(() => {
    if (!detailId || !team?.tasks.some((task) => task.id === detailId)) setDetailId(null)
  }, [team, detailId])

  if (!team || !team.available) {
    return (
      <div className={css.emptyState}>
        <p className={css.emptyTitle}>{t('team.empty')}</p>
        <p className={css.emptyDesc}>{t('team.empty-desc')}</p>
      </div>
    )
  }

  const detailTask = detailId ? team.tasks.find((task) => task.id === detailId) ?? null : null
  const actionsBlocked = !team.enabled || team.degraded

  return (
    <div className={css.teamPage}>
      {!team.enabled && <div className={css.notice}>{t('team.disabled')}</div>}
      {team.degraded && <div className={css.notice}>{t('team.degraded')}</div>}

      <div className={css.taskList}>
        {team.tasks.map((task) => {
          const expanded = expandedId === task.id
          const blocked = task.status === 'pending' && !task.ready
          return (
            <article
              key={task.id}
              className={`${css.card}${task.current ? ` ${css.cardBound}` : ''}`}
              data-team-task={task.id}
            >
              <button
                type="button"
                className={css.cardHead}
                aria-expanded={expanded}
                onClick={() => setExpandedId(expanded ? null : task.id)}
              >
                <span className={css.cardTitleRow}>
                  <span
                    className={css.teamDot}
                    data-status={task.status}
                    data-blocked={blocked ? 'true' : undefined}
                    aria-hidden="true"
                  />
                  {task.current && <span className={css.boundBadge}>{t('team.current')}</span>}
                  <span className={css.cardTitle}>{task.subject || task.id}</span>
                </span>
                <span className={css.cardMeta}>
                  <span className={css.chevron} aria-hidden="true">
                    {expanded ? <IconChevronUpOutline14 /> : <IconChevronDownOutline14 />}
                  </span>
                </span>
              </button>

              {expanded && (
                <div className={css.cardBody}>
                  <div className={css.teamActions}>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={actionsBlocked || task.current || syncing}
                      onClick={() => void onSwitch(task.id)}
                    >
                      {t('task.switch')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setDetailId(task.id)}
                    >
                      {t('team.details')}
                    </Button>
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={actionsBlocked || syncing}
                      onClick={() => void onArchive(task.id)}
                    >
                      {t('task.archive')}
                    </Button>
                  </div>
                </div>
              )}
            </article>
          )
        })}
      </div>

      {detailTask && (
        <Modal
          open
          onClose={() => setDetailId(null)}
          title={t('team.detailsTitle')}
          closeLabel={t('team.closeDetails')}
          className={css.teamDetailDialog}
        >
          <TaskDetail key={detailTask.id} task={detailTask} t={t} />
        </Modal>
      )}
    </div>
  )
}
