import { createContext, useCallback, useContext, useEffect, useRef, useState, type ReactNode } from 'react';
import type { ModelCatalog, ModelSelection, PiThinkingLevel, SessionRecord } from '../src/domain.js';
import type { PickerModel, PickerSelection } from './ModelPicker';

export interface ComposerModelPreference {
  model: ModelSelection;
  thinkingLevel: PiThinkingLevel;
  explicit: boolean;
}

const MODEL_PREFERENCE_KEY = 'echora.modelPreference.v1';

function readStoredPreference(): ComposerModelPreference | null {
  try {
    const raw = localStorage.getItem(MODEL_PREFERENCE_KEY);
    if (!raw) return null;
    const value = JSON.parse(raw) as Partial<ComposerModelPreference>;
    if (!value.model || typeof value.model.provider !== 'string'
      || typeof value.model.modelId !== 'string'
      || typeof value.thinkingLevel !== 'string') return null;
    return {
      model: value.model,
      thinkingLevel: value.thinkingLevel,
      explicit: value.explicit === true,
    };
  } catch {
    return null;
  }
}

interface CatalogData {
  catalog: ModelCatalog | null;
  error: string | null;
  refresh(): void;
}

const CatalogContext = createContext<CatalogData>({ catalog: null, error: null, refresh() {} });

export function ComposerModels({ children, ready }: { children: ReactNode; ready: boolean }) {
  const [state, setState] = useState<Pick<CatalogData, 'catalog' | 'error'>>({ catalog: null, error: null });
  const inFlight = useRef(false);
  const refresh = useCallback(() => {
    if (!ready || inFlight.current) return;
    inFlight.current = true;
    void window.echora.request<ModelCatalog>('GET', '/models')
      .then(catalog => setState({ catalog, error: null }))
      .catch(error => setState(current => ({ ...current, error: error instanceof Error ? error.message : String(error) })))
      .finally(() => { inFlight.current = false; });
  }, [ready]);
  useEffect(refresh, [refresh]);
  return <CatalogContext.Provider value={{ ...state, refresh }}>{children}</CatalogContext.Provider>;
}

export function useRefreshModelCatalog(): () => void {
  return useContext(CatalogContext).refresh;
}

function sameModel(a: ModelSelection | null | undefined, b: ModelSelection | null | undefined) {
  return a?.provider === b?.provider && a?.modelId === b?.modelId;
}

export function useComposerModel(session: SessionRecord | undefined, onError: (error: string | null) => void) {
  const { catalog, error, refresh } = useContext(CatalogContext);
  const [optimistic, setOptimistic] = useState<ComposerModelPreference | null>(null);
  const [confirmed, setConfirmed] = useState<SessionRecord | null>(null);
  const stored = useRef(readStoredPreference());
  const pending = useRef<Promise<void>>(Promise.resolve());
  const revision = useRef(0);
  const models: PickerModel[] = catalog?.models.map(entry => ({
    provider: entry.provider,
    modelId: entry.modelId,
    name: entry.name,
    description: `${entry.provider}/${entry.modelId}`,
    efforts: entry.thinkingLevels,
    defaultEffort: entry.thinkingLevels.includes(catalog.defaultThinkingLevel) ? catalog.defaultThinkingLevel : entry.thinkingLevels.at(-1) ?? 'off',
  })) ?? [];
  const defaultModel = models.find(entry => sameModel(entry, catalog?.defaultModel)) ?? models[0] ?? null;
  const saved = !confirmed || (session && session.updatedAt >= confirmed.updatedAt) ? session : confirmed;
  const savedModel = saved?.model ?? stored.current?.model ?? null;
  const chosen = optimistic?.model ?? savedModel;
  const model = chosen ? models.find(entry => sameModel(entry, chosen)) ?? null : defaultModel;
  const preferredEffort = optimistic?.thinkingLevel ?? saved?.thinkingLevel ?? stored.current?.thinkingLevel;
  const selection: PickerSelection = {
    model,
    effort: model ? (preferredEffort && model.efforts.includes(preferredEffort) ? preferredEffort : model.defaultEffort) : (preferredEffort ?? ''),
    explicit: optimistic?.explicit ?? !!saved?.modelOverride,
  };
  function change(next: PickerSelection) {
    if (!next.model) return;
    const { provider, modelId } = next.model;
    const preference = { model: { provider, modelId }, thinkingLevel: next.effort as PiThinkingLevel, explicit: next.explicit };
    setOptimistic(preference);
    stored.current = preference;
    localStorage.setItem(MODEL_PREFERENCE_KEY, JSON.stringify(preference));
    onError(null);
    if (!session) return;
    const changeId = ++revision.current;
    const save = pending.current.catch(() => {}).then(async () => {
      if (changeId !== revision.current) return;
      const result = await window.echora.request<{ session: SessionRecord }>('PATCH', `/sessions/${session.id}/model`, {
        ...preference.model, thinkingLevel: preference.thinkingLevel, explicit: preference.explicit,
      });
      setConfirmed(result.session);
      if (revision.current === changeId) setOptimistic(null);
    });
    pending.current = save;
    void save.catch(cause => {
      if (revision.current === changeId) {
        setOptimistic(null);
        pending.current = Promise.resolve();
        onError(String(cause));
      }
    });
  }
  const preference: ComposerModelPreference | undefined = optimistic
    ?? (stored.current && model
      ? {
          model: { provider: model.provider, modelId: model.modelId },
          thinkingLevel: selection.effort as PiThinkingLevel,
          explicit: stored.current.explicit,
        }
      : undefined);
  return { picker: { models, defaultModel, selection, custom: !!chosen && !model && !!catalog, error, onChange: change, onOpen: refresh },
    preference, pending };
}
