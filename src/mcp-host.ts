import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { isInitializeRequest } from '@modelcontextprotocol/sdk/types.js';
import type { FastifyReply, FastifyRequest } from 'fastify';
import {
  browserToolDescription,
  browserToolInputSchema,
  executeBrowserTool,
} from './browser-tool.js';
import type { SessionRecord } from './domain.js';
import {
  buildScheduleToolInputSchema,
  executeScheduleTool,
  getScheduleToolMetadata,
} from './schedule-tool.js';
import type { SchedulerService } from './scheduler.js';
import type { WorktreeService } from './worktree.js';
import {
  executeWorktreeWorkerTool,
  worktreeWorkerDescription,
  worktreeWorkerInputSchema,
} from './worktree-worker-tool.js';

const DEFAULT_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

export interface ScopedMcpTokenRecord {
  tokenHash: string;
  sessionId: string;
  sessionKind: SessionRecord['kind'];
  createdAtMs: number;
  expiresAtMs: number;
}

export interface IssuedMcpToken {
  token: string;
  expiresAt: string;
}

export interface McpHostBridgeOptions {
  browserBridgePath: string;
  scheduler: Pick<SchedulerService, 'handleToolCall'>;
  worktrees: Pick<WorktreeService, 'handleWorkerToolCall'>;
  hasSession?: (sessionId: string) => boolean;
  resolveClientId?: (sessionId: string) => string;
  tokenTtlMs?: number;
  now?: () => number;
}

interface HostMcpConnection {
  mcpSessionId: string | null;
  tokenHash: string;
  echoraSessionId: string;
  sessionKind: SessionRecord['kind'];
  server: McpServer;
  transport: StreamableHTTPServerTransport;
}

function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

function extractBearerToken(authorization: string | undefined): string | null {
  if (!authorization || !authorization.startsWith('Bearer ')) return null;
  const token = authorization.slice(7).trim();
  return token.length > 0 ? token : null;
}

