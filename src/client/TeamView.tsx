/**
 * 只读团队页：一个团队一张页，展开后是宿主共享任务板的任务行。
 *
 * 这一页不提供任何写操作：任务状态、owner、依赖都在 DSH 的共享任务板上维护；
 * 插件这里只把宿主任务与本地任务记忆拼在一起，方便“看现在团队在干什么、哪条任务有记忆”。
 */
import { useEffect, useState } from 'react'
import { IconChevronDownOutline14, IconChevronUpOutline14 } from './icons.ts'
import type { Translator } from './i18n.ts'
import type { TeamTaskRow, TeamViewData } from './task-data-store.ts'
import { insightKindLabel } from './kind-label.js'
import { timeAgo } from '../util/relative-time.js'
import css from './TaskPanel.module.css'

interface TeamViewPageProps {
  team: TeamViewData | null
  t: Translator
}

function statusLabel(task: TeamTaskRow, t: Translator): string {
  return t(`team.status.${task.status}`)
}

function ownerLabel(task: TeamTaskRow, t: Translator): string {
  if (task.ownerName) return task.ownerName
  if (task.lastOwnerName) return `${t('team.lastOwner')}: ${task.lastOwnerName}`
  return t('team.unowned')
}

export function TeamViewPage({ team, t }: TeamViewPageProps) {
  const [expandedId, setExpandedId] = useState<string | null>(null)

  // 刷新后任务可能被删/被过滤；不要把展开态留在一个已经不存在的 id 上。
  useEffect(() => {
    if (!expandedId || !team?.tasks.some((task) => task.id === expandedId)) setExpandedId(null)
  }, [team, expandedId])

  if (!team || !team.available) {
    return (
      <div className={css.emptyState}>
        <p className={css.emptyTitle}>{t('team.empty')}</p>
        <p className={css.emptyDesc}>{t('team.empty-desc')}</p>
      </div>
    )
  }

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
                  {task.memoryCount > 0 && (
                    <span className={css.progressText}>{t('team.memoryCount', { count: task.memoryCount })}</span>
                  )}
                  {task.lastActiveAt && <span className={css.updated}>{timeAgo(task.lastActiveAt, '')}</span>}
                  <span className={css.chevron} aria-hidden="true">
                    {expanded ? <IconChevronUpOutline14 /> : <IconChevronDownOutline14 />}
                  </span>
                </span>
              </button>

              {expanded && (
                <div className={css.cardBody}>
                  {task.description && (
                    <div className={css.section}>
                      <div className={css.sectionLabel}>{t('team.description')}</div>
                      <p className={css.teamDescription}>{task.description}</p>
                    </div>
                  )}
                  <div className={css.teamMetaLine}>
                    <span>{statusLabel(task, t)}</span>
                    <span>·</span>
                    <span>{ownerLabel(task, t)}</span>
                    {task.lastActiveAt && (
                      <>
                        <span>·</span>
                        <span>{t('team.lastActive')}: {timeAgo(task.lastActiveAt, '')}</span>
                      </>
                    )}
                  </div>
                  {task.blockedBy.length > 0 && (
                    <div className={css.section}>
                      <div className={css.sectionLabel}>{t('team.blockedBy')}</div>
                      <div className={css.teamTokens}>
                        {task.blockedBy.map((id) => <span key={id} className={css.teamToken}>{id}</span>)}
                      </div>
                    </div>
                  )}
                  {task.writeScopes.length > 0 && (
                    <div className={css.section}>
                      <div className={css.sectionLabel}>{t('team.writeScopes')}</div>
                      <div className={css.teamTokens}>
                        {task.writeScopes.map((scope) => <span key={scope} className={css.teamToken}>{scope}</span>)}
                      </div>
                    </div>
                  )}
                  <div className={css.section}>
                    <div className={css.sectionLabel}>{t('team.memory')}</div>
                    {task.insights.length ? (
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
                    ) : (
                      <div className={css.teamMemoryEmpty}>{t('team.noMemory')}</div>
                    )}
                  </div>
                </div>
              )}
            </article>
          )
        })}
      </div>
    </div>
  )
}
