import { useEffect, useRef, useState } from 'react';
import { Loader2, Play, Plus, X } from 'lucide-react';
import type { BoardItemRecord } from '../../../desktop/contracts.js';
import { trapDialogTab } from '../../focus.js';
import type { SidebarProject } from '../../sidebar-state.js';
import '../board-views.css';

interface CreateTaskModalProps {
  projects: readonly SidebarProject[];
  defaultProjectId: string | null;
  clientId?: string;
  onClose(): void;
  onCreated(item: BoardItemRecord, dispatched: boolean): void;
}

export function CreateTaskModal({
  projects,
  defaultProjectId,
  clientId = 'desktop',
  onClose,
  onCreated,
}: CreateTaskModalProps) {
  const initialProject = defaultProjectId
    ?? projects[0]?.id
    ?? null;

  const [projectId, setProjectId] = useState<string | null>(initialProject);
  const [title, setTitle] = useState('');
  const [notes, setNotes] = useState('');
  const [environment, setEnvironment] = useState<'local' | 'worktree'>('local');
  const [branchName, setBranchName] = useState('');
  const [submittingMode, setSubmittingMode] = useState<'queue' | 'dispatch' | null>(null);
  const [error, setError] = useState<string | null>(null);

  const dialogRef = useRef<HTMLElement>(null);
  const titleInputRef = useRef<HTMLInputElement>(null);

  const selectedProject = projects.find(entry => entry.id === projectId) ?? null;

  useEffect(() => {
    window.requestAnimationFrame(() => titleInputRef.current?.focus());
  }, []);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && !submittingMode) {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose, submittingMode]);

  async function submit(dispatchNow: boolean) {
    const cleanTitle = title.trim();
    const cleanNotes = notes.trim();
    if (!cleanTitle || submittingMode) return;

    if (dispatchNow && environment === 'worktree' && !selectedProject?.hasSources) {
      setError('使用隔离 Worktree 执行时，请先选择一个关联了代码仓库的项目。');
      return;
    }

    setSubmittingMode(dispatchNow ? 'dispatch' : 'queue');
    setError(null);
    try {
      const promptText = cleanNotes
        ? `${cleanTitle}\n\n${cleanNotes}`
        : cleanTitle;
      const draftConfig = {
        prompt: promptText,
        environment,
        ...(environment === 'worktree' && branchName.trim()
          ? { worktreeMode: 'create' as const, branchName: branchName.trim() }
          : {}),
      };

      const created = await window.echora.request<BoardItemRecord>('POST', '/board/items', {
        projectId,
        title: cleanTitle,
        notes: cleanNotes,
        draftConfig,
      });

      if (!dispatchNow) {
        onCreated(created, false);
        onClose();
        return;
      }

      const dispatched = await window.echora.dispatchBoardItem(created.id, {
        clientId,
        title: cleanTitle,
        ...(selectedProject?.path ? { cwd: selectedProject.path } : {}),
        projectId,
        prompt: promptText,
        environment,
        ...(environment === 'worktree'
          ? {
              worktreeMode: 'create',
              ...(branchName.trim() ? { branchName: branchName.trim() } : {}),
            }
          : {}),
      });

      onCreated(dispatched.item, true);
      onClose();
    } catch (cause) {
      setError(String(cause));
    } finally {
      setSubmittingMode(null);
    }
  }

  const canSubmit = Boolean(title.trim()) && submittingMode === null;

  return (
    <div
      className="board-modal-overlay"
      role="presentation"
      onPointerDown={event => {
        if (event.target === event.currentTarget && !submittingMode) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="board-modal ctm-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="新建任务"
        onKeyDown={event => {
          trapDialogTab(
            event,
            dialogRef.current,
            'button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), summary',
          );
          if ((event.metaKey || event.ctrlKey) && event.key === 'Enter' && canSubmit) {
            event.preventDefault();
            void submit(true);
          }
        }}
      >
        <header className="board-modal-header">
          <strong>新建任务</strong>
          <button
            type="button"
            className="board-icon-btn"
            aria-label="关闭"
            disabled={submittingMode !== null}
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </header>

        <div className="board-modal-body">
          {projects.length > 1 ? (
            <div className="ctm-project-row">
              <span style={{ fontSize: 12, color: 'var(--board-muted)' }}>所属项目</span>
              <select
                className="ctm-project-select"
                aria-label="所属项目"
                value={projectId ?? ''}
                disabled={submittingMode !== null}
                onChange={event => setProjectId(event.target.value || null)}
              >
                <option value="">不限项目</option>
                {projects.map(project => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
            </div>
          ) : selectedProject ? (
            <div className="ctm-project-row">
              <span className="qb-project-chip">{selectedProject.name}</span>
            </div>
          ) : null}

          <input
            ref={titleInputRef}
            type="text"
            className="ctm-title-input"
            aria-label="任务标题"
            placeholder="要让 Agent 完成什么？"
            value={title}
            disabled={submittingMode !== null}
            onChange={event => setTitle(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && canSubmit) {
                event.preventDefault();
                void submit(false);
              }
            }}
          />

          <textarea
            className="ctm-notes-input"
            aria-label="详细说明"
            placeholder="详细说明（可选）"
            value={notes}
            disabled={submittingMode !== null}
            onChange={event => setNotes(event.target.value)}
          />

          <details className="ctm-advanced">
            <summary>高级选项</summary>
            <div className="ctm-advanced-body">
              <div className="board-segmented" role="radiogroup" aria-label="执行环境">
                <button
                  type="button"
                  role="radio"
                  aria-checked={environment === 'local'}
                  className={environment === 'local' ? 'selected' : ''}
                  onClick={() => setEnvironment('local')}
                >
                  当前工作区
                </button>
                <button
                  type="button"
                  role="radio"
                  aria-checked={environment === 'worktree'}
                  className={environment === 'worktree' ? 'selected' : ''}
                  onClick={() => setEnvironment('worktree')}
                >
                  隔离 Worktree
                </button>
              </div>

              {environment === 'worktree' ? (
                <label className="board-field">
                  <span>分支名称（可选）</span>
                  <input
                    type="text"
                    placeholder="留空自动生成分支名"
                    value={branchName}
                    disabled={submittingMode !== null}
                    onChange={event => setBranchName(event.target.value)}
                  />
                </label>
              ) : null}
            </div>
          </details>

          {error ? (
            <div className="ctm-error" role="alert">
              {error}
            </div>
          ) : null}
        </div>

        <footer className="board-modal-footer">
          <button
            type="button"
            className="board-secondary-btn"
            disabled={submittingMode !== null}
            onClick={onClose}
          >
            取消
          </button>
          <button
            type="button"
            className="board-secondary-btn"
            disabled={!canSubmit}
            onClick={() => void submit(false)}
          >
            {submittingMode === 'queue' ? (
              <Loader2 size={13} className="qb-spin" />
            ) : (
              <Plus size={13} />
            )}
            <span>加入队列</span>
          </button>
          <button
            type="button"
            className="board-primary-btn"
            disabled={!canSubmit}
            onClick={() => void submit(true)}
          >
            {submittingMode === 'dispatch' ? (
              <Loader2 size={13} className="qb-spin" />
            ) : (
              <Play size={12} />
            )}
            <span>立即交给 Agent</span>
          </button>
        </footer>
      </section>
    </div>
  );
}
