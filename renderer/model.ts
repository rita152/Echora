export {
  decodePromptWithReferences,
  formatFileReferenceLabel,
  isPending,
  projectConversation,
  promptWithReferences,
  type FileReference,
  type TranscriptEntry,
} from '../src/conversation.js';
import { isPending, promptWithReferences, type FileReference } from '../src/conversation.js';
import type {
  ImageAnnotation,
  ImageComment,
  ImageSourceMetadata,
  TaskRecord,
} from '../src/domain.js';

export const supportedImageMimeTypes = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'] as const;
export type SupportedImageMimeType = (typeof supportedImageMimeTypes)[number];

export function isSupportedImageMimeType(value: string): value is SupportedImageMimeType {
  return supportedImageMimeTypes.some(mimeType => mimeType === value);
}

export interface ComposerImage {
  id: string;
  assetId?: string;
  name: string;
  mimeType: SupportedImageMimeType;
  data: string;
  dataUrl: string;
  baseDataUrl?: string;
  annotations?: ImageAnnotation[];
  comments?: ImageComment[];
  metadata?: ImageSourceMetadata;
}

export type DraftFileReference = FileReference & { image?: ComposerImage };

export interface PromptImagePayload {
  type: 'image';
  data: string;
  mimeType: SupportedImageMimeType;
  assetId?: string;
}

export const maxAttachmentImages = 8;
const maxPromptCharacters = 1_000_000;
const maxRequestBodyBytes = 4 * 1024 * 1024;
const requestBodyOverheadBytes = 256;

export function toPromptImages(images: readonly ComposerImage[]): PromptImagePayload[] {
  return images.map(({ mimeType, data, assetId }) => ({
    type: 'image',
    mimeType,
    data,
    ...(assetId ? { assetId } : {}),
  }));
}

export function collectPromptImages(
  references: readonly DraftFileReference[],
  images: readonly ComposerImage[],
): ComposerImage[] {
  const combined: ComposerImage[] = [];
  const seenAssets = new Set<string>();
  for (const image of images) {
    if (image.assetId) seenAssets.add(image.assetId);
    combined.push(image);
  }
  for (const reference of references) {
    if (reference.kind !== 'image' || !reference.image) continue;
    const assetId = reference.image.assetId ?? reference.assetId;
    if (assetId && seenAssets.has(assetId)) continue;
    if (assetId) seenAssets.add(assetId);
    combined.push(assetId && !reference.image.assetId ? { ...reference.image, assetId } : reference.image);
  }
  return combined;
}

export function imageOnlyPromptText(images: readonly ComposerImage[]): string {
  return images.length > 0 ? `请查看附件图片：${images[0]!.name}` : '';
}

export function promptRequest(
  text: string,
  references: readonly DraftFileReference[],
  images: readonly ComposerImage[] = [],
): { text: string; images?: PromptImagePayload[] } {
  const combinedImages = collectPromptImages(references, images);
  if (combinedImages.length > maxAttachmentImages) {
    throw new Error(`单次最多上传 ${maxAttachmentImages} 张图片附件。`);
  }
  const sanitizedReferences: FileReference[] = references.map(({ image: _image, ...reference }) => reference);
  const prompt = promptWithReferences(text, sanitizedReferences) || imageOnlyPromptText(combinedImages);
  if (prompt.length > maxPromptCharacters) {
    throw new Error(`引用后的消息超过 ${maxPromptCharacters.toLocaleString('en-US')} 字符上限，请移除部分引用或缩短消息。`);
  }
  const payloadImages = toPromptImages(combinedImages);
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
  references: readonly DraftFileReference[],
  images: readonly ComposerImage[] = [],
): string {
  return promptRequest(text, references, images).text;
}

export async function submitSessionCommand(
  sessionId: string,
  clientId: string,
  text: string,
  references: readonly DraftFileReference[],
  images: readonly ComposerImage[] = [],
): Promise<'new' | 'side' | 'submitted'> {
  const match = /^\/(new|continue|compact|side)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const kind = match?.[1];
  const combinedImages = collectPromptImages(references, images);
  if (kind && combinedImages.length > 0) {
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

export function fileReferenceKey(
  reference: Pick<FileReference, 'path' | 'kind' | 'lineStart' | 'lineEnd' | 'deviceId' | 'worktree' | 'label'>,
): string {
  return JSON.stringify([
    reference.kind ?? 'text',
    reference.deviceId ?? '',
    reference.worktree ?? '',
    reference.path,
    reference.lineStart ?? null,
    reference.lineEnd ?? null,
    reference.label ?? '',
  ]);
}

export const commands = [
  { name: '/new', description: '在当前项目新建会话' },
  { name: '/continue', description: '继续上一次未完成的工作' },
  { name: '/compact', description: '压缩当前会话上下文' },
  { name: '/side', description: '开启独立讨论' },
  { name: '/model', description: '切换当前会话模型与思考强度' },
] as const;
