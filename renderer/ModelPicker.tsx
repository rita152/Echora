import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from './Icon';
import { ModelPowerSlider } from './ModelPowerSlider';
import './model-picker.css';
import './model-power-slider.css';

export interface PickerModel {
  provider: string;
  modelId: string;
  name: string;
  description: string;
  efforts: readonly string[];
  defaultEffort: string;
}

export interface PickerSelection {
  model: PickerModel | null;
  effort: string;
  explicit: boolean;
}

interface Props {
  models: readonly PickerModel[];
  defaultModel: PickerModel | null;
  selection: PickerSelection;
  custom: boolean;
  error: string | null;
  onChange(selection: PickerSelection): void;
  onOpen(): void;
}

const effortLabels: Record<string, string> = {
  off: '无', none: '无', minimal: '极低', low: '轻度', medium: '中', high: '高', xhigh: '极高',
  max: 'Max', ultra: 'Ultra',
};
const noEfforts: readonly string[] = [];
const windowMargin = 8;
const triggerGap = 10;

function modelLabel(name: string): string {
  if (!/^\s*gpt/i.test(name)) return name;
  const normalizedName = name.replace(/^(\s*)GPT\s+(?=\d)/i, '$1');
  const separator = /^\s*gpt-\d/i.test(normalizedName) ? ' ' : '-';
  let rest = normalizedName;
  let formatted = '';
  while (rest) {
    const startsWithWhitespace = /^\s/.test(rest);
    let splitAt = rest.length;
    for (let index = 1; index < rest.length; index += 1) {
      if (/\s/.test(rest.charAt(index)) !== startsWithWhitespace) {
        splitAt = index;
        break;
      }
    }
    const piece = rest.slice(0, splitAt);
    rest = rest.slice(splitAt);
    if (!piece.trim()) {
      formatted += piece;
      continue;
    }
    const joined = piece.split('-').map((word, index) => {
      if (/^gpt$/i.test(word)) return 'GPT';
      if (/^oai$/i.test(word)) return 'OAI';
      return index > 0 && word ? word.charAt(0).toUpperCase() + word.slice(1) : word;
    }).join(separator);
    formatted += joined.startsWith('GPT ') && /^GPT \d/.test(joined)
      ? `GPT-${joined.slice(4)}`
      : joined;
  }
  return /^gpt-/i.test(formatted) ? formatted.slice(4) : formatted;
}

type Control = 'models' | 'reset' | 'slider';

