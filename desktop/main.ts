import { app, BrowserWindow, clipboard, dialog, ipcMain, nativeImage, nativeTheme, Notification, session, shell, WebContentsView, type IpcMainEvent, type IpcMainInvokeEvent } from 'electron';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { access, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { homedir, hostname } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import originalFs from 'original-fs';
import { z } from 'zod';
import { readInstalledBrandFont } from './brand-font.js';
import { BrowserAgentBridge, BrowserCdpController, webUrlSchema, type ManagedBrowserEntry } from './browser-cdp.js';
import { BrowserCookieBridge, importCookiesText } from './browser-cookies.js';
import { importFromLocalChrome, listLocalChromeProfiles } from './chrome-local-cookies.js';
import type {
  BoardItemRecord,
  BrowserAgentEvent,
  BrowserBounds,
  BrowserCaptureResult,
  BrowserDownload,
  BrowserOpenTabEvent,
  BrowserState,
  DesktopBootstrap,
  RemoteDeviceSummary,
  ScheduledNotificationRecord,
  SessionRecord,
  StreamStatus,
  TaskRecord,
  WorktreeCreateResult,
  WorktreeDeviceConfig,
  WorktreeSummary,
} from './contracts.js';
import {
  aggregateUsageReport,
  desktopRequestSchema,
  DeviceEndpointRegistry,
  followBoard,
  followSchedules,
  followSession,
  listAllDeviceAccounts,
  loadConversation,
  orchestrateCrossDeviceSync,
  remoteEndpointSchema,
  requestForDevice,
  serverRequest,
  type RegisteredDeviceEndpoint,
  type ServerEndpoint,
} from './server-client.js';
import { connectLocalServer } from './server-launcher.js';
import { prepareProjectSources, prepareProjectSourcesSchema } from './project-directories.js';
import {
  checkoutProjectBranch,
  listExternalEditors,
  listLocalServers,
  openInEditor,
  projectBranchContext,
  projectRepository,
  projectRepositoryPathSchema,
  runProjectGitAction,
} from './project-repository.js';
import { InteractiveTerminals } from './interactive-terminal.js';

// Reference assets and theme colors use sRGB; keep their values stable across display profiles.
app.commandLine.appendSwitch('force-color-profile', 'srgb');

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const desktopLaunchId = randomUUID();
if (process.env.ECHORA_USER_DATA_DIR) {
  const userDataDir = resolve(process.env.ECHORA_USER_DATA_DIR);
  mkdirSync(userDataDir, { recursive: true });
  app.setPath('userData', userDataDir);
}
const rendererPath = join(root, 'dist-renderer/index.html');
const developmentUrl = process.env.ECHORA_RENDERER_URL;
if (developmentUrl) {
  const url = new URL(developmentUrl);
  if (url.protocol !== 'http:' || !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('ECHORA_RENDERER_URL must be a local HTTP URL');
  }
}
const rendererUrl = developmentUrl ? new URL(developmentUrl).href : pathToFileURL(rendererPath).href;
const configuredDataDir = process.env.ECHORA_DATA_DIR;
const dataDir = resolve(configuredDataDir?.trim() ? configuredDataDir : join(homedir(), '.echora'));
const boundsSchema = z.object({
  x: z.number().int().min(0), y: z.number().int().min(0),
  width: z.number().int().min(1).max(16_384), height: z.number().int().min(1).max(16_384),
}).strict();
const browserTabIdSchema = z.string().min(1).max(128);
const terminalIdSchema = z.string().min(1).max(128);
const resourceSessionIdSchema = z.string().min(1).max(32_768);
const pullRequestTargetSchema = z.object({
  path: projectRepositoryPathSchema,
  number: z.number().int().positive(),
}).strict();
const imageExportDataUrl = /^data:image\/(png|jpeg|webp|gif|avif);base64,([A-Za-z0-9+/=]+)$/;
const imageExportSchema = z.object({
  dataUrl: z.string().min(1).max(48 * 1024 * 1024).regex(imageExportDataUrl),
  fileName: z.string().trim().min(1).max(32_768),
}).strict();

let window: BrowserWindow | null = null;
const browserDownloads = new Map<string, BrowserDownload>();
const removedDownloads = new Set<string>();
let browserSessionInitialized = false;
const browsers = new Map<string, ManagedBrowserEntry>();
const activeBrowserTabBySession = new Map<string, string>();
let lastActiveBrowserTabId: string | null = null;
const chromeCookieExtensionDir = join(root, 'extensions', 'chrome-cookie-bridge');
const browserCookieBridge = new BrowserCookieBridge(
  () => session.fromPartition('persist:echora-browser').cookies,
  chromeCookieExtensionDir,
  record => {
    if (window && !window.isDestroyed()) window.webContents.send('desktop:browser:cookie-import', record);
  },
);
let browserCdpController: BrowserCdpController | null = null;
let browserAgentBridge: BrowserAgentBridge | null = null;
const deviceRegistry = new DeviceEndpointRegistry();
const remoteDevicesPath = join(dataDir, 'remote-devices.json');

const persistedRemoteDeviceSchema = z.object({
  deviceId: z.string().min(1).max(200),
  name: z.string().min(1).max(500),
  platform: z.string().min(1).max(100),
  url: z.string().min(1),
  token: z.string().min(32),
  permission: z.enum(['allow', 'deny']).default('allow'),
  repoRoots: z.record(z.string(), z.string()).default({}),
});

async function loadPersistedRemoteDevices(): Promise<void> {
  try {
    const raw = await readFile(remoteDevicesPath, 'utf8');
    const parsed = z.array(persistedRemoteDeviceSchema).parse(JSON.parse(raw));
    for (const item of parsed) {
      const endpoint = remoteEndpointSchema.safeParse({ url: item.url, token: item.token, pid: 0 });
      if (!endpoint.success) continue;
      deviceRegistry.set({
        deviceId: item.deviceId,
        name: item.name,
        platform: item.platform,
        mode: 'device',
        endpoint: { ...endpoint.data, url: endpoint.data.url.replace(/\/$/, '') },
        permission: item.permission,
        repoRoots: item.repoRoots,
      });
    }
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'ENOENT') {
      console.warn('Failed to load remote-devices.json:', cause);
    }
  }
}

