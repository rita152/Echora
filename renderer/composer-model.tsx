import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  AgentHarnessId,
  HarnessDescriptor,
  ModelCatalog,
  ModelSelection,
  SessionRecord,
  ThinkingLevel,
} from '../src/domain.js';
import {
  buildPickerHarnessTabs,
  getModelFavoriteKey,
  projectComposerModelState,
  sortHarnessDescriptors,
  type ComposerModelPreference,
  type PickerHarnessTab,
  type PickerModel,
  type PickerModelGroup,
  type PickerSelection,
} from './harness-ui-model.js';

export { projectComposerModelState, type ComposerModelPreference };

const MODEL_PREFERENCE_KEY = 'echora.modelPreference.v1';
const MODEL_PREFERENCE_BY_HARNESS_KEY = 'echora.modelPreferenceByHarness.v1';
const FAVORITE_MODELS_KEY = 'echora.favoriteModels.v1';

function readStoredPreference(harness: AgentHarnessId): ComposerModelPreference | null {
  try {
    const rawMap = localStorage.getItem(MODEL_PREFERENCE_BY_HARNESS_KEY);
    if (rawMap) {
      const map = JSON.parse(rawMap) as Partial<Record<AgentHarnessId, Partial<ComposerModelPreference>>>;
      const entry = map[harness];
      if (
        entry?.model
        && typeof entry.model.provider === 'string'
        && typeof entry.model.modelId === 'string'
        && typeof entry.thinkingLevel === 'string'
      ) {
        return {
          model: entry.model,
          thinkingLevel: entry.thinkingLevel,
          explicit: entry.explicit === true,
          harness,
        };
      }
    }
    if (harness === 'pi') {
      const raw = localStorage.getItem(MODEL_PREFERENCE_KEY);
      if (!raw) return null;
      const value = JSON.parse(raw) as Partial<ComposerModelPreference>;
      if (
        !value.model
        || typeof value.model.provider !== 'string'
        || typeof value.model.modelId !== 'string'
        || typeof value.thinkingLevel !== 'string'
      ) {
        return null;
      }
      return {
        model: value.model,
        thinkingLevel: value.thinkingLevel,
        explicit: value.explicit === true,
        harness: 'pi',
      };
    }
    return null;
  } catch {
    return null;
  }
}

