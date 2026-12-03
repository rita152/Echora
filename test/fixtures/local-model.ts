import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

type ModelReply = (
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; arguments: Record<string, unknown>; text?: string; reasoning?: string; waitAfterReasoning?: Promise<void> }
  | { type: 'hold'; text: string }
  | { type: 'error'; message: string }
) & { usage?: { promptTokens: number; completionTokens: number; cacheRead: number; cacheWrite: number }; waitBeforeReply?: Promise<void> };

interface ModelRequest {
  model: string;
  messages: Array<{ role: string; content: unknown; tool_call_id?: string }>;
  tools?: unknown[];
  reasoning_effort?: string;
}

const providerEnvironment = /^(?:AI_GATEWAY|ANTHROPIC|ANT_LING|AWS|AZURE|BASETEN|BEDROCK|CEREBRAS|CLAUDE|CLOUDFLARE|CODEX|DEEPSEEK|FIREWORKS|GCLOUD|GEMINI|GOOGLE|GROQ|HF|HUGGINGFACE|KIMI|LLAMA|META|MINIMAX|MISTRAL|MOONSHOT|NVIDIA|OPENAI|OPENCODE|OPENROUTER|QWEN|TOGETHER|XAI|XIAOMI|ZAI)_/;

/** Keep host provider credentials out of integration runs that use their own model files. */
export function isolatedEnvironment(overrides: NodeJS.ProcessEnv): Record<string, string> {
  const environment = Object.fromEntries(Object.entries(process.env).filter(([key, value]) =>
    value !== undefined && key !== 'ELECTRON_RUN_AS_NODE' && !providerEnvironment.test(key))) as Record<string, string>;
  for (const [key, value] of Object.entries(overrides)) {
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

/** A real OpenAI-compatible wire endpoint; the Pi runtime and tools stay real. */
export async function startLocalModel() {
  const requests: ModelRequest[] = [];
  const replies: ModelReply[] = [];
  const requestWaiters: Array<{ count: number; resolve: () => void }> = [];
  const heldResponses = new Set<ServerResponse>();
  const server = createServer(async (request, response) => {
    if (request.url !== '/v1/chat/completions') {
      response.writeHead(404).end();
      return;
    }
    let text = '';
    for await (const chunk of request) text += chunk;
    requests.push(JSON.parse(text) as ModelRequest);
    for (const waiter of requestWaiters) {
      if (requests.length >= waiter.count) waiter.resolve();
    }
    const reply = replies.shift();
    if (!reply || reply.type === 'error') {
      response.writeHead(400, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ error: { message: reply?.message ?? 'No scripted reply', type: 'invalid_request_error' } }));
      return;
    }
    if (reply.waitBeforeReply) await reply.waitBeforeReply;
    response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const chunk = (delta: unknown, finishReason: string | null = null) => {
      response.write(`data: ${JSON.stringify({
        id: `completion-${requests.length}`,
        object: 'chat.completion.chunk',
        created: 1,
        model: 'test',
        choices: [{ index: 0, delta, finish_reason: finishReason }],
      })}\n\n`);
    };
    chunk({ role: 'assistant' });
    if (reply.type === 'tool') {
      if (reply.reasoning) chunk({ reasoning_content: reply.reasoning });
      if (reply.waitAfterReasoning) await reply.waitAfterReasoning;
      if (reply.text) chunk({ content: reply.text });
      chunk({ tool_calls: [{ index: 0, id: `call-${requests.length}`, type: 'function', function: { name: reply.name, arguments: JSON.stringify(reply.arguments) } }] });
      chunk({}, 'tool_calls');
    } else {
      const split = Math.max(1, Math.floor(reply.text.length / 2));
      chunk({ content: reply.text.slice(0, split) });
      chunk({ content: reply.text.slice(split) });
      if (reply.type === 'hold') {
        heldResponses.add(response);
        response.on('close', () => heldResponses.delete(response));
        return;
      }
      chunk({}, 'stop');
    }
    const usage = reply.usage ?? { promptTokens: 30, completionTokens: 10, cacheRead: 5, cacheWrite: 0 };
    response.write(`data: ${JSON.stringify({
      id: `completion-${requests.length}`,
      object: 'chat.completion.chunk',
      created: 1,
      model: 'test',
      choices: [],
      usage: {
        prompt_tokens: usage.promptTokens, completion_tokens: usage.completionTokens,
        total_tokens: usage.promptTokens + usage.completionTokens,
        prompt_tokens_details: { cached_tokens: usage.cacheRead, cache_write_tokens: usage.cacheWrite },
      },
    })}\n\n`);
    response.end('data: [DONE]\n\n');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    requests,
    enqueue(...values: ModelReply[]) { replies.push(...values); },
    clearReplies() { replies.length = 0; },
    waitForRequests(count: number) {
      if (requests.length >= count) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(`Expected ${count} model requests, got ${requests.length}`)), 20_000);
        requestWaiters.push({ count, resolve: () => { clearTimeout(timeout); resolve(); } });
      });
    },
    async close() {
      for (const response of heldResponses) response.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

export function modelConfiguration(baseUrl: string) {
  return {
    providers: {
      'echora-test': {
        baseUrl,
        api: 'openai-completions',
        apiKey: 'test-key',
        models: [{
          id: 'test',
          name: 'Local integration fixture',
          input: ['text'],
          contextWindow: 128_000,
          maxTokens: 4096,
          cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 0 },
        }],
      },
    },
  };
}
