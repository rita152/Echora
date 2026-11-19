import type { CSSProperties } from 'react';

export function Icon({
  name,
  size = 16,
  className = '',
}: {
  name: string;
  size?: number;
  className?: string;
}) {
  return (
    <span
      aria-hidden="true"
      className={`reference-icon ${className}`}
      style={
        {
          width: size,
          height: size,
          '--icon-source': `url("${new URL(`reference/icons/${name}.svg`, window.location.href).href}")`,
        } as CSSProperties
      }
    />
  );
}
