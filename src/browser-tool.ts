import { readFile } from 'node:fs/promises';
import type { ToolDefinition } from '@earendil-works/pi-coding-agent';
import { z } from 'zod';
import { errorMessage } from './errors.js';

const bridgeFileSchema = z.object({
  url: z.url().refine(value => {
    const parsed = new URL(value);
    return parsed.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(parsed.hostname)
      && parsed.pathname === '/' && !parsed.username && !parsed.password;
  }, 'Browser bridge URL must be a loopback HTTP origin'),
  token: z.string().min(32),
  pid: z.number().int().positive(),
});

const browserResponseSchema = z.object({
  ok: z.literal(true),
  action: z.string(),
  tabId: z.string().optional(),
  url: z.string().optional(),
  title: z.string().optional(),
  tabs: z.array(z.object({
    tabId: z.string(),
    sessionId: z.string().nullable(),
    url: z.string(),
    title: z.string(),
    active: z.boolean(),
    agentControlled: z.boolean().optional(),
  })).optional(),
  dom: z.string().optional(),
  textContent: z.string().optional(),
  truncated: z.boolean().optional(),
  accessibilityTree: z.string().optional(),
  screenshotBase64: z.string().optional(),
  mimeType: z.literal('image/png').optional(),
  clicked: z.object({ x: z.number(), y: z.number() }).optional(),
  scroll: z.object({
    scrollX: z.number(),
    scrollY: z.number(),
    scrollWidth: z.number(),
    scrollHeight: z.number(),
    clientWidth: z.number(),
    clientHeight: z.number(),
  }).optional(),
  message: z.string().optional(),
}).passthrough();

export type BrowserToolParams = {
  action:
    | 'list_tabs'
    | 'new_tab'
    | 'switch_tab'
    | 'close_tab'
    | 'navigate'
    | 'back'
    | 'forward'
    | 'reload'
    | 'get_dom'
    | 'get_accessibility_tree'
    | 'screenshot'
    | 'click'
    | 'type'
    | 'press_key'
    | 'scroll';
  tabId?: string;
  url?: string;
  selector?: string;
  backendNodeId?: number;
  x?: number;
  y?: number;
  text?: string;
  clear?: boolean;
  pressEnter?: boolean;
  key?: string;
  direction?: 'up' | 'down' | 'left' | 'right' | 'top' | 'bottom';
  deltaX?: number;
  deltaY?: number;
  amount?: number;
  fullPage?: boolean;
  maxLength?: number;
  depth?: number;
};

export const browserToolActions = [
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
] as const;

export const browserToolInputSchema = z.object({
  action: z.enum(browserToolActions).describe('Browser CDP action to execute in Echora built-in browser.'),
  tabId: z.string().optional().describe('Optional browser tab ID. Omit to use the active tab.'),
  url: z.string().optional().describe('HTTP/HTTPS URL for navigate or new_tab.'),
  selector: z.string().optional().describe('CSS selector for get_dom, click, type, or scroll.'),
  backendNodeId: z.number().int().optional().describe('Accessibility tree ref (backendDOMNodeId) for click, type, or scroll.'),
  x: z.number().optional().describe('Viewport X coordinate in pixels for click or scroll.'),
  y: z.number().optional().describe('Viewport Y coordinate in pixels for click or scroll.'),
  text: z.string().optional().describe('Text to type when action is "type".'),
  clear: z.boolean().optional().describe('Whether to clear existing input value before typing.'),
  pressEnter: z.boolean().optional().describe('Whether to press Enter after typing.'),
  key: z.string().optional().describe('Key name for press_key (e.g. Enter, Tab, Escape, ArrowDown).'),
  direction: z.enum(['up', 'down', 'left', 'right', 'top', 'bottom']).optional().describe('Scroll direction when action is "scroll".'),
  deltaX: z.number().optional().describe('Horizontal scroll wheel delta in pixels.'),
  deltaY: z.number().optional().describe('Vertical scroll wheel delta in pixels.'),
  amount: z.number().optional().describe('Scroll distance in pixels for directional scrolling.'),
  fullPage: z.boolean().optional().describe('Capture full scrollable page when action is "screenshot".'),
  maxLength: z.number().int().optional().describe('Maximum character length for DOM or accessibility tree output.'),
  depth: z.number().int().optional().describe('Optional traversal depth for DOM or accessibility tree.'),
}).strict();

