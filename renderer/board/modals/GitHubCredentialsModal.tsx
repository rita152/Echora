import { useEffect, useRef } from 'react';
import { X } from 'lucide-react';
import { trapDialogTab } from '../../focus.js';
import { GitHubAccountPanel } from '../../GitHubAccountPanel.js';
import '../board-views.css';

interface GitHubCredentialsModalProps {
  cwd: string | null;
  onClose(): void;
  onSaved(): void;
}

export function GitHubCredentialsModal({
  cwd,
  onClose,
  onSaved,
}: GitHubCredentialsModalProps) {
  const dialogRef = useRef<HTMLElement>(null);

  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [onClose]);

  return (
    <div
      className="board-modal-overlay"
      role="presentation"
      onPointerDown={event => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="board-modal ghm-dialog"
        role="dialog"
        aria-modal="true"
        aria-label="GitHub 账号与凭据配置"
        onKeyDown={event => {
          trapDialogTab(
            event,
            dialogRef.current,
            'button:not([disabled]), input:not([disabled]), select:not([disabled])',
          );
        }}
      >
        <header className="board-modal-header">
          <div style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
            <strong>GitHub 账号与凭据配置</strong>
            {cwd ? (
              <span className="ghm-subtitle truncate" title={cwd}>
                配置后自动同步本地仓库的开源 / 私有 Issue 与 PR
              </span>
            ) : null}
          </div>
          <button
            type="button"
            className="board-icon-btn"
            aria-label="关闭"
            onClick={onClose}
          >
            <X size={15} />
          </button>
        </header>

        <div className="board-modal-body">
          <GitHubAccountPanel
            defaultHost="github.com"
            onUpdated={onSaved}
          />
        </div>
      </section>
    </div>
  );
}
