export {
  decodePromptWithReferences,
  isPending,
  projectConversation,
  promptWithReferences,
  taskLabels,
  type FileReference,
  type TranscriptEntry,
} from '../src/conversation.js';
import { isPending, promptWithReferences, type FileReference } from '../src/conversation.js';
import type { TaskRecord } from '../src/domain.js';

export const maxPromptCharacters = 1_000_000;
const maxRequestBodyBytes = 4 * 1024 * 1024;

export function checkedPromptWithReferences(text: string, references: FileReference[]): string {
  const prompt = promptWithReferences(text, references);
  if (prompt.length > maxPromptCharacters) {
    throw new Error(`引用后的消息超过 ${maxPromptCharacters.toLocaleString('en-US')} 字符上限，请移除部分引用或缩短消息。`);
  }
  if (new TextEncoder().encode(JSON.stringify({ text: prompt })).byteLength > maxRequestBodyBytes) {
    throw new Error('引用后的请求超过 4 MiB 上限，请移除部分引用或缩短消息。');
  }
  return prompt;
}

export async function submitSessionCommand(sessionId: string, clientId: string, text: string, references: FileReference[]): Promise<'new' | 'side' | 'submitted'> {
  const match = /^\/(new|continue|compact|side)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (match?.[1] === 'new') return 'new';
  if (match?.[1] === 'side') return 'side';
  const kind = match?.[1];
  const content = checkedPromptWithReferences(match ? (match[2] ?? '') : text, references);
  await window.echora.request(
    'POST',
    `/sessions/${sessionId}/${kind === 'continue' || kind === 'compact' ? kind : 'prompts'}`,
    {
      clientId,
      ...(kind === 'compact'
        ? { instructions: content }
        : kind === 'continue' && !content
          ? {}
          : { text: content }),
    },
  );
  return 'submitted';
}

export async function abortPendingTasks(tasks: ReadonlyArray<Pick<TaskRecord, 'id' | 'status'>>): Promise<void> {
  await Promise.all(tasks.filter(isPending).map(task => window.echora.request('POST', `/tasks/${task.id}/abort`)));
}

export const commands = [
  { name: '/new', description: '在当前项目新建会话' },
  { name: '/continue', description: '继续上一次未完成的工作' },
  { name: '/compact', description: '压缩当前会话上下文' },
  { name: '/side', description: '开启独立讨论' },
] as const;
