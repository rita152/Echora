import assert from 'node:assert/strict';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { PiThinkingLevel } from '../src/domain.js';
import type { ParentCommand, WorkerConfig, WorkerMessage } from '../src/worker-protocol.js';
import { modelConfiguration, startLocalModel } from './fixtures/local-model.js';

class WorkerHarness {
  readonly process: ChildProcess;
  readonly messages: WorkerMessage[] = [];
  readonly updates = new EventEmitter();
  output = '';
  exited = false;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    this.process = fork(new URL('../src/pi-worker.ts', import.meta.url), [], {
      execArgv: ['--import', 'tsx'],
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'advanced',
      env: { ...env, PI_CODING_AGENT_DIR: undefined },
    });
    this.process.stdout?.on('data', chunk => { this.output += String(chunk); });
    this.process.stderr?.on('data', chunk => { this.output += String(chunk); });
    this.process.on('message', (message: WorkerMessage) => {
      this.messages.push(message);
      this.updates.emit('update');
    });
    this.process.on('exit', () => { this.exited = true; this.updates.emit('update'); });
  }

  send(command: ParentCommand) { this.process.send(command); }

  async waitFor<T extends WorkerMessage>(predicate: (message: WorkerMessage) => message is T, start = 0): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const finish = (message?: T, error?: Error) => {
        clearTimeout(timeout);
        this.updates.off('update', check);
        if (error) reject(error);
        else resolve(message!);
      };
      const check = () => {
        const match = this.messages.slice(start).find(predicate);
        if (match) return finish(match);
        const fatal = this.messages.find(message => message.type === 'fatal');
        if (fatal?.type === 'fatal') return finish(undefined, new Error(fatal.error));
        if (this.exited) finish(undefined, new Error(`Worker exited before expected message: ${this.output}`));
      };
      const timeout = setTimeout(() => finish(undefined, new Error(`Worker timed out: ${this.output}\n${JSON.stringify(this.messages.slice(-5))}`)), 25_000);
      this.updates.on('update', check);
      check();
    });
  }

  async initialize(config: WorkerConfig) {
    this.send({ type: 'initialize', config });
    return this.waitFor((message): message is Extract<WorkerMessage, { type: 'ready' }> => message.type === 'ready');
  }

  async run(kind: 'prompt' | 'continue' | 'compact', text: string) {
    const taskId = randomUUID();
    this.send({ type: 'run', taskId, kind, text });
    return this.waitFor((message): message is Extract<WorkerMessage, { type: 'result' }> => message.type === 'result' && message.taskId === taskId);
  }

  async snapshot() {
    const requestId = randomUUID();
    this.send({ type: 'snapshot', requestId });
    return this.waitFor((message): message is Extract<WorkerMessage, { type: 'snapshot' }> => message.type === 'snapshot' && message.requestId === requestId);
  }

  async setModel(provider: string, modelId: string, thinkingLevel?: PiThinkingLevel) {
    const requestId = randomUUID();
    this.send({ type: 'set_model', requestId, provider, modelId, thinkingLevel });
    return this.waitFor((message): message is Extract<WorkerMessage, { type: 'model' }> => message.type === 'model' && message.requestId === requestId);
  }

  async close() {
    if (this.exited) return;
    if (this.process.connected) this.send({ type: 'shutdown' });
    await new Promise<void>(resolve => {
      const timeout = setTimeout(() => { this.process.kill('SIGKILL'); }, 3000);
      this.process.once('exit', () => { clearTimeout(timeout); resolve(); });
    });
  }
}

