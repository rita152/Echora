import type { BoardColumn } from '../../desktop/contracts.js';
import { Icon } from '../Icon.js';

export function BoardStatusGlyph({
  column,
  size = 14,
  className = '',
}: {
  column: BoardColumn;
  size?: number;
  className?: string;
}) {
  if (column === 'draft') {
    return (
      <svg className={className} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true" style={{ color: 'var(--board-muted)' }}>
        <circle cx="7" cy="7" r="4.7" fill="none" stroke="currentColor" strokeWidth="1.6" strokeDasharray="2 2.2" />
      </svg>
    );
  }
  if (column === 'in_progress') {
    return (
      <svg className={className} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true" style={{ color: 'var(--board-progress)' }}>
        <circle cx="7" cy="7" r="5.5" fill="none" stroke="currentColor" strokeWidth="1.1" opacity=".4" />
        <path d="M7 1.5a5.5 5.5 0 0 1 0 11z" fill="currentColor" />
        <circle cx="7" cy="7" r="2" fill="currentColor" />
      </svg>
    );
  }
  if (column === 'needs_attention') {
    return (
      <svg className={className} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true" style={{ color: 'var(--board-amber)' }}>
        <path d="M7 1.6a5.4 5.4 0 1 0 0 10.8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
        <path d="M8.2 4.1l-1.5 2h2l-1.4 2.1" fill="none" stroke="currentColor" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (column === 'in_review') {
    return (
      <svg className={className} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true" style={{ color: 'var(--board-review)' }}>
        <circle cx="7" cy="7" r="5.2" fill="none" stroke="currentColor" strokeWidth="1.5" />
        <circle cx="7" cy="7" r="2.2" fill="currentColor" />
      </svg>
    );
  }
  return (
    <svg className={className} width={size} height={size} viewBox="0 0 14 14" aria-hidden="true" style={{ color: 'var(--board-blue)' }}>
      <circle cx="7" cy="7" r="6" fill="currentColor" />
      <path d="M4 7.2l1.8 1.8L10.2 4.6" fill="none" stroke="white" strokeWidth="1.35" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function BoardProviderGlyph({ provider, size = 13 }: { provider: string | null | undefined; size?: number }) {
  const normalized = provider?.toLowerCase() ?? '';
  const icon = normalized.includes('anthropic') || normalized.includes('claude')
    ? 'pr-file-claude'
    : normalized.includes('google') || normalized.includes('gemini')
      ? 'auto-review-info'
      : normalized.includes('xai') || normalized.includes('grok')
        ? 'model-fast'
        : normalized.includes('local')
          ? 'local'
          : 'codex';
  return <Icon name={icon} size={size} />;
}

export function BoardSegmentedControl<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange(value: T): void;
}) {
  return (
    <div className="board-segmented" role="radiogroup" aria-label={label}>
      {options.map(option => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          className={value === option.value ? 'selected' : ''}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function extractModelProvider(model: { provider?: string } | string | null | undefined): string | null {
  if (!model) return null;
  if (typeof model === 'object') return model.provider ?? null;
  const idx = model.indexOf('/');
  return idx > 0 ? model.slice(0, idx) : model;
}
