import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { WebContents, WebContentsView } from 'electron';
import { z } from 'zod';
import type { BrowserAgentEvent, BrowserTabSummary } from './contracts.js';

export interface ManagedBrowserEntry {
  view: WebContentsView;
  attached: boolean;
  sessionId: string | null;
  lastBounds: { x: number; y: number; width: number; height: number } | null;
  pendingUrl?: string | null;
  agentControlled?: boolean;
}

export interface BrowserCdpHost {
  browsers: Map<string, ManagedBrowserEntry>;
  ensureBrowser(tabId: string, sessionId?: string | null): WebContentsView;
  closeBrowser(tabId: string): void;
  publishBrowserState(tabId: string, error?: string): void;
  emitAgentEvent(event: BrowserAgentEvent): void;
  getActiveTabId(sessionId?: string | null): string | null;
  setActiveTabId(tabId: string, sessionId?: string | null): void;
}

export const webUrlSchema = z.url().refine(value => {
  const url = new URL(value);
  return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password;
}, 'Only HTTP and HTTPS URLs without embedded credentials are supported');

const browserCommandSchema = z.object({
  sessionId: z.string().min(1).max(200),
  action: z.enum([
    'list_tabs',
    'new_tab',
    'switch_tab',
    'close_tab',
    'navigate',
    'back',
    'forward',
    'reload',
    'get_dom',
    'get_accessibility_tree',
    'screenshot',
    'click',
    'type',
    'press_key',
    'scroll',
  ]),
  tabId: z.string().min(1).max(128).optional(),
  url: z.string().max(16_384).optional(),
  selector: z.string().min(1).max(2_000).optional(),
  backendNodeId: z.number().int().positive().optional(),
  x: z.number().finite().min(0).max(16_384).optional(),
  y: z.number().finite().min(0).max(16_384).optional(),
  text: z.string().max(100_000).optional(),
  clear: z.boolean().optional(),
  pressEnter: z.boolean().optional(),
  key: z.string().min(1).max(64).optional(),
  direction: z.enum(['up', 'down', 'left', 'right', 'top', 'bottom']).optional(),
  deltaX: z.number().finite().min(-20_000).max(20_000).optional(),
  deltaY: z.number().finite().min(-20_000).max(20_000).optional(),
  amount: z.number().finite().min(1).max(20_000).optional(),
  fullPage: z.boolean().optional(),
  maxLength: z.number().int().min(500).max(200_000).optional(),
  depth: z.number().int().min(1).max(32).optional(),
}).strict();

export type BrowserCommandInput = z.infer<typeof browserCommandSchema>;

export interface BrowserCommandResponse {
  ok: true;
  action: BrowserCommandInput['action'];
  tabId?: string;
  url?: string;
  title?: string;
  tabs?: BrowserTabSummary[];
  dom?: string;
  textContent?: string;
  truncated?: boolean;
  accessibilityTree?: string;
  screenshotBase64?: string;
  mimeType?: 'image/png';
  clicked?: { x: number; y: number };
  scroll?: {
    scrollX: number;
    scrollY: number;
    scrollWidth: number;
    scrollHeight: number;
    clientWidth: number;
    clientHeight: number;
  };
  message?: string;
}

function normalizeWebUrl(raw: string): string {
  const trimmed = raw.trim();
  const candidate = /^https?:\/\//i.test(trimmed)
    ? trimmed
    : /^(localhost|127\.0\.0\.1|\[::1\]|[\w.-]+\.[a-z]{2,})([:/]|$)/i.test(trimmed)
      ? `${/^(localhost|127\.0\.0\.1|\[::1\])/i.test(trimmed) ? 'http' : 'https'}://${trimmed}`
      : trimmed;
  return webUrlSchema.parse(candidate);
}

async function ensureDebuggerAttached(contents: WebContents): Promise<void> {
  if (contents.isDestroyed()) throw new Error('Browser tab has been closed');
  if (!contents.debugger.isAttached()) {
    contents.debugger.attach('1.3');
  }
}

