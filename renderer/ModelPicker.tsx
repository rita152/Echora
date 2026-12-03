import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { createPortal } from 'react-dom';
import { Lock, Plus, RotateCcw, Search, Star, X, Zap } from 'lucide-react';
import type { AgentHarnessId, ModelSelection, ThinkingLevel } from '../src/domain.js';
import {
  getModelFavoriteKey,
  harnessAuthStatusInfo,
  harnessDisplayName,
  MODEL_PICKER_HARNESS_ORDER,
  type PickerHarnessTab,
  type PickerModel,
  type PickerModelGroup,
  type PickerSelection,
} from './harness-ui-model.js';
import { HarnessBrandIcon } from './HarnessBrandIcon';
import { Icon } from './Icon';
import { ModelPowerSlider } from './ModelPowerSlider';
import './model-picker.css';
import './model-power-slider.css';

export type { PickerHarnessTab, PickerModel, PickerModelGroup, PickerSelection };

export interface ModelPickerProps {
  activeModel: PickerModel | null;
  selected: ModelSelection | null;
  custom: boolean;
  models: readonly PickerModel[];
  groups?: readonly PickerModelGroup[];
  tabs?: readonly PickerHarnessTab[];
  activeHarness?: AgentHarnessId;
  lockedHarness?: AgentHarnessId | null;
  favoriteKeys?: ReadonlySet<string>;
  efforts: readonly ThinkingLevel[];
  thinkingLevel: ThinkingLevel;
  defaultThinkingLevel?: ThinkingLevel;
  saving: boolean;
  disabled?: boolean;
  openRequest?: number;
  error?: string | null;
  onOpen?: () => void;
  onSelectModel: (model: PickerModel) => void;
  onSelectThinkingLevel: (level: ThinkingLevel) => void;
  onResetDefault: () => void;
  onToggleFavorite?: (model: PickerModel) => void;
  onOpenSettings?: () => void;
}

type PickerTabId = 'favorites' | AgentHarnessId;

const EFFORT_LABELS: Record<string, string> = {
  off: '无',
  none: '无',
  minimal: '极低',
  low: '轻度',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: 'Max',
  ultra: 'Ultra',
};

const WINDOW_MARGIN = 8;
const TRIGGER_GAP = 10;
const IS_MAC = typeof navigator !== 'undefined'
  && /mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
const SHORTCUT_MOD = IS_MAC ? '⌘' : 'Ctrl';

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

