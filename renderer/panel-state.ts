import { z } from 'zod';

export type PanelTab = 'files' | 'terminal' | 'diff' | 'side' | 'browser' | 'image';
const commonTab = { id: z.string(), title: z.string() };
const fileTabSchema = z.object({ ...commonTab, kind: z.literal('files'), path: z.string().nullable() });
const browserTabSchema = z.object({ ...commonTab, kind: z.literal('browser'), url: z.string().nullable() });
const imageTabSchema = z.object({ ...commonTab, kind: z.literal('image'), imageId: z.string() });
const tabSchema = z.union([fileTabSchema, browserTabSchema,
  imageTabSchema,
  z.object({ ...commonTab, kind: z.enum(['terminal', 'diff', 'side']) })]);
const stateSchema = z.object({ version: z.literal(2), tabs: z.array(tabSchema), activeId: z.string() });
const previousStateSchema = z.object({ version: z.literal(1), activeId: z.string(), tabs: z.array(z.object({
  ...commonTab, kind: z.enum(['files', 'terminal', 'diff', 'side', 'browser']), path: z.string().nullable(),
})) });
export type WorkspaceTab = z.infer<typeof tabSchema>;
export interface PanelState { tabs: WorkspaceTab[]; activeId: string }
export function newPanelTab(kind: 'files'): z.infer<typeof fileTabSchema>;
export function newPanelTab(kind: 'browser'): z.infer<typeof browserTabSchema>;
export function newPanelTab(kind: Exclude<PanelTab, 'image'>): WorkspaceTab;
export function newPanelTab(kind: Exclude<PanelTab, 'image'>): WorkspaceTab {
  const id = crypto.randomUUID();
  if (kind === 'files') return { id, kind, title: '打开文件', path: null };
  if (kind === 'browser') return { id, kind, title: '新标签页', url: null };
  return { id, kind, title: { terminal: '终端', diff: '变更', side: '侧边聊天' }[kind] };
}
export function newImagePanelTab(imageId: string, title = '图像'): z.infer<typeof imageTabSchema> {
  return { id: crypto.randomUUID(), kind: 'image', title, imageId };
}
export function loadPanelState(storage: Pick<Storage, 'getItem'>, sessionId: string, fallbackKind: PanelTab = 'browser'): PanelState {
  const raw = storage.getItem(`echora.panel.${sessionId}`);
  if (raw !== null) {
    let decoded: unknown;
    try { decoded = JSON.parse(raw); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    const previous = previousStateSchema.safeParse(decoded);
    if (previous.success) decoded = { version: 2, activeId: previous.data.activeId, tabs: previous.data.tabs.map(tab =>
      tab.kind === 'files' ? { id: tab.id, kind: tab.kind, title: tab.title, path: tab.path }
        : tab.kind === 'browser' ? { id: tab.id, kind: tab.kind, title: tab.title, url: tab.path }
          : { id: tab.id, kind: tab.kind, title: tab.title }) };
    const parsed = stateSchema.safeParse(decoded);
    if (parsed.success && new Set(parsed.data.tabs.map(item => item.id)).size === parsed.data.tabs.length
      && (parsed.data.tabs.length === 0 || parsed.data.tabs.some(item => item.id === parsed.data.activeId))) return { tabs: parsed.data.tabs, activeId: parsed.data.activeId };
  }
  const tab = newPanelTab(fallbackKind === 'image' ? 'browser' : fallbackKind);
  return { tabs: [tab], activeId: tab.id };
}
export function savePanelState(storage: Pick<Storage, 'setItem'>, sessionId: string, state: PanelState) {
  storage.setItem(`echora.panel.${sessionId}`, JSON.stringify({ version: 2, ...state }));
}
export function closePanelTab(state: PanelState, id: string): PanelState {
  const index = state.tabs.findIndex(item => item.id === id);
  const tabs = state.tabs.filter(item => item.id !== id);
  return { tabs, activeId: state.activeId === id ? (tabs[Math.min(index, tabs.length - 1)]?.id ?? '') : state.activeId };
}
export function movePanelTab(state: PanelState, id: string, beforeId: string): PanelState {
  if (id === beforeId) return state;
  const source = state.tabs.find(item => item.id === id)!;
  const tabs = state.tabs.filter(item => item.id !== id);
  tabs.splice(tabs.findIndex(item => item.id === beforeId), 0, source);
  return { ...state, tabs };
}
