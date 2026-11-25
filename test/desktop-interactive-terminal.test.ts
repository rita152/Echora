import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { IPty } from 'node-pty';
import { InteractiveTerminals } from '../desktop/interactive-terminal.js';

function fakeTerminal(processes: Array<{ killed: boolean }>): IPty {
  const state = { killed: false };
  processes.push(state);
  return {
    onData: () => ({ dispose() {} }),
    onExit: () => ({ dispose() {} }),
    write() {},
    resize() {},
    kill() { state.killed = true; },
  } as unknown as IPty;
}

test('interactive terminal deduplicates concurrent opens and closes by session ownership', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'echora-terminal-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const processes: Array<{ killed: boolean }> = [];
  const terminals = new InteractiveTerminals(() => {}, () => fakeTerminal(processes));

  const input = { id: 'terminal', sessionId: 'session', cwd, cols: 80, rows: 24 };
  const [first, second] = await Promise.all([terminals.open(input), terminals.open(input)]);
  assert.equal(processes.length, 1);
  assert.deepEqual(first, second);

  terminals.closeSession('session');
  assert.equal(processes[0]?.killed, true);
});

test('interactive terminal closes a process that finishes opening after its session is deleted', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'echora-terminal-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const processes: Array<{ killed: boolean }> = [];
  const terminals = new InteractiveTerminals(() => {}, () => fakeTerminal(processes));

  const opening = terminals.open({ id: 'terminal', sessionId: 'session', cwd, cols: 80, rows: 24 });
  terminals.closeSession('session');
  await opening;
  assert.equal(processes[0]?.killed, true);
});

test('interactive terminal opens again after its owning window closes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'echora-terminal-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const processes: Array<{ killed: boolean }> = [];
  const terminals = new InteractiveTerminals(() => {}, () => fakeTerminal(processes));

  await terminals.open({ id: 'first', sessionId: 'session', cwd, cols: 80, rows: 24 });
  terminals.dispose();
  const reopened = await terminals.open({ id: 'second', sessionId: 'session', cwd, cols: 80, rows: 24 });
  assert.equal(processes.length, 2);
  assert.deepEqual(reopened, { output: '', running: true });
});

test('interactive terminal kills an opening process when its owning window closes', async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'echora-terminal-'));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const processes: Array<{ killed: boolean }> = [];
  const terminals = new InteractiveTerminals(() => {}, () => fakeTerminal(processes));

  const opening = terminals.open({ id: 'terminal', sessionId: 'session', cwd, cols: 80, rows: 24 });
  terminals.dispose();
  await opening;
  assert.equal(processes[0]?.killed, true);
});