async function savePersistedRemoteDevices(): Promise<void> {
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  const records = deviceRegistry.list().map(entry => ({
    deviceId: entry.deviceId,
    name: entry.name ?? entry.deviceId,
    platform: entry.platform ?? 'unknown',
    url: entry.endpoint.url,
    token: entry.endpoint.token,
    permission: entry.permission,
    repoRoots: entry.repoRoots ?? {},
  }));
  const tmp = `${remoteDevicesPath}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(records, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, remoteDevicesPath);
}

async function probeRemoteDeviceSummary(entry: RegisteredDeviceEndpoint): Promise<RemoteDeviceSummary> {
  let connected = false;
  let name = entry.name ?? entry.deviceId;
  let platform = entry.platform ?? 'unknown';
  let defaultWorktreeRoot: string | null = null;
  try {
    const health = await fetch(`${entry.endpoint.url}/health`, {
      signal: AbortSignal.timeout(4_000),
    });
    if (health.ok) {
      const data = await health.json() as { device?: { id?: string; name?: string; platform?: string } };
      connected = true;
      if (data.device?.name) name = data.device.name;
      if (data.device?.platform) platform = data.device.platform;
      if (entry.permission === 'allow') {
        const config = await serverRequest<WorktreeDeviceConfig>(
          entry.endpoint,
          'GET',
          `/worktrees/config?${new URLSearchParams({ deviceId: entry.deviceId })}`,
          undefined,
          AbortSignal.timeout(4_000),
        ).catch(() => null);
        if (config) defaultWorktreeRoot = config.defaultRoot;
      }
    }
  } catch {
    connected = false;
  }
  return {
    id: entry.deviceId,
    name,
    platform,
    mode: entry.mode ?? 'device',
    url: entry.endpoint.url,
    permission: entry.permission,
    connected,
    defaultWorktreeRoot,
    repoRoots: entry.repoRoots ?? {},
  };
}
const interactiveTerminals = new InteractiveTerminals(event => {
  if (window && !window.isDestroyed()) window.webContents.send('desktop:terminal:data', event);
});
let endpoint: Promise<ServerEndpoint> | null = null;
let connectionAttempt: Promise<ServerEndpoint> | null = null;
let startupConnection: Promise<ServerEndpoint> | null = null;
let identity: Promise<DesktopBootstrap> | null = null;
const subscriptions = new Map<string, AbortController>();

function connectDesktopServer(): Promise<ServerEndpoint> {
  if (connectionAttempt) return connectionAttempt;
  const attempt = connectLocalServer({
    dataDir, cliPath: join(root, 'dist/cli.js'), executable: process.execPath,
    agentDir: process.env.ECHORA_AGENT_DIR ? resolve(process.env.ECHORA_AGENT_DIR) : null,
  });
  endpoint = attempt;
  connectionAttempt = attempt;
  // Only an explicit bootstrap may start another attempt after this one settles.
  void attempt.then(() => { connectionAttempt = null; }, () => { connectionAttempt = null; });
  return attempt;
}

function connectedServer(): Promise<ServerEndpoint> {
  if (!endpoint) throw new Error('Connect the desktop before requesting server data');
  return endpoint;
}

function isRendererDocument(url: string): boolean {
  try {
    const current = new URL(url);
    const expected = new URL(rendererUrl);
    current.hash = '';
    expected.hash = '';
    current.search = '';
    expected.search = '';
    return current.href === expected.href;
  } catch {
    return false;
  }
}

function isTrustedSender(event: IpcMainInvokeEvent | IpcMainEvent): boolean {
  return !!window && event.sender === window.webContents && event.senderFrame === window.webContents.mainFrame
    && isRendererDocument(event.senderFrame.url);
}

function assertSender(event: IpcMainInvokeEvent): BrowserWindow {
  if (!window || !isTrustedSender(event)) {
    throw new Error('Desktop API is only available to the application window');
  }
  return window;
}

function browserState(tabId: string, view: WebContentsView): BrowserState {
  const contents = view.webContents;
  const pendingUrl = browsers.get(tabId)?.pendingUrl ?? '';
  return {
    tabId,
    url: contents.getURL() || pendingUrl, title: contents.getTitle(),
    canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward(),
  };
}

function publishBrowserState(tabId: string, error?: string): void {
  const browser = browsers.get(tabId);
  if (window && !window.isDestroyed() && browser && !browser.view.webContents.isDestroyed()) {
    window.webContents.send('desktop:browser:state', {
      ...browserState(tabId, browser.view),
      ...(error ? { error } : {}),
    });
  }
}

function ensureBrowser(tabId: string, sessionId: string | null = null): WebContentsView {
  const existing = browsers.get(tabId);
  if (existing) {
    if (sessionId && !existing.sessionId) existing.sessionId = sessionId;
    return existing.view;
  }
  const browserSession = session.fromPartition('persist:echora-browser');
  browserSession.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  browserSession.setPermissionCheckHandler(() => false);
  if (!browserSessionInitialized) {
    browserSessionInitialized = true;
    browserSession.on('will-download', (_event, item) => {
      const id = randomUUID();
      const publish = (state: BrowserDownload['state']) => {
        if (removedDownloads.has(id)) return;
        browserDownloads.set(id, { id, filename: item.getFilename(), url: item.getURL(), path: item.getSavePath(), state,
          receivedBytes: item.getReceivedBytes(), totalBytes: item.getTotalBytes() });
        if (window && !window.isDestroyed()) window.webContents.send('desktop:browser:downloads', [...browserDownloads.values()]);
      };
      publish('progressing');
      item.on('updated', (_event, state) => publish(state));
      item.once('done', (_event, state) => {
        publish(state);
        removedDownloads.delete(id);
      });
    });
  }
  const view = new WebContentsView({
    webPreferences: {
      session: browserSession, nodeIntegration: false, contextIsolation: true, sandbox: true,
      webSecurity: true, allowRunningInsecureContent: false,
    },
  });
  const contents = view.webContents;
  contents.setWindowOpenHandler((details) => {
    if (webUrlSchema.safeParse(details.url).success) {
      const currentEntry = browsers.get(tabId);
      const nextTabId = randomUUID();
      const targetSessionId = currentEntry?.sessionId ?? null;
      const nextView = ensureBrowser(nextTabId, targetSessionId);
      const nextEntry = browsers.get(nextTabId);
      if (nextEntry) nextEntry.pendingUrl = details.url;
      const loadOptions = details.referrer.url && webUrlSchema.safeParse(details.referrer.url).success
        ? { httpReferrer: details.referrer.url }
        : undefined;
      void nextView.webContents.loadURL(details.url, loadOptions).catch((cause: unknown) => {
        const code = (cause as { errno?: number; code?: string })?.errno;
        if (code !== -3 && (cause as { code?: string })?.code !== 'ERR_ABORTED') {
          publishBrowserState(nextTabId, `Browser load failed: ${cause instanceof Error ? cause.message : String(cause)}`);
        }
      });
      if (window && !window.isDestroyed()) {
        const event: BrowserOpenTabEvent = {
          sourceTabId: tabId,
          tabId: nextTabId,
          sessionId: targetSessionId,
          url: details.url,
          activate: details.disposition !== 'background-tab',
        };
        window.webContents.send('desktop:browser:open-tab', event);
      }
    }
    return { action: 'deny' };
  });
  contents.on('will-navigate', (event, url) => { if (!webUrlSchema.safeParse(url).success) event.preventDefault(); });
  contents.on('will-redirect', (event, url) => { if (!webUrlSchema.safeParse(url).success) event.preventDefault(); });
  contents.on('did-navigate', () => {
    const entry = browsers.get(tabId);
    if (entry) entry.pendingUrl = null;
    publishBrowserState(tabId);
  });
  contents.on('did-navigate-in-page', () => publishBrowserState(tabId));
  contents.on('did-finish-load', () => {
    const entry = browsers.get(tabId);
    if (entry) entry.pendingUrl = null;
    publishBrowserState(tabId);
  });
  contents.on('page-title-updated', () => publishBrowserState(tabId));
  contents.on('did-fail-load', (_event, code, description, _url, mainFrame) => {
    const entry = browsers.get(tabId);
    if (entry) entry.pendingUrl = null;
    if (mainFrame && code !== -3) publishBrowserState(tabId, `Browser load failed: ${description} (${code})`);
  });
  browsers.set(tabId, { view, attached: false, sessionId, lastBounds: null, pendingUrl: null });
  return view;
}

function setActiveBrowserTab(tabId: string, sessionId: string | null = null): void {
  lastActiveBrowserTabId = tabId;
  if (sessionId) activeBrowserTabBySession.set(sessionId, tabId);
}

function getActiveBrowserTab(sessionId: string | null = null): string | null {
  if (sessionId) {
    const candidate = activeBrowserTabBySession.get(sessionId);
    if (candidate && browsers.has(candidate)) return candidate;
  }
  if (lastActiveBrowserTabId && browsers.has(lastActiveBrowserTabId)) return lastActiveBrowserTabId;
  return null;
}

function setBrowserBounds(owner: BrowserWindow, tabId: string, bounds: BrowserBounds | null, sessionId: string | null = null): void {
  const browser = browsers.get(tabId);
  if (!bounds) {
    if (browser?.attached) owner.contentView.removeChildView(browser.view);
    if (browser) browser.attached = false;
    return;
  }
  const view = ensureBrowser(tabId, sessionId);
  const entry = browsers.get(tabId)!;
  if (sessionId) entry.sessionId = sessionId;
  setActiveBrowserTab(tabId, sessionId ?? entry.sessionId);
  const { width, height } = owner.getContentBounds();
  if (bounds.x >= width || bounds.y >= height) throw new Error('Browser bounds are outside the application window');
  if (!entry.attached) {
    owner.contentView.addChildView(view);
    entry.attached = true;
    if (view.webContents.getURL()) publishBrowserState(tabId);
  }
  const applied = {
    x: bounds.x, y: bounds.y,
    width: Math.min(bounds.width, width - bounds.x), height: Math.min(bounds.height, height - bounds.y),
  };
  entry.lastBounds = applied;
  view.setBounds(applied);
}

function closeBrowser(tabId: string): void {
  const browser = browsers.get(tabId);
  if (!browser) return;
  if (browser.attached && window && !window.isDestroyed()) window.contentView.removeChildView(browser.view);
  if (!browser.view.webContents.isDestroyed()) {
    if (browser.view.webContents.debugger.isAttached()) {
      try { browser.view.webContents.debugger.detach(); } catch {}
    }
    browser.view.webContents.close({ waitForBeforeUnload: false });
  }
  browsers.delete(tabId);
  if (lastActiveBrowserTabId === tabId) lastActiveBrowserTabId = null;
  for (const [sessionKey, activeId] of activeBrowserTabBySession.entries()) {
    if (activeId === tabId) activeBrowserTabBySession.delete(sessionKey);
  }
}

function emitBrowserAgentEvent(event: BrowserAgentEvent): void {
  if (window && !window.isDestroyed()) {
    window.webContents.send('desktop:browser:agent-event', event);
  }
}

function ensureBrowserCdpController(): BrowserCdpController {
  if (!browserCdpController) {
    browserCdpController = new BrowserCdpController({
      browsers,
      ensureBrowser,
      closeBrowser,
      publishBrowserState,
      emitAgentEvent: emitBrowserAgentEvent,
      getActiveTabId: getActiveBrowserTab,
      setActiveTabId: setActiveBrowserTab,
    });
  }
  return browserCdpController;
}

function closeSessionResources(sessionId: string): void {
  interactiveTerminals.closeSession(sessionId);
  for (const [tabId, browser] of browsers) {
    if (browser.sessionId === sessionId) closeBrowser(tabId);
  }
}

function imageExport(input: unknown): { bytes: Buffer; fileName: string; extension: string; mimeType: string } {
  const payload = imageExportSchema.parse(input);
  const match = imageExportDataUrl.exec(payload.dataUrl)!;
  const mimeType = `image/${match[1]}`;
  const bytes = Buffer.from(match[2]!, 'base64');
  if (!bytes.length) throw new Error('Image data is empty');
  if (mimeType !== 'image/avif' && nativeImage.createFromBuffer(bytes).isEmpty()) {
    throw new Error('Image data cannot be decoded');
  }
  const extension = match[1] === 'jpeg' ? '.jpg' : `.${match[1]}`;
  const sanitized = basename(payload.fileName).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_') || 'image';
  let stem = sanitized.replace(/\.[^.]+$/, '') || 'image';
  const maximumStemBytes = 255 - extension.length;
  while (stem && Buffer.byteLength(stem) > maximumStemBytes) stem = stem.slice(0, -1);
  const fileName = `${stem || 'image'}${extension}`;
  return { bytes, fileName, extension, mimeType };
}

async function writeTemporaryImage(input: unknown): Promise<string> {
  const image = imageExport(input);
  const directory = join(app.getPath('temp'), 'echora-images');
  await mkdir(directory, { recursive: true });
  const path = join(directory, `${Date.now()}-${randomUUID()}${image.extension}`);
  await writeFile(path, image.bytes);
  return path;
}

async function desktopIdentityValue(): Promise<DesktopBootstrap> {
  const identityDir = app.getPath('userData');
  await mkdir(identityDir, { recursive: true });
  const path = join(identityDir, 'client-id');
  let stored: string | null = null;
  let clientId: string;
  try { stored = (await readFile(path, 'utf8')).trim(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const parsed = z.uuid().safeParse(stored);
  if (parsed.success) clientId = parsed.data;
  else {
    clientId = randomUUID();
    const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${clientId}\n`, { mode: 0o600, flag: 'wx' });
    try { await rename(temporaryPath, path); }
    finally { await unlink(temporaryPath).catch(error => { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }); }
  }
  const brandFont = process.platform === 'darwin'
    ? await readInstalledBrandFont([
      '/Applications/ChatGPT.app/Contents/Resources/app.asar',
      join(homedir(), 'Applications/ChatGPT.app/Contents/Resources/app.asar'),
    ], originalFs.promises.open).catch(() => null)
    : null;
  return { clientId, launchId: desktopLaunchId,
    device: { id: 'local', name: hostname(), platform: process.platform }, dataDir,
    version: app.getVersion(), homeDirectory: homedir(), brandFont };
}

