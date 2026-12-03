import { useId } from 'react';
import type { AgentHarnessId } from '../src/domain.js';

export interface HarnessBrandIconProps {
  harness: AgentHarnessId;
  size?: number;
  className?: string;
}

/**
 * Crisp inline brand marks for each supported Agent harness.
 * Tuned for 13px–18px rendering in both light and dark Echora themes.
 */
export function HarnessBrandIcon({ harness, size = 16, className = '' }: HarnessBrandIconProps) {
  const uid = useId().replace(/[^a-zA-Z0-9_-]/g, '');
  const cls = className ? `harness-brand-icon ${className}` : 'harness-brand-icon';

  switch (harness) {
    case 'codex':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="currentColor"
          aria-hidden="true"
          className={cls}
          data-harness-icon="codex"
        >
          <path d="M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.872zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z" />
        </svg>
      );

    case 'claude-code':
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          data-harness-icon="claude-code"
        >
          <g stroke="#D97757" strokeWidth="1.95" strokeLinecap="round">
            <line x1="12" y1="2.4" x2="12" y2="9.6" />
            <line x1="12" y1="14.4" x2="12" y2="21.6" />
            <line x1="2.4" y1="12" x2="9.6" y2="12" />
            <line x1="14.4" y1="12" x2="21.6" y2="12" />
            <line x1="5.2" y1="5.2" x2="10.2" y2="10.2" />
            <line x1="13.8" y1="13.8" x2="18.8" y2="18.8" />
            <line x1="18.8" y1="5.2" x2="13.8" y2="10.2" />
            <line x1="10.2" y1="13.8" x2="5.2" y2="18.8" />
            <line x1="8.3" y1="3.4" x2="11.1" y2="9.9" />
            <line x1="15.7" y1="20.6" x2="12.9" y2="14.1" />
            <line x1="20.6" y1="8.3" x2="14.1" y2="11.1" />
            <line x1="3.4" y1="15.7" x2="9.9" y2="12.9" />
          </g>
          <circle cx="12" cy="12" r="2.2" fill="#D97757" />
        </svg>
      );

    case 'antigravity': {
      const gradId = `ag-grad-${uid}`;
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          data-harness-icon="antigravity"
        >
          <defs>
            <linearGradient id={gradId} x1="4" y1="20" x2="20" y2="3" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#3B82F6" />
              <stop offset="55%" stopColor="#6366F1" />
              <stop offset="100%" stopColor="#38BDF8" />
            </linearGradient>
          </defs>
          <path
            d="M12 2.75C10.55 2.75 9.65 3.65 8.82 5.38L3.7 16.95C3.04 18.42 3.84 20.1 5.42 20.1C6.55 20.1 7.36 19.44 8.05 18.25C9.04 16.56 10.35 15.1 12 15.1C13.65 15.1 14.96 16.56 15.95 18.25C16.64 19.44 17.45 20.1 18.58 20.1C20.16 20.1 20.96 18.42 20.3 16.95L15.18 5.38C14.35 3.65 13.45 2.75 12 2.75ZM12 7.55L14.55 13.3C13.78 12.78 12.92 12.48 12 12.48C11.08 12.48 10.22 12.78 9.45 13.3L12 7.55Z"
            fill={`url(#${gradId})`}
          />
        </svg>
      );
    }

    case 'pi': {
      const gradId = `pi-grad-${uid}`;
      return (
        <svg
          width={size}
          height={size}
          viewBox="0 0 24 24"
          fill="none"
          aria-hidden="true"
          className={cls}
          data-harness-icon="pi"
        >
          <defs>
            <linearGradient id={gradId} x1="4" y1="6" x2="19" y2="19" gradientUnits="userSpaceOnUse">
              <stop offset="0%" stopColor="#A855F7" />
              <stop offset="100%" stopColor="#6366F1" />
            </linearGradient>
          </defs>
          <path
            d="M4.5 7.25H19.5M9.2 7.25V18.25M15.1 7.25V16.1C15.1 17.55 15.95 18.35 17.35 18.35C18.05 18.35 18.65 18.12 19.1 17.75"
            stroke={`url(#${gradId})`}
            strokeWidth="2.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      );
    }
  }
}
