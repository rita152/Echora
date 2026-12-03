import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { _electron, expect, type ElectronApplication, type Page } from '@playwright/test';
import { addSidebarProject, defaultSidebarPreferences } from '../../../renderer/sidebar-state.js';
import { modelConfiguration, startLocalModel } from '../local-model.js';
import type { EventRecordV15, TaskRecordV15 } from './contracts.js';
import {
  assertGlobalConfigsUntouched,
  createIsolatedE2eEnv,
  gitInitRepo,
  snapshotGlobalConfigs,
  type GlobalConfigSnapshot,
} from './env.js';
import { installFakeCliBinaries, type InstallFakeCliOptions } from './fake-bin.js';

const require = createRequire(import.meta.url);

export interface ServerEndpointInfo {
  url: string;
  token: string;
  pid: number;
}

export interface ApiResponse<T = unknown> {
  status: number;
  ok: boolean;
  data: T;
  text: string;
  headers: Headers;
}

export interface LaunchIsolatedDesktopOptions {
  rootDir?: string;
  cliOptions?: InstallFakeCliOptions;
  extraEnv?: NodeJS.ProcessEnv;
  initGit?: boolean;
  initialFiles?: Record<string, string>;
  enablePiLocalModel?: boolean;
  seedLegacyDb?: (dataDir: string) => Promise<void> | void;
}

export interface IsolatedDesktopHarness {
  root: string;
  cwd: string;
  dataDir: string;
  agentDir: string;
  userDataDir: string;
  homeDir: string;
  fakeBinDir: string;
  fakeStateDir: string;
  env: Record<string, string>;
  desktop: ElectronApplication;
  page: Page;
  model: Awaited<ReturnType<typeof startLocalModel>>;
  pageErrors: string[];
  globalSnapshot: GlobalConfigSnapshot;
  assertNoPageErrors(): void;
  readServerEndpoint(): Promise<ServerEndpointInfo>;
  apiRequest<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    headers?: Record<string, string>,
  ): Promise<ApiResponse<T>>;
  readSseEvents(
    sessionId: string,
    options?: {
      after?: number;
      timeoutMs?: number;
      stopWhen?: (event: EventRecordV15, all: EventRecordV15[]) => boolean;
    },
  ): Promise<EventRecordV15[]>;
  waitForTaskTerminal(sessionId: string, taskId: string, timeoutMs?: number): Promise<TaskRecordV15>;
  activateSession(sessionId: string): Promise<void>;
  seedSidebarProject(projectPath?: string, name?: string): Promise<void>;
  reconfigureFakeClis(cliOptions: InstallFakeCliOptions): Promise<void>;
  querySqliteUserVersion(): number;
  restartLocalServer(options?: { forceKill?: boolean }): Promise<ServerEndpointInfo>;
  close(): Promise<void>;
}

/**
 * Launches a real compiled Electron + local Echora Server instance under
 * completely isolated HOME, PATH, dataDir, agentDir, and userDataDir,
 * using local-model.ts for Pi and fake CLI shims for codex/claude/agy.
 */
