import { realpath, stat } from 'node:fs/promises';
import { spawn, type IPty } from 'node-pty';
import type { TerminalViewEvent } from './contracts.js';

export interface OpenTerminalInput { id: string; sessionId: string; cwd: string; cols: number; rows: number }
interface TerminalProcess { process: IPty; output: string[]; outputLength: number; running: boolean; sessionId: string }

export class InteractiveTerminals {
  private readonly terminals = new Map<string, TerminalProcess>();
  private readonly openings = new Map<string, {
    promise: Promise<{ output: string; running: boolean }>;
    sessionId: string;
  }>();
  private readonly closeRequested = new Set<string>();
  private generation = 0;
  constructor(
    private readonly emit: (event: TerminalViewEvent) => void,
    private readonly spawnPty: typeof spawn = spawn,
  ) {}

  async open(input: OpenTerminalInput): Promise<{ output: string; running: boolean }> {
    const existing = this.terminals.get(input.id);
    if (existing) return { output: existing.output.join(''), running: existing.running };
    const opening = this.openings.get(input.id);
    if (opening) return opening.promise;
    const promise = this.start(input);
    this.openings.set(input.id, { promise, sessionId: input.sessionId });
    try {
      return await promise;
    } finally {
      if (this.openings.get(input.id)?.promise === promise) {
        this.openings.delete(input.id);
        this.closeRequested.delete(input.id);
      }
    }
  }

  private async start(input: OpenTerminalInput): Promise<{ output: string; running: boolean }> {
    const generation = this.generation;
    const cwd = await realpath(input.cwd);
    if (!(await stat(cwd)).isDirectory()) throw new Error('Terminal working directory is not a directory');
    const shell = process.env.SHELL ?? (process.platform === 'win32' ? 'powershell.exe' : '/bin/zsh');
    const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined && entry[0] !== 'ELECTRON_RUN_AS_NODE'));
    const child = this.spawnPty(shell, process.platform === 'win32' ? [] : ['-l'], {
      name: 'xterm-256color', cwd, cols: input.cols, rows: input.rows,
      env: { ...environment, TERM: 'xterm-256color', COLORTERM: 'truecolor' },
    });
    if (generation !== this.generation || this.closeRequested.delete(input.id)) {
      child.kill();
      return { output: '', running: false };
    }
    const terminal: TerminalProcess = { process: child, output: [], outputLength: 0, running: true, sessionId: input.sessionId };
    this.terminals.set(input.id, terminal);
    child.onData(data => {
      // Retain a bounded replay buffer when the renderer parks or reloads this tab.
      terminal.output.push(data);
      terminal.outputLength += data.length;
      while (terminal.outputLength > 2 * 1024 * 1024) {
        const first = terminal.output[0]!;
        const excess = terminal.outputLength - 2 * 1024 * 1024;
        if (first.length <= excess) {
          terminal.output.shift();
          terminal.outputLength -= first.length;
        } else {
          terminal.output[0] = first.slice(excess);
          terminal.outputLength -= excess;
        }
      }
      this.emit({ id: input.id, data });
    });
    child.onExit(event => { terminal.running = false; this.emit({ id: input.id, exitCode: event.exitCode }); });
    return { output: terminal.output.join(''), running: terminal.running };
  }
  write(id: string, data: string): void {
    const terminal = this.get(id);
    if (!terminal.running) throw new Error('Terminal process has exited');
    terminal.process.write(data);
  }
  resize(id: string, cols: number, rows: number): void {
    const terminal = this.get(id);
    if (terminal.running) terminal.process.resize(cols, rows);
  }
  close(id: string): void {
    const terminal = this.terminals.get(id);
    if (!terminal) {
      if (this.openings.has(id)) this.closeRequested.add(id);
      return;
    }
    if (terminal.running) terminal.process.kill();
    this.terminals.delete(id);
  }
  closeSession(sessionId: string): void {
    for (const [id, terminal] of this.terminals) {
      if (terminal.sessionId === sessionId) this.close(id);
    }
    for (const [id, opening] of this.openings) {
      if (opening.sessionId === sessionId) this.close(id);
    }
  }
  dispose(): void {
    // Invalidate opens started by the closed window without disabling the
    // instance forever; the next window reuses this controller on macOS.
    this.generation += 1;
    for (const id of this.terminals.keys()) this.close(id);
  }
  private get(id: string): TerminalProcess {
    const terminal = this.terminals.get(id);
    if (!terminal) throw new Error('Terminal tab is not open');
    return terminal;
  }
}
