import { useEffect, useRef, useState, type KeyboardEvent } from 'react';

interface Props {
  efforts: readonly string[];
  labels: readonly string[];
  index: number;
  onChange(index: number): void;
}

const THUMB_DIAMETER = 28;
const THUMB_RADIUS = THUMB_DIAMETER / 2;

function stepPositionExpr(position: number, max: number): string {
  if (max <= 0) return '50%';
  const ratio = position / max;
  return `calc(${THUMB_RADIUS}px + (100% - ${THUMB_DIAMETER}px) * ${ratio})`;
}

export function ModelPowerSlider({ efforts, labels, index, onChange }: Props) {
  const [dragging, setDragging] = useState(false);
  const active = useRef(false);
  const innerRef = useRef<HTMLDivElement>(null);
  const onChangeRef = useRef(onChange);
  const safeIndexRef = useRef(0);
  const max = Math.max(0, efforts.length - 1);
  const safeIndex = Math.min(Math.max(0, index), max);

  onChangeRef.current = onChange;
  safeIndexRef.current = safeIndex;

  function choose(next: number) {
    const bounded = Math.min(Math.max(next, 0), max);
    if (bounded !== safeIndexRef.current) {
      safeIndexRef.current = bounded;
      onChangeRef.current(bounded);
    }
  }

  function stepFromClientX(clientX: number): number {
    const rect = innerRef.current?.getBoundingClientRect();
    if (!rect || max <= 0) return 0;
    const usable = Math.max(1, rect.width - THUMB_DIAMETER);
    const ratio = (clientX - rect.left - THUMB_RADIUS) / usable;
    return Math.round(Math.min(Math.max(ratio, 0), 1) * max);
  }

  useEffect(() => {
    function move(event: PointerEvent) {
      if (!active.current) return;
      choose(stepFromClientX(event.clientX));
    }
    function release() {
      if (!active.current) return;
      active.current = false;
      setDragging(false);
    }
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', release);
    window.addEventListener('pointercancel', release);
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', release);
      window.removeEventListener('pointercancel', release);
    };
  }, [max]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowDown') {
      choose(safeIndex - 1);
    } else if (event.key === 'ArrowRight' || event.key === 'ArrowUp') {
      choose(safeIndex + 1);
    } else if (event.key === 'Home') {
      choose(0);
    } else if (event.key === 'End') {
      choose(max);
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
  }

  const thumbLeft = stepPositionExpr(safeIndex, max);
  const rangeWidth = safeIndex > 0 ? stepPositionExpr(safeIndex, max) : '0px';

  return (
    <div
      className="model-power-slider"
      role="slider"
      tabIndex={0}
      aria-label="推理强度"
      aria-valuemin={0}
      aria-valuemax={max}
      aria-valuenow={safeIndex}
      aria-valuetext={labels[safeIndex] ?? efforts[safeIndex] ?? ''}
      data-dragging={dragging}
      onKeyDown={handleKeyDown}
    >
      <div ref={innerRef} className="model-power-slider-inner">
        <div className="model-power-track">
          <span
            className="model-power-range"
            data-active={safeIndex > 0 ? 'true' : undefined}
            style={{ width: rangeWidth }}
          />
          {efforts.map((_, tickIndex) => (
            <span
              key={tickIndex}
              className="model-power-tick"
              data-selected={tickIndex <= safeIndex}
              data-current={tickIndex === safeIndex ? 'true' : undefined}
              style={{ left: stepPositionExpr(tickIndex, max) }}
            />
          ))}
        </div>
        <span className="model-power-thumb" style={{ left: thumbLeft }} />
        {efforts.map((_, hitIndex) => {
          let left: string;
          let width: string;
          if (max <= 0) {
            left = '0%';
            width = '100%';
          } else if (hitIndex === 0) {
            left = '0px';
            width = `calc(${THUMB_RADIUS}px + (100% - ${THUMB_DIAMETER}px) * ${0.5 / max})`;
          } else if (hitIndex === max) {
            left = `calc(${THUMB_RADIUS}px + (100% - ${THUMB_DIAMETER}px) * ${(max - 0.5) / max})`;
            width = `calc(${THUMB_RADIUS}px + (100% - ${THUMB_DIAMETER}px) * ${0.5 / max})`;
          } else {
            left = `calc(${THUMB_RADIUS}px + (100% - ${THUMB_DIAMETER}px) * ${(hitIndex - 0.5) / max})`;
            width = `calc((100% - ${THUMB_DIAMETER}px) * ${1 / max})`;
          }
          return (
            <button
              key={hitIndex}
              type="button"
              tabIndex={-1}
              className="model-power-step"
              aria-label={labels[hitIndex] ?? efforts[hitIndex]}
              style={{ left, width }}
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.stopPropagation();
                active.current = true;
                setDragging(true);
                choose(hitIndex);
              }}
              onPointerEnter={() => {
                if (active.current) choose(hitIndex);
              }}
            />
          );
        })}
      </div>
    </div>
  );
}