function desktopIdentity(): Promise<DesktopBootstrap> {
  if (!identity) {
    const attempt = desktopIdentityValue();
    identity = attempt;
    void attempt.catch(() => { if (identity === attempt) identity = null; });
  }
  return identity;
}

function registerDesktopApi(): void {
  ipcMain.handle('desktop:bootstrap', async event => {
    assertSender(event);
    const connection = startupConnection ?? connectDesktopServer();
    startupConnection = null;
    await connection;
    return desktopIdentity();
  });
  ipcMain.handle('desktop:request', async (event, raw: unknown) => {
    assertSender(event);
    const request = desktopRequestSchema.parse(raw);
    const result = await requestForDevice(await connectedServer(), deviceRegistry, request);
    if (request.method === 'POST') {
      const deleted = z.object({ deletedIds: z.array(z.string()) }).safeParse(result);
      if (deleted.success) for (const id of deleted.data.deletedIds) closeSessionResources(id);
    }
    return result;
  });
  ipcMain.handle('desktop:conversation', async (event, raw: unknown) => {
    assertSender(event);
    const sessionId = z.uuid().parse(raw);
    return loadConversation(await connectedServer(), sessionId);
  });
  ipcMain.handle('desktop:directory', async event => {
    const owner = assertSender(event);
    const result = await dialog.showOpenDialog(owner, { title: '选择工作目录', properties: ['openDirectory'] });
    return result.canceled ? null : result.filePaths[0]!;
  });
  ipcMain.handle('desktop:directories', async event => {
    const owner = assertSender(event);
    const result = await dialog.showOpenDialog(owner, {
      title: '添加源文件夹', buttonLabel: '添加', properties: ['openDirectory', 'multiSelections'],
    });
    return result.canceled ? [] : result.filePaths;
  });
  ipcMain.handle('desktop:local-path', async (event, raw: unknown) => {
    const owner = assertSender(event);
    const input = z.object({
      title: z.string().max(200).optional(),
      kind: z.enum(['file', 'directory', 'any']).default('any'),
    }).strict().parse(raw ?? {});
    const properties: Array<'openFile' | 'openDirectory'> = input.kind === 'file'
      ? ['openFile']
      : input.kind === 'directory'
        ? ['openDirectory']
        : ['openFile', 'openDirectory'];
    const result = await dialog.showOpenDialog(owner, {
      title: input.title ?? '选择本地路径',
      properties,
    });
    return result.canceled ? null : result.filePaths[0]!;
  });
  ipcMain.handle('desktop:project-sources', async (event, raw: unknown) => {
    assertSender(event);
    return prepareProjectSources(prepareProjectSourcesSchema.parse(raw), join(app.getPath('documents'), 'Echora'));
  });
  ipcMain.handle('desktop:project-repository', (event, raw: unknown) => {
    assertSender(event);
    return projectRepository(projectRepositoryPathSchema.parse(raw));
  });
  ipcMain.handle('desktop:project-branch-context', (event, raw: unknown) => {
    assertSender(event);
    return projectBranchContext(projectRepositoryPathSchema.parse(raw));
  });
  ipcMain.handle('desktop:checkout-project-branch', (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      path: projectRepositoryPathSchema,
      branch: z.string().trim().min(1).max(1024),
      create: z.boolean(),
    }).strict().parse(raw);
    return checkoutProjectBranch(input.path, input.branch, input.create);
  });
  ipcMain.handle('desktop:project-git-action', (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      path: projectRepositoryPathSchema,
      action: z.enum(['commit', 'pull', 'push', 'commit_and_push']),
      message: z.string().max(20_000).optional(),
    }).strict().parse(raw);
    return runProjectGitAction(input.path, input.action, input.message);
  });
  ipcMain.handle('desktop:list-external-editors', (event) => {
    assertSender(event);
    return listExternalEditors();
  });
  ipcMain.handle('desktop:open-in-editor', async (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      path: projectRepositoryPathSchema,
      editorId: z.string().trim().min(1).max(64),
    }).strict().parse(raw);
    if (input.editorId === 'finder' && process.platform !== 'darwin') {
      const error = await shell.openPath(input.path);
      if (error) throw new Error(error);
      return;
    }
    await openInEditor(input.path, input.editorId);
  });
  ipcMain.handle('desktop:list-local-servers', (event) => {
    assertSender(event);
    return listLocalServers();
  });
  ipcMain.handle('desktop:task-workspace', async (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      path: projectRepositoryPathSchema,
      environment: z.enum(['local', 'worktree']),
      baseRef: z.string().trim().min(1).max(1024).optional(),
      branchName: z.string().trim().min(1).max(500).optional(),
      worktreePath: projectRepositoryPathSchema.optional(),
      reusePath: projectRepositoryPathSchema.optional(),
      deviceId: z.string().min(1).max(200).optional(),
      mode: z.enum(['create', 'reuse']).optional(),
      projectId: z.string().max(1000).nullable().optional(),
    }).strict().parse(raw);
    if (input.environment === 'local') {
      return { cwd: input.path, branch: null };
    }
    const local = await connectedServer();
    const created = await requestForDevice<WorktreeCreateResult>(local, deviceRegistry, {
      method: 'POST',
      path: '/worktrees',
      deviceId: input.deviceId,
      body: {
        repoPath: input.path,
        mode: input.mode ?? (input.reusePath ? 'reuse' : 'create'),
        ...(input.baseRef ? { baseRef: input.baseRef } : {}),
        ...(input.branchName ? { branchName: input.branchName } : {}),
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        ...(input.reusePath ? { reusePath: input.reusePath } : {}),
        ...(input.projectId !== undefined ? { projectId: input.projectId } : {}),
      },
    });
    return {
      cwd: created.worktree.path,
      branch: created.worktree.branch,
    };
  });
  ipcMain.handle('desktop:devices:list', async (event) => {
    assertSender(event);
    const local = await connectedServer();
    const localConfig = await serverRequest<WorktreeDeviceConfig>(local, 'GET', '/worktrees/config').catch(() => null);
    const localDevice: RemoteDeviceSummary = {
      id: 'local',
      name: localConfig?.deviceName ?? hostname(),
      platform: localConfig?.platform ?? process.platform,
      mode: 'local',
      permission: 'allow',
      connected: true,
      defaultWorktreeRoot: localConfig?.defaultRoot ?? join(dataDir, 'worktrees'),
      repoRoots: {},
    };
    const remotes = await Promise.all(deviceRegistry.list().map(probeRemoteDeviceSummary));
    return [localDevice, ...remotes];
  });
  ipcMain.handle('desktop:devices:register', async (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      id: z.string().trim().min(1).max(200).optional(),
      name: z.string().trim().min(1).max(500),
      url: z.string().trim().min(1).max(2048),
      token: z.string().trim().min(32).max(2048),
      platform: z.string().trim().min(1).max(100).optional(),
      permission: z.enum(['allow', 'deny']).default('allow'),
      repoRoots: z.record(z.string(), z.string()).default({}),
    }).strict().parse(raw);
    const normalizedUrl = input.url.replace(/\/$/, '');
    const parsedEndpoint = remoteEndpointSchema.parse({ url: normalizedUrl, token: input.token, pid: 0 });
    let detectedId = input.id;
    let detectedName = input.name;
    let detectedPlatform = input.platform ?? 'unknown';
    try {
      const health = await fetch(`${normalizedUrl}/health`, { signal: AbortSignal.timeout(5_000) });
      if (health.ok) {
        const data = await health.json() as { device?: { id?: string; name?: string; platform?: string } };
        if (!detectedId && data.device?.id && data.device.id !== 'local') detectedId = data.device.id;
        if (data.device?.platform && !input.platform) detectedPlatform = data.device.platform;
      }
    } catch {
      // Allow registering offline devices so user can configure them beforehand.
    }
    const deviceId = detectedId && detectedId !== 'local' ? detectedId : `device-${randomUUID().slice(0, 8)}`;
    const entry: RegisteredDeviceEndpoint = {
      deviceId,
      name: detectedName,
      platform: detectedPlatform,
      mode: 'device',
      endpoint: { ...parsedEndpoint, url: normalizedUrl },
      permission: input.permission,
      repoRoots: input.repoRoots,
    };
    deviceRegistry.set(entry);
    await savePersistedRemoteDevices();
    return probeRemoteDeviceSummary(entry);
  });
  ipcMain.handle('desktop:devices:remove', async (event, raw: unknown) => {
    assertSender(event);
    const deviceId = z.string().min(1).max(200).parse(raw);
    if (deviceId === 'local') throw new Error('Cannot remove the local device');
    deviceRegistry.delete(deviceId);
    await savePersistedRemoteDevices();
  });
  ipcMain.handle('desktop:accounts:list-all', async (event) => {
    assertSender(event);
    const local = await connectedServer();
    return listAllDeviceAccounts(local, deviceRegistry, { name: hostname(), platform: process.platform });
  });
  ipcMain.handle('desktop:usage:report', async (event, raw: unknown) => {
    assertSender(event);
    const date = z.iso.datetime({ offset: true }).transform(value => new Date(value).toISOString());
    const input = z.object({
      clientId: z.string().min(1).max(200).optional(),
      from: date.optional(),
      to: date.optional(),
      deviceId: z.string().min(1).max(200).optional(),
      agentRole: z.enum(['orchestrator', 'worker', 'side_chat', 'scheduled']).optional(),
    }).strict().parse(raw ?? {});
    const local = await connectedServer();
    return aggregateUsageReport(local, deviceRegistry, input, hostname());
  });
  ipcMain.handle('desktop:worktree:list-all', async (event, raw: unknown) => {
    assertSender(event);
    const repoPaths = z.array(projectRepositoryPathSchema).max(200).default([]).parse(raw);
    const local = await connectedServer();
    const localWorktrees = await serverRequest<WorktreeSummary[]>(
      local,
      'POST',
      '/worktrees/list',
      { repoPaths },
    );
    const remoteResults = await Promise.all(
      deviceRegistry.list()
        .filter(entry => entry.permission === 'allow')
        .map(async (entry) => {
          try {
            const remoteSeeds = Object.values(entry.repoRoots ?? {}).filter(Boolean);
            return await serverRequest<WorktreeSummary[]>(
              entry.endpoint,
              'POST',
              '/worktrees/list',
              { repoPaths: remoteSeeds, deviceId: entry.deviceId },
              AbortSignal.timeout(8_000),
            );
          } catch {
            return [] as WorktreeSummary[];
          }
        }),
    );
    return [...localWorktrees, ...remoteResults.flat()];
  });
  ipcMain.handle('desktop:worktree:sync', async (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      sourceDeviceId: z.string().min(1).max(200),
      sourcePath: projectRepositoryPathSchema,
      targetDeviceId: z.string().min(1).max(200),
      targetRepoPath: projectRepositoryPathSchema,
      strategy: z.enum(['commit', 'patch']),
      baseRef: z.string().trim().min(1).max(500).optional(),
      targetBranch: z.string().trim().min(1).max(500).optional(),
      targetWorktreePath: projectRepositoryPathSchema.optional(),
      reuseTargetPath: projectRepositoryPathSchema.optional(),
      includeUntracked: z.boolean().optional(),
      verifyCommand: z.string().trim().min(1).max(16_000).optional(),
      verifyTimeoutMs: z.number().int().min(1_000).max(300_000).optional(),
    }).strict().parse(raw);
    return orchestrateCrossDeviceSync(await connectedServer(), deviceRegistry, input);
  });
  ipcMain.handle('desktop:github-inbox', async (event, raw: unknown) => {
    assertSender(event);
    const path = projectRepositoryPathSchema.parse(raw);
    return serverRequest(await connectedServer(), 'GET', `/github/inbox?${new URLSearchParams({ cwd: path })}`);
  });
  ipcMain.handle('desktop:github-pull-request', async (event, raw: unknown) => {
    assertSender(event);
    const input = pullRequestTargetSchema.parse(raw);
    return serverRequest(
      await connectedServer(),
      'GET',
      `/github/pull-request?${new URLSearchParams({ cwd: input.path, number: String(input.number) })}`,
    );
  });
  ipcMain.handle('desktop:github-pull-request-diff', async (event, raw: unknown) => {
    assertSender(event);
    const input = pullRequestTargetSchema.parse(raw);
    return serverRequest(
      await connectedServer(),
      'GET',
      `/github/pull-request/diff?${new URLSearchParams({ cwd: input.path, number: String(input.number) })}`,
    );
  });
  ipcMain.handle('desktop:github-issue', async (event, raw: unknown) => {
    assertSender(event);
    const input = pullRequestTargetSchema.parse(raw);
    return serverRequest(
      await connectedServer(),
      'GET',
      `/github/issue?${new URLSearchParams({ cwd: input.path, number: String(input.number) })}`,
    );
  });
  ipcMain.handle('desktop:github-pull-request-action', async (event, raw: unknown) => {
    assertSender(event);
    const input = pullRequestTargetSchema.extend({
      action: z.enum(['merge', 'ready', 'draft', 'close', 'reopen']),
      method: z.enum(['merge', 'squash', 'rebase']).optional(),
    }).strict().parse(raw);
    await serverRequest(await connectedServer(), 'POST', '/github/pull-request/action', {
      cwd: input.path,
      number: input.number,
      action: input.action,
      ...(input.method ? { method: input.method } : {}),
    });
  });
  ipcMain.handle('desktop:github-comment', async (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      path: projectRepositoryPathSchema,
      kind: z.enum(['pullRequest', 'issue']),
      number: z.number().int().positive(),
      body: z.string().trim().min(1).max(100_000),
    }).strict().parse(raw);
    await serverRequest(await connectedServer(), 'POST', '/github/comment', {
      cwd: input.path,
      kind: input.kind,
      number: input.number,
      body: input.body,
    });
  });
  ipcMain.handle('desktop:github-review-submit', async (event, raw: unknown) => {
    assertSender(event);
    const input = pullRequestTargetSchema.extend({
      event: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']),
      body: z.string().trim().max(100_000).optional(),
    }).strict().parse(raw);
    await serverRequest(await connectedServer(), 'POST', '/github/review/submit', {
      cwd: input.path,
      number: input.number,
      event: input.event,
      ...(input.body !== undefined ? { body: input.body } : {}),
    });
  });
  ipcMain.handle('desktop:github-review-reply', async (event, raw: unknown) => {
    assertSender(event);
    const input = pullRequestTargetSchema.extend({
      commentId: z.string().trim().min(1).max(500),
      body: z.string().trim().min(1).max(100_000),
    }).strict().parse(raw);
    await serverRequest(await connectedServer(), 'POST', '/github/review/reply', {
      cwd: input.path,
      number: input.number,
      commentId: input.commentId,
      body: input.body,
    });
  });
  ipcMain.handle('desktop:github-review-thread', async (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      path: projectRepositoryPathSchema,
      threadId: z.string().trim().min(1).max(500),
      resolved: z.boolean(),
    }).strict().parse(raw);
    await serverRequest(await connectedServer(), 'POST', '/github/review/thread', {
      cwd: input.path,
      threadId: input.threadId,
      resolved: input.resolved,
    });
  });
  ipcMain.handle('desktop:github-review-request', async (event, raw: unknown) => {
    assertSender(event);
    const input = pullRequestTargetSchema.extend({
      reviewers: z.array(z.string().trim().min(1).max(100)).min(1).max(100),
    }).strict().parse(raw);
    await serverRequest(await connectedServer(), 'POST', '/github/review/request', {
      cwd: input.path,
      number: input.number,
      reviewers: input.reviewers,
    });
  });
  ipcMain.handle('desktop:external', async (event, raw: unknown) => {
    assertSender(event);
    await shell.openExternal(webUrlSchema.parse(raw));
  });
  ipcMain.handle('desktop:reveal', (event, raw: unknown) => {
    assertSender(event);
    const path = z.string().min(1).max(32_768).refine(value => resolve(value) === value, 'Path must be absolute').parse(raw);
    shell.showItemInFolder(path);
  });
  ipcMain.handle('desktop:open-path', async (event, raw: unknown) => {
    assertSender(event);
    const path = projectRepositoryPathSchema.parse(raw);
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  });
  ipcMain.handle('desktop:image-save', async (event, raw: unknown) => {
    const owner = assertSender(event);
    const image = imageExport(raw);
    const result = await dialog.showSaveDialog(owner, {
      title: '存储图片',
      defaultPath: join(app.getPath('pictures'), image.fileName),
      filters: [{ name: image.mimeType === 'image/png' ? 'PNG 图片' : '图片', extensions: [image.extension.slice(1)] }],
      properties: ['showOverwriteConfirmation'],
    });
    if (result.canceled || !result.filePath) return null;
    const path = extname(result.filePath).toLowerCase() === image.extension
      ? result.filePath
      : `${result.filePath.replace(/\.[^./\\]+$/, '')}${image.extension}`;
    if (path !== result.filePath) {
      let exists = true;
      try { await access(path); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        exists = false;
      }
      if (exists) {
        const confirmation = await dialog.showMessageBox(owner, {
          type: 'warning',
          buttons: ['取消', '替换'],
          defaultId: 1,
          cancelId: 0,
          message: `“${basename(path)}”已存在，要替换它吗？`,
        });
        if (confirmation.response !== 1) return null;
      }
    }
    await writeFile(path, image.bytes);
    return path;
  });
  ipcMain.handle('desktop:image-open', async (event, raw: unknown) => {
    assertSender(event);
    const path = await writeTemporaryImage(raw);
    const error = await shell.openPath(path);
    if (error) throw new Error(error);
  });
  ipcMain.handle('desktop:image-reveal', async (event, raw: unknown) => {
    assertSender(event);
    const path = await writeTemporaryImage(raw);
    shell.showItemInFolder(path);
  });
  ipcMain.handle('desktop:image-copy', (event, raw: unknown) => {
    assertSender(event);
    const image = imageExport(raw);
    const decoded = nativeImage.createFromBuffer(image.bytes);
    if (decoded.isEmpty()) throw new Error('Image cannot be copied');
    clipboard.writeImage(decoded);
  });
  ipcMain.handle('desktop:open-terminal', async (event, raw: unknown) => {
    assertSender(event);
    const path = projectRepositoryPathSchema.parse(raw);
    if (process.platform === 'darwin') await promisify(execFile)('open', ['-a', 'Terminal', path]);
    else throw new Error('Opening the system terminal is supported on macOS');
  });
  ipcMain.handle('desktop:browser:zoom', (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({ tabId: browserTabIdSchema, factor: z.number().min(0.25).max(5) }).strict().parse(raw);
    const browser = browsers.get(input.tabId);
    if (!browser) throw new Error('Open a browser page first');
    browser.view.webContents.setZoomFactor(input.factor);
    return browser.view.webContents.getZoomFactor();
  });
  ipcMain.handle('desktop:browser:print', async (event, raw: unknown) => {
    assertSender(event);
    const browser = browsers.get(browserTabIdSchema.parse(raw));
    if (!browser) throw new Error('Open a browser page first');
    await new Promise<void>((resolvePrint, reject) => browser.view.webContents.print({}, (success, reason) => {
      if (success || reason === 'cancelled') resolvePrint(); else reject(new Error(reason));
    }));
  });
  ipcMain.handle('desktop:browser:capture', async (event, raw: unknown): Promise<BrowserCaptureResult> => {
    const owner = assertSender(event);
    const tabId = browserTabIdSchema.parse(raw);
    const browser = browsers.get(tabId);
    if (!browser) throw new Error('Open a browser page first');
    const contents = browser.view.webContents;
    const wasAttached = browser.attached;
    if (!wasAttached && browser.lastBounds) {
      setBrowserBounds(owner, tabId, browser.lastBounds, browser.sessionId);
      await new Promise(resolveDelay => setTimeout(resolveDelay, 40));
    }
    try {
      const image = await contents.capturePage();
      const png = image.toPNG();
      if (!png.length) throw new Error('Captured browser screenshot is empty');
      clipboard.writeImage(nativeImage.createFromBuffer(png));
      const url = contents.getURL();
      const title = contents.getTitle();
      let slug = 'page';
      try {
        if (url) slug = new URL(url).hostname.replace(/[^a-zA-Z0-9._-]+/g, '-') || 'page';
      } catch {
        slug = 'page';
      }
      return {
        dataUrl: `data:image/png;base64,${png.toString('base64')}`,
        mimeType: 'image/png',
        fileName: `screenshot-${slug}.png`,
        url,
        title,
      };
    } finally {
      if (!wasAttached && browser.attached) {
        setBrowserBounds(owner, tabId, null);
      }
    }
  });
  ipcMain.handle('desktop:browser:downloads', event => { assertSender(event); return [...browserDownloads.values()]; });
  ipcMain.handle('desktop:browser:remove-download', (event, raw: unknown) => {
    const owner = assertSender(event);
    const id = z.uuid().parse(raw);
    if (browserDownloads.get(id)?.state === 'progressing') removedDownloads.add(id);
    browserDownloads.delete(id);
    owner.webContents.send('desktop:browser:downloads', [...browserDownloads.values()]);
  });
  ipcMain.handle('desktop:browser:clear-data', async (event, raw: unknown) => {
    const owner = assertSender(event);
    const kind = z.enum(['cookies', 'cache', 'downloads']).parse(raw);
    const browserSession = session.fromPartition('persist:echora-browser');
    if (kind === 'cookies') await browserSession.clearStorageData({ storages: ['cookies'] });
    else if (kind === 'cache') await browserSession.clearCache();
    else { removedDownloads.clear(); browserDownloads.clear(); owner.webContents.send('desktop:browser:downloads', []); }
  });
  ipcMain.handle('desktop:browser:get-state', (event, raw: unknown) => {
    assertSender(event);
    const tabId = browserTabIdSchema.parse(raw);
    const browser = browsers.get(tabId);
    return browser ? browserState(tabId, browser.view) : null;
  });
  ipcMain.handle('desktop:browser:chrome-profiles', async event => {
    assertSender(event);
    const profiles = await listLocalChromeProfiles();
    return profiles.map(({ id, browser, name, email, profileDir }) => ({
      id,
      browser,
      name,
      ...(email ? { email } : {}),
      profileDir,
    }));
  });
  ipcMain.handle('desktop:browser:import-chrome-direct', async (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      profileId: z.string().min(1).max(200).optional(),
      domainFilter: z.string().max(255).optional(),
    }).strict().parse(raw ?? {});
    const result = await importFromLocalChrome(
      session.fromPartition('persist:echora-browser').cookies,
      input,
    );
    const label = `${result.profile.browser} · ${result.profile.name}`;
    return browserCookieBridge.recordImport('chrome-local', result, label);
  });
  ipcMain.handle('desktop:browser:import-cookies-file', async event => {
    const owner = assertSender(event);
    const selection = await dialog.showOpenDialog(owner, {
      title: '导入 Chrome Cookie 文件',
      buttonLabel: '导入',
      properties: ['openFile'],
      filters: [
        { name: 'Cookie 导出文件 (JSON / Netscape TXT)', extensions: ['json', 'txt'] },
        { name: '所有文件', extensions: ['*'] },
      ],
    });
    if (selection.canceled || !selection.filePaths[0]) return null;
    const rawText = await readFile(selection.filePaths[0], 'utf8');
    const result = await importCookiesText(session.fromPartition('persist:echora-browser').cookies, rawText);
    return browserCookieBridge.recordImport('file', result);
  });
  ipcMain.handle('desktop:browser:import-cookies-text', async (event, raw: unknown) => {
    assertSender(event);
    const text = z.string().min(1).max(8 * 1024 * 1024).parse(raw);
    const result = await importCookiesText(session.fromPartition('persist:echora-browser').cookies, text);
    return browserCookieBridge.recordImport('text', result);
  });
  ipcMain.handle('desktop:browser:cookie-bridge', async event => {
    assertSender(event);
    return browserCookieBridge.ensureStarted();
  });
  ipcMain.handle('desktop:browser:reveal-cookie-extension', event => {
    assertSender(event);
    shell.showItemInFolder(join(chromeCookieExtensionDir, 'manifest.json'));
  });
  ipcMain.handle('desktop:theme', (event, raw: unknown) => {
    const owner = assertSender(event);
    nativeTheme.themeSource = z.enum(['light', 'dark', 'system']).parse(raw);
    if (process.platform !== 'darwin') owner.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#181818' : '#ffffff');
  });
  ipcMain.handle('desktop:subscribe', async (event, raw: unknown) => {
    const owner = assertSender(event);
    const input = z.object({
      subscriptionId: z.uuid(), sessionId: z.uuid(), after: z.number().int().nonnegative(),
    }).strict().parse(raw);
    if (subscriptions.has(input.subscriptionId)) throw new Error('Subscription already exists');
    const connection = connectedServer();
    const controller = new AbortController();
    subscriptions.set(input.subscriptionId, controller);
    const publishStatus = (status: StreamStatus) => {
      if (!controller.signal.aborted && !owner.isDestroyed()) owner.webContents.send(`desktop:status:${input.subscriptionId}`, status);
    };
    // Keep the subscription registered while server startup is pending so an early unsubscribe cancels it.
    void connection.then(connection => followSession(connection, input.sessionId, input.after, controller.signal,
      () => publishStatus({ state: 'connected' }),
      record => { if (!controller.signal.aborted && !owner.isDestroyed()) owner.webContents.send(`desktop:event:${input.subscriptionId}`, record); },
    )).catch((error: Error) => {
      if (!controller.signal.aborted) publishStatus({ state: 'disconnected', error: error.message });
    }).finally(() => {
      if (subscriptions.get(input.subscriptionId) === controller) subscriptions.delete(input.subscriptionId);
    });
  });
  ipcMain.on('desktop:unsubscribe', (event, raw: unknown) => {
    if (!isTrustedSender(event)) return;
    const id = z.uuid().safeParse(raw);
    if (!id.success) return;
    subscriptions.get(id.data)?.abort();
    subscriptions.delete(id.data);
  });
  ipcMain.handle('desktop:schedules:subscribe', async (event, raw: unknown) => {
    const owner = assertSender(event);
    const input = z.object({ subscriptionId: z.uuid() }).strict().parse(raw);
    if (subscriptions.has(input.subscriptionId)) throw new Error('Schedule subscription already exists');
    const connection = connectedServer();
    const controller = new AbortController();
    subscriptions.set(input.subscriptionId, controller);
    const publishStatus = (status: StreamStatus) => {
      if (!controller.signal.aborted && !owner.isDestroyed()) {
        owner.webContents.send(`desktop:schedules:status:${input.subscriptionId}`, status);
      }
    };
    void connection.then(connection => followSchedules(
      connection,
      controller.signal,
      () => publishStatus({ state: 'connected' }),
      record => {
        if (!controller.signal.aborted && !owner.isDestroyed()) {
          owner.webContents.send(`desktop:schedules:event:${input.subscriptionId}`, record);
        }
        if (
          record.type === 'schedule.notification'
          && Notification.isSupported()
          && !process.env.ECHORA_DISABLE_OS_NOTIFICATIONS
        ) {
          const item = record.data as ScheduledNotificationRecord;
          const statusLabel = item.status === 'completed'
            ? '已完成'
            : item.status === 'failed'
              ? '执行失败'
              : item.status === 'aborted'
                ? '已停止'
                : '已中断';
          const body = item.error ?? item.summary ?? `设备 ${item.deviceName} · ${item.mode === 'trigger' ? '当前会话触发' : '新会话任务'}`;
          try {
            const osNotification = new Notification({
              title: `定时任务${statusLabel} · ${item.scheduleTitle}`,
              body,
            });
            osNotification.on('click', () => {
              if (owner && !owner.isDestroyed()) {
                if (owner.isMinimized()) owner.restore();
                owner.focus();
                owner.webContents.send('desktop:schedules:notification-click', {
                  scheduleId: item.scheduleId,
                  sessionId: item.sessionId,
                });
              }
            });
            osNotification.show();
          } catch {
            // Ignore OS notification errors on headless/CI platforms
          }
        }
      },
    )).catch((error: Error) => {
      if (!controller.signal.aborted) publishStatus({ state: 'disconnected', error: error.message });
    }).finally(() => {
      if (subscriptions.get(input.subscriptionId) === controller) subscriptions.delete(input.subscriptionId);
    });
  });
  ipcMain.on('desktop:schedules:unsubscribe', (event, raw: unknown) => {
    if (!isTrustedSender(event)) return;
    const id = z.uuid().safeParse(raw);
    if (!id.success) return;
    subscriptions.get(id.data)?.abort();
    subscriptions.delete(id.data);
  });
  ipcMain.handle('desktop:board:subscribe', async (event, raw: unknown) => {
    const owner = assertSender(event);
    const input = z.object({ subscriptionId: z.uuid() }).strict().parse(raw);
    if (subscriptions.has(input.subscriptionId)) throw new Error('Board subscription already exists');
    const connection = connectedServer();
    const controller = new AbortController();
    subscriptions.set(input.subscriptionId, controller);
    const publishStatus = (status: StreamStatus) => {
      if (!controller.signal.aborted && !owner.isDestroyed()) {
        owner.webContents.send(`desktop:board:status:${input.subscriptionId}`, status);
      }
    };
    void connection.then(conn => followBoard(
      conn,
      controller.signal,
      () => publishStatus({ state: 'connected' }),
      record => {
        if (!controller.signal.aborted && !owner.isDestroyed()) {
          owner.webContents.send(`desktop:board:event:${input.subscriptionId}`, record);
        }
      },
    )).catch((error: Error) => {
      if (!controller.signal.aborted) publishStatus({ state: 'disconnected', error: error.message });
    }).finally(() => {
      if (subscriptions.get(input.subscriptionId) === controller) subscriptions.delete(input.subscriptionId);
    });
  });
  ipcMain.on('desktop:board:unsubscribe', (event, raw: unknown) => {
    if (!isTrustedSender(event)) return;
    const id = z.uuid().safeParse(raw);
    if (!id.success) return;
    subscriptions.get(id.data)?.abort();
    subscriptions.delete(id.data);
  });
  ipcMain.handle('desktop:board:dispatch', async (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      itemId: z.string().min(1).max(200),
      body: z.object({
        clientId: z.string().min(1).max(200),
        title: z.string().max(500).optional(),
        cwd: projectRepositoryPathSchema.optional(),
        prompt: z.string().max(1_000_000).optional(),
        projectId: z.string().max(1000).nullable().optional(),
        environment: z.enum(['local', 'worktree']).optional(),
        deviceId: z.string().min(1).max(200).optional(),
        worktreeMode: z.enum(['create', 'reuse']).optional(),
        baseRef: z.string().max(500).optional(),
        branchName: z.string().max(500).optional(),
        worktreePath: projectRepositoryPathSchema.optional(),
        reusePath: projectRepositoryPathSchema.optional(),
        model: z.object({ provider: z.string().min(1).max(200), modelId: z.string().min(1).max(200) }).strict().nullable().optional(),
        thinkingLevel: z.enum(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']).nullable().optional(),
        mode: z.enum(['default', 'plan', 'debug']).optional(),
        permission: z.enum(['full', 'workspace', 'read-only']).optional(),
        sendAsGoal: z.boolean().optional(),
        images: z.array(z.object({
          type: z.literal('image'),
          data: z.string().min(1),
          mimeType: z.string().regex(/^image\/(?:png|jpeg|webp|gif)$/),
          assetId: z.string().min(1).max(200).optional(),
        }).strict()).max(8).optional(),
      }).strict(),
    }).strict().parse(raw);
    const local = await connectedServer();
    const { body } = input;
    const deviceId = body.deviceId && body.deviceId !== 'local' ? body.deviceId : undefined;

    if (!deviceId) {
      const { title: _title, ...serverBody } = body;
      return serverRequest(local, 'POST', `/board/items/${encodeURIComponent(input.itemId)}/dispatch`, serverBody);
    }

    // Remote device orchestration: prepare worktree -> create session -> submit prompt -> update local board item
    if (!body.cwd) throw new Error('Remote dispatch requires a project directory (cwd)');
    const repoPath = body.cwd;
    const itemTitle = body.title?.trim() || 'Task';
    let targetCwd = repoPath;
    let worktree: WorktreeSummary | null = null;
    if (body.environment === 'worktree') {
      const created = await requestForDevice<WorktreeCreateResult>(local, deviceRegistry, {
        method: 'POST',
        path: '/worktrees',
        deviceId,
        body: {
          repoPath,
          mode: body.worktreeMode === 'reuse' ? 'reuse' : 'create',
          ...(body.baseRef ? { baseRef: body.baseRef } : {}),
          ...(body.branchName ? { branchName: body.branchName } : {}),
          ...(body.worktreePath ? { worktreePath: body.worktreePath } : {}),
          ...(body.reusePath ? { reusePath: body.reusePath } : {}),
          ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
        },
      });
      worktree = created.worktree;
      targetCwd = created.worktree.path;
    }

    const promptText = body.prompt?.trim() || itemTitle;

    const session = await requestForDevice<SessionRecord>(local, deviceRegistry, {
      method: 'POST',
      path: '/sessions',
      deviceId,
      body: {
        cwd: targetCwd,
        title: itemTitle.slice(0, 200),
        ...(body.model ? { model: body.model, explicitModel: true } : {}),
        ...(body.thinkingLevel ? { thinkingLevel: body.thinkingLevel } : {}),
        ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
        ...(worktree ? { worktreeId: worktree.id } : {}),
      },
    });

    const task = await requestForDevice<TaskRecord>(local, deviceRegistry, {
      method: 'POST',
      path: `/sessions/${encodeURIComponent(session.id)}/prompts`,
      deviceId,
      body: {
        clientId: body.clientId,
        text: promptText,
        ...(body.images ? { images: body.images } : {}),
      },
    });

    const updatedItem = await serverRequest<BoardItemRecord>(
      local,
      'PATCH',
      `/board/items/${encodeURIComponent(input.itemId)}`,
      {
        sessionId: session.id,
        ...(worktree ? { worktreeId: worktree.id } : {}),
        columnOverride: null,
      },
    );

    return { item: updatedItem, session, task, worktree };
  });
  ipcMain.handle('desktop:browser:navigate', async (event, raw: unknown) => {
    const owner = assertSender(event);
    const input = z.object({
      tabId: browserTabIdSchema,
      sessionId: resourceSessionIdSchema,
      url: webUrlSchema,
      bounds: boundsSchema,
    }).strict().parse(raw);
    const view = ensureBrowser(input.tabId);
    setBrowserBounds(owner, input.tabId, input.bounds, input.sessionId);
    try { await view.webContents.loadURL(input.url); }
    catch (cause) {
      const failure = cause as { code?: string };
      if (failure.code !== 'ERR_ABORTED') throw cause;
    }
    return browserState(input.tabId, view);
  });
  ipcMain.handle('desktop:browser:bounds', (event, raw: unknown) => {
    const owner = assertSender(event);
    const input = z.object({
      tabId: browserTabIdSchema,
      sessionId: resourceSessionIdSchema,
      bounds: boundsSchema.nullable(),
    }).strict().parse(raw);
    setBrowserBounds(owner, input.tabId, input.bounds, input.sessionId);
  });
  ipcMain.handle('desktop:browser:action', (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      tabId: browserTabIdSchema,
      action: z.enum(['back', 'forward', 'reload']),
    }).strict().parse(raw);
    const browser = browsers.get(input.tabId);
    if (!browser) throw new Error('Open a browser page first');
    const contents = browser.view.webContents;
    if (input.action === 'back' && contents.navigationHistory.canGoBack()) contents.navigationHistory.goBack();
    else if (input.action === 'forward' && contents.navigationHistory.canGoForward()) contents.navigationHistory.goForward();
    else if (input.action === 'reload') contents.reload();
    return browserState(input.tabId, browser.view);
  });
  ipcMain.handle('desktop:browser:close', (event, raw: unknown) => {
    assertSender(event);
    closeBrowser(browserTabIdSchema.parse(raw));
  });
  ipcMain.handle('desktop:browser:find', (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({ tabId: browserTabIdSchema, text: z.string().max(10_000), forward: z.boolean(), findNext: z.boolean() }).strict().parse(raw);
    const browser = browsers.get(input.tabId);
    if (!browser) throw new Error('Open a browser page first');
    const contents = browser.view.webContents;
    if (!input.text) { contents.stopFindInPage('clearSelection'); return { matches: 0, activeMatch: 0 }; }
    return new Promise<{ matches: number; activeMatch: number }>((resolve, reject) => {
      const timeout = setTimeout(() => {
        contents.removeListener('found-in-page', found);
        reject(new Error('Browser find timed out'));
      }, 5_000);
      const found = (_event: Electron.Event, result: Electron.Result) => {
        if (result.requestId !== requestId || !result.finalUpdate) return;
        clearTimeout(timeout); contents.removeListener('found-in-page', found);
        resolve({ matches: result.matches, activeMatch: result.activeMatchOrdinal });
      };
      contents.on('found-in-page', found);
      const requestId = contents.findInPage(input.text, { forward: input.forward, findNext: input.findNext });
    });
  });
  ipcMain.handle('desktop:browser:stop-find', (event, raw: unknown) => {
    assertSender(event);
    const tabId = browserTabIdSchema.parse(raw);
    const browser = browsers.get(tabId);
    if (browser) browser.view.webContents.stopFindInPage('clearSelection');
  });
  ipcMain.handle('desktop:terminal:open', async (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      id: terminalIdSchema,
      sessionId: resourceSessionIdSchema,
      cwd: z.string().min(1),
      cols: z.number().int().min(1).max(2_000),
      rows: z.number().int().min(1).max(2_000),
    }).strict().parse(raw);
    return interactiveTerminals.open(input);
  });
  ipcMain.handle('desktop:terminal:write', (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      id: terminalIdSchema,
      data: z.string().max(1024 * 1024),
    }).strict().parse(raw);
    interactiveTerminals.write(input.id, input.data);
  });
  ipcMain.handle('desktop:terminal:resize', (event, raw: unknown) => {
    assertSender(event);
    const input = z.object({
      id: terminalIdSchema,
      cols: z.number().int().min(1).max(2_000),
      rows: z.number().int().min(1).max(2_000),
    }).strict().parse(raw);
    interactiveTerminals.resize(input.id, input.cols, input.rows);
  });
  ipcMain.handle('desktop:terminal:close', (event, raw: unknown) => {
    assertSender(event);
    interactiveTerminals.close(terminalIdSchema.parse(raw));
  });
  ipcMain.handle('desktop:session:close-resources', (event, raw: unknown) => {
    assertSender(event);
    closeSessionResources(resourceSessionIdSchema.parse(raw));
  });
}

