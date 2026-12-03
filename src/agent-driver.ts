import type {
  AgentHarnessId,
  HarnessCapabilities,
  ModelSelection,
  SessionRecord,
  SlashCommandCatalog,
  TaskImage,
  TaskRecord,
  ThinkingLevel,
} from './domain.js';

export class DriverExitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DriverExitError';
  }
}

export class DriverTaskInterruptedError extends DriverExitError {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'DriverTaskInterruptedError';
  }
}

export type NormalizedDriverEventType =
  | 'agent.history_persisted'
  | 'agent.message_start'
  | 'agent.message_update'
  | 'agent.message_end'
  | 'agent.tool_execution_start'
  | 'agent.tool_execution_update'
  | 'agent.tool_execution_end'
  | 'agent.plan_updated'
  | 'agent.interaction_requested'
  | 'agent.interaction_resolved';

export type DriverEventPayload =
  | { type: 'pi_raw'; event: { type: string; [key: string]: unknown } }
  | { type: 'history_persisted' }
  | { type: 'session_external_id'; externalSessionId: string | null }
  | {
      type: 'session_usage';
      requestId: string;
      taskId: string;
      provider: string;
      model: string;
      timestamp: string;
      usage: {
        input: number;
        output: number;
        cacheRead: number;
        cacheWrite: number;
        totalTokens: number;
        cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
      };
    }
  | {
      type: 'normalized';
      eventType: NormalizedDriverEventType;
      data: Record<string, unknown>;
    };

export interface DriverMcpBridgeConfig {
  url: string;
  token: string;
  expiresAt: string;
  stdioCommand: string;
  stdioArgs: string[];
  stdioEnv: Record<string, string>;
}

export type DriverCustomMcpServer =
  | {
      transport: 'stdio';
      command: string;
      args: string[];
      cwd?: string;
      env?: Record<string, string>;
    }
  | {
      transport: 'http';
      url: string;
      headers?: Record<string, string>;
    };

export interface DriverSessionConfig {
  sessionId: string;
  sessionKind: SessionRecord['kind'];
  harness: AgentHarnessId;
  hasHistory: boolean;
  cwd: string;
  sessionDir: string;
  sessionFile: string | null;
  externalSessionId: string | null;
  harnessConfig: Record<string, unknown> | null;
  agentDir: string;
  browserBridgePath?: string;
  enableScheduleTool: boolean;
  enableWorktreeWorkerTool: boolean;
  mcpBridge?: DriverMcpBridgeConfig;
  customMcpServers?: Record<string, DriverCustomMcpServer>;
  model: ModelSelection | null;
  thinkingLevel?: ThinkingLevel;
}

export interface DriverReadyInfo {
  sessionFile: string | null;
  externalSessionId: string | null;
  model: ModelSelection | null;
  thinkingLevel: ThinkingLevel | null;
  capabilities?: Partial<HarnessCapabilities>;
}

export interface DriverRunResult {
  status: 'completed' | 'aborted' | 'failed';
  error: string | null;
}

export interface DriverModelInfo {
  model: ModelSelection | null;
  thinkingLevel: ThinkingLevel | null;
}

export interface DriverSteerInput {
  text: string;
  images?: readonly TaskImage[];
}

export interface InteractionResponse {
  decision?: 'allow' | 'allow_session' | 'deny' | 'cancel';
  answers?: Record<string, string | string[]>;
  updatedInput?: Record<string, unknown>;
  reason?: string;
}

export interface DriverCallbacks {
  onEvent: (event: DriverEventPayload) => void;
  onExit: (error: Error) => void;
  onUnavailable?: () => void;
  onToolRequest?: (tool: 'schedule' | 'worktree_worker', args: Record<string, unknown>) => Promise<unknown>;
}

export interface AgentSessionDriver {
  readonly harness: AgentHarnessId;
  readonly available: boolean;
  readonly modelSelection: DriverModelInfo;
  initialize(config: DriverSessionConfig): Promise<DriverReadyInfo>;
  run(task: TaskRecord, images?: readonly TaskImage[]): Promise<DriverRunResult>;
  steer(input: DriverSteerInput): Promise<void>;
  abort(): Promise<void> | void;
  compact(instructions?: string): Promise<DriverRunResult>;
  setModel(model: ModelSelection, thinkingLevel?: ThinkingLevel): Promise<DriverModelInfo>;
  snapshot(): Promise<unknown>;
  respondInteraction(interactionId: string, response: InteractionResponse): Promise<void>;
  listCommands(cwd: string): Promise<Partial<SlashCommandCatalog> | null>;
  close(): Promise<void>;
}
