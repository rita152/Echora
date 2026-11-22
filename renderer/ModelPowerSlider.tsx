import { useEffect, useRef, useState } from 'react';

interface Props {
  efforts: readonly string[];
  labels: readonly string[];
  index: number;
  onChange(index: number): void;
}

export function ModelPowerSlider({ efforts, labels, index, onChange }: Props) {
  const [dragging, setDragging] = useState(false);
  const active = useRef(false);
  const max = Math.max(0, efforts.length - 1);
  const safeIndex = Math.min(Math.max(0, index), max);
  const step = efforts.length > 1 ? (230 - 26) / (efforts.length - 1) : 0;
  const center = (position: number) =>
    efforts.length > 1 ? 13 + step * position : 115;
  const thumbCenter = center(safeIndex);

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
  >
    <div className="model-power-slider-inner">
      <div className="model-power-track">
        <span className="model-power-range" style={{ width: thumbCenter }} />
        {efforts.map((_, tickIndex) =>
          <span key={tickIndex} className="model-power-tick"
            data-selected={tickIndex <= safeIndex}
            style={{ left: center(tickIndex) }} />,
        )}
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
