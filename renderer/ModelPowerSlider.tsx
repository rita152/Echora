import { useEffect, useRef, useState } from 'react';

interface Props {
  efforts: readonly string[];
  labels: readonly string[];
  index: number;
  onChange(index: number): void;
}

const maxParticles = [
  [50, 17, 0.62, 0.41, 3102],
  [87, 17, 0.74, 0.53, 2843],
  [72, 17, 0.95, 0.84, 1352],
  [60, 8, 0.60, 0.90, 1607],
  [48, 15, 0.63, 0.99, 1738],
  [56, 11, 0.62, 0.72, 1967],
  [18, 12, 0.52, 0.79, 2066],
  [42, 11, 0.68, 0.99, 1660],
  [29, 12, 0.58, 0.76, 2481],
  [49, 13, 0.56, 0.70, 1577],
  [90, 12, 0.85, 0.62, 2675],
  [8, 5, 0.52, 0.89, 2156],
  [13, 14, 0.76, 0.77, 1553],
  [55, 14, 0.56, 0.88, 1863],
] as const;

export function ModelPowerSlider({ efforts, labels, index, onChange }: Props) {
  const [dragging, setDragging] = useState(false);
  const active = useRef(false);
  const max = Math.max(0, efforts.length - 1);
  const safeIndex = Math.min(Math.max(0, index), max);
  const step = efforts.length > 1 ? (230 - 26) / (efforts.length - 1) : 0;
  const center = (position: number) =>
    efforts.length > 1 ? 13 + step * position : 115;
  const thumbCenter = center(safeIndex);
  const ultra = efforts[safeIndex] === 'ultra';

  useEffect(() => {
    function release() {
      active.current = false;
      setDragging(false);
    }
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, []);

  function choose(next: number) {
    const bounded = Math.min(Math.max(next, 0), max);
    if (bounded !== safeIndex) onChange(bounded);
  }

  return <div
    className="model-power-slider"
    role="slider"
    aria-label="推理强度"
    aria-valuemin={0}
    aria-valuemax={max}
    aria-valuenow={safeIndex}
    aria-valuetext={labels[safeIndex] ?? efforts[safeIndex] ?? ''}
    data-dragging={dragging}
    data-ultra={ultra}
  >
    <div className="model-power-slider-inner">
      <div className="model-power-track">
        <span className="model-power-range" style={{ width: thumbCenter }} />
        {ultra && <span className="model-power-ultra-range" />}
        {ultra && <span className="model-power-particles" aria-hidden="true">
          {maxParticles.map(([position, top, scale, opacity, duration], particleIndex) =>
            <i key={particleIndex} style={{
              left: `${position}%`,
              top,
              opacity,
              scale: String(scale),
              animationDuration: `${duration}ms`,
              animationDelay: `${ultra ? -duration * ((particleIndex + 1) / maxParticles.length) : -duration * (duration - particleIndex * 103) / duration}ms`,
            }} />,
          )}
        </span>}
        {efforts.map((_, tickIndex) => {
          const selected = tickIndex <= safeIndex;
          const hidden = ultra;
          return <span key={tickIndex} className="model-power-tick"
            data-selected={selected} data-hidden={hidden}
            style={{ left: center(tickIndex) }} />;
        })}
      </div>
      <span className="model-power-thumb" style={{ left: thumbCenter }} />
      {efforts.map((_, hitIndex) => {
        const left = hitIndex === 0 ? 0 : center(hitIndex) - step / 2;
        const right = hitIndex === max ? 230 : center(hitIndex) + step / 2;
        return <button key={hitIndex} type="button" tabIndex={-1}
          className="model-power-step" aria-label={labels[hitIndex] ?? efforts[hitIndex]}
          style={{ left, width: right - left }}
          onPointerDown={event => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            active.current = true;
            setDragging(true);
            choose(hitIndex);
          }}
          onPointerEnter={() => {
            if (active.current) choose(hitIndex);
          }} />;
      })}
    </div>
  </div>;
}
