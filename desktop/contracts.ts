import type { EventRecord } from '../src/domain.js';
import type { ConversationHistory } from '../src/conversation.js';

export interface DesktopBootstrap {
  clientId: string;
  device: { id: 'local'; name: string; platform: string };
  dataDir: string;
  homeDirectory: string;
  version: string;
  brandFont: string | null;
}

export interface BrowserBounds {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface BrowserState {
  tabId: string;
  url: string;
  title: string;
  canGoBack: boolean;
  canGoForward: boolean;
  error?: string;
}

export interface BrowserDownload {
  id: string; filename: string; url: string; path: string;
  state: 'progressing' | 'completed' | 'cancelled' | 'interrupted'; receivedBytes: number; totalBytes: number;
}

export type TerminalViewEvent =
  | { id: string; data: string }
  | { id: string; exitCode: number };

export interface TerminalSnapshot {
  output: string;
  running: boolean;
}

export type StreamStatus = { state: 'connected' } | { state: 'disconnected'; error: string };
export type RequestMethod = 'GET' | 'POST' | 'PATCH';

export interface PrepareProjectSourcesInput {
  name: string;
  paths: string[];
  createDefault: boolean;
}

export interface PreparedProjectSources {
  name: string;
  paths: string[];
}

export interface ProjectRepository { label: string; rootPath: string }
export interface PullRequestSummary {
  number: number; title: string; url: string; state: 'OPEN' | 'CLOSED' | 'MERGED'; isDraft: boolean;
  author: string | null; updatedAt: string; headRefName: string; baseRefName: string;
}
export type PullRequestList = { status: 'ready'; repository: string; items: PullRequestSummary[] }
  | { status: 'unavailable'; reason: 'not-repository' | 'no-origin' };

export interface DesktopBridge {
  bootstrap(): Promise<DesktopBootstrap>;
  request<T>(method: RequestMethod, path: string, body?: unknown): Promise<T>;
  loadConversation(sessionId: string): Promise<ConversationHistory>;
  subscribe(sessionId: string, after: number, onEvent: (event: EventRecord) => void,
    onStatus: (status: StreamStatus) => void): () => void;
  chooseDirectory(): Promise<string | null>;
  chooseDirectories(): Promise<string[]>;
  prepareProjectSources(input: PrepareProjectSourcesInput): Promise<PreparedProjectSources>;
  projectRepository(path: string): Promise<ProjectRepository | null>;
  listPullRequests(path: string): Promise<PullRequestList>;
  openExternal(url: string): Promise<void>;
  openPath(path: string): Promise<void>;
  openInTerminal(path: string): Promise<void>;
  revealPath(path: string): Promise<void>;
  setTheme(mode: 'light' | 'dark' | 'system'): Promise<void>;
  browserNavigate(input: { tabId: string; sessionId: string; url: string; bounds: BrowserBounds }): Promise<BrowserState>;
  browserAction(tabId: string, action: 'back' | 'forward' | 'reload'): Promise<BrowserState>;
  browserSetBounds(tabId: string, sessionId: string, bounds: BrowserBounds | null): Promise<void>;
  browserZoom(tabId: string, factor: number): Promise<number>;
  browserPrint(tabId: string): Promise<void>;
  browserCapture(tabId: string): Promise<void>;
  browserClearData(kind: 'cookies' | 'cache' | 'downloads'): Promise<void>;
  browserDownloads(): Promise<BrowserDownload[]>;
  browserRemoveDownload(id: string): Promise<void>;
  onBrowserDownloads(callback: (downloads: BrowserDownload[]) => void): () => void;
  browserGetState(tabId: string): Promise<BrowserState | null>;
  browserClose(tabId: string): Promise<void>;
  browserFind(tabId: string, text: string, forward: boolean): Promise<{ matches: number; activeMatch: number }>;
  browserStopFind(tabId: string): Promise<void>;
  onBrowserState(callback: (state: BrowserState) => void): () => void;
  terminalOpen(input: { id: string; sessionId: string; cwd: string; cols: number; rows: number }): Promise<TerminalSnapshot>;
  terminalWrite(id: string, data: string): Promise<void>;
  terminalResize(id: string, cols: number, rows: number): Promise<void>;
  terminalClose(id: string): Promise<void>;
  closeSessionResources(sessionId: string): Promise<void>;
  onTerminalData(callback: (event: TerminalViewEvent) => void): () => void;
}

declare global {
  interface Window { echora: DesktopBridge }
}