test('real Pi worker executes tools, streams, restores history, aborts, continues and compacts', { timeout: 70_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-pi-'));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent');
  await mkdir(cwd);
  await mkdir(agentDir);
  await mkdir(join(cwd, '.pi', 'skills', 'fixture-skill'), { recursive: true });
  await writeFile(join(cwd, '.pi', 'skills', 'fixture-skill', 'SKILL.md'), '---\nname: fixture-skill\ndescription: Verify skill discovery in a real SDK session.\n---\nUse the fixture tool when requested.\n');
  await mkdir(join(agentDir, 'extensions'));
  await writeFile(join(agentDir, 'extensions', 'fixture.ts'), `
export default function (pi) {
  pi.registerTool({
    name: 'fixture_echo', label: 'Fixture echo', description: 'Return the provided value.',
    parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
    async execute(_id, args) {
      return { content: [{ type: 'text', text: args.value }], details: { value: args.value } };
    },
  });
}
`);
  const model = await startLocalModel();
  const workers: WorkerHarness[] = [];
  t.after(async () => {
    for (const worker of workers) await worker.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({
    compaction: { enabled: false, keepRecentTokens: 10, reserveTokens: 512 },
    retry: { enabled: false },
  }));
  const config: WorkerConfig = {
    sessionId: randomUUID(),
    hasHistory: false,
    cwd,
    agentDir,
    sessionDir: join(root, 'sessions'),
    sessionFile: null,
    model: { provider: 'echora-test', modelId: 'test' },
  };
  const first = new WorkerHarness();
  workers.push(first);
  const ready = await first.initialize(config);
  assert.equal(ready.model?.provider, 'echora-test');
  model.enqueue(
    { type: 'tool', name: 'write', arguments: { path: 'greeting.txt', content: 'hello\n' } },
    { type: 'tool', name: 'edit', arguments: { path: 'greeting.txt', oldText: 'hello', newText: 'world' } },
    { type: 'tool', name: 'bash', arguments: { command: 'printf "from bash\\n" > shell.txt' } },
    { type: 'tool', name: 'read', arguments: { path: 'greeting.txt' } },
    { type: 'tool', name: 'fixture_echo', arguments: { value: 'Extension executed successfully.' } },
    { type: 'text', text: 'The greeting file now contains world. The shell command also finished.' },
  );
  assert.equal((await first.run('prompt', 'Create greeting.txt, edit it, run bash and read the result.')).status, 'completed');
  assert.equal(await readFile(join(cwd, 'greeting.txt'), 'utf8'), 'world\n');
  assert.equal(await readFile(join(cwd, 'shell.txt'), 'utf8'), 'from bash\n');
  const events = first.messages.flatMap(message => message.type === 'event' ? [message.event] : []);
  assert.ok(events.some(event => event.type === 'message_update'), 'streams assistant deltas');
  assert.equal(events.filter(event => event.type === 'tool_execution_start').length, 5);
  assert.equal(events.filter(event => event.type === 'tool_execution_end').length, 5);
  const usageEvents = events.filter(event => event.type === 'session_usage');
  assert.equal(usageEvents.length, 6);
  assert.equal(new Set(usageEvents.map(event => event.requestId)).size, 6);
  assert.ok((await readFile(ready.sessionFile, 'utf8')).includes('greeting.txt'));
  assert.ok(first.messages.some(message => message.type === 'event' && message.event.type === 'history_persisted'));
  const originalSnapshot = await first.snapshot();
  assert.ok(JSON.stringify(originalSnapshot.data).includes('The greeting file now contains world'));
  assert.ok(JSON.stringify(originalSnapshot.data).includes('fixture-skill'));
  assert.ok(JSON.stringify(originalSnapshot.data).includes('fixture_echo'));
  assert.ok(JSON.stringify(model.requests[0]?.messages).includes('fixture-skill'), 'skill is included in the model prompt');
  assert.ok(JSON.stringify(model.requests.at(-1)?.messages).includes('Extension executed successfully.'));
  await first.close();

  const second = new WorkerHarness();
  workers.push(second);
  const resumed = await second.initialize({ ...config, sessionFile: ready.sessionFile, hasHistory: true });
  assert.equal(resumed.sessionFile, ready.sessionFile);
  assert.ok(JSON.stringify((await second.snapshot()).data).includes('The greeting file now contains world'));
  const replayedUsage = second.messages.flatMap(message => message.type === 'event' && message.event.type === 'session_usage' ? [message.event] : []);
  assert.deepEqual(replayedUsage.map(event => event.requestId), usageEvents.map(event => event.requestId), 'restoration replays stable request IDs for SQLite deduplication');
  assert.deepEqual(replayedUsage.map(event => event.taskId), usageEvents.map(event => event.taskId), 'restoration preserves request ownership');

  model.enqueue({ type: 'hold', text: 'Partial answer that will be interrupted.' });
  const runInterrupted = second.run('prompt', 'Start a slow response.');
  await model.waitForRequests(7);
  await second.waitFor((message): message is Extract<WorkerMessage, { type: 'event' }> => message.type === 'event' && message.event.type === 'message_update');
  second.send({ type: 'abort' });
  assert.equal((await runInterrupted).status, 'aborted');

  model.enqueue({ type: 'text', text: 'Continued the interrupted task using the restored conversation.' });
  assert.equal((await second.run('continue', '')).status, 'completed');
  assert.ok(JSON.stringify(model.requests.at(-1)?.messages).includes('greeting.txt'));

  model.enqueue(
    { type: 'text', text: 'Summary: greeting.txt contains world, shell.txt was created, and the interrupted response was continued.' },
    { type: 'text', text: 'Turn summary: continued the interrupted task.' },
  );
  const compaction = await second.run('compact', 'Summarize the file changes.');
  assert.equal(compaction.status, 'completed', compaction.error ?? 'compaction failed');
  assert.ok((await readFile(ready.sessionFile, 'utf8')).includes('"type":"compaction"'));
  assert.ok(second.messages.some(message => message.type === 'event' && message.event.type === 'compaction_end'));

  model.enqueue({ type: 'error', message: 'Intentional provider failure' });
  const failure = await second.run('prompt', 'Return the provider error.');
  assert.equal(failure.status, 'failed');
  assert.match(failure.error ?? '', /Intentional provider failure/);
});

