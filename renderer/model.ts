export {
  decodePromptWithReferences,
  isPending,
  projectConversation,
  promptWithReferences,
  type FileReference,
  type TranscriptEntry,
} from '../src/conversation.js';
import { isPending, promptWithReferences, type FileReference } from '../src/conversation.js';
import type { TaskRecord } from '../src/domain.js';

export const supportedImageMimeTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type SupportedImageMimeType = (typeof supportedImageMimeTypes)[number];

export function isSupportedImageMimeType(value: string): value is SupportedImageMimeType {
  return supportedImageMimeTypes.some(mimeType => mimeType === value);
}

export interface ComposerImage {
  id: string;
  name: string;
  mimeType: SupportedImageMimeType;
  data: string;
  dataUrl: string;
}

export interface PromptImagePayload {
  type: 'image';
  data: string;
  mimeType: SupportedImageMimeType;
}

export const maxAttachmentImages = 8;
const maxPromptCharacters = 1_000_000;
const maxRequestBodyBytes = 4 * 1024 * 1024;
const requestBodyOverheadBytes = 256;

export function toPromptImages(images: readonly ComposerImage[]): PromptImagePayload[] {
  return images.map(({ mimeType, data }) => ({ type: 'image', mimeType, data }));
}

export function imageOnlyPromptText(images: readonly ComposerImage[]): string {
  return images.length > 0 ? `请查看附件图片：${images[0]!.name}` : '';
}

export function promptRequest(
  text: string,
  references: FileReference[],
  images: readonly ComposerImage[] = [],
): { text: string; images?: PromptImagePayload[] } {
  if (images.length > maxAttachmentImages) {
    throw new Error(`单次最多上传 ${maxAttachmentImages} 张图片附件。`);
  }
  const prompt = promptWithReferences(text, references) || imageOnlyPromptText(images);
  if (prompt.length > maxPromptCharacters) {
    throw new Error(`引用后的消息超过 ${maxPromptCharacters.toLocaleString('en-US')} 字符上限，请移除部分引用或缩短消息。`);
  }
  const payloadImages = toPromptImages(images);
  const payload = payloadImages.length > 0 ? { text: prompt, images: payloadImages } : { text: prompt };
  if (new TextEncoder().encode(JSON.stringify(payload)).byteLength + requestBodyOverheadBytes > maxRequestBodyBytes) {
    throw new Error(
      payloadImages.length > 0
        ? '消息与附件总大小超过 4 MiB 上限，请移除部分附件或压缩图片。'
        : '引用后的请求超过 4 MiB 上限，请移除部分引用或缩短消息。',
    );
  }
  return payload;
}

export function checkedPromptWithReferences(
  text: string,
  references: FileReference[],
  images: readonly ComposerImage[] = [],
): string {
  return promptRequest(text, references, images).text;
}

export async function submitSessionCommand(
  sessionId: string,
  clientId: string,
  text: string,
  references: FileReference[],
  images: readonly ComposerImage[] = [],
): Promise<'new' | 'side' | 'submitted'> {
  const match = /^\/(new|continue|compact|side)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const kind = match?.[1];
  if (kind && images.length > 0) {
    throw new Error(`/${kind} 命令不支持附带图片，请先移除图片或直接发送普通消息。`);
  }
  if (kind === 'new') return 'new';
  if (kind === 'side') return 'side';
  const request = promptRequest(match ? (match[2] ?? '') : text, references, images);
  await window.echora.request(
    'POST',
    `/sessions/${sessionId}/${kind === 'continue' || kind === 'compact' ? kind : 'prompts'}`,
    {
      clientId,
      ...(kind === 'compact'
        ? { instructions: request.text }
        : kind === 'continue' && !request.text
          ? {}
          : request),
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
