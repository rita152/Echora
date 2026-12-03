import { fork } from 'node:child_process';
import { mkdir, open, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { SERVER_API_VERSION } from '../src/server-protocol.js';
import { endpointSchema, serverRequest, type ServerEndpoint } from './server-client.js';

async function readEndpoint(path: string): Promise<ServerEndpoint | null> {
  let content: string;
  try { content = await readFile(path, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
  return endpointSchema.parse(JSON.parse(content));
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function isEndpointUnreachable(error: unknown, seen = new Set<unknown>()): boolean {
  if (!(error instanceof Error) || seen.has(error)) return false;
  seen.add(error);
  const code = (error as NodeJS.ErrnoException).code;
  if (
    code === 'ECONNREFUSED'
    || code === 'ECONNRESET'
    || code === 'EPIPE'
    || code === 'ECONNABORTED'
    || code === 'UND_ERR_SOCKET'
  ) {
    return true;
  }
  if ('errors' in error && Array.isArray((error as AggregateError).errors)) {
    if ((error as AggregateError).errors.some(item => isEndpointUnreachable(item, seen))) return true;
  }
  return error.cause !== undefined && isEndpointUnreachable(error.cause, seen);
}

const healthSchema = z.object({
  status: z.literal('ok'),
  apiVersion: z.literal(SERVER_API_VERSION),
}).passthrough();

export function hasCompatibleServerProtocol(value: unknown): boolean {
  return healthSchema.safeParse(value).success;
}

async function stopIncompatibleServer(endpoint: ServerEndpoint, endpointPath: string): Promise<void> {
  const headers = { authorization: `Bearer ${endpoint.token}` };
  const response = await fetch(`${endpoint.url}/shutdown`, {
    method: 'POST',
    headers,
    signal: AbortSignal.timeout(5_000),
  });
  if (!response.ok) throw new Error(`Local server API is incompatible and could not be stopped (${response.status})`);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const current = await readEndpoint(endpointPath);
    if (!current || current.token !== endpoint.token) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Local server API is incompatible and did not stop');
}

async function usableEndpoint(path: string): Promise<ServerEndpoint | null> {
  const endpoint = await readEndpoint(path);
  if (!endpoint) return null;
  try {
    const health = await serverRequest(endpoint, 'GET', '/health', undefined, AbortSignal.timeout(5_000));
    if (hasCompatibleServerProtocol(health)) return endpoint;
    await stopIncompatibleServer(endpoint, path);
    return null;
  }
  catch (error) {
    if (isEndpointUnreachable(error)) {
      if (!isPidAlive(endpoint.pid)) return null;
      const deadline = Date.now() + 3_000;
      while (Date.now() < deadline) {
        await new Promise(resolve => setTimeout(resolve, 50));
        const current = await readEndpoint(path);
        if (!current) return null;
        if (current.token !== endpoint.token) {
          return usableEndpoint(path);
        }
        if (!isPidAlive(current.pid)) return null;
        try {
          const health = await serverRequest(current, 'GET', '/health', undefined, AbortSignal.timeout(1_000));
          if (hasCompatibleServerProtocol(health)) return current;
          await stopIncompatibleServer(current, path);
          return null;
        } catch (retryError) {
          if (!isEndpointUnreachable(retryError)) {
            if (retryError instanceof Error && 'statusCode' in retryError) {
              await stopIncompatibleServer(current, path);
              return null;
            }
            throw retryError;
          }
        }
      }
      return null;
    }
    if (error instanceof Error && 'statusCode' in error) {
      await stopIncompatibleServer(endpoint, path);
      return null;
    }
    throw error;
  }
}

async function waitForPeer(path: string): Promise<ServerEndpoint> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const endpoint = await usableEndpoint(path);
    if (endpoint) return endpoint;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error(`Local server owns the data directory but did not publish its connection: ${path}`);
}

export async function connectLocalServer(input: {
  dataDir: string; cliPath: string; executable: string; agentDir: string | null;
}): Promise<ServerEndpoint> {
  const endpointPath = join(input.dataDir, 'server.json');
  const existing = await usableEndpoint(endpointPath);
  if (existing) return existing;
  await mkdir(input.dataDir, { recursive: true, mode: 0o700 });
  const logPath = join(input.dataDir, 'server.log');
  const log = await open(logPath, 'a', 0o600);
  const child = fork(input.cliPath, [
    'serve', '--data-dir', input.dataDir,
    ...(input.agentDir ? ['--agent-dir', input.agentDir] : []),
  ], {
    execPath: input.executable, execArgv: [], detached: true,
    // The server and its Pi forks use Electron's bundled Node without a desktop lifecycle.
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    stdio: ['ignore', log.fd, log.fd, 'ipc'],
  });
  await log.close();
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error: Error | null, endpoint?: ServerEndpoint) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.connected) child.disconnect();
      child.unref();
      if (error) reject(error);
      else resolve(endpoint!);
    };
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      finish(new Error(`Timed out starting local server. See ${logPath}`));
    }, 65_000);
    child.once('error', error => finish(error));
    child.once('exit', code => finish(new Error(`Local server exited (${code}). See ${logPath}`)));
    child.once('message', raw => {
      const message = z.discriminatedUnion('type', [
        z.object({ type: z.literal('ready'), endpoint: endpointSchema }),
        z.object({ type: z.literal('startup_failed'), code: z.literal('ELOCKED') }),
      ]).safeParse(raw);
      if (!message.success) {
        child.kill('SIGTERM');
        finish(new Error(`Invalid local server startup response. See ${logPath}`));
      } else if (message.data.type === 'ready') finish(null, message.data.endpoint);
      else {
        // Its exit is expected: another local client won the SQLite startup lock.
        child.removeAllListeners('exit');
        void waitForPeer(endpointPath).then(endpoint => finish(null, endpoint), error => finish(error as Error));
      }
    });
  });
}