test('model changes use the configured Pi catalog and apply to the next request', { timeout: 35_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-model-switch-'));
  const agentDir = join(root, 'agent');
  await mkdir(agentDir);
  const model = await startLocalModel();
  const worker = new WorkerHarness();
  t.after(async () => {
    await worker.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  const configuration = modelConfiguration(model.baseUrl);
  const provider = configuration.providers['echora-test'];
  provider.models = [...provider.models, {
    ...provider.models[0]!,
    id: 'other',
    name: 'Other configured model',
    reasoning: true,
  }] as typeof provider.models;
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(configuration));
  await worker.initialize({
    sessionId: randomUUID(), hasHistory: false, cwd: root, agentDir,
    sessionDir: join(root, 'sessions'), sessionFile: null,
    model: { provider: 'echora-test', modelId: 'test' },
  });

  const changed = await worker.setModel('echora-test', 'other', 'low');
  assert.equal(changed.error, null);
  assert.deepEqual(changed.model, { provider: 'echora-test', modelId: 'other' });

  model.enqueue({ type: 'text', text: 'The selected model received this request.' });
  assert.equal((await worker.run('prompt', 'Confirm model selection.')).status, 'completed');
  assert.equal(model.requests[0]?.model, 'other');
  assert.equal(model.requests[0]?.reasoning_effort, 'low');
});

test('aborting a real bash tool terminates its operating system process', { timeout: 35_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-bash-pi-'));
  const agentDir = join(root, 'agent');
  await mkdir(agentDir);
  const model = await startLocalModel();
  const worker = new WorkerHarness();
  t.after(async () => {
    await worker.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await worker.initialize({
    sessionId: randomUUID(), hasHistory: false, cwd: root, agentDir,
    sessionDir: join(root, 'sessions'), sessionFile: null,
    model: { provider: 'echora-test', modelId: 'test' },
  });
  model.enqueue({ type: 'tool', name: 'bash', arguments: { command: 'echo $$; exec sleep 60' } });
  const running = worker.run('prompt', 'Run the long command.');
  const update = await worker.waitFor((message): message is Extract<WorkerMessage, { type: 'event' }> => {
    if (message.type !== 'event' || message.event.type !== 'tool_execution_update') return false;
    const result = message.event.partialResult as { content?: Array<{ text?: string }> };
    return /^\d+$/.test(result.content?.[0]?.text?.trim() ?? '');
  });
  const result = update.event.partialResult as { content: Array<{ text: string }> };
  const pid = Number(result.content[0]!.text.trim());
  process.kill(pid, 0);
  worker.send({ type: 'abort' });
  assert.equal((await running).status, 'aborted');
  for (let attempt = 0; attempt < 50; attempt++) {
    try { process.kill(pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ESRCH') return;
      throw error;
    }
    await delay(20);
  }
  assert.fail(`Aborted bash process ${pid} is still running`);
});

test('empty Pi session can be reopened and missing nonempty history is rejected', { timeout: 35_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-empty-pi-'));
  const cwd = join(root, 'project');
  const agentDir = join(root, 'agent');
  await mkdir(cwd);
  await mkdir(agentDir);
  const model = await startLocalModel();
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  const workers: WorkerHarness[] = [];
  t.after(async () => {
    for (const worker of workers) await worker.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  const config: WorkerConfig = {
    sessionId: randomUUID(), hasHistory: false, cwd, agentDir,
    sessionDir: join(root, 'sessions'), sessionFile: null,
    model: { provider: 'echora-test', modelId: 'test' },
  };
  const first = new WorkerHarness();
  workers.push(first);
  const ready = await first.initialize(config);
  await first.close();
  const second = new WorkerHarness();
  workers.push(second);
  await second.initialize({ ...config, sessionFile: ready.sessionFile });
  await second.close();
  const third = new WorkerHarness();
  workers.push(third);
  await assert.rejects(third.initialize({ ...config, sessionFile: join(root, 'missing.jsonl'), hasHistory: true }), /missing|not found|ENOENT|history/i);
});

test('no configured model fails initialization without poisoning later model selection', { timeout: 35_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-no-model-'));
  const agentDir = join(root, 'agent');
  await mkdir(agentDir);
  const model = await startLocalModel();
  const workers: WorkerHarness[] = [];
  t.after(async () => {
    for (const worker of workers) await worker.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/KEY|TOKEN|AUTH|^AWS_|^GOOGLE_|^ANTHROPIC_|^OPENAI_|^AZURE_|^PI_/i.test(key)));
  const config: WorkerConfig = {
    sessionId: randomUUID(), hasHistory: false, cwd: root, agentDir,
    sessionDir: join(root, 'sessions'), sessionFile: null, model: null,
  };
  const unavailable = new WorkerHarness(env);
  workers.push(unavailable);
  await assert.rejects(unavailable.initialize(config), /no.*model|model.*available/i);
  assert.ok(unavailable.messages.some(message => message.type === 'event' && message.event.type === 'model_warning'));
  assert.ok(!unavailable.messages.some(message => message.type === 'ready'));

  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  const recovered = new WorkerHarness(env);
  workers.push(recovered);
  const ready = await recovered.initialize({ ...config, model: { provider: 'unknown', modelId: 'unknown' } });
  assert.deepEqual(ready.model, { provider: 'echora-test', modelId: 'test' });
  model.enqueue({ type: 'text', text: 'Recovered after configuring provider credentials.' });
  assert.equal((await recovered.run('prompt', 'Retry the same session.')).status, 'completed');
});

test('zero-byte and header-only session files preserve session identity and selected model', { timeout: 35_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-incomplete-pi-'));
  const agentDir = join(root, 'agent');
  await mkdir(agentDir);
  const model = await startLocalModel();
  const models = modelConfiguration(model.baseUrl);
  const provider = models.providers['echora-test'];
  provider.models.push({ ...provider.models[0]!, id: 'other' });
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(models));
  await writeFile(join(agentDir, 'settings.json'), JSON.stringify({ defaultProvider: 'echora-test', defaultModel: 'other' }));
  const workers: WorkerHarness[] = [];
  t.after(async () => {
    for (const worker of workers) await worker.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  for (const kind of ['zero-byte', 'header-only'] as const) {
    const sessionId = randomUUID();
    const sessionFile = join(root, `${kind}.jsonl`);
    await writeFile(sessionFile, kind === 'zero-byte' ? '' : `${JSON.stringify({
      type: 'session', version: 3, id: sessionId, cwd: root, timestamp: new Date().toISOString(),
    })}\n`);
    const config: WorkerConfig = {
      sessionId, hasHistory: false, cwd: root, agentDir,
      sessionDir: join(root, 'sessions'), sessionFile,
      model: { provider: 'echora-test', modelId: 'test' },
    };
    const lostHistory = new WorkerHarness();
    workers.push(lostHistory);
    await assert.rejects(lostHistory.initialize({ ...config, hasHistory: true }), /history is missing/,
      `${kind} cannot replace conversation history known to have been persisted`);
    const worker = new WorkerHarness();
    workers.push(worker);
    const ready = await worker.initialize(config);
    assert.deepEqual(ready.model, config.model, `${kind} honors initial model instead of settings default`);
    assert.equal(((await worker.snapshot()).data as { sessionId: string }).sessionId, sessionId);
    if (kind === 'zero-byte') assert.equal(await readFile(sessionFile, 'utf8'), '', 'SDK does not rewrite an empty file with a random ID');
    model.enqueue({ type: 'text', text: `Recovered ${kind}.` });
    assert.equal((await worker.run('prompt', `Recover ${kind}.`)).status, 'completed');
    assert.ok((await readFile(ready.sessionFile, 'utf8')).includes(sessionId));
  }
});

test('startup custom messages do not claim persisted conversation history', { timeout: 35_000 }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'echora-custom-only-'));
  const agentDir = join(root, 'agent');
  await mkdir(join(agentDir, 'extensions'), { recursive: true });
  const model = await startLocalModel();
  await writeFile(join(agentDir, 'models.json'), JSON.stringify(modelConfiguration(model.baseUrl)));
  await writeFile(join(agentDir, 'extensions', 'startup.ts'), `
export default function (pi) {
  pi.on('session_start', () => {
    pi.sendMessage({ customType: 'startup', content: 'Startup message without conversation.', display: true });
  });
}
`);
  const workers: WorkerHarness[] = [];
  t.after(async () => {
    for (const worker of workers) await worker.close();
    await model.close();
    await rm(root, { recursive: true, force: true });
  });
  const config: WorkerConfig = {
    sessionId: randomUUID(), hasHistory: false, cwd: root, agentDir,
    sessionDir: join(root, 'sessions'), sessionFile: null,
    model: { provider: 'echora-test', modelId: 'test' },
  };
  const first = new WorkerHarness();
  workers.push(first);
  const ready = await first.initialize(config);
  assert.ok(first.messages.some(message => message.type === 'event' && message.event.type === 'message_end'));
  assert.ok(!first.messages.some(message => message.type === 'event' && message.event.type === 'history_persisted'));
  await assert.rejects(readFile(ready.sessionFile), { code: 'ENOENT' });
  await first.close();
  const reopened = new WorkerHarness();
  workers.push(reopened);
  await reopened.initialize({ ...config, sessionFile: ready.sessionFile });
  assert.equal(((await reopened.snapshot()).data as { sessionId: string }).sessionId, config.sessionId);
});