async function cdpSend<T = Record<string, unknown>>(
  contents: WebContents,
  method: string,
  params?: Record<string, unknown>,
): Promise<T> {
  await ensureDebuggerAttached(contents);
  return await contents.debugger.sendCommand(method, params) as T;
}

async function waitForPageReady(contents: WebContents, timeoutMs = 10_000): Promise<void> {
  if (contents.isDestroyed()) return;
  if (!contents.isLoading()) return;
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      contents.removeListener('did-stop-loading', finish);
      contents.removeListener('did-fail-load', finish);
      contents.removeListener('destroyed', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    contents.once('did-stop-loading', finish);
    contents.once('did-fail-load', finish);
    contents.once('destroyed', finish);
  });
}

function ensureMinimumLayoutBounds(entry: ManagedBrowserEntry): void {
  if (entry.attached || entry.lastBounds) return;
  entry.view.setBounds({ x: 0, y: 0, width: 1280, height: 800 });
}

interface CdpAxValue {
  value?: unknown;
}

interface CdpAxProperty {
  name: string;
  value?: CdpAxValue;
}

interface CdpAxNode {
  nodeId: string;
  ignored?: boolean;
  role?: CdpAxValue;
  name?: CdpAxValue;
  value?: CdpAxValue;
  description?: CdpAxValue;
  properties?: CdpAxProperty[];
  childIds?: string[];
  backendDOMNodeId?: number;
}

export function formatAccessibilityTree(nodes: readonly CdpAxNode[], maxChars = 30_000): { text: string; truncated: boolean } {
  if (!nodes.length) return { text: '(empty accessibility tree)', truncated: false };
  const byId = new Map<string, CdpAxNode>();
  const childSet = new Set<string>();
  for (const node of nodes) {
    byId.set(node.nodeId, node);
    for (const childId of node.childIds ?? []) childSet.add(childId);
  }
  const roots = nodes.filter(node => !childSet.has(node.nodeId));
  const lines: string[] = [];
  let charCount = 0;
  let truncated = false;

  const visit = (node: CdpAxNode, depth: number) => {
    if (truncated) return;
    const role = typeof node.role?.value === 'string' ? node.role.value : '';
    const name = typeof node.name?.value === 'string' ? node.name.value.trim() : '';
    const rawValue = node.value?.value;
    const value = rawValue !== undefined && rawValue !== '' ? String(rawValue) : '';
    const skip = node.ignored || (role === 'generic' && !name && !value) || role === 'InlineTextBox';

    const nextDepth = skip ? depth : depth + 1;
    if (!skip) {
      const attrs: string[] = [];
      if (value) attrs.push(`value=${JSON.stringify(value.slice(0, 120))}`);
      for (const prop of node.properties ?? []) {
        if (['focused', 'checked', 'expanded', 'selected', 'disabled', 'required'].includes(prop.name)) {
          const propVal = prop.value?.value;
          if (propVal === true || propVal === 'mixed') attrs.push(`${prop.name}=${String(propVal)}`);
        }
      }
      if (node.backendDOMNodeId) attrs.push(`ref=${node.backendDOMNodeId}`);
      const indent = '  '.repeat(Math.min(depth, 16));
      const label = name ? ` ${JSON.stringify(name.slice(0, 160))}` : '';
      const suffix = attrs.length ? ` [${attrs.join(' ')}]` : '';
      const line = `${indent}${role || 'node'}${label}${suffix}`;
      if (charCount + line.length + 1 > maxChars) {
        truncated = true;
        return;
      }
      lines.push(line);
      charCount += line.length + 1;
    }
    for (const childId of node.childIds ?? []) {
      const child = byId.get(childId);
      if (child) visit(child, nextDepth);
    }
  };

  for (const root of roots.length ? roots : [nodes[0]!]) {
    visit(root, 0);
  }
  return {
    text: lines.length ? lines.join('\n') : '(no accessible nodes)',
    truncated,
  };
}