export const browserToolDescription = [
  'Control Echora\'s built-in Chromium browser via Chrome DevTools Protocol (CDP).',
  'Supports opening URLs, inspecting DOM and accessibility trees, taking screenshots, clicking elements, typing text, pressing keys, scrolling, and managing browser tabs.',
  'Pages opened or controlled by this tool are shown live in the user\'s Echora browser panel so the user can view and interact with the same page.',
].join(' ');

const browserToolJsonSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: [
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
      ],
      description: 'Browser CDP action to execute in Echora built-in browser.',
    },
    tabId: { type: 'string', description: 'Optional browser tab ID. Omit to use the active tab.' },
    url: { type: 'string', description: 'HTTP/HTTPS URL for navigate or new_tab.' },
    selector: { type: 'string', description: 'CSS selector for get_dom, click, type, or scroll.' },
    backendNodeId: { type: 'integer', description: 'Accessibility tree ref (backendDOMNodeId) for click, type, or scroll.' },
    x: { type: 'number', description: 'Viewport X coordinate in pixels for click or scroll.' },
    y: { type: 'number', description: 'Viewport Y coordinate in pixels for click or scroll.' },
    text: { type: 'string', description: 'Text to type when action is "type".' },
    clear: { type: 'boolean', description: 'Whether to clear existing input value before typing.' },
    pressEnter: { type: 'boolean', description: 'Whether to press Enter after typing.' },
    key: { type: 'string', description: 'Key name for press_key (e.g. Enter, Tab, Escape, ArrowDown).' },
    direction: {
      type: 'string',
      enum: ['up', 'down', 'left', 'right', 'top', 'bottom'],
      description: 'Scroll direction when action is "scroll".',
    },
    deltaX: { type: 'number', description: 'Horizontal scroll wheel delta in pixels.' },
    deltaY: { type: 'number', description: 'Vertical scroll wheel delta in pixels.' },
    amount: { type: 'number', description: 'Scroll distance in pixels for directional scrolling.' },
    fullPage: { type: 'boolean', description: 'Capture full scrollable page when action is "screenshot".' },
    maxLength: { type: 'integer', description: 'Maximum character length for DOM or accessibility tree output.' },
    depth: { type: 'integer', description: 'Optional traversal depth for DOM or accessibility tree.' },
  },
} as const;

async function readBridgeConfig(bridgePath: string): Promise<{ url: string; token: string } | null> {
  let raw: string;
  try {
    raw = await readFile(bridgePath, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  const parsed = bridgeFileSchema.safeParse(JSON.parse(raw));
  if (!parsed.success) return null;
  return { url: parsed.data.url, token: parsed.data.token };
}

export async function invokeBrowserBridge(
  bridgePath: string,
  sessionId: string,
  params: BrowserToolParams,
  signal?: AbortSignal,
): Promise<z.infer<typeof browserResponseSchema>> {
  const bridge = await readBridgeConfig(bridgePath);
  if (!bridge) {
    throw new Error('Echora desktop built-in browser is not running. Open Echora desktop to use browser control.');
  }
  const combinedSignal = signal
    ? AbortSignal.any([signal, AbortSignal.timeout(30_000)])
    : AbortSignal.timeout(30_000);
  let response: Response;
  try {
    response = await fetch(`${bridge.url}/browser/command`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${bridge.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ ...params, sessionId }),
      signal: combinedSignal,
    });
  } catch (error) {
    throw new Error(`Cannot reach Echora desktop browser bridge: ${errorMessage(error)}`);
  }
  const payload = await response.json().catch(() => null) as { error?: string } | null;
  if (!response.ok) {
    throw new Error(payload?.error ?? `Browser command failed (HTTP ${response.status})`);
  }
  return browserResponseSchema.parse(payload);
}