export function ModelPicker({ models, defaultModel, selection, custom, error, onChange, onOpen }: Props) {
  const [open, setOpen] = useState(false);
  const [showList, setShowList] = useState(false);
  const [focused, setFocused] = useState<number | null>(null);
  const [ultraWarning, setUltraWarning] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const warningTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const menuId = useId();
  const { model, effort, explicit } = selection;
  const efforts = model?.efforts ?? noEfforts;
  const effortIndex = Math.max(0, efforts.indexOf(effort));
  const effortText = effortLabels[effort] ?? (effort || '—');
  const modelText = model ? modelLabel(model.name) : custom ? '自定义' : '模型不可用';
  const list = showList || efforts.length < 2;
  const controls: Control[] = ['models'];
  if (explicit) controls.push('reset');
  controls.push('slider');
  const focusedControl = !list && focused !== null ? controls[focused] : undefined;
  const count = list ? (models.length ? models.length + 1 : 0) : controls.length;

  useEffect(() => () => clearTimeout(warningTimer.current), []);
  useLayoutEffect(() => {
    if (!open) return;
    const button = trigger.current!;
    const popup = menu.current!;
    function position() {
      const anchor = button.getBoundingClientRect();
      const bounds = popup.getBoundingClientRect();
      popup.style.left = `${Math.max(windowMargin, Math.min(anchor.left + (anchor.width - bounds.width) / 2, innerWidth - bounds.width - windowMargin))}px`;
      popup.style.top = `${Math.max(windowMargin, Math.min(anchor.top - triggerGap - bounds.height, innerHeight - bounds.height - windowMargin))}px`;
    }
    position();
    const resize = new ResizeObserver(position);
    resize.observe(button);
    resize.observe(popup);
    const composerArea = button.closest('.side-chat, .workspace');
    if (composerArea) resize.observe(composerArea);
    window.addEventListener('resize', position);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', position);
    };
  }, [open, list, modelText, effortText]);

  useLayoutEffect(() => {
    if (open) menu.current!.focus({ preventScroll: true });
  }, [open]);

  useLayoutEffect(() => {
    if (open && list && focused !== null) {
      menu.current?.querySelector(`[data-model-index="${focused}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [open, list, focused]);

  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (event.button === 0 && event.target instanceof Node
        && !trigger.current?.contains(event.target) && !menu.current?.contains(event.target)) close(false);
    }
    document.addEventListener('pointerdown', dismiss, true);
    return () => document.removeEventListener('pointerdown', dismiss, true);
  }, [open]);

  function clearWarning() {
    clearTimeout(warningTimer.current);
    setUltraWarning(false);
  }

  function close(restoreFocus = true) {
    clearWarning();
    setOpen(false);
    setShowList(false);
    if (restoreFocus) trigger.current?.focus({ preventScroll: true });
  }

  function openPicker(keyboard: boolean) {
    setShowList(false);
    setFocused(keyboard ? 0 : null);
    setOpen(true);
    onOpen();
  }

  function viewModels(visible: boolean, keyboard: boolean) {
    clearWarning();
    setShowList(visible);
    setFocused(keyboard ? 0 : null);
    menu.current?.focus({ preventScroll: true });
  }

  function chooseModel(index: number, keyboard: boolean) {
    const next = index === 0 ? defaultModel : models[index - 1];
    if (!next) return;
    const nextEffort = index > 0 && next.efforts.includes(effort) ? effort : next.defaultEffort;
    onChange({ model: next, effort: nextEffort, explicit: index > 0 });
    if (next.efforts.length < 2) close();
    else viewModels(false, keyboard);
  }

  function resetModel(keyboard: boolean) {
    if (!defaultModel) return;
    onChange({ model: defaultModel, effort: defaultModel.defaultEffort, explicit: false });
    viewModels(false, keyboard);
  }

  function chooseEffort(index: number) {
    const next = efforts[Math.min(Math.max(index, 0), efforts.length - 1)];
    if (!next || next === effort) return;
    clearWarning();
    if (next === 'ultra' && explicit) {
      setUltraWarning(true);
      warningTimer.current = setTimeout(() => setUltraWarning(false), 2000);
    }
    onChange({ ...selection, effort: next });
  }

  function handleMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    const key = event.key;
    if (key === 'Escape' || key === 'Tab') close();
    else if (count && key === 'ArrowDown') setFocused(focused === null ? 0 : (focused + 1) % count);
    else if (count && key === 'ArrowUp') setFocused(focused === null ? count - 1 : (focused + count - 1) % count);
    else if (count && key === 'Home') setFocused(0);
    else if (count && key === 'End') setFocused(count - 1);
    else if (!list && (key === 'ArrowLeft' || key === 'ArrowRight')) chooseEffort(effortIndex + (key === 'ArrowLeft' ? -1 : 1));
    else if (key === 'ArrowLeft' && showList && efforts.length >= 2) viewModels(false, focused !== null);
    else if ((key === 'Enter' || key === ' ') && focused !== null) {
      if (list) chooseModel(focused, true);
      else if (focusedControl === 'models') viewModels(true, true);
      else if (focusedControl === 'reset') resetModel(true);
    } else return;
    event.preventDefault();
    event.stopPropagation();
  }

  function modelRow(index: number, title: string, selected: boolean, entry?: PickerModel) {
    const duplicate = entry && models.some(item => item !== entry && modelLabel(item.name) === title);
    return (
      <button key={entry ? JSON.stringify([entry.provider, entry.modelId]) : 'default'}
        id={`${menuId}-model-${index}`} type="button" role="menuitemradio" aria-checked={selected}
        aria-label={duplicate ? `${title} (${entry.provider})` : title} tabIndex={-1}
        data-model-index={index} data-focused={focused === index}
        data-sidebar-tooltip={entry?.description || undefined} data-sidebar-tooltip-kind="project"
        className="model-picker-row" onMouseDown={event => event.preventDefault()}
        onClick={() => chooseModel(index, false)}>
        <span className="model-picker-row-label">
          <span>{title}</span>
          {index === 0 && <small>推荐模型组合</small>}
        </span>
        {selected && <Icon name="permission-check" />}
      </button>
    );
  }

  return <>
    <button ref={trigger} className="model-picker-trigger" type="button"
      aria-label="选择模型和思考强度" aria-haspopup="menu" aria-expanded={open} aria-controls={open ? menuId : undefined}
      onKeyDown={event => {
        if (!open && ['Enter', ' ', 'ArrowDown'].includes(event.key)) {
          event.preventDefault();
          event.stopPropagation();
          openPicker(true);
        }
      }}
      onClick={() => { if (open) close(); else openPicker(false); }}>
      <span className="model-picker-trigger-label">{modelText}</span>
      <span className="model-picker-trigger-effort">{effortText}</span>
      <Icon className="model-picker-trigger-chevron" name="chevron-down" size={12} />
    </button>
    {open && createPortal(
      <div ref={menu} id={menuId} className="model-picker-menu" role="menu" aria-label="选择模型和思考强度"
        aria-activedescendant={focused === null ? undefined : list ? (models.length ? `${menuId}-model-${focused}` : undefined) : `${menuId}-${focusedControl}`}
        tabIndex={-1} onKeyDown={handleMenuKey} onClick={event => event.stopPropagation()}>
        {list ? <div className="model-picker-models">
          <div className="model-picker-list-title">选择模型</div>
          {models.length ? <>
            {modelRow(0, '默认', !explicit)}
            {models.map((item, index) => modelRow(index + 1, modelLabel(item.name), explicit && model?.provider === item.provider && model.modelId === item.modelId, item))}
          </> : <div className="model-picker-list-title">{error ?? '没有可用模型'}</div>}
        </div> : <div className="model-picker-power" data-explicit={explicit} data-warning={ultraWarning}
          data-ultra={effort === 'ultra'}>
          <div className="model-picker-controls">
            <button id={`${menuId}-models`} className="model-picker-view-toggle" type="button" role="menuitem"
              tabIndex={-1} aria-label="选择模型" data-focused={focusedControl === 'models'}
              onMouseDown={event => event.preventDefault()} onClick={() => viewModels(true, false)}>
              {explicit && <span className="model-picker-effort-heading">{effortText}</span>}
              <span className="model-picker-subtitle">
                <span className="model-picker-subtitle-label">{ultraWarning ? '更快消耗使用额度' : modelText}</span>
                {!explicit && <span className="model-picker-subtitle-effort">{effortText}</span>}
                {!ultraWarning && <span className="model-picker-subtitle-icon"><Icon name="slash-submenu-chevron" size={12} /></span>}
              </span>
            </button>
            {explicit && <button id={`${menuId}-reset`} className="model-picker-corner model-picker-reset"
              type="button" role="menuitem" aria-label="重置为默认模型" tabIndex={-1} data-focused={focusedControl === 'reset'}
              data-sidebar-tooltip="重置为默认模型" data-sidebar-tooltip-kind="project"
              onMouseDown={event => event.preventDefault()} onClick={() => resetModel(focused !== null)}><Icon name="model-reset" /></button>}
          </div>
          <div id={`${menuId}-slider`} className="model-picker-power-control" role="menuitem" aria-label={`推理强度：${effortText}`} data-focused={focusedControl === 'slider'}>
            <ModelPowerSlider efforts={efforts} labels={efforts.map(level => effortLabels[level] ?? level)} index={effortIndex} onChange={chooseEffort} />
          </div>
        </div>}
      </div>, document.body)}
  </>;
}