export function ModelPicker({
  activeModel,
  selected,
  custom,
  models,
  groups,
  tabs,
  activeHarness,
  lockedHarness = null,
  favoriteKeys,
  efforts,
  thinkingLevel,
  saving,
  disabled = false,
  openRequest,
  error,
  onOpen,
  onSelectModel,
  onSelectThinkingLevel,
  onResetDefault,
  onToggleFavorite,
  onOpenSettings,
}: ModelPickerProps) {
  const resolvedActiveHarness: AgentHarnessId = lockedHarness ?? activeModel?.harness ?? activeHarness ?? 'pi';

  const resolvedTabs = useMemo<PickerHarnessTab[]>(() => {
    if (tabs && tabs.length > 0) {
      return tabs.map((tab) => ({
        ...tab,
        models: tab.models.map((item) => (item.harness ? item : { ...item, harness: tab.harness })),
      }));
    }
    const groupByHarness = new Map<AgentHarnessId, PickerModelGroup>(
      (groups ?? []).map((group) => [group.harness, group]),
    );
    return MODEL_PICKER_HARNESS_ORDER.map((harness) => {
      const group = groupByHarness.get(harness);
      const tabModels = group
        ? group.models.map((item) => (item.harness ? item : { ...item, harness }))
        : models
          .filter((item) => (item.harness ?? resolvedActiveHarness) === harness)
          .map((item) => (item.harness ? item : { ...item, harness }));
      const locked = lockedHarness != null && lockedHarness !== harness;
      return {
        harness,
        label: harnessDisplayName(harness),
        models: tabModels,
        locked,
        lockReason: locked
          ? `当前会话已绑定 ${harnessDisplayName(lockedHarness)}，切换引擎请使用交接 / Fork`
          : undefined,
      };
    });
  }, [tabs, groups, models, resolvedActiveHarness, lockedHarness]);

  const unlockedTabs = useMemo(
    () => resolvedTabs.filter((tab) => !tab.locked),
    [resolvedTabs],
  );

  const defaultTab: AgentHarnessId = lockedHarness
    ?? activeModel?.harness
    ?? activeHarness
    ?? resolvedTabs[0]?.harness
    ?? 'pi';

  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<PickerTabId>(defaultTab);
  const [searchQuery, setSearchQuery] = useState('');
  const [focusedIndex, setFocusedIndex] = useState<number | null>(null);
  const [ultraWarning, setUltraWarning] = useState(false);

  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const warningTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastOpenRequest = useRef<number | undefined>(openRequest);
  const menuId = useId();

  const effortIndex = Math.max(0, efforts.indexOf(thinkingLevel));
  const effortText = EFFORT_LABELS[thinkingLevel] ?? (thinkingLevel || '—');
  const modelText = activeModel ? modelLabel(activeModel.name) : custom ? '自定义' : '模型不可用';
  const showEffortFooter = efforts.length >= 2;

  const trimmedQuery = searchQuery.trim().toLowerCase();
  const isSearching = trimmedQuery.length > 0;
  const showRowBrandIcon = isSearching || activeTab === 'favorites';

  const currentEngineTab = useMemo(
    () => (activeTab === 'favorites'
      ? null
      : resolvedTabs.find((tab) => tab.harness === activeTab) ?? unlockedTabs[0] ?? resolvedTabs[0] ?? null),
    [activeTab, resolvedTabs, unlockedTabs],
  );

  const isCurrentTabUnavailable = Boolean(
    !isSearching
    && currentEngineTab?.descriptor
    && (!currentEngineTab.descriptor.installed || currentEngineTab.descriptor.authStatus === 'unavailable'),
  );
  const isCurrentTabUnauthenticated = Boolean(
    !isSearching
    && !isCurrentTabUnavailable
    && currentEngineTab?.descriptor?.authStatus === 'unauthenticated',
  );

  const visibleModels = useMemo<PickerModel[]>(() => {
    if (isSearching) {
      const results: PickerModel[] = [];
      for (const tab of unlockedTabs) {
        const labelLower = tab.label.toLowerCase();
        const harnessLower = tab.harness.toLowerCase();
        for (const item of tab.models) {
          const formatted = modelLabel(item.name).toLowerCase();
          if (
            item.name.toLowerCase().includes(trimmedQuery)
            || formatted.includes(trimmedQuery)
            || item.modelId.toLowerCase().includes(trimmedQuery)
            || item.provider.toLowerCase().includes(trimmedQuery)
            || labelLower.includes(trimmedQuery)
            || harnessLower.includes(trimmedQuery)
          ) {
            results.push(item);
          }
        }
      }
      return results;
    }
    if (activeTab === 'favorites') {
      if (!favoriteKeys || favoriteKeys.size === 0) return [];
      const favorites: PickerModel[] = [];
      for (const tab of unlockedTabs) {
        for (const item of tab.models) {
          if (favoriteKeys.has(getModelFavoriteKey(item))) {
            favorites.push(item);
          }
        }
      }
      return favorites;
    }
    if (isCurrentTabUnavailable) return [];
    return currentEngineTab?.models ?? [];
  }, [isSearching, trimmedQuery, unlockedTabs, activeTab, favoriteKeys, isCurrentTabUnavailable, currentEngineTab]);

  // Ensure focusedIndex stays valid when visibleModels changes
  useEffect(() => {
    if (focusedIndex !== null && focusedIndex >= visibleModels.length) {
      setFocusedIndex(visibleModels.length > 0 ? visibleModels.length - 1 : null);
    }
  }, [visibleModels.length, focusedIndex]);

  // If session becomes locked while open on another engine tab, switch to the locked tab
  useEffect(() => {
    if (!open || !lockedHarness) return;
    if (activeTab !== 'favorites' && activeTab !== lockedHarness) {
      setActiveTab(lockedHarness);
    }
  }, [open, lockedHarness, activeTab]);

  // Close if disabled becomes true
  useEffect(() => {
    if (disabled && open) {
      setOpen(false);
    }
  }, [disabled, open]);

  // Respond to external openRequest counter
  useEffect(() => {
    if (openRequest !== undefined && openRequest > 0 && openRequest !== lastOpenRequest.current) {
      lastOpenRequest.current = openRequest;
      if (!disabled) {
        setActiveTab(defaultTab);
        setSearchQuery('');
        setFocusedIndex(null);
        setOpen(true);
        onOpen?.();
      }
    } else {
      lastOpenRequest.current = openRequest;
    }
  }, [openRequest, disabled, defaultTab, onOpen]);

  useEffect(() => () => clearTimeout(warningTimer.current), []);

  // Viewport-clamped fixed positioning
  useLayoutEffect(() => {
    if (!open) return;
    const button = triggerRef.current;
    const popup = menuRef.current;
    if (!button || !popup) return;

    function position() {
      if (!button || !popup) return;
      const anchor = button.getBoundingClientRect();
      const bounds = popup.getBoundingClientRect();
      const left = Math.max(
        WINDOW_MARGIN,
        Math.min(anchor.right - bounds.width, window.innerWidth - bounds.width - WINDOW_MARGIN),
      );
      const preferredTop = anchor.top - TRIGGER_GAP - bounds.height;
      const top = Math.max(
        WINDOW_MARGIN,
        Math.min(preferredTop, window.innerHeight - bounds.height - WINDOW_MARGIN),
      );
      popup.style.left = `${left}px`;
      popup.style.top = `${top}px`;
    }

    position();
    const resize = new ResizeObserver(position);
    resize.observe(button);
    resize.observe(popup);
    const composerArea = button.closest('.chat-main, .side-chat, .workspace');
    if (composerArea) resize.observe(composerArea);
    window.addEventListener('resize', position);
    return () => {
      resize.disconnect();
      window.removeEventListener('resize', position);
    };
  }, [open, activeTab, searchQuery, visibleModels.length, showEffortFooter, modelText, effortText]);

  useLayoutEffect(() => {
    if (open) menuRef.current?.focus({ preventScroll: true });
  }, [open]);

  useLayoutEffect(() => {
    if (open && focusedIndex !== null) {
      menuRef.current?.querySelector(`[data-model-index="${focusedIndex}"]`)?.scrollIntoView({ block: 'nearest' });
    }
  }, [open, focusedIndex]);

  // Dismiss on outside pointerdown
  useEffect(() => {
    if (!open) return;
    function dismiss(event: PointerEvent) {
      if (
        event.button === 0
        && event.target instanceof Node
        && !triggerRef.current?.contains(event.target)
        && !menuRef.current?.contains(event.target)
      ) {
        close(false);
      }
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
    setSearchQuery('');
    setFocusedIndex(null);
    if (restoreFocus) triggerRef.current?.focus({ preventScroll: true });
  }

  function openPicker(keyboard: boolean) {
    if (disabled) return;
    setActiveTab(defaultTab);
    setSearchQuery('');
    setFocusedIndex(keyboard ? 0 : null);
    setOpen(true);
    onOpen?.();
  }

  function selectModelAndClose(model: PickerModel) {
    const modelHarness = model.harness ?? resolvedActiveHarness;
    if (lockedHarness && modelHarness !== lockedHarness) return;
    onSelectModel(model);
    close(true);
  }

  // Scoped ⌘1..⌘9 / Ctrl 1..Ctrl 9 shortcut listener strictly while popover is open
  const visibleModelsRef = useRef(visibleModels);
  visibleModelsRef.current = visibleModels;
  const selectModelRef = useRef(selectModelAndClose);
  selectModelRef.current = selectModelAndClose;

  useEffect(() => {
    if (!open) return;
    function onWindowKeyDown(event: globalThis.KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey) {
        if (/^[1-9]$/.test(event.key)) {
          const idx = Number(event.key) - 1;
          const target = visibleModelsRef.current[idx];
          if (target) {
            event.preventDefault();
            event.stopPropagation();
            selectModelRef.current(target);
          }
        }
      }
    }
    window.addEventListener('keydown', onWindowKeyDown, true);
    return () => window.removeEventListener('keydown', onWindowKeyDown, true);
  }, [open]);

  function chooseEffort(nextIndex: number) {
    const next = efforts[Math.min(Math.max(nextIndex, 0), efforts.length - 1)];
    if (!next || next === thinkingLevel) return;
    clearWarning();
    if (next === 'ultra') {
      setUltraWarning(true);
      warningTimer.current = setTimeout(() => setUltraWarning(false), 2000);
    }
    onSelectThinkingLevel(next);
  }

  function handleOpenSettings() {
    close(false);
    onOpenSettings?.();
  }

  function handleMenuKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const inSearch = document.activeElement === searchInputRef.current;
    const key = event.key;

    if (key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }

    if (visibleModels.length > 0 && key === 'ArrowDown') {
      event.preventDefault();
      event.stopPropagation();
      setFocusedIndex((prev) => (prev === null ? 0 : (prev + 1) % visibleModels.length));
      return;
    }

    if (visibleModels.length > 0 && key === 'ArrowUp') {
      event.preventDefault();
      event.stopPropagation();
      setFocusedIndex((prev) => (prev === null ? visibleModels.length - 1 : (prev + visibleModels.length - 1) % visibleModels.length));
      return;
    }

    if (key === 'Enter' && visibleModels.length > 0) {
      const targetIndex = focusedIndex !== null ? focusedIndex : (inSearch ? 0 : null);
      if (targetIndex !== null && visibleModels[targetIndex]) {
        event.preventDefault();
        event.stopPropagation();
        selectModelAndClose(visibleModels[targetIndex]);
      }
      return;
    }

    if (!inSearch && showEffortFooter && (key === 'ArrowLeft' || key === 'ArrowRight')) {
      event.preventDefault();
      event.stopPropagation();
      chooseEffort(effortIndex + (key === 'ArrowLeft' ? -1 : 1));
    }
  }

  function isRowSelected(candidate: PickerModel): boolean {
    const candidateHarness = candidate.harness ?? resolvedActiveHarness;
    if (activeModel) {
      const activeH = activeModel.harness ?? resolvedActiveHarness;
      return activeModel.provider === candidate.provider
        && activeModel.modelId === candidate.modelId
        && activeH === candidateHarness;
    }
    if (selected) {
      return selected.provider === candidate.provider
        && selected.modelId === candidate.modelId
        && resolvedActiveHarness === candidateHarness;
    }
    return false;
  }

  // Count visible titles for aria-label disambiguation only on duplicates
  const titleCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of visibleModels) {
      const label = modelLabel(item.name);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return counts;
  }, [visibleModels]);

  return (
    <>
      <button
        ref={triggerRef}
        className="model-picker-trigger"
        type="button"
        disabled={disabled}
        aria-busy={saving || undefined}
        data-saving={saving || undefined}
        aria-label="选择模型和思考强度"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        onKeyDown={(event) => {
          if (!open && ['Enter', ' ', 'ArrowDown'].includes(event.key)) {
            event.preventDefault();
            event.stopPropagation();
            openPicker(true);
          }
        }}
        onClick={() => {
          if (open) close(true);
          else openPicker(false);
        }}
      >
        <span className="model-picker-trigger-brand" aria-hidden="true">
          <HarnessBrandIcon harness={resolvedActiveHarness} size={14} />
        </span>
        <span className="model-picker-trigger-label">{modelText}</span>
        <span className="model-picker-trigger-effort">{effortText}</span>
        <Icon className="model-picker-trigger-chevron" name="chevron-down" size={12} />
      </button>

      {open && createPortal(
        <div
          ref={menuRef}
          id={menuId}
          className="model-picker-menu"
          role="menu"
          aria-label="选择模型和思考强度"
          aria-activedescendant={
            focusedIndex !== null && visibleModels[focusedIndex]
              ? `${menuId}-model-${focusedIndex}`
              : undefined
          }
          tabIndex={-1}
          onKeyDown={handleMenuKeyDown}
          onClick={(event) => event.stopPropagation()}
        >
          {/* Row 1: Top Icon Tab Bar */}
          <div className="model-picker-tabs">
            <div className="model-picker-tabs-group" role="tablist" aria-label="模型引擎切换">
              <button
                type="button"
                role="tab"
                tabIndex={-1}
                className="model-picker-tab model-picker-tab-favorites"
                data-testid="model-picker-tab-favorites"
                data-active={activeTab === 'favorites' ? 'true' : undefined}
                aria-selected={activeTab === 'favorites'}
                aria-label="收藏模型"
                data-sidebar-tooltip="收藏模型"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setActiveTab('favorites');
                  setSearchQuery('');
                  setFocusedIndex(null);
                }}
              >
                <Star size={16} fill="currentColor" strokeWidth={1.6} aria-hidden="true" />
              </button>

              {resolvedTabs.map((tab) => {
                const isActive = activeTab === tab.harness;
                const tooltip = tab.locked
                  ? (tab.lockReason ?? `当前会话已绑定 ${harnessDisplayName(lockedHarness)}，切换引擎请使用交接 / Fork`)
                  : tab.descriptor
                    ? `${tab.label} · ${harnessAuthStatusInfo(tab.descriptor.authStatus, tab.descriptor.installed).label}`
                    : tab.label;

                return (
                  <button
                    key={tab.harness}
                    type="button"
                    role="tab"
                    tabIndex={-1}
                    className="model-picker-tab"
                    data-testid={`model-picker-tab-${tab.harness}`}
                    data-active={isActive ? 'true' : undefined}
                    data-locked={tab.locked ? 'true' : undefined}
                    aria-selected={isActive}
                    aria-disabled={tab.locked ? 'true' : undefined}
                    aria-label={tab.label}
                    data-sidebar-tooltip={tooltip}
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={() => {
                      if (tab.locked) return;
                      setActiveTab(tab.harness);
                      setSearchQuery('');
                      setFocusedIndex(null);
                    }}
                  >
                    <HarnessBrandIcon harness={tab.harness} size={17} />
                    {tab.locked && (
                      <span className="model-picker-tab-lock" aria-hidden="true">
                        <Lock size={8} strokeWidth={2.5} />
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              tabIndex={-1}
              className="model-picker-add-btn"
              data-testid="model-picker-add-provider"
              aria-label="配置引擎与模型"
              data-sidebar-tooltip="配置引擎与模型"
              onMouseDown={(event) => event.preventDefault()}
              onClick={handleOpenSettings}
            >
              <Plus size={16} strokeWidth={1.85} aria-hidden="true" />
            </button>
          </div>

          {/* Row 2: Search Bar */}
          <div className="model-picker-search">
            <Search size={14} strokeWidth={1.85} className="model-picker-search-icon" aria-hidden="true" />
            <input
              ref={searchInputRef}
              type="text"
              className="model-picker-search-input"
              placeholder="搜索模型…"
              aria-label="搜索模型"
              value={searchQuery}
              onChange={(event) => {
                setSearchQuery(event.target.value);
                setFocusedIndex(null);
              }}
            />
            {searchQuery && (
              <button
                type="button"
                tabIndex={-1}
                className="model-picker-search-clear"
                aria-label="清空搜索"
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  setSearchQuery('');
                  setFocusedIndex(null);
                  searchInputRef.current?.focus();
                }}
              >
                <X size={13} strokeWidth={2} aria-hidden="true" />
              </button>
            )}
          </div>

          {/* Row 3: Scrollable Model List */}
          <div className="model-picker-list" role="group" aria-label="模型列表">
            {isCurrentTabUnauthenticated && currentEngineTab && (
              <button
                type="button"
                tabIndex={-1}
                className="model-picker-auth-banner"
                data-testid="model-picker-auth-banner"
                onMouseDown={(event) => event.preventDefault()}
                onClick={handleOpenSettings}
              >
                <span>{currentEngineTab.label} 未登录 · 前往认证 →</span>
              </button>
            )}

            {visibleModels.length > 0 ? (
              visibleModels.map((item, index) => {
                const title = modelLabel(item.name);
                const selectedRow = isRowSelected(item);
                const itemHarness = item.harness ?? resolvedActiveHarness;
                const favKey = getModelFavoriteKey(item);
                const isFav = Boolean(favoriteKeys?.has(favKey));
                const isDuplicate = (titleCounts.get(title) ?? 0) > 1;
                const ariaLabel = isDuplicate
                  ? `${title} (${harnessDisplayName(itemHarness)} · ${item.provider})`
                  : title;

                return (
                  <div
                    key={favKey}
                    id={`${menuId}-model-${index}`}
                    role="menuitemradio"
                    aria-checked={selectedRow}
                    aria-label={ariaLabel}
                    tabIndex={-1}
                    data-testid="model-picker-row"
                    data-model-index={index}
                    data-focused={focusedIndex === index ? 'true' : undefined}
                    data-sidebar-tooltip={item.description || undefined}
                    data-sidebar-tooltip-kind="project"
                    className={`model-picker-row${selectedRow ? ' is-selected' : ''}`}
                    onMouseDown={(event) => event.preventDefault()}
                    onMouseEnter={() => setFocusedIndex(index)}
                    onClick={() => selectModelAndClose(item)}
                  >
                    <span className="model-picker-row-main">
                      {showRowBrandIcon && (
                        <span className="model-picker-row-brand" aria-hidden="true">
                          <HarnessBrandIcon harness={itemHarness} size={13} />
                        </span>
                      )}
                      <span className="model-picker-row-name">{title}</span>
                    </span>

                    <span className="model-picker-row-meta">
                      {index < 9 && (
                        <kbd className="model-picker-shortcut" aria-hidden="true">
                          {SHORTCUT_MOD} {index + 1}
                        </kbd>
                      )}
                      <button
                        type="button"
                        tabIndex={-1}
                        className={`model-picker-fav${isFav ? ' is-favorited' : ''}`}
                        data-testid="model-picker-fav"
                        aria-label={isFav ? `取消收藏 ${title}` : `收藏 ${title}`}
                        aria-pressed={isFav}
                        onMouseDown={(event) => {
                          event.preventDefault();
                          event.stopPropagation();
                        }}
                        onClick={(event) => {
                          event.stopPropagation();
                          onToggleFavorite?.(item);
                        }}
                      >
                        <Star
                          size={14}
                          strokeWidth={1.75}
                          fill={isFav ? 'currentColor' : 'none'}
                          aria-hidden="true"
                        />
                      </button>
                    </span>
                  </div>
                );
              })
            ) : isSearching ? (
              <div className="model-picker-empty" data-testid="model-picker-empty">
                <span className="model-picker-empty-title">未找到匹配模型</span>
                <span className="model-picker-empty-hint">试试其他模型名称、提供商或引擎关键词</span>
              </div>
            ) : activeTab === 'favorites' ? (
              <div className="model-picker-empty" data-testid="model-picker-empty">
                <Star size={18} strokeWidth={1.6} className="model-picker-empty-icon" aria-hidden="true" />
                <span className="model-picker-empty-title">暂无收藏模型</span>
                <span className="model-picker-empty-hint">点击模型右侧星标即可收藏</span>
              </div>
            ) : isCurrentTabUnavailable && currentEngineTab ? (
              <div className="model-picker-empty" data-testid="model-picker-empty">
                <span className="model-picker-empty-title">未安装 {currentEngineTab.label}</span>
                <span className="model-picker-empty-hint">
                  安装并完成配置后即可使用 {currentEngineTab.label} 模型
                </span>
                {onOpenSettings && (
                  <button
                    type="button"
                    tabIndex={-1}
                    className="model-picker-empty-action"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={handleOpenSettings}
                  >
                    前往配置
                  </button>
                )}
              </div>
            ) : isCurrentTabUnauthenticated ? (
              <div className="model-picker-empty" data-testid="model-picker-empty">
                <span className="model-picker-empty-hint">完成登录后将自动加载可用模型列表</span>
              </div>
            ) : (
              <div className="model-picker-empty" data-testid="model-picker-empty">
                <span className="model-picker-empty-title">{error ?? '暂无可用模型'}</span>
                {onOpenSettings && (
                  <button
                    type="button"
                    tabIndex={-1}
                    className="model-picker-empty-action"
                    onMouseDown={(event) => event.preventDefault()}
                    onClick={handleOpenSettings}
                  >
                    前往配置
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Row 4: Bottom Effort / Thinking Level Footer */}
          {showEffortFooter && (
            <div
              className="model-picker-footer"
              data-warning={ultraWarning ? 'true' : undefined}
              data-ultra={thinkingLevel === 'ultra' ? 'true' : undefined}
            >
              <div className="model-picker-effort-header">
                <span className="model-picker-effort-icon" aria-hidden="true">
                  <Zap size={14} strokeWidth={1.75} />
                </span>
                <span
                  className="model-picker-effort-label"
                  data-ultra={thinkingLevel === 'ultra' ? 'true' : undefined}
                >
                  {ultraWarning ? '更快消耗使用额度' : effortText}
                </span>
                <button
                  type="button"
                  tabIndex={-1}
                  className="model-picker-reset"
                  data-testid="model-picker-reset"
                  aria-label="恢复默认"
                  data-sidebar-tooltip="恢复默认"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => {
                    clearWarning();
                    onResetDefault();
                  }}
                >
                  <RotateCcw size={13.5} strokeWidth={1.85} aria-hidden="true" />
                </button>
              </div>
              <div className="model-picker-power-control">
                <ModelPowerSlider
                  efforts={efforts}
                  labels={efforts.map((level) => EFFORT_LABELS[level] ?? level)}
                  index={effortIndex}
                  onChange={chooseEffort}
                />
              </div>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  );
}