function createWindow(): void {
  const owner = new BrowserWindow({
    title: 'Echora', width: 1480, height: 940, minWidth: 980, minHeight: 680,
    backgroundColor: process.platform === 'darwin' ? '#00000000' : '#181818', autoHideMenuBar: true,
    ...(process.platform === 'darwin' ? {
      titleBarStyle: 'hiddenInset' as const, trafficLightPosition: { x: 16, y: 16 }, transparent: true, vibrancy: 'menu' as const,
    } : {}),
    webPreferences: {
      preload: join(dirname(fileURLToPath(import.meta.url)), 'preload.cjs'),
      contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true,
    },
  });
  window = owner;
  owner.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  owner.webContents.on('will-navigate', (event, url) => { if (!isRendererDocument(url)) event.preventDefault(); });
  owner.webContents.on('will-attach-webview', event => event.preventDefault());
  owner.webContents.on('did-start-navigation', (_event, _url, inPlace, mainFrame) => {
    if (!mainFrame || inPlace) return;
    for (const controller of subscriptions.values()) controller.abort();
    subscriptions.clear();
    for (const tabId of browsers.keys()) {
      setBrowserBounds(owner, tabId, null);
    }
  });
  owner.on('closed', () => {
    for (const controller of subscriptions.values()) controller.abort();
    subscriptions.clear();
    for (const browser of browsers.values()) {
      if (!browser.view.webContents.isDestroyed())
        browser.view.webContents.close({ waitForBeforeUnload: false });
    }
    browsers.clear();
    interactiveTerminals.dispose();
    window = null;
  });
  void owner.loadURL(rendererUrl).catch(error => {
    dialog.showErrorBox('Echora 无法打开界面', error.message);
    app.quit();
  });
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  app.on('second-instance', () => {
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', () => {
    void browserAgentBridge?.close();
    void browserCookieBridge.close();
  });
  app.on('activate', () => { if (!window) createWindow(); });
  void app.whenReady().then(() => {
    // Start both operations while the window loads. bootstrap() consumes the initial
    // connection result and allows either operation to be retried on reconnect.
    startupConnection = connectDesktopServer();
    void startupConnection.catch(() => {});
    void desktopIdentity().catch(() => {});
    void loadPersistedRemoteDevices().catch(() => {});
    browserAgentBridge = new BrowserAgentBridge(
      ensureBrowserCdpController(),
      join(dataDir, 'browser-bridge.json'),
    );
    void browserAgentBridge.start().catch(error => {
      console.warn('Failed to start browser CDP bridge:', error);
    });
    registerDesktopApi();
    createWindow();
  }).catch((error: Error) => { dialog.showErrorBox('Echora 启动失败', error.message); app.quit(); });
}
