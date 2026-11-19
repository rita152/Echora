import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import './workspace-terminal.css';

export function WorkspaceTerminal({ id, sessionId, cwd, active, readOnly, onTitle }: {
  id: string; sessionId: string; cwd: string; active: boolean; readOnly: boolean; onTitle(title: string): void;
}) {
  const host = useRef<HTMLDivElement>(null);
  const view = useRef<{ terminal: Terminal; fit: FitAddon } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const callback = useRef(onTitle); callback.current = onTitle;
  useEffect(() => {
    if (readOnly) return;
    const element = host.current!;
    setReady(false);
    setError(null);
    const dark = document.documentElement.dataset.theme === 'dark';
    const terminal = new Terminal({ fontFamily: 'Menlo, monospace', fontSize: 12, lineHeight: 1.3758167,
      cursorBlink: true, scrollback: 10_000,
      theme: { background: dark ? '#181818' : '#ffffff', foreground: dark ? '#dfdfdf' : '#1a1c1f', cursor: dark ? '#dfdfdf' : '#1a1c1f' },
      allowProposedApi: false });
    const fit = new FitAddon(); terminal.loadAddon(fit); terminal.open(element);
    view.current = { terminal, fit };
    let terminalReady = false;
    let disposed = false;
    let exited = false;
    const pending: string[] = [];
    const pendingInput: string[] = [];
    const stopInput = () => {
      exited = true;
      terminal.options.disableStdin = true;
      pendingInput.length = 0;
    };
    const reportError = (cause: unknown) => { if (!disposed && !exited) setError(String(cause)); };
    const unlisten = window.echora.onTerminalData(event => {
      if (event.id !== id || disposed) return;
      if ('exitCode' in event) stopInput();
      const text = 'data' in event ? event.data : `\r\n进程已退出（${event.exitCode}）\r\n`;
      if (terminalReady) terminal.write(text); else pending.push(text);
    });
    const write = (value: string) => {
      if (disposed || exited) return;
      if (!terminalReady) { pendingInput.push(value); return; }
      void window.echora.terminalWrite(id, value).catch(reportError);
    };
    const data = terminal.onData(write);
    const title = terminal.onTitleChange(value => { if (value.trim()) callback.current(value); });
    const resize = terminal.onResize(size => {
      if (terminalReady && !exited) void window.echora.terminalResize(id, size.cols, size.rows).catch(reportError);
    });
    void window.echora.terminalOpen({ id, sessionId, cwd, cols: 80, rows: 24 }).then(snapshot => {
      if (disposed) return;
      terminal.write(snapshot.output); for (const chunk of pending) terminal.write(chunk);
      if (!snapshot.running && !exited) {
        stopInput();
        terminal.write('\r\n进程已退出\r\n');
      }
      terminalReady = true;
      if (!exited) for (const input of pendingInput.splice(0)) write(input);
      fit.fit(); setReady(true); if (active) terminal.focus();
    }).catch(cause => {
      if (disposed) return;
      reportError(cause);
      stopInput();
      setReady(true);
    });
    let fitTimer: ReturnType<typeof setTimeout> | null = null;
    const fitAfterLayout = () => {
      fitTimer = null;
      if (element.clientWidth === 0 || element.clientHeight === 0) return;
      // Keeping the PTY width fixed during a split drag avoids repeated shell reflow.
      if (element.closest('.app')?.getAttribute('data-resizing') === 'true') {
        fitTimer = setTimeout(fitAfterLayout, 80);
        return;
      }
      fit.fit();
    };
    const fitWhenStable = () => {
      if (fitTimer !== null) clearTimeout(fitTimer);
      fitTimer = setTimeout(fitAfterLayout, 80);
    };
    const observer = new ResizeObserver(fitWhenStable);
    observer.observe(element);
    const theme = new MutationObserver(() => { const dark = document.documentElement.dataset.theme === 'dark'; terminal.options.theme = { background: dark ? '#181818' : '#ffffff', foreground: dark ? '#dfdfdf' : '#1a1c1f', cursor: dark ? '#dfdfdf' : '#1a1c1f' }; });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
    terminal.attachCustomKeyEventHandler(event => {
      if (event.type !== 'keydown') return true;
      if (event.metaKey && event.key.toLowerCase() === 'k') { terminal.clear(); return false; }
      if (event.metaKey && event.key.toLowerCase() === 'a') { terminal.selectAll(); return false; }
      if (event.metaKey && event.key.toLowerCase() === 'c') { void navigator.clipboard.writeText(terminal.getSelection()).catch(cause => setError(String(cause))); return false; }
      if (event.metaKey && event.key.toLowerCase() === 'v') {
        if (!exited) void navigator.clipboard.readText().then(write).catch(reportError);
        return false;
      }
      return true;
    });
    return () => {
      disposed = true;
      if (fitTimer !== null) clearTimeout(fitTimer);
      unlisten(); observer.disconnect(); theme.disconnect(); data.dispose(); title.dispose(); resize.dispose(); terminal.dispose(); view.current = null;
    };
  }, [id, sessionId, cwd, readOnly]);
  useEffect(() => { if (active && view.current) { view.current.fit.fit(); view.current.terminal.focus(); } }, [active]);
  if (readOnly) return <div className="workspace-terminal" role="status">Worker 会话的终端为只读。</div>;
  return <div className="workspace-terminal"><div ref={host} className="workspace-terminal-host" aria-label="内置终端" aria-busy={!ready} />{error && <div className="panel-error" role="alert">{error}</div>}</div>;
}