export function formatBrowserToolSummary(result: z.infer<typeof browserResponseSchema>): string {
  const headerLines: string[] = [];
  if (result.tabId) headerLines.push(`Tab: ${result.tabId}`);
  if (result.title) headerLines.push(`Title: ${result.title}`);
  if (result.url) headerLines.push(`URL: ${result.url}`);

  if (result.action === 'list_tabs' || result.action === 'new_tab' || result.action === 'switch_tab' || result.action === 'close_tab') {
    const tabLines = (result.tabs ?? []).map(tab =>
      `- ${tab.active ? '[active] ' : ''}${tab.tabId}: ${tab.title || 'New Tab'} (${tab.url || 'about:blank'})`,
    );
    return [
      ...headerLines,
      tabLines.length ? `Tabs (${tabLines.length}):\n${tabLines.join('\n')}` : 'No open browser tabs.',
    ].filter(Boolean).join('\n');
  }

  if (result.action === 'get_accessibility_tree') {
    return [
      ...headerLines,
      result.truncated ? '(accessibility tree truncated)' : '',
      result.accessibilityTree ?? '',
    ].filter(Boolean).join('\n\n');
  }

  if (result.action === 'get_dom') {
    return [
      ...headerLines,
      result.textContent ? `Visible text:\n${result.textContent}` : '',
      result.dom ? `HTML${result.truncated ? ' (truncated)' : ''}:\n${result.dom}` : '',
    ].filter(Boolean).join('\n\n');
  }

  if (result.action === 'screenshot') {
    return [
      ...headerLines,
      'Captured PNG screenshot of the built-in browser page.',
    ].filter(Boolean).join('\n');
  }

  if (result.action === 'click' && result.clicked) {
    return [...headerLines, `Clicked at (${result.clicked.x}, ${result.clicked.y}).`].filter(Boolean).join('\n');
  }

  if (result.action === 'scroll' && result.scroll) {
    const s = result.scroll;
    return [
      ...headerLines,
      `Scrolled to (${s.scrollX}, ${s.scrollY}) of ${s.scrollWidth}x${s.scrollHeight} (viewport ${s.clientWidth}x${s.clientHeight}).`,
    ].filter(Boolean).join('\n');
  }

  return [...headerLines, result.message ?? `Browser action "${result.action}" completed.`].filter(Boolean).join('\n');
}

export type BrowserToolContentItem =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface BrowserToolExecutionResult {
  content: BrowserToolContentItem[];
  details: Record<string, unknown>;
  isError?: boolean;
}

export async function executeBrowserTool(
  sessionId: string,
  bridgePath: string,
  params: BrowserToolParams,
  signal?: AbortSignal,
): Promise<BrowserToolExecutionResult> {
  try {
    const result = await invokeBrowserBridge(bridgePath, sessionId, params, signal);
    const content: BrowserToolContentItem[] = [
      { type: 'text', text: formatBrowserToolSummary(result) },
    ];
    if (result.screenshotBase64) {
      content.push({
        type: 'image',
        data: result.screenshotBase64,
        mimeType: result.mimeType ?? 'image/png',
      });
    }
    return {
      content,
      details: {
        action: result.action,
        tabId: result.tabId,
        url: result.url,
        title: result.title,
      },
    };
  } catch (error) {
    return {
      content: [{ type: 'text', text: errorMessage(error) }],
      details: { action: params.action, error: errorMessage(error) },
      isError: true,
    };
  }
}

export function createBrowserToolDefinition(
  sessionId: string,
  bridgePath: string,
): ToolDefinition {
  return {
    name: 'browser',
    label: 'Built-in Browser (CDP)',
    description: browserToolDescription,
    promptSnippet: 'Control the built-in browser via CDP (navigate, DOM, accessibility tree, screenshot, click, type, scroll, tabs)',
    promptGuidelines: [
      'Use browser with action "navigate" to open a web page, "get_accessibility_tree" or "get_dom" to inspect elements, "screenshot" to visually inspect the page, and "click"/"type"/"scroll" to interact.',
      'Prefer backendNodeId (ref from get_accessibility_tree) or CSS selectors when clicking or typing.',
    ],
    parameters: browserToolJsonSchema as unknown as ToolDefinition['parameters'],
    executionMode: 'sequential',
    async execute(_toolCallId, rawParams, signal) {
      return executeBrowserTool(sessionId, bridgePath, rawParams as BrowserToolParams, signal);
    },
  };
}