const KEY_DEFINITIONS: Record<string, { key: string; code: string; keyCode: number; text?: string }> = {
  Enter: { key: 'Enter', code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { key: 'Tab', code: 'Tab', keyCode: 9 },
  Escape: { key: 'Escape', code: 'Escape', keyCode: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', keyCode: 8 },
  Delete: { key: 'Delete', code: 'Delete', keyCode: 46 },
  Space: { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ' ': { key: ' ', code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', keyCode: 39 },
  Home: { key: 'Home', code: 'Home', keyCode: 36 },
  End: { key: 'End', code: 'End', keyCode: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', keyCode: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', keyCode: 34 },
};

async function dispatchKey(contents: WebContents, keyName: string): Promise<void> {
  const def = KEY_DEFINITIONS[keyName] ?? {
    key: keyName,
    code: keyName.length === 1 ? `Key${keyName.toUpperCase()}` : keyName,
    keyCode: keyName.length === 1 ? keyName.toUpperCase().charCodeAt(0) : 0,
    ...(keyName.length === 1 ? { text: keyName } : {}),
  };
  await cdpSend(contents, 'Input.dispatchKeyEvent', {
    type: 'rawKeyDown',
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
    ...(def.text ? { text: def.text, unmodifiedText: def.text } : {}),
  });
  if (def.text) {
    await cdpSend(contents, 'Input.dispatchKeyEvent', {
      type: 'char',
      key: def.key,
      code: def.code,
      text: def.text,
      unmodifiedText: def.text,
      windowsVirtualKeyCode: def.keyCode,
      nativeVirtualKeyCode: def.keyCode,
    });
  }
  await cdpSend(contents, 'Input.dispatchKeyEvent', {
    type: 'keyUp',
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.keyCode,
    nativeVirtualKeyCode: def.keyCode,
  });
}

async function resolveTargetPoint(
  contents: WebContents,
  target: { selector?: string; backendNodeId?: number; x?: number; y?: number },
): Promise<{ x: number; y: number; nodeId?: number; backendNodeId?: number }> {
  if (target.x !== undefined && target.y !== undefined) {
    return { x: target.x, y: target.y };
  }
  await cdpSend(contents, 'DOM.enable');
  let nodeId: number | undefined;
  let backendNodeId = target.backendNodeId;

  if (backendNodeId !== undefined) {
    await cdpSend(contents, 'DOM.scrollIntoViewIfNeeded', { backendNodeId }).catch(() => undefined);
    const box = await cdpSend<{ model?: { content?: number[]; border?: number[] } }>(
      contents,
      'DOM.getBoxModel',
      { backendNodeId },
    ).catch(() => null);
    const quad = box?.model?.content ?? box?.model?.border;
    if (quad && quad.length >= 8) {
      const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
      const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
      return { x, y, backendNodeId };
    }
    const resolved = await cdpSend<{ object?: { objectId?: string } }>(
      contents,
      'DOM.resolveNode',
      { backendNodeId },
    ).catch(() => null);
    if (resolved?.object?.objectId) {
      const evalResult = await cdpSend<{ result?: { value?: { x: number; y: number } | null } }>(
        contents,
        'Runtime.callFunctionOn',
        {
          objectId: resolved.object.objectId,
          functionDeclaration: `function() {
            this.scrollIntoView({ block: 'center', inline: 'center' });
            const rect = this.getBoundingClientRect();
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          }`,
          returnByValue: true,
        },
      );
      if (evalResult.result?.value) {
        return { x: evalResult.result.value.x, y: evalResult.result.value.y, backendNodeId };
      }
    }
    throw new Error(`Could not locate element with ref ${backendNodeId}`);
  }

  if (target.selector) {
    const doc = await cdpSend<{ root: { nodeId: number } }>(contents, 'DOM.getDocument', { depth: 1 });
    const queried = await cdpSend<{ nodeId: number }>(contents, 'DOM.querySelector', {
      nodeId: doc.root.nodeId,
      selector: target.selector,
    });
    if (queried.nodeId > 0) {
      nodeId = queried.nodeId;
      await cdpSend(contents, 'DOM.scrollIntoViewIfNeeded', { nodeId }).catch(() => undefined);
      const box = await cdpSend<{ model?: { content?: number[]; border?: number[] } }>(
        contents,
        'DOM.getBoxModel',
        { nodeId },
      ).catch(() => null);
      const quad = box?.model?.content ?? box?.model?.border;
      if (quad && quad.length >= 8) {
        const x = (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4;
        const y = (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4;
        return { x, y, nodeId };
      }
    }
    const fallback = await cdpSend<{ result?: { value?: { x: number; y: number } | null } }>(
      contents,
      'Runtime.evaluate',
      {
        expression: `(() => {
          const el = document.querySelector(${JSON.stringify(target.selector)});
          if (!el) return null;
          el.scrollIntoView({ block: 'center', inline: 'center' });
          const rect = el.getBoundingClientRect();
          return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
        })()`,
        returnByValue: true,
      },
    );
    if (fallback.result?.value) {
      return { x: fallback.result.value.x, y: fallback.result.value.y, nodeId };
    }
    throw new Error(`Element not found for selector: ${target.selector}`);
  }

  throw new Error('Provide a selector, backendNodeId (ref), or x/y coordinates');
}

async function readScrollMetrics(contents: WebContents) {
  const result = await cdpSend<{
    result?: {
      value?: {
        scrollX: number;
        scrollY: number;
        scrollWidth: number;
        scrollHeight: number;
        clientWidth: number;
        clientHeight: number;
      };
    };
  }>(contents, 'Runtime.evaluate', {
    expression: `({
      scrollX: Math.round(window.scrollX),
      scrollY: Math.round(window.scrollY),
      scrollWidth: document.documentElement.scrollWidth,
      scrollHeight: document.documentElement.scrollHeight,
      clientWidth: document.documentElement.clientWidth,
      clientHeight: document.documentElement.clientHeight,
    })`,
    returnByValue: true,
  });
  return result.result?.value ?? {
    scrollX: 0, scrollY: 0, scrollWidth: 0, scrollHeight: 0, clientWidth: 0, clientHeight: 0,
  };
}

export class BrowserCdpController {
  constructor(private readonly host: BrowserCdpHost) {}

  listTabs(sessionId?: string | null): BrowserTabSummary[] {
    const activeId = this.host.getActiveTabId(sessionId);
    const tabs: BrowserTabSummary[] = [];
    for (const [tabId, entry] of this.host.browsers.entries()) {
      if (entry.view.webContents.isDestroyed()) continue;
      tabs.push({
        tabId,
        sessionId: entry.sessionId,
        url: entry.view.webContents.getURL(),
        title: entry.view.webContents.getTitle() || entry.view.webContents.getURL() || '新标签页',
        active: tabId === activeId,
        agentControlled: Boolean(entry.agentControlled),
      });
    }
    return tabs;
  }

  private resolveTab(input: BrowserCommandInput, createIfMissing: boolean): { tabId: string; entry: ManagedBrowserEntry } {
    if (input.tabId) {
      const existing = this.host.browsers.get(input.tabId);
      if (existing && !existing.view.webContents.isDestroyed()) {
        return { tabId: input.tabId, entry: existing };
      }
      if (!createIfMissing) {
        throw new Error(`Browser tab "${input.tabId}" was not found`);
      }
      this.host.ensureBrowser(input.tabId, input.sessionId);
      return { tabId: input.tabId, entry: this.host.browsers.get(input.tabId)! };
    }
    const preferredId = this.host.getActiveTabId(input.sessionId);
    if (preferredId) {
      const existing = this.host.browsers.get(preferredId);
      if (existing && !existing.view.webContents.isDestroyed()) {
        return { tabId: preferredId, entry: existing };
      }
    }
    for (const [tabId, entry] of this.host.browsers.entries()) {
      if (entry.sessionId === input.sessionId && !entry.view.webContents.isDestroyed()) {
        return { tabId, entry };
      }
    }
    for (const [tabId, entry] of this.host.browsers.entries()) {
      if (!entry.view.webContents.isDestroyed()) {
        return { tabId, entry };
      }
    }
    if (!createIfMissing) {
      throw new Error('No browser tab is open. Use action "navigate" or "new_tab" with a URL first.');
    }
    const tabId = randomUUID();
    this.host.ensureBrowser(tabId, input.sessionId);
    return { tabId, entry: this.host.browsers.get(tabId)! };
  }

  async execute(raw: unknown): Promise<BrowserCommandResponse> {
    const input = browserCommandSchema.parse(raw);

    if (input.action === 'list_tabs') {
      return {
        ok: true,
        action: 'list_tabs',
        tabs: this.listTabs(input.sessionId),
      };
    }

    if (input.action === 'new_tab') {
      const tabId = input.tabId ?? randomUUID();
      const view = this.host.ensureBrowser(tabId, input.sessionId);
      const entry = this.host.browsers.get(tabId)!;
      entry.agentControlled = true;
      ensureMinimumLayoutBounds(entry);
      this.host.setActiveTabId(tabId, input.sessionId);
      let normalizedUrl: string | undefined;
      if (input.url) {
        normalizedUrl = normalizeWebUrl(input.url);
        try {
          await view.webContents.loadURL(normalizedUrl);
        } catch (cause) {
          if ((cause as { code?: string }).code !== 'ERR_ABORTED') throw cause;
        }
        await waitForPageReady(view.webContents);
      }
      const url = view.webContents.getURL() || normalizedUrl || '';
      const title = view.webContents.getTitle() || url || '新标签页';
      this.host.publishBrowserState(tabId);
      this.host.emitAgentEvent({
        kind: 'open',
        sessionId: input.sessionId,
        tabId,
        url,
        title,
      });
      return {
        ok: true,
        action: 'new_tab',
        tabId,
        url,
        title,
        tabs: this.listTabs(input.sessionId),
      };
    }

    if (input.action === 'switch_tab') {
      if (!input.tabId) throw new Error('switch_tab requires tabId');
      const { tabId, entry } = this.resolveTab(input, false);
      entry.agentControlled = true;
      this.host.setActiveTabId(tabId, input.sessionId);
      const url = entry.view.webContents.getURL();
      const title = entry.view.webContents.getTitle() || url || '新标签页';
      this.host.publishBrowserState(tabId);
      this.host.emitAgentEvent({
        kind: 'switch',
        sessionId: input.sessionId,
        tabId,
        url,
        title,
      });
      return {
        ok: true,
        action: 'switch_tab',
        tabId,
        url,
        title,
        tabs: this.listTabs(input.sessionId),
      };
    }

    if (input.action === 'close_tab') {
      const { tabId } = this.resolveTab(input, false);
      this.host.closeBrowser(tabId);
      this.host.emitAgentEvent({
        kind: 'close',
        sessionId: input.sessionId,
        tabId,
      });
      return {
        ok: true,
        action: 'close_tab',
        tabId,
        tabs: this.listTabs(input.sessionId),
      };
    }

    if (input.action === 'navigate') {
      if (!input.url) throw new Error('navigate requires url');
      const normalizedUrl = normalizeWebUrl(input.url);
      const { tabId, entry } = this.resolveTab(input, true);
      entry.agentControlled = true;
      ensureMinimumLayoutBounds(entry);
      this.host.setActiveTabId(tabId, input.sessionId);
      try {
        await entry.view.webContents.loadURL(normalizedUrl);
      } catch (cause) {
        if ((cause as { code?: string }).code !== 'ERR_ABORTED') throw cause;
      }
      await waitForPageReady(entry.view.webContents);
      const url = entry.view.webContents.getURL() || normalizedUrl;
      const title = entry.view.webContents.getTitle() || url;
      this.host.publishBrowserState(tabId);
      this.host.emitAgentEvent({
        kind: 'navigate',
        sessionId: input.sessionId,
        tabId,
        url,
        title,
      });
      return {
        ok: true,
        action: 'navigate',
        tabId,
        url,
        title,
      };
    }

    const { tabId, entry } = this.resolveTab(input, false);
    entry.agentControlled = true;
    ensureMinimumLayoutBounds(entry);
    const contents = entry.view.webContents;

    if (input.action === 'back' || input.action === 'forward' || input.action === 'reload') {
      if (input.action === 'back' && contents.navigationHistory.canGoBack()) {
        contents.navigationHistory.goBack();
      } else if (input.action === 'forward' && contents.navigationHistory.canGoForward()) {
        contents.navigationHistory.goForward();
      } else if (input.action === 'reload') {
        contents.reload();
      }
      await waitForPageReady(contents, 6_000);
      this.host.publishBrowserState(tabId);
      return {
        ok: true,
        action: input.action,
        tabId,
        url: contents.getURL(),
        title: contents.getTitle(),
      };
    }

    if (input.action === 'get_dom') {
      const maxLength = input.maxLength ?? 40_000;
      await cdpSend(contents, 'DOM.enable');
      const doc = await cdpSend<{ root: { nodeId: number } }>(contents, 'DOM.getDocument', {
        depth: input.depth ?? -1,
        pierce: true,
      });
      let targetNodeId = doc.root.nodeId;
      if (input.selector) {
        const queried = await cdpSend<{ nodeId: number }>(contents, 'DOM.querySelector', {
          nodeId: doc.root.nodeId,
          selector: input.selector,
        });
        if (!queried.nodeId) throw new Error(`Element not found for selector: ${input.selector}`);
        targetNodeId = queried.nodeId;
      }
      const htmlResult = await cdpSend<{ outerHTML: string }>(contents, 'DOM.getOuterHTML', {
        nodeId: targetNodeId,
      });
      const textEval = await cdpSend<{ result?: { value?: string } }>(contents, 'Runtime.evaluate', {
        expression: input.selector
          ? `document.querySelector(${JSON.stringify(input.selector)})?.innerText ?? ''`
          : `document.body?.innerText ?? ''`,
        returnByValue: true,
      });
      const rawHtml = htmlResult.outerHTML ?? '';
      const truncated = rawHtml.length > maxLength;
      const dom = truncated ? rawHtml.slice(0, maxLength) : rawHtml;
      const textContent = (textEval.result?.value ?? '').slice(0, Math.min(maxLength, 16_000));
      return {
        ok: true,
        action: 'get_dom',
        tabId,
        url: contents.getURL(),
        title: contents.getTitle(),
        dom,
        textContent,
        truncated,
      };
    }

    if (input.action === 'get_accessibility_tree') {
      await cdpSend(contents, 'Accessibility.enable');
      const response = await cdpSend<{ nodes?: CdpAxNode[] }>(contents, 'Accessibility.getFullAXTree', {
        ...(input.depth !== undefined ? { depth: input.depth } : {}),
      });
      const formatted = formatAccessibilityTree(response.nodes ?? [], input.maxLength ?? 30_000);
      return {
        ok: true,
        action: 'get_accessibility_tree',
        tabId,
        url: contents.getURL(),
        title: contents.getTitle(),
        accessibilityTree: formatted.text,
        truncated: formatted.truncated,
      };
    }

    if (input.action === 'screenshot') {
      let base64 = '';
      try {
        const shot = await cdpSend<{ data?: string }>(contents, 'Page.captureScreenshot', {
          format: 'png',
          fromSurface: true,
          ...(input.fullPage ? { captureBeyondViewport: true } : {}),
        });
        base64 = shot.data ?? '';
      } catch {
        base64 = '';
      }
      if (!base64) {
        const image = await contents.capturePage();
        const png = image.toPNG();
        if (!png.length) throw new Error('Captured browser screenshot is empty');
        base64 = png.toString('base64');
      }
      return {
        ok: true,
        action: 'screenshot',
        tabId,
        url: contents.getURL(),
        title: contents.getTitle(),
        screenshotBase64: base64,
        mimeType: 'image/png',
      };
    }

    if (input.action === 'click') {
      const point = await resolveTargetPoint(contents, {
        selector: input.selector,
        backendNodeId: input.backendNodeId,
        x: input.x,
        y: input.y,
      });
      await cdpSend(contents, 'Input.dispatchMouseEvent', {
        type: 'mouseMoved',
        x: point.x,
        y: point.y,
        button: 'none',
        clickCount: 0,
      });
      await cdpSend(contents, 'Input.dispatchMouseEvent', {
        type: 'mousePressed',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      await cdpSend(contents, 'Input.dispatchMouseEvent', {
        type: 'mouseReleased',
        x: point.x,
        y: point.y,
        button: 'left',
        clickCount: 1,
      });
      await new Promise(resolve => setTimeout(resolve, 100));
      await waitForPageReady(contents, 5_000);
      this.host.publishBrowserState(tabId);
      return {
        ok: true,
        action: 'click',
        tabId,
        url: contents.getURL(),
        title: contents.getTitle(),
        clicked: { x: Math.round(point.x), y: Math.round(point.y) },
      };
    }

    if (input.action === 'type') {
      if (input.text === undefined) throw new Error('type requires text');
      if (input.selector || input.backendNodeId !== undefined) {
        const point = await resolveTargetPoint(contents, {
          selector: input.selector,
          backendNodeId: input.backendNodeId,
        });
        await cdpSend(contents, 'Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x: point.x,
          y: point.y,
          button: 'left',
          clickCount: 1,
        });
        await cdpSend(contents, 'Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x: point.x,
          y: point.y,
          button: 'left',
          clickCount: 1,
        });
        if (input.backendNodeId !== undefined) {
          await cdpSend(contents, 'DOM.focus', { backendNodeId: input.backendNodeId }).catch(() => undefined);
        } else if (point.nodeId !== undefined) {
          await cdpSend(contents, 'DOM.focus', { nodeId: point.nodeId }).catch(() => undefined);
        }
      }
      if (input.clear) {
        await cdpSend(contents, 'Runtime.evaluate', {
          expression: `(() => {
            const el = ${input.selector ? `document.querySelector(${JSON.stringify(input.selector)})` : 'document.activeElement'};
            if (!el) return;
            if ('value' in el && typeof el.value === 'string') {
              el.value = '';
              el.dispatchEvent(new Event('input', { bubbles: true }));
            } else if (el.isContentEditable) {
              el.textContent = '';
            }
          })()`,
        });
      }
      if (input.text.length > 0) {
        await cdpSend(contents, 'Input.insertText', { text: input.text });
      }
      if (input.pressEnter) {
        await dispatchKey(contents, 'Enter');
        await new Promise(resolve => setTimeout(resolve, 100));
        await waitForPageReady(contents, 5_000);
      }
      this.host.publishBrowserState(tabId);
      return {
        ok: true,
        action: 'type',
        tabId,
        url: contents.getURL(),
        title: contents.getTitle(),
      };
    }

    if (input.action === 'press_key') {
      if (!input.key) throw new Error('press_key requires key');
      await dispatchKey(contents, input.key);
      await new Promise(resolve => setTimeout(resolve, 80));
      await waitForPageReady(contents, 5_000);
      this.host.publishBrowserState(tabId);
      return {
        ok: true,
        action: 'press_key',
        tabId,
        url: contents.getURL(),
        title: contents.getTitle(),
      };
    }

    if (input.action === 'scroll') {
      if (input.selector || input.backendNodeId !== undefined) {
        await resolveTargetPoint(contents, {
          selector: input.selector,
          backendNodeId: input.backendNodeId,
        });
      } else if (input.direction === 'top' || input.direction === 'bottom') {
        await cdpSend(contents, 'Runtime.evaluate', {
          expression: input.direction === 'top'
            ? 'window.scrollTo({ top: 0, behavior: "instant" })'
            : 'window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" })',
        });
      } else {
        const step = input.amount ?? 500;
        let deltaX = input.deltaX ?? 0;
        let deltaY = input.deltaY ?? 0;
        if (input.direction === 'down') deltaY = step;
        else if (input.direction === 'up') deltaY = -step;
        else if (input.direction === 'right') deltaX = step;
        else if (input.direction === 'left') deltaX = -step;
        else if (deltaX === 0 && deltaY === 0) deltaY = step;

        const metrics = await readScrollMetrics(contents);
        const targetX = input.x ?? Math.max(10, Math.round((metrics.clientWidth || 800) / 2));
        const targetY = input.y ?? Math.max(10, Math.round((metrics.clientHeight || 600) / 2));
        await cdpSend(contents, 'Input.dispatchMouseEvent', {
          type: 'mouseWheel',
          x: targetX,
          y: targetY,
          deltaX,
          deltaY,
        });
        await new Promise(resolve => setTimeout(resolve, 60));
      }
      const scroll = await readScrollMetrics(contents);
      return {
        ok: true,
        action: 'scroll',
        tabId,
        url: contents.getURL(),
        title: contents.getTitle(),
        scroll,
      };
    }

    throw new Error(`Unsupported browser action: ${String(input.action)}`);
  }
}

function readJsonBody(request: IncomingMessage, maxBytes: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let bytes = 0;
    request.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > maxBytes) {
        request.destroy();
        reject(new Error('Request body too large'));
        return;
      }
      chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (cause) {
        reject(new Error(`Invalid JSON body: ${cause instanceof Error ? cause.message : String(cause)}`));
      }
    });
    request.on('error', reject);
  });
}

function writeJson(response: ServerResponse, statusCode: number, body: unknown): void {
  response.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  response.end(JSON.stringify(body));
}

export class BrowserAgentBridge {
  private server: Server | null = null;
  private token: string | null = null;
  private url: string | null = null;

  constructor(
    private readonly controller: BrowserCdpController,
    private readonly bridgeFilePath: string,
  ) {}

  async start(): Promise<{ url: string; token: string }> {
    if (this.server && this.url && this.token) {
      return { url: this.url, token: this.token };
    }
    const token = randomBytes(32).toString('hex');
    const server = createServer((request, response) => {
      void this.handleRequest(request, response, token);
    });
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    const address = server.address();
    if (!address || typeof address === 'string') {
      server.close();
      throw new Error('Failed to start browser agent CDP bridge');
    }
    const url = `http://127.0.0.1:${address.port}`;
    this.server = server;
    this.token = token;
    this.url = url;
    await mkdir(dirname(this.bridgeFilePath), { recursive: true, mode: 0o700 });
    const tempPath = `${this.bridgeFilePath}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(tempPath, `${JSON.stringify({ url, token, pid: process.pid })}\n`, { mode: 0o600 });
    await rename(tempPath, this.bridgeFilePath);
    return { url, token };
  }

  async close(): Promise<void> {
    const server = this.server;
    const token = this.token;
    this.server = null;
    this.token = null;
    this.url = null;
    if (token) {
      try {
        const raw = await readFile(this.bridgeFilePath, 'utf8');
        const parsed = JSON.parse(raw) as { token?: string };
        if (parsed.token === token) await unlink(this.bridgeFilePath);
      } catch {
        // Ignore cleanup errors if the file was already removed or replaced.
      }
    }
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleRequest(request: IncomingMessage, response: ServerResponse, expectedToken: string): Promise<void> {
    if (request.headers.origin) {
      writeJson(response, 403, { error: 'Browser origins are not allowed' });
      return;
    }
    if (!/^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(request.headers.host ?? '')) {
      writeJson(response, 403, { error: 'Only loopback requests are allowed' });
      return;
    }
    const authorization = request.headers.authorization ?? '';
    const supplied = authorization.startsWith('Bearer ') ? authorization.slice(7) : '';
    const actualBytes = Buffer.from(supplied);
    const expectedBytes = Buffer.from(expectedToken);
    if (actualBytes.length !== expectedBytes.length || !timingSafeEqual(actualBytes, expectedBytes)) {
      writeJson(response, 401, { error: 'A valid browser bridge bearer token is required' });
      return;
    }
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    if (request.method === 'GET' && pathname === '/health') {
      writeJson(response, 200, { status: 'ok' });
      return;
    }
    if (request.method === 'POST' && pathname === '/browser/command') {
      try {
        const body = await readJsonBody(request, 2 * 1024 * 1024);
        const result = await this.controller.execute(body);
        writeJson(response, 200, result);
      } catch (cause) {
        const message = cause instanceof z.ZodError
          ? cause.issues.map(issue => `${issue.path.join('.')}: ${issue.message}`).join('; ')
          : cause instanceof Error ? cause.message : String(cause);
        writeJson(response, 400, { error: message });
      }
      return;
    }
    writeJson(response, 404, { error: 'Route not found' });
  }
}