export async function launchIsolatedDesktop(
  options: LaunchIsolatedDesktopOptions = {},
): Promise<IsolatedDesktopHarness> {
  const baseResultsDir = resolve('test-results');
  await mkdir(baseResultsDir, { recursive: true });
  const root = options.rootDir ?? (await mkdtemp(join(baseResultsDir, 'e2e-multi-')));
  await mkdir(root, { recursive: true });

  const cwd = join(root, 'project');
  const dataDir = join(root, 'data');
  const agentDir = join(root, 'agent');
  const userDataDir = join(root, 'desktop');
  const fakeBinDir = join(root, 'fake-bin');

  await mkdir(cwd, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(agentDir, { recursive: true });
  await mkdir(userDataDir, { recursive: true });

  const globalSnapshot = await snapshotGlobalConfigs();

  let model: Awaited<ReturnType<typeof startLocalModel>> | null = null;
  let desktop: ElectronApplication | null = null;
  let env!: Record<string, string>;
  let homeDir!: string;
  let fakeStateDir!: string;

  try {
    if (options.initGit !== false) {
      await gitInitRepo(
        cwd,
        options.initialFiles ?? {
          'README.md': '# Echora Multi-Harness E2E\n\nBaseline repo.\n',
          'src/app.ts': 'export function greet(name: string): string {\n  return `Hello, ${name}`;\n}\n',
        },
      );
    } else if (options.initialFiles) {
      for (const [rel, content] of Object.entries(options.initialFiles)) {
        const target = join(cwd, rel);
        await mkdir(join(target, '..'), { recursive: true });
        await writeFile(target, content, 'utf8');
      }
    }

    const isolated = await createIsolatedE2eEnv(root, fakeBinDir, {
      ECHORA_DATA_DIR: dataDir,
      ECHORA_AGENT_DIR: agentDir,
      ECHORA_USER_DATA_DIR: userDataDir,
      ...(options.extraEnv ?? {}),
    });
    env = isolated.env;
    homeDir = isolated.homeDir;
    fakeStateDir = isolated.fakeStateDir;

    await installFakeCliBinaries(fakeBinDir, fakeStateDir, options.cliOptions);

    model = await startLocalModel();
    if (options.enablePiLocalModel !== false) {
      const catalog = modelConfiguration(model.baseUrl);
      const firstModel = catalog.providers['echora-test'].models[0];
      if (firstModel) {
        Object.assign(firstModel, {
          input: ['text', 'image'],
          reasoning: true,
          thinkingLevelMap: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
        });
      }
      await writeFile(join(agentDir, 'models.json'), JSON.stringify(catalog, null, 2), 'utf8');
      await writeFile(
        join(agentDir, 'settings.json'),
        JSON.stringify(
          {
            defaultProvider: 'echora-test',
            defaultModel: 'test',
            defaultThinkingLevel: 'medium',
            retry: { enabled: false },
            compaction: { enabled: false },
          },
          null,
          2,
        ),
        'utf8',
      );
    }

    if (options.seedLegacyDb) {
      await options.seedLegacyDb(dataDir);
    }

    desktop = await _electron.launch({
      args: [resolve('.')],
      env,
    });

    const page = await desktop.firstWindow();
    const pageErrors: string[] = [];
    page.on('pageerror', error => pageErrors.push(`pageerror: ${error.message}`));
    page.on('console', msg => {
      const txt = msg.text();
      if (/same key|unique.*key|duplicate key|Minified React error/i.test(txt)) {
        pageErrors.push(`console: ${txt}`);
      }
    });

    await expect.poll(async () => page.evaluate(() => typeof window.echora)).toBe('object');
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();
    await expect.poll(
      async () => page.evaluate(async () => (await window.echora.bootstrap()).device.id).catch(() => null),
      { timeout: 30_000 },
    ).toBe('local');
    await expect.poll(async () => {
      try {
        const raw = await readFile(join(dataDir, 'server.json'), 'utf8');
        const parsed = JSON.parse(raw) as Partial<ServerEndpointInfo>;
        return (
          typeof parsed.url === 'string' &&
          parsed.url.length > 0 &&
          typeof parsed.token === 'string' &&
          parsed.token.length > 0
        );
      } catch {
        return false;
      }
    }, { timeout: 30_000 }).toBe(true);
    await expect.poll(
      async () => page.evaluate(() => Boolean(sessionStorage.getItem('echora.launchId'))),
      { timeout: 15_000 },
    ).toBe(true);

    await desktop.evaluate(({ dialog }, targetPath) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [targetPath] });
    }, cwd);

    return buildHarness(page, pageErrors);
  } catch (error) {
    if (desktop) {
      await desktop.close().catch(() => undefined);
    }
    try {
      const raw = await readFile(join(dataDir, 'server.json'), 'utf8');
      const ep = JSON.parse(raw) as ServerEndpointInfo;
      await fetch(`${ep.url}/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${ep.token}` },
      }).catch(() => undefined);
    } catch {
      // server.json may not exist if startup failed early
    }
    if (model) {
      await model.close().catch(() => undefined);
    }
    await rm(root, { recursive: true, force: true }).catch(() => undefined);
    throw error;
  }

  function buildHarness(page: Page, pageErrors: string[]): IsolatedDesktopHarness {
    const launchedDesktop = desktop!;
    const launchedModel = model!;

  async function readServerEndpoint(): Promise<ServerEndpointInfo> {
    const raw = await readFile(join(dataDir, 'server.json'), 'utf8');
    return JSON.parse(raw) as ServerEndpointInfo;
  }

  async function apiRequest<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<ApiResponse<T>> {
    const endpoint = await readServerEndpoint();
    const headers: Record<string, string> = {
      authorization: `Bearer ${endpoint.token}`,
      ...extraHeaders,
    };
    let payload: string | undefined;
    if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = typeof body === 'string' ? body : JSON.stringify(body);
    }
    const response = await fetch(`${endpoint.url}${path}`, {
      method,
      headers,
      ...(payload !== undefined ? { body: payload } : {}),
    });
    const text = await response.text();
    let data: unknown = text;
    try {
      data = text ? (JSON.parse(text) as unknown) : null;
    } catch {
      // keep raw text
    }
    return {
      status: response.status,
      ok: response.ok,
      data: data as T,
      text,
      headers: response.headers,
    };
  }

  async function readSseEvents(
    sessionId: string,
    sseOpts: {
      after?: number;
      timeoutMs?: number;
      stopWhen?: (event: EventRecordV15, all: EventRecordV15[]) => boolean;
    } = {},
  ): Promise<EventRecordV15[]> {
    const endpoint = await readServerEndpoint();
    const after = sseOpts.after ?? 0;
    const timeoutMs = sseOpts.timeoutMs ?? 20_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const events: EventRecordV15[] = [];
    try {
      const response = await fetch(`${endpoint.url}/sessions/${sessionId}/events/stream?after=${after}`, {
        headers: { authorization: `Bearer ${endpoint.token}` },
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        throw new Error(`SSE stream failed: HTTP ${response.status}`);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let pending = '';
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        pending += decoder.decode(value, { stream: true });
        let boundary = pending.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = pending.slice(0, boundary);
          pending = pending.slice(boundary + 2);
          const dataLine = frame.split('\n').find(l => l.startsWith('data: '));
          if (dataLine) {
            const evt = JSON.parse(dataLine.slice(6)) as EventRecordV15;
            events.push(evt);
            if (sseOpts.stopWhen?.(evt, events)) {
              controller.abort();
              return events;
            }
          }
          boundary = pending.indexOf('\n\n');
        }
      }
      return events;
    } catch (error) {
      if ((error as Error).name === 'AbortError' && sseOpts.stopWhen) {
        return events;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function waitForTaskTerminal(
    sessionId: string,
    taskId: string,
    timeoutMs = 20_000,
  ): Promise<TaskRecordV15> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const res = await apiRequest<TaskRecordV15>('GET', `/tasks/${taskId}`);
      if (
        res.ok &&
        ['completed', 'aborted', 'failed', 'interrupted'].includes(res.data.status)
      ) {
        return res.data;
      }
      await new Promise(r => setTimeout(r, 75));
    }
    const last = await apiRequest<TaskRecordV15[]>('GET', `/sessions/${sessionId}/tasks`);
    throw new Error(
      `Task ${taskId} did not reach terminal state within ${timeoutMs}ms: ${JSON.stringify(last.data)}`,
    );
  }

  async function activateSession(sessionId: string): Promise<void> {
    await page.evaluate(id => localStorage.setItem('echora.activeSession', id), sessionId);
    await page.reload();
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();
  }

  async function seedSidebarProject(projectPath = cwd, name = 'E2E Project'): Promise<void> {
    const prefs = addSidebarProject(defaultSidebarPreferences(), projectPath, name);
    await page.evaluate(p => {
      localStorage.setItem('echora.sidebar.v1', JSON.stringify(p));
    }, prefs);
    await page.reload();
    await page.getByRole('button', { name: '新建会话', exact: true }).waitFor();
  }

  async function reconfigureFakeClis(cliOptions: InstallFakeCliOptions): Promise<void> {
    await installFakeCliBinaries(fakeBinDir, fakeStateDir, cliOptions);
  }

  function querySqliteUserVersion(): number {
    const sqliteMod = require('node:sqlite') as {
      DatabaseSync: new (path: string, opts?: { readOnly?: boolean }) => {
        prepare(sql: string): { get(): { user_version: number } | undefined };
        close(): void;
      };
    };
    const db = new sqliteMod.DatabaseSync(join(dataDir, 'server.sqlite'), { readOnly: true });
    try {
      const row = db.prepare('PRAGMA user_version').get();
      return row?.user_version ?? -1;
    } finally {
      db.close();
    }
  }

  async function restartLocalServer(restartOpts: { forceKill?: boolean } = {}): Promise<ServerEndpointInfo> {
    const prev = await readServerEndpoint();
    if (restartOpts.forceKill) {
      try {
        process.kill(prev.pid, 'SIGKILL');
      } catch {
        // ignore if already dead
      }
      await rm(join(dataDir, 'server.json'), { force: true });
    } else {
      await fetch(`${prev.url}/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${prev.token}` },
      }).catch(() => undefined);
    }
    // Wait until the previous server process has exited and server.json is absent (or replaced by a new pid)
    await expect.poll(async () => {
      let pidAlive = false;
      try {
        process.kill(prev.pid, 0);
        pidAlive = true;
      } catch {
        pidAlive = false;
      }
      if (pidAlive) return false;
      try {
        const current = await readServerEndpoint();
        return current.pid !== prev.pid;
      } catch {
        return true;
      }
    }, { timeout: 15_000 }).toBe(true);

    const reconnectBtn = page.getByRole('button', { name: '重新连接', exact: true });
    if (await reconnectBtn.isVisible().catch(() => false)) {
      await reconnectBtn.click();
    } else {
      await page.reload();
    }
    await expect.poll(async () => {
      try {
        const next = await readServerEndpoint();
        if (next.pid === prev.pid) {
          return false;
        }
        const health = await fetch(`${next.url}/health`);
        return health.ok;
      } catch {
        return false;
      }
    }, { timeout: 30_000 }).toBe(true);
    await expect.poll(
      async () => page.evaluate(async () => (await window.echora.bootstrap()).device.id).catch(() => null),
      { timeout: 15_000 },
    ).toBe('local');
    return readServerEndpoint();
  }

  async function close(): Promise<void> {
    const cleanupErrors: string[] = [];
    try {
      await launchedDesktop.close();
    } catch (error) {
      cleanupErrors.push(`desktop.close: ${String(error)}`);
    }
    try {
      const endpoint = await readServerEndpoint();
      const resp = await fetch(`${endpoint.url}/shutdown`, {
        method: 'POST',
        headers: { authorization: `Bearer ${endpoint.token}` },
      });
      if (!resp.ok) cleanupErrors.push(`POST /shutdown returned HTTP ${resp.status}`);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        cleanupErrors.push(`server shutdown: ${String(error)}`);
      }
    }
    try {
      await launchedModel.close();
    } catch (error) {
      cleanupErrors.push(`model.close: ${String(error)}`);
    }
    try {
      await assertGlobalConfigsUntouched(globalSnapshot);
    } catch (error) {
      cleanupErrors.push(`global configs mutated: ${String(error)}`);
    }
    try {
      await rm(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch (error) {
      cleanupErrors.push(`rm root: ${String(error)}`);
    }
    if (cleanupErrors.length > 0) {
      throw new AggregateError(cleanupErrors, 'IsolatedDesktopHarness cleanup failed');
    }
  }

    return {
      root,
      cwd,
      dataDir,
      agentDir,
      userDataDir,
      homeDir,
      fakeBinDir,
      fakeStateDir,
      env,
      desktop: launchedDesktop,
      page,
      model: launchedModel,
      pageErrors,
      globalSnapshot,
      assertNoPageErrors() {
        expect(pageErrors).toEqual([]);
      },
      readServerEndpoint,
      apiRequest,
      readSseEvents,
      waitForTaskTerminal,
      activateSession,
      seedSidebarProject,
      reconfigureFakeClis,
      querySqliteUserVersion,
      restartLocalServer,
      close,
    };
  }
}