function writeStoredPreference(harness: AgentHarnessId, preference: ComposerModelPreference): void {
  try {
    const rawMap = localStorage.getItem(MODEL_PREFERENCE_BY_HARNESS_KEY);
    const map = rawMap
      ? (JSON.parse(rawMap) as Partial<Record<AgentHarnessId, ComposerModelPreference>>)
      : {};
    map[harness] = { ...preference, harness };
    localStorage.setItem(MODEL_PREFERENCE_BY_HARNESS_KEY, JSON.stringify(map));
    if (harness === 'pi') {
      localStorage.setItem(MODEL_PREFERENCE_KEY, JSON.stringify(preference));
    }
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
}

function readFavoriteModelKeys(): string[] {
  try {
    const raw = localStorage.getItem(FAVORITE_MODELS_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const result: string[] = [];
    for (const item of parsed) {
      if (typeof item === 'string' && item.trim() && !seen.has(item)) {
        seen.add(item);
        result.push(item);
      }
    }
    return result;
  } catch {
    return [];
  }
}

function writeFavoriteModelKeys(keys: readonly string[]): void {
  try {
    localStorage.setItem(FAVORITE_MODELS_KEY, JSON.stringify(keys));
  } catch {
    // Ignore storage quota errors in restricted environments.
  }
}

interface CatalogData {
  catalog: ModelCatalog | null;
  harnesses: HarnessDescriptor[];
  favoriteKeys: ReadonlySet<string>;
  error: string | null;
  refresh(): void;
  refreshHarnesses(): void;
  toggleFavorite(model: PickerModel): void;
}

const emptyFavoriteKeys: ReadonlySet<string> = new Set();

const CatalogContext = createContext<CatalogData>({
  catalog: null,
  harnesses: [],
  favoriteKeys: emptyFavoriteKeys,
  error: null,
  refresh() {},
  refreshHarnesses() {},
  toggleFavorite() {},
});

export function ComposerModels({ children, ready }: { children: ReactNode; ready: boolean }) {
  const [state, setState] = useState<{ catalog: ModelCatalog | null; error: string | null }>({
    catalog: null,
    error: null,
  });
  const [harnesses, setHarnesses] = useState<HarnessDescriptor[]>([]);
  const [favoriteKeyList, setFavoriteKeyList] = useState<string[]>(() => readFavoriteModelKeys());
  const modelsInFlight = useRef(false);
  const harnessesInFlight = useRef(false);

  const refreshHarnesses = useCallback(() => {
    if (!ready || harnessesInFlight.current) return;
    harnessesInFlight.current = true;
    void window.echora.request<HarnessDescriptor[]>('GET', '/harnesses')
      .then((list) => {
        if (Array.isArray(list)) {
          setHarnesses(sortHarnessDescriptors(list));
        }
      })
      .catch((cause) => {
        console.warn('[echora] Failed to load harnesses:', cause);
      })
      .finally(() => {
        harnessesInFlight.current = false;
      });
  }, [ready]);

  const refresh = useCallback(() => {
    if (!ready) return;
    refreshHarnesses();
    if (modelsInFlight.current) return;
    modelsInFlight.current = true;
    void window.echora.request<ModelCatalog>('GET', '/models')
      .then((catalog) => setState({ catalog, error: null }))
      .catch((error) => setState((current) => ({ ...current, error: error instanceof Error ? error.message : String(error) })))
      .finally(() => {
        modelsInFlight.current = false;
      });
  }, [ready, refreshHarnesses]);

  const toggleFavorite = useCallback((model: PickerModel) => {
    const key = getModelFavoriteKey(model);
    setFavoriteKeyList((current) => {
      const next = current.includes(key)
        ? current.filter((item) => item !== key)
        : [...current, key];
      writeFavoriteModelKeys(next);
      return next;
    });
  }, []);

  const favoriteKeys = useMemo<ReadonlySet<string>>(() => new Set(favoriteKeyList), [favoriteKeyList]);

  useEffect(refresh, [refresh]);

  const value = useMemo<CatalogData>(
    () => ({
      catalog: state.catalog,
      harnesses,
      favoriteKeys,
      error: state.error,
      refresh,
      refreshHarnesses,
      toggleFavorite,
    }),
    [state.catalog, state.error, harnesses, favoriteKeys, refresh, refreshHarnesses, toggleFavorite],
  );

  return <CatalogContext.Provider value={value}>{children}</CatalogContext.Provider>;
}

export function useRefreshModelCatalog(): () => void {
  return useContext(CatalogContext).refresh;
}

export function useModelCatalog(): { catalog: ModelCatalog | null; error: string | null; refresh(): void } {
  const { catalog, error, refresh } = useContext(CatalogContext);
  return { catalog, error, refresh };
}

export function useHarnesses(): { harnesses: HarnessDescriptor[]; refresh(): void } {
  const { harnesses, refreshHarnesses } = useContext(CatalogContext);
  return { harnesses, refresh: refreshHarnesses };
}

export function useRefreshHarnesses(): () => void {
  return useContext(CatalogContext).refreshHarnesses;
}

export function useComposerModel(
  session: SessionRecord | undefined,
  onError: (error: string | null) => void,
  options?: {
    draftHarness?: AgentHarnessId;
    onChangeDraftHarness?: (harness: AgentHarnessId) => void;
  },
) {
  const { catalog, harnesses, favoriteKeys, error, refresh, toggleFavorite } = useContext(CatalogContext);
  const [optimistic, setOptimistic] = useState<ComposerModelPreference | null>(null);
  const [confirmed, setConfirmed] = useState<SessionRecord | null>(null);
  const [saving, setSaving] = useState(false);
  const pending = useRef<Promise<void>>(Promise.resolve());
  const revision = useRef(0);
  const latestDraftPreferenceRef = useRef<ComposerModelPreference | null>(null);

  useEffect(() => {
    if (session) {
      latestDraftPreferenceRef.current = null;
    }
  }, [session?.id]);

  const activeHarness: AgentHarnessId = session ? (session.harness ?? 'pi') : (options?.draftHarness ?? 'pi');
  const storedForHarness = readStoredPreference(activeHarness);

  const projected = projectComposerModelState({
    catalog,
    session,
    draftHarness: activeHarness,
    optimistic,
    confirmed,
    stored: storedForHarness,
  });

  const tabs: PickerHarnessTab[] = useMemo(
    () =>
      buildPickerHarnessTabs({
        groups: projected.allGroups,
        models: projected.models,
        harnesses,
        activeHarness: projected.activeHarness,
        lockedHarness: projected.lockedHarness,
      }),
    [projected.allGroups, projected.models, harnesses, projected.activeHarness, projected.lockedHarness],
  );

  function change(next: PickerSelection) {
    if (!next.model) return;
    if (projected.lockedHarness !== null && (next.model.harness ?? 'pi') !== projected.lockedHarness) {
      return;
    }
    const targetHarness: AgentHarnessId = projected.lockedHarness ?? (next.model.harness ?? activeHarness);
    const { provider, modelId } = next.model;
    const preference: ComposerModelPreference = {
      model: { provider, modelId },
      thinkingLevel: next.effort,
      explicit: next.explicit,
      harness: targetHarness,
    };
    setOptimistic(preference);
    writeStoredPreference(targetHarness, preference);
    onError(null);
    if (!session) {
      latestDraftPreferenceRef.current = preference;
      if (targetHarness !== activeHarness) {
        options?.onChangeDraftHarness?.(targetHarness);
      }
      return;
    }
    const changeId = ++revision.current;
    setSaving(true);
    const save = pending.current.catch(() => {}).then(async () => {
      if (changeId !== revision.current) return;
      const result = await window.echora.request<{ session: SessionRecord }>('PATCH', `/sessions/${session.id}/model`, {
        ...preference.model,
        thinkingLevel: preference.thinkingLevel,
        explicit: preference.explicit,
      });
      setConfirmed(result.session);
      if (revision.current === changeId) {
        setOptimistic(null);
        setSaving(false);
      }
    });
    pending.current = save;
    void save.catch((cause) => {
      if (revision.current === changeId) {
        setOptimistic(null);
        setSaving(false);
        pending.current = Promise.resolve();
        onError(String(cause));
      }
    });
  }

  function handleSelectModel(targetModel: PickerModel) {
    if (projected.lockedHarness !== null && (targetModel.harness ?? 'pi') !== projected.lockedHarness) {
      return;
    }
    const nextEffort = targetModel.efforts.includes(projected.selection.effort)
      ? projected.selection.effort
      : targetModel.defaultEffort;
    change({
      model: targetModel,
      effort: nextEffort,
      explicit: true,
    });
  }

  function handleSelectThinkingLevel(level: ThinkingLevel) {
    const targetModel = projected.selection.model ?? projected.defaultModel;
    if (!targetModel) return;
    change({
      model: targetModel,
      effort: level,
      explicit: projected.selection.explicit,
    });
  }

  function handleResetDefault() {
    const targetModel = projected.defaultModel;
    if (!targetModel) return;
    change({
      model: targetModel,
      effort: targetModel.defaultEffort,
      explicit: false,
    });
  }

  const effectiveOptimistic = optimistic && (!optimistic.harness || optimistic.harness === projected.activeHarness)
    ? optimistic
    : null;
  const preference: ComposerModelPreference | undefined = effectiveOptimistic
    ?? (storedForHarness && projected.selection.model && projected.activeHarness === activeHarness
      ? {
          model: {
            provider: projected.selection.model.provider,
            modelId: projected.selection.model.modelId,
          },
          thinkingLevel: projected.selection.effort,
          explicit: storedForHarness.explicit,
          harness: projected.activeHarness,
        }
      : !session && projected.selection.model && projected.activeHarness !== activeHarness
        ? {
            model: {
              provider: projected.selection.model.provider,
              modelId: projected.selection.model.modelId,
            },
            thinkingLevel: projected.selection.effort,
            explicit: false,
            harness: projected.activeHarness,
          }
        : undefined);

  const selectedModel: ModelSelection | null = projected.selection.model
    ? {
        provider: projected.selection.model.provider,
        modelId: projected.selection.model.modelId,
      }
    : projected.chosen;

  const efforts: ThinkingLevel[] = [...(projected.selection.model?.efforts ?? [])];
  const defaultThinkingLevel: ThinkingLevel | undefined =
    projected.selection.model?.defaultEffort
    ?? projected.defaultModel?.defaultEffort
    ?? catalog?.defaultThinkingLevel;

  return {
    picker: {
      activeModel: projected.selection.model,
      selected: selectedModel,
      custom: !!projected.chosen && !projected.selection.model && !!catalog,
      models: projected.models,
      groups: projected.groups as PickerModelGroup[] | undefined,
      tabs,
      activeHarness: projected.activeHarness,
      lockedHarness: projected.lockedHarness,
      favoriteKeys,
      efforts,
      thinkingLevel: projected.selection.effort as ThinkingLevel,
      defaultThinkingLevel,
      saving,
      error,
      onOpen: refresh,
      onSelectModel: handleSelectModel,
      onSelectThinkingLevel: handleSelectThinkingLevel,
      onResetDefault: handleResetDefault,
      onToggleFavorite: toggleFavorite,
    },
    selection: projected.selection,
    error,
    refresh,
    preference,
    getLatestPreference: () => (!session && latestDraftPreferenceRef.current ? latestDraftPreferenceRef.current : preference),
    pending,
  };
}
