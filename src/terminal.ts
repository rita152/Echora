import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';
import type { EventRecord, TerminalRecord } from './domain.js';
import { HttpError, errorMessage } from './errors.js';
import { Store } from './store.js';

const outputLimit = 2 * 1024 * 1024;

interface RunningTerminal {
  record: TerminalRecord;
  child: ChildProcess;
  bytes: number;
  reason: string | null;
  stopped: boolean;
  closed: boolean;
  completion: Promise<void>;
  termination: Promise<void> | null;
}

/** Terminal commands belong to the server, so closing a desktop window does not stop them. */
export class Terminals {
  private readonly running = new Map<string, RunningTerminal>();
  private closing = false;

  constructor(private readonly store: Store, private readonly emit: (event: EventRecord) => void) {
    store.recoverTerminals();
  }

  private publish(sessionId: string, type: string, data: unknown): void {
    this.emit(this.store.appendEvent(sessionId, null, type, data));
  }

  start(sessionId: string, cwd: string, command: string): TerminalRecord {
    if (this.closing) throw new HttpError(503, 'Server is shutting down');
    if ([...this.running.values()].some(entry => entry.record.sessionId === sessionId)) {
      throw new HttpError(409, 'A terminal command is already running in this session');
    }
    const windows = process.platform === 'win32';
    let child: ChildProcess;
    try {
      child = spawn(windows ? process.env.ComSpec || 'cmd.exe' : process.env.SHELL || '/bin/sh',
        windows ? ['/d', '/s', '/c', command] : ['-lc', command],
        { cwd, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      throw new HttpError(400, `Cannot start terminal command: ${errorMessage(error)}`);
    }
    const record: TerminalRecord = {
      id: randomUUID(), sessionId, command, status: 'running', exitCode: null, error: null,
      startedAt: new Date().toISOString(), finishedAt: null,
    };
    let started: EventRecord;
    try {
      started = this.store.transaction(() => {
        this.store.createTerminal(record);
        return this.store.appendEvent(sessionId, null, 'terminal.started', { ...record, terminalId: record.id });
      });
    } catch (error) {
      child.once('error', () => {});
      try {
        if (child.pid && !windows) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // The terminal never became usable, so a failed cleanup must not mask
        // the database error that prevented its record from being committed.
      }
      throw error;
    }
    this.emit(started);
    let resolveCompletion!: () => void;
    const completion = new Promise<void>(resolve => { resolveCompletion = resolve; });
    const entry: RunningTerminal = { record, child, bytes: 0, reason: null, stopped: false, closed: false, completion, termination: null };
    this.running.set(record.id, entry);
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const output = (stream: 'stdout' | 'stderr', buffer: Buffer) => {
      const remaining = outputLimit - entry.bytes;
      const accepted = buffer.subarray(0, remaining);
      entry.bytes += accepted.length;
      const chunk = decoders[stream].write(accepted);
      if (chunk) this.publish(sessionId, 'terminal.output', { terminalId: record.id, stream, chunk });
      if (buffer.length > remaining && !entry.termination) {
        entry.reason = 'Terminal output exceeded the 2 MiB limit.';
        void this.terminate(entry).catch(error => {
          entry.reason = `${entry.reason} ${errorMessage(error)}`;
          this.publish(sessionId, 'terminal.error', { terminalId: record.id, error: entry.reason });
        });
      }
    };
    child.stdout!.on('data', (buffer: Buffer) => output('stdout', buffer));
    child.stderr!.on('data', (buffer: Buffer) => output('stderr', buffer));
    child.once('error', error => { entry.reason = error.message; });
    child.once('close', (exitCode, signal) => {
      entry.closed = true;
      for (const stream of ['stdout', 'stderr'] as const) {
        const chunk = decoders[stream].end();
        if (chunk) this.publish(sessionId, 'terminal.output', { terminalId: record.id, stream, chunk });
      }
      const status = entry.reason ? 'failed' : entry.stopped ? 'aborted' : exitCode === 0 ? 'completed' : 'failed';
      const reason = entry.reason ?? (status === 'failed' ? `Command exited ${exitCode === null ? `with signal ${signal}` : `with code ${exitCode}`}.` : null);
      const event = this.store.transaction(() => {
        const finished = this.store.finishTerminal(record.id, status, exitCode, reason);
        return this.store.appendEvent(sessionId, null, 'terminal.exited', { ...finished, terminalId: record.id });
      });
      this.running.delete(record.id);
      this.emit(event);
      resolveCompletion();
    });
    return record;
  }

  async stop(sessionId: string, terminalId: string): Promise<TerminalRecord> {
    const record = this.store.getTerminal(terminalId);
    if (!record || record.sessionId !== sessionId) throw new HttpError(404, 'Terminal not found');
    const entry = this.running.get(terminalId);
    if (entry) {
      entry.stopped = true;
      await this.terminate(entry);
    }
    return this.store.getTerminal(terminalId)!;
  }

  async stopSession(sessionId: string): Promise<void> {
    await Promise.all([...this.running.values()]
      .filter(entry => entry.record.sessionId === sessionId)
      .map(entry => this.stop(sessionId, entry.record.id)));
  }

  private async signal(entry: RunningTerminal, signal: NodeJS.Signals): Promise<void> {
    if (!entry.child.pid || (process.platform === 'win32' && entry.closed)) return;
    if (process.platform === 'win32') {
      await new Promise<void>((resolve, reject) => {
        execFile('taskkill', ['/pid', String(entry.child.pid), '/t', '/f'], { timeout: 5_000 }, error => {
          if (error && !entry.closed) reject(error);
          else resolve();
        });
      });
      return;
    }
    try { process.kill(-entry.child.pid, signal); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  }

  private terminate(entry: RunningTerminal): Promise<void> {
    if (entry.termination) return entry.termination;
    entry.termination = (async () => {
      await this.signal(entry, 'SIGTERM');
      let forceTimer: NodeJS.Timeout | undefined;
      let exitTimer: NodeJS.Timeout | undefined;
      const terminationFailure = new Promise<never>((_resolve, reject) => {
        forceTimer = setTimeout(() => {
          void this.signal(entry, 'SIGKILL').then(() => {
            if (!entry.closed) exitTimer = setTimeout(() => reject(new Error('Terminal process did not exit after forced termination')), 2_000);
          }, reject);
        }, 2_000);
      });
      try {
        await Promise.race([entry.completion, terminationFailure]);
        // A child with redirected output can outlive the shell's close event.
        // Finish terminating its process group before reporting a successful stop.
        await this.signal(entry, 'SIGKILL');
      }
      finally { clearTimeout(forceTimer); clearTimeout(exitTimer); }
    })();
    return entry.termination;
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.all([...this.running.values()].map(entry => {
      entry.stopped = true;
      return this.terminate(entry);
    }));
  }
}
