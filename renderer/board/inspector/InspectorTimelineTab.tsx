import type { BoardItemSnapshot, ScheduledTaskRecord } from '../../../desktop/contracts.js';
import { BOARD_ATTENTION_LABELS, formatBoardRelativeTime } from '../board-model.js';

export function InspectorTimelineTab({
  item,
  schedules,
}: {
  item: BoardItemSnapshot;
  schedules: readonly ScheduledTaskRecord[];
}) {
  const linkedSchedule = item.scheduleId ? schedules.find(s => s.id === item.scheduleId) ?? null : null;

  const events: Array<{ id: string; time: string; title: string; detail?: string }> = [
    {
      id: 'created',
      time: item.createdAt,
      title: '任务创建',
      detail: item.scheduleId ? '由定时任务自动触发创建' : item.synthetic ? '自动从活动会话关联' : '手动创建卡片',
    },
  ];

  if (item.latestTask) {
    events.push({
      id: `task-${item.latestTask.id}`,
      time: item.latestTask.finishedAt ?? item.latestTask.createdAt,
      title: `最近执行：${item.latestTask.status}`,
      detail: item.latestTask.error ?? item.latestTask.title,
    });
  }

  if (item.reviewSeenAt) {
    events.push({
      id: 'review-seen',
      time: item.reviewSeenAt,
      title: '已审阅标记',
    });
  }

  if (item.githubLink?.syncedAt) {
    events.push({
      id: `gh-${item.githubLink.id}`,
      time: item.githubLink.syncedAt,
      title: item.githubLink.prNumber != null
        ? `GitHub PR #${item.githubLink.prNumber} (${item.githubLink.prState})`
        : `GitHub Issue #${item.githubLink.issueNumber}`,
      detail: item.githubLink.prReviewDecision ?? undefined,
    });
  }

  if (item.latestSync) {
    events.push({
      id: `sync-${item.latestSync.id}`,
      time: item.latestSync.createdAt,
      title: `跨设备同步 (${item.latestSync.sourcePlatform} → ${item.latestSync.targetPlatform})`,
      detail: `Commit ${item.latestSync.targetCommit.slice(0, 8)} · 验证 ${item.latestSync.verifyStatus}`,
    });
  }

  if (linkedSchedule?.lastRunAt) {
    events.push({
      id: `sched-${linkedSchedule.id}`,
      time: linkedSchedule.lastRunAt,
      title: `关联定时任务：${linkedSchedule.title}`,
      detail: `最近触发状态：${linkedSchedule.lastRunStatus ?? '未知'}`,
    });
  }

  if (item.completedAt) {
    events.push({
      id: 'completed',
      time: item.completedAt,
      title: '标记为已完成',
    });
  }

  events.sort((a, b) => b.time.localeCompare(a.time));

  return (
    <>
      {item.attentionReasons.length > 0 ? (
        <div className="board-section-card">
          <h4>当前注意力信号</h4>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
            {item.attentionReasons.map(reason => (
              <span key={reason} className="board-pill tone-warning">{BOARD_ATTENTION_LABELS[reason]}</span>
            ))}
          </div>
        </div>
      ) : null}

      <div className="board-section-card">
        <h4>生命周期动态</h4>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          {events.map(ev => (
            <div key={ev.id} style={{ borderLeft: '2px solid var(--board-border)', paddingLeft: 10 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
                <strong>{ev.title}</strong>
                <span style={{ color: 'var(--board-muted)', fontSize: 11 }}>{formatBoardRelativeTime(ev.time)}</span>
              </div>
              {ev.detail ? (
                <div style={{ fontSize: 11, color: 'var(--board-muted)', marginTop: 2 }}>{ev.detail}</div>
              ) : null}
            </div>
          ))}
        </div>
      </div>
    </>
  );
}
