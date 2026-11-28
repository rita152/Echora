import { useEffect, useState } from 'react';
import type { BoardItemSnapshot, RemoteDeviceSummary, ScheduledTaskRecord } from '../../../desktop/contracts.js';
import { Icon } from '../../Icon.js';
import type { SidebarProject } from '../../sidebar-state.js';
import {
  BOARD_COLUMN_LABELS,
  BOARD_COLUMN_ORDER,
  BOARD_INSPECTOR_TABS,
  type BoardInspectorTab,
  type BoardLens,
} from '../board-model.js';
import { BoardSideChat } from './BoardSideChat.js';
import { InspectorChangesTab } from './InspectorChangesTab.js';
import { InspectorExecutionTab } from './InspectorExecutionTab.js';
import { InspectorOverviewTab } from './InspectorOverviewTab.js';
import { InspectorTimelineTab } from './InspectorTimelineTab.js';

export function BoardInspector({
  item,
  activeTab,
  projects,
  devices,
  schedules,
  clientId,
  onSelectTab,
  onClose,
  onUpdateItem,
  onDeleteItem,
  onDispatchItem,
  onStopTask,
  onOpenSession,
  onOpenChatDraft,
  onOpenLens,
  onOpenMergeDialog,
  onRefreshBoard,
  onCopyText,
  onToggleRetention,
  onNotify,
}: {
  item: BoardItemSnapshot;
  activeTab: BoardInspectorTab;
  projects: readonly SidebarProject[];
  devices: readonly RemoteDeviceSummary[];
  schedules: readonly ScheduledTaskRecord[];
  clientId: string;
  onSelectTab(tab: BoardInspectorTab): void;
  onClose(): void;
  onUpdateItem(id: string, patch: Record<string, unknown>): Promise<unknown>;
  onDeleteItem(item: BoardItemSnapshot): void;
  onDispatchItem(item: BoardItemSnapshot): Promise<void>;
  onStopTask?(taskId: string): Promise<void>;
  onOpenSession(sessionId: string): void;
  onOpenChatDraft?(draft: { projectId: string | null; title: string; text: string; images: [] }): Promise<void>;
  onOpenLens(lens: BoardLens, opts?: { worktreePath?: string; reviewTarget?: { cwd: string; kind: 'issue' | 'pullRequest'; number: number } }): void;
  onOpenMergeDialog(): void;
  onRefreshBoard(): Promise<void>;
  onCopyText(text: string, label: string): void;
  onToggleRetention(worktreePath: string, retained: boolean, deviceId?: string): Promise<void>;
  onNotify(msg: string, tone?: 'info' | 'error'): void;
}) {
  const [title, setTitle] = useState(item.title);

  useEffect(() => {
    setTitle(item.title);
  }, [item.id, item.title]);

  const currentStepIdx = BOARD_COLUMN_ORDER.indexOf(item.column);

  function saveTitle() {
    const trimmed = title.trim();
    if (!trimmed) {
      setTitle(item.title);
      return;
    }
    if (trimmed !== item.title) {
      void onUpdateItem(item.id, { title: trimmed }).catch(cause => onNotify(String(cause), 'error'));
    }
  }

  return (
    <aside className="board-inspector" aria-label={`任务详情：${item.title}`}>
      <header className="board-inspector-header">
        <div className="board-inspector-title-row">
          <textarea
            rows={2}
            aria-label="任务标题"
            value={title}
            onChange={e => setTitle(e.target.value)}
            onBlur={saveTitle}
            onKeyDown={e => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault();
                saveTitle();
                e.currentTarget.blur();
              } else if (e.key === 'Escape') {
                e.stopPropagation();
                setTitle(item.title);
                e.currentTarget.blur();
              }
            }}
          />
          <div style={{ display: 'flex', gap: 4, flex: 'none' }}>
            {item.sessionId ? (
              <button
                type="button"
                className="board-icon-btn"
                title="打开完整对话"
                aria-label="打开完整对话"
                onClick={() => onOpenSession(item.sessionId!)}
              >
                <Icon name="goal-summary" size={14} />
              </button>
            ) : null}
            <button
              type="button"
              className="board-icon-btn"
              title="删除任务"
              aria-label="删除任务"
              onClick={() => onDeleteItem(item)}
            >
              <Icon name="pr-menu-delete" size={14} />
            </button>
            <button
              type="button"
              className="board-icon-btn"
              title="关闭详情 (Esc)"
              aria-label="关闭详情"
              onClick={onClose}
            >
              <Icon name="close-dialog" size={14} />
            </button>
          </div>
        </div>

        <div className="board-stepper" aria-label="任务生命周期进度">
          {BOARD_COLUMN_ORDER.map((step, idx) => (
            <span
              key={step}
              className={`board-stepper-step ${idx === currentStepIdx ? 'is-current' : idx < currentStepIdx ? 'is-passed' : ''}`}
            >
              {BOARD_COLUMN_LABELS[step]}
            </span>
          ))}
        </div>
      </header>

      <nav className="board-inspector-tabs" role="tablist" aria-label="详情分区">
        {BOARD_INSPECTOR_TABS.map(tab => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={activeTab === tab.id}
            className={`board-inspector-tab ${activeTab === tab.id ? 'active' : ''}`}
            onClick={() => onSelectTab(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      <div className="board-inspector-body">
        {activeTab === 'overview' ? (
          <InspectorOverviewTab
            item={item}
            projects={projects}
            onUpdateItem={onUpdateItem}
            onDispatchItem={onDispatchItem}
            onStopTask={onStopTask}
            onOpenSession={onOpenSession}
            onOpenLens={onOpenLens}
            onOpenMergeDialog={onOpenMergeDialog}
            onSwitchTab={onSelectTab}
            onCopyText={onCopyText}
            onToggleRetention={onToggleRetention}
            onNotify={onNotify}
          />
        ) : activeTab === 'changes' ? (
          <InspectorChangesTab
            item={item}
            projects={projects}
            onRefreshBoard={onRefreshBoard}
            onOpenMergeDialog={onOpenMergeDialog}
            onAskAboutFile={prompt => {
              if (item.sessionId) {
                void window.echora.request(
                  'POST',
                  `/sessions/${encodeURIComponent(item.sessionId)}/prompts`,
                  { clientId, text: prompt },
                ).then(() => {
                  onNotify('已将审阅提问发送给当前任务会话。');
                }).catch(cause => onNotify(String(cause), 'error'));
              } else if (onOpenChatDraft) {
                void onOpenChatDraft({
                  projectId: item.projectId,
                  title: item.title,
                  text: prompt,
                  images: [],
                });
              }
            }}
            onNotify={onNotify}
          />
        ) : activeTab === 'execution' ? (
          <InspectorExecutionTab
            item={item}
            devices={devices}
            clientId={clientId}
            onOpenSession={onOpenSession}
            onRefreshBoard={onRefreshBoard}
            onNotify={onNotify}
          />
        ) : (
          <InspectorTimelineTab item={item} schedules={schedules} />
        )}
      </div>

      <BoardSideChat
        item={item}
        clientId={clientId}
        onOpenSession={onOpenSession}
        onOpenChatDraft={onOpenChatDraft}
        onRefreshBoard={onRefreshBoard}
        onNotify={onNotify}
      />
    </aside>
  );
}