function normalizeMcpSessionId(header: string | string[] | undefined): string | undefined {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requestBodyHasInitialize(body: unknown): boolean {
  if (Array.isArray(body)) {
    return body.some(item => isInitializeRequest(item));
  }
  return isInitializeRequest(body);
}

export class McpHostBridge {
  private readonly tokensByHash = new Map<string, ScopedMcpTokenRecord>();
  private readonly hashesBySession = new Map<string, Set<string>>();
  private readonly connections = new Map<string, HostMcpConnection>();
  private readonly now: () => number;
  private readonly tokenTtlMs: number;
  private closed = false;

  constructor(private readonly options: McpHostBridgeOptions) {
    this.now = options.now ?? (() => Date.now());
    this.tokenTtlMs = options.tokenTtlMs ?? DEFAULT_TOKEN_TTL_MS;
  }

  issueToken(
    sessionId: string,
    sessionKind: SessionRecord['kind'],
    ttlMs?: number,
  ): IssuedMcpToken {
    if (this.closed) {
      throw new Error('McpHostBridge is closed');
    }
    const effectiveTtl = ttlMs ?? this.tokenTtlMs;
    if (!Number.isFinite(effectiveTtl) || effectiveTtl <= 0) {
      throw new Error('MCP token TTL must be positive');
    }
    const token = randomBytes(32).toString('hex');
    const tokenHash = hashToken(token);
    const createdAtMs = this.now();
    const expiresAtMs = createdAtMs + effectiveTtl;
    const record: ScopedMcpTokenRecord = {
      tokenHash,
      sessionId,
      sessionKind,
      createdAtMs,
      expiresAtMs,
    };
    this.tokensByHash.set(tokenHash, record);
    let sessionHashes = this.hashesBySession.get(sessionId);
    if (!sessionHashes) {
      sessionHashes = new Set();
      this.hashesBySession.set(sessionId, sessionHashes);
    }
    sessionHashes.add(tokenHash);
    return {
      token,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  authenticate(authorizationHeader: string | undefined): ScopedMcpTokenRecord | null {
    if (this.closed) return null;
    const rawToken = extractBearerToken(authorizationHeader);
    if (!rawToken) return null;
    const tokenHash = hashToken(rawToken);
    const record = this.tokensByHash.get(tokenHash);
    if (!record) return null;
    if (this.now() >= record.expiresAtMs) {
      void this.revokeTokenHash(tokenHash);
      return null;
    }
    if (this.options.hasSession && !this.options.hasSession(record.sessionId)) {
      void this.revokeSession(record.sessionId);
      return null;
    }
    return record;
  }

  async revokeToken(token: string): Promise<void> {
    if (!token) return;
    await this.revokeTokenHash(hashToken(token));
  }

  async revokeSession(sessionId: string): Promise<void> {
    const hashes = this.hashesBySession.get(sessionId);
    if (hashes) {
      for (const hash of [...hashes]) {
        this.tokensByHash.delete(hash);
      }
      this.hashesBySession.delete(sessionId);
    }
    await this.closeMatchingConnections(conn => conn.echoraSessionId === sessionId);
  }

  private async revokeTokenHash(tokenHash: string): Promise<void> {
    const existing = this.tokensByHash.get(tokenHash);
    if (existing) {
      this.tokensByHash.delete(tokenHash);
      const sessionHashes = this.hashesBySession.get(existing.sessionId);
      if (sessionHashes) {
        sessionHashes.delete(tokenHash);
        if (sessionHashes.size === 0) {
          this.hashesBySession.delete(existing.sessionId);
        }
      }
    }
    await this.closeMatchingConnections(conn => conn.tokenHash === tokenHash);
  }

  private async closeMatchingConnections(predicate: (conn: HostMcpConnection) => boolean): Promise<void> {
    const closing: Promise<void>[] = [];
    for (const [sid, conn] of this.connections.entries()) {
      if (!predicate(conn)) continue;
      this.connections.delete(sid);
      closing.push(this.closeConnection(conn));
    }
    await Promise.allSettled(closing);
  }

  private async closeConnection(conn: HostMcpConnection): Promise<void> {
    await Promise.allSettled([
      conn.transport.close().catch(() => undefined),
      conn.server.close().catch(() => undefined),
    ]);
  }

  private createScopedServer(sessionId: string, sessionKind: SessionRecord['kind']): McpServer {
    const server = new McpServer({
      name: 'echora-host-mcp',
      version: '1.0.0',
    });

    server.registerTool(
      'browser',
      {
        title: 'Built-in Browser (CDP)',
        description: browserToolDescription,
        inputSchema: browserToolInputSchema,
      },
      async (args, extra) => {
        const result = await executeBrowserTool(
          sessionId,
          this.options.browserBridgePath,
          args,
          extra.signal,
        );
        return {
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
        };
      },
    );

    const allowTrigger = sessionKind === 'orchestrator';
    const scheduleMeta = getScheduleToolMetadata(allowTrigger);
    server.registerTool(
      'schedule',
      {
        title: 'Scheduled Tasks',
        description: scheduleMeta.description,
        inputSchema: buildScheduleToolInputSchema(allowTrigger),
      },
      async (args, extra) => {
        const result = await executeScheduleTool(
          {
            allowTrigger,
            invoke: (toolArgs) => this.options.scheduler.handleToolCall({
              callerSessionId: sessionId,
              callerSessionKind: sessionKind,
              source: 'agent',
              clientId: this.options.resolveClientId?.(sessionId) ?? 'agent-mcp',
            }, toolArgs),
          },
          args as Record<string, unknown>,
          extra.signal,
        );
        return {
          content: result.content,
          ...(result.isError ? { isError: true } : {}),
        };
      },
    );

    if (sessionKind === 'orchestrator') {
      server.registerTool(
        'worktree_worker',
        {
          title: 'Worktree Worker',
          description: worktreeWorkerDescription,
          inputSchema: worktreeWorkerInputSchema,
        },
        async (args, extra) => {
          const result = await executeWorktreeWorkerTool(
            {
              sessionKind,
              invoke: (toolArgs) => this.options.worktrees.handleWorkerToolCall({
                callerSessionId: sessionId,
                callerSessionKind: sessionKind,
                clientId: this.options.resolveClientId?.(sessionId) ?? 'agent-mcp',
              }, toolArgs),
            },
            args as Record<string, unknown>,
            extra.signal,
          );
          return {
            content: result.content,
            ...(result.isError ? { isError: true } : {}),
          };
        },
      );
    }

    return server;
  }

  private async createConnection(auth: ScopedMcpTokenRecord): Promise<HostMcpConnection> {
    const server = this.createScopedServer(auth.sessionId, auth.sessionKind);
    let connection!: HostMcpConnection;
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      enableJsonResponse: true,
      onsessioninitialized: (mcpSessionId) => {
        connection.mcpSessionId = mcpSessionId;
        this.connections.set(mcpSessionId, connection);
      },
      onsessionclosed: (mcpSessionId) => {
        if (this.connections.get(mcpSessionId) === connection) {
          this.connections.delete(mcpSessionId);
        }
      },
    });
    connection = {
      mcpSessionId: null,
      tokenHash: auth.tokenHash,
      echoraSessionId: auth.sessionId,
      sessionKind: auth.sessionKind,
      server,
      transport,
    };
    transport.onclose = () => {
      if (connection.mcpSessionId && this.connections.get(connection.mcpSessionId) === connection) {
        this.connections.delete(connection.mcpSessionId);
      }
      void server.close().catch(() => undefined);
    };
    await server.connect(transport);
    return connection;
  }

  async handleFastifyRequest(request: FastifyRequest, reply: FastifyReply): Promise<unknown> {
    const auth = this.authenticate(request.headers.authorization);
    if (!auth) {
      return reply.code(401).send({
        jsonrpc: '2.0',
        error: {
          code: -32001,
          message: 'Unauthorized: invalid, expired, or revoked MCP host token',
        },
        id: null,
      });
    }

    const method = request.method.toUpperCase();
    if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') {
      return reply
        .code(405)
        .header('Allow', 'GET, POST, DELETE')
        .send({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Method not allowed',
          },
          id: null,
        });
    }

    const mcpSessionId = normalizeMcpSessionId(request.headers['mcp-session-id']);
    let conn: HostMcpConnection | undefined;
    let isFreshConnection = false;

    if (method === 'POST') {
      if (mcpSessionId) {
        conn = this.connections.get(mcpSessionId);
        if (!conn) {
          return reply.code(404).send({
            jsonrpc: '2.0',
            error: {
              code: -32001,
              message: 'Unknown MCP session',
            },
            id: null,
          });
        }
        if (conn.tokenHash !== auth.tokenHash || conn.echoraSessionId !== auth.sessionId) {
          return reply.code(403).send({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Forbidden: MCP session does not belong to this Echora session/token',
            },
            id: null,
          });
        }
      } else {
        if (!requestBodyHasInitialize(request.body)) {
          return reply.code(400).send({
            jsonrpc: '2.0',
            error: {
              code: -32000,
              message: 'Bad Request: Mcp-Session-Id header is required',
            },
            id: null,
          });
        }
        conn = await this.createConnection(auth);
        isFreshConnection = true;
      }
    } else {
      if (!mcpSessionId) {
        return reply.code(400).send({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Bad Request: Mcp-Session-Id header is required',
          },
          id: null,
        });
      }
      conn = this.connections.get(mcpSessionId);
      if (!conn) {
        return reply.code(404).send({
          jsonrpc: '2.0',
          error: {
            code: -32001,
            message: 'Unknown MCP session',
          },
          id: null,
        });
      }
      if (conn.tokenHash !== auth.tokenHash || conn.echoraSessionId !== auth.sessionId) {
        return reply.code(403).send({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message: 'Forbidden: MCP session does not belong to this Echora session/token',
          },
          id: null,
        });
      }
    }

    reply.hijack();
    const reqWithAuth = Object.assign(request.raw, {
      auth: {
        token: auth.tokenHash,
        clientId: auth.sessionId,
        scopes: [auth.sessionKind],
      },
    }) as IncomingMessage & {
      auth: {
        token: string;
        clientId: string;
        scopes: string[];
      };
    };

    try {
      if (method === 'POST') {
        await conn.transport.handleRequest(reqWithAuth, reply.raw, request.body);
      } else {
        await conn.transport.handleRequest(reqWithAuth, reply.raw);
      }
    } finally {
      if (isFreshConnection && !conn.mcpSessionId) {
        await this.closeConnection(conn);
      }
    }
    return reply;
  }

  async close(): Promise<void> {
    this.closed = true;
    const allConnections = [...this.connections.values()];
    this.connections.clear();
    this.tokensByHash.clear();
    this.hashesBySession.clear();
    await Promise.allSettled(allConnections.map(conn => this.closeConnection(conn)));
  }
}
