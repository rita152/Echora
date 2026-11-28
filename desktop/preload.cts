import { contextBridge, ipcRenderer } from 'electron';
import type { DesktopBridge } from './contracts.js';

const bridge: DesktopBridge = {
  bootstrap: () => ipcRenderer.invoke('desktop:bootstrap'),
  request: (method, path, body, deviceId) => ipcRenderer.invoke('desktop:request', {
    method,
    path,
    body,
    ...(deviceId !== undefined ? { deviceId } : {}),
  }),
  loadConversation: sessionId => ipcRenderer.invoke('desktop:conversation', sessionId),
  saveImage: input => ipcRenderer.invoke('desktop:image-save', input),
  openImage: input => ipcRenderer.invoke('desktop:image-open', input),
  revealImage: input => ipcRenderer.invoke('desktop:image-reveal', input),
  copyImage: input => ipcRenderer.invoke('desktop:image-copy', input),
  chooseDirectory: () => ipcRenderer.invoke('desktop:directory'),
  chooseDirectories: () => ipcRenderer.invoke('desktop:directories'),
  chooseLocalPath: options => ipcRenderer.invoke('desktop:local-path', options ?? {}),
  prepareProjectSources: input => ipcRenderer.invoke('desktop:project-sources', input),
  projectRepository: path => ipcRenderer.invoke('desktop:project-repository', path),
  projectBranchContext: path => ipcRenderer.invoke('desktop:project-branch-context', path),
  checkoutProjectBranch: (path, branch, create) =>
    ipcRenderer.invoke('desktop:checkout-project-branch', { path, branch, create }),
  runProjectGitAction: (path, action, message) =>
    ipcRenderer.invoke('desktop:project-git-action', { path, action, ...(message !== undefined ? { message } : {}) }),
  listExternalEditors: () => ipcRenderer.invoke('desktop:list-external-editors'),
  openInEditor: (path, editorId) => ipcRenderer.invoke('desktop:open-in-editor', { path, editorId }),
  listLocalServers: () => ipcRenderer.invoke('desktop:list-local-servers'),
  listGitHubInbox: path => ipcRenderer.invoke('desktop:github-inbox', path),
  prepareTaskWorkspace: (path, environment, baseRefOrOptions) =>
    ipcRenderer.invoke('desktop:task-workspace', typeof baseRefOrOptions === 'string' || baseRefOrOptions === undefined
      ? { path, environment, ...(baseRefOrOptions !== undefined ? { baseRef: baseRefOrOptions } : {}) }
      : { path, environment, ...baseRefOrOptions }),
  listDevices: () => ipcRenderer.invoke('desktop:devices:list'),
  registerDevice: input => ipcRenderer.invoke('desktop:devices:register', input),
  removeDevice: deviceId => ipcRenderer.invoke('desktop:devices:remove', deviceId),
  listAllAccounts: () => ipcRenderer.invoke('desktop:accounts:list-all'),
  getUsageReport: query => ipcRenderer.invoke('desktop:usage:report', query ?? {}),
  listAllWorktrees: repoPaths => ipcRenderer.invoke('desktop:worktree:list-all', repoPaths ?? []),
  syncWorktree: input => ipcRenderer.invoke('desktop:worktree:sync', input),
  getPullRequest: (path, number) =>
    ipcRenderer.invoke('desktop:github-pull-request', { path, number }),
  getPullRequestDiff: (path, number) =>
    ipcRenderer.invoke('desktop:github-pull-request-diff', { path, number }),
  getGitHubIssue: (path, number) =>
    ipcRenderer.invoke('desktop:github-issue', { path, number }),
  applyPullRequestAction: (path, number, action, method) =>
    ipcRenderer.invoke('desktop:github-pull-request-action', { path, number, action, method }),
  addGitHubItemComment: (path, kind, number, body) =>
    ipcRenderer.invoke('desktop:github-comment', { path, kind, number, body }),
  submitPullRequestReview: (path, number, event, body) =>
    ipcRenderer.invoke('desktop:github-review-submit', { path, number, event, body }),
  replyToGitHubReviewComment: (path, number, commentId, body) =>
    ipcRenderer.invoke('desktop:github-review-reply', { path, number, commentId, body }),
  setPullRequestReviewThreadResolved: (path, threadId, resolved) =>
    ipcRenderer.invoke('desktop:github-review-thread', { path, threadId, resolved }),
  requestGitHubReviewers: (path, number, reviewers) =>
    ipcRenderer.invoke('desktop:github-review-request', { path, number, reviewers }),
  revealPath: (path: string) => ipcRenderer.invoke('desktop:reveal', path),
  openPath: path => ipcRenderer.invoke('desktop:open-path', path),
  openInTerminal: path => ipcRenderer.invoke('desktop:open-terminal', path),
  openExternal: url => ipcRenderer.invoke('desktop:external', url),
  setTheme: mode => ipcRenderer.invoke('desktop:theme', mode),
  subscribe(sessionId, after, onEvent, onStatus) {
    const subscriptionId = globalThis.crypto.randomUUID();
    const eventChannel = `desktop:event:${subscriptionId}`;
    const statusChannel = `desktop:status:${subscriptionId}`;
    const eventListener = (_event: Electron.IpcRendererEvent, value: Parameters<typeof onEvent>[0]) => onEvent(value);
    const statusListener = (_event: Electron.IpcRendererEvent, value: Parameters<typeof onStatus>[0]) => onStatus(value);
    let active = true;
    ipcRenderer.on(eventChannel, eventListener);
    ipcRenderer.on(statusChannel, statusListener);
    void ipcRenderer.invoke('desktop:subscribe', { subscriptionId, sessionId, after }).catch((error: Error) => {
      if (active) onStatus({ state: 'disconnected', error: error.message });
    });
    return () => {
      active = false;
      ipcRenderer.removeListener(eventChannel, eventListener);
      ipcRenderer.removeListener(statusChannel, statusListener);
      ipcRenderer.send('desktop:unsubscribe', subscriptionId);
    };
  },
  subscribeSchedules(onEvent, onStatus) {
    const subscriptionId = globalThis.crypto.randomUUID();
    const eventChannel = `desktop:schedules:event:${subscriptionId}`;
    const statusChannel = `desktop:schedules:status:${subscriptionId}`;
    const eventListener = (_event: Electron.IpcRendererEvent, value: Parameters<typeof onEvent>[0]) => onEvent(value);
    const statusListener = (_event: Electron.IpcRendererEvent, value: Parameters<NonNullable<typeof onStatus>>[0]) => onStatus?.(value);
    let active = true;
    ipcRenderer.on(eventChannel, eventListener);
    ipcRenderer.on(statusChannel, statusListener);
    void ipcRenderer.invoke('desktop:schedules:subscribe', { subscriptionId }).catch((error: Error) => {
      if (active) onStatus?.({ state: 'disconnected', error: error.message });
    });
    return () => {
      active = false;
      ipcRenderer.removeListener(eventChannel, eventListener);
      ipcRenderer.removeListener(statusChannel, statusListener);
      ipcRenderer.send('desktop:schedules:unsubscribe', subscriptionId);
    };
  },
  subscribeBoard(onEvent, onStatus) {
    const subscriptionId = globalThis.crypto.randomUUID();
    const eventChannel = `desktop:board:event:${subscriptionId}`;
    const statusChannel = `desktop:board:status:${subscriptionId}`;
    const eventListener = (_event: Electron.IpcRendererEvent, value: Parameters<typeof onEvent>[0]) => onEvent(value);
    const statusListener = (_event: Electron.IpcRendererEvent, value: Parameters<NonNullable<typeof onStatus>>[0]) => onStatus?.(value);
    let active = true;
    ipcRenderer.on(eventChannel, eventListener);
    ipcRenderer.on(statusChannel, statusListener);
    void ipcRenderer.invoke('desktop:board:subscribe', { subscriptionId }).catch((error: Error) => {
      if (active) onStatus?.({ state: 'disconnected', error: error.message });
    });
    return () => {
      active = false;
      ipcRenderer.removeListener(eventChannel, eventListener);
      ipcRenderer.removeListener(statusChannel, statusListener);
      ipcRenderer.send('desktop:board:unsubscribe', subscriptionId);
    };
  },
  dispatchBoardItem: (itemId, body) => ipcRenderer.invoke('desktop:board:dispatch', { itemId, body }),
  onScheduleNotificationClick(callback) {
    const listener = (_event: Electron.IpcRendererEvent, payload: Parameters<typeof callback>[0]) => callback(payload);
    ipcRenderer.on('desktop:schedules:notification-click', listener);
    return () => { ipcRenderer.removeListener('desktop:schedules:notification-click', listener); };
  },
  browserNavigate: input => ipcRenderer.invoke('desktop:browser:navigate', input),
  browserAction: (tabId, action) => ipcRenderer.invoke('desktop:browser:action', { tabId, action }),
  browserSetBounds: (tabId, sessionId, bounds) => ipcRenderer.invoke('desktop:browser:bounds', { tabId, sessionId, bounds }),
  browserZoom: (tabId, factor) => ipcRenderer.invoke('desktop:browser:zoom', { tabId, factor }),
  browserPrint: tabId => ipcRenderer.invoke('desktop:browser:print', tabId),
  browserCapture: tabId => ipcRenderer.invoke('desktop:browser:capture', tabId),
  browserClearData: kind => ipcRenderer.invoke('desktop:browser:clear-data', kind),
  browserDownloads: () => ipcRenderer.invoke('desktop:browser:downloads'),
  browserRemoveDownload: id => ipcRenderer.invoke('desktop:browser:remove-download', id),
  onBrowserDownloads(callback) {
    const listener = (_event: Electron.IpcRendererEvent, downloads: Parameters<typeof callback>[0]) => callback(downloads);
    ipcRenderer.on('desktop:browser:downloads', listener);
    return () => { ipcRenderer.removeListener('desktop:browser:downloads', listener); };
  },
  browserGetState: tabId => ipcRenderer.invoke('desktop:browser:get-state', tabId),
  browserListChromeProfiles: () => ipcRenderer.invoke('desktop:browser:chrome-profiles'),
  browserImportChromeDirect: input => ipcRenderer.invoke('desktop:browser:import-chrome-direct', input ?? {}),
  browserImportCookiesFile: () => ipcRenderer.invoke('desktop:browser:import-cookies-file'),
  browserImportCookiesText: text => ipcRenderer.invoke('desktop:browser:import-cookies-text', text),
  browserCookieBridgeInfo: () => ipcRenderer.invoke('desktop:browser:cookie-bridge'),
  browserRevealCookieExtension: () => ipcRenderer.invoke('desktop:browser:reveal-cookie-extension'),
  browserClose: tabId => ipcRenderer.invoke('desktop:browser:close', tabId),
  browserFind: (tabId, text, forward, findNext) => ipcRenderer.invoke('desktop:browser:find', { tabId, text, forward, findNext }),
  browserStopFind: tabId => ipcRenderer.invoke('desktop:browser:stop-find', tabId),
  onBrowserState(callback) {
    const listener = (_event: Electron.IpcRendererEvent, update: Parameters<typeof callback>[0]) => callback(update);
    ipcRenderer.on('desktop:browser:state', listener);
    return () => { ipcRenderer.removeListener('desktop:browser:state', listener); };
  },
  onBrowserOpenTab(callback) {
    const listener = (_event: Electron.IpcRendererEvent, update: Parameters<typeof callback>[0]) => callback(update);
    ipcRenderer.on('desktop:browser:open-tab', listener);
    return () => { ipcRenderer.removeListener('desktop:browser:open-tab', listener); };
  },
  onBrowserAgentEvent(callback) {
    const listener = (_event: Electron.IpcRendererEvent, update: Parameters<typeof callback>[0]) => callback(update);
    ipcRenderer.on('desktop:browser:agent-event', listener);
    return () => { ipcRenderer.removeListener('desktop:browser:agent-event', listener); };
  },
  onBrowserCookieImport(callback) {
    const listener = (_event: Electron.IpcRendererEvent, record: Parameters<typeof callback>[0]) => callback(record);
    ipcRenderer.on('desktop:browser:cookie-import', listener);
    return () => { ipcRenderer.removeListener('desktop:browser:cookie-import', listener); };
  },
  terminalOpen: input => ipcRenderer.invoke('desktop:terminal:open', input),
  terminalWrite: (id, data) => ipcRenderer.invoke('desktop:terminal:write', { id, data }),
  terminalResize: (id, cols, rows) => ipcRenderer.invoke('desktop:terminal:resize', { id, cols, rows }),
  terminalClose: id => ipcRenderer.invoke('desktop:terminal:close', id),
  closeSessionResources: sessionId => ipcRenderer.invoke('desktop:session:close-resources', sessionId),
  onTerminalData(callback) {
    const listener = (_event: Electron.IpcRendererEvent, value: Parameters<typeof callback>[0]) => callback(value);
    ipcRenderer.on('desktop:terminal:data', listener);
    return () => { ipcRenderer.removeListener('desktop:terminal:data', listener); };
  },
};

contextBridge.exposeInMainWorld('echora', bridge);
