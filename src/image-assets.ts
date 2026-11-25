import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type {
  ImageAnnotation,
  ImageAssetDetail,
  ImageComment,
  ImageSourceMetadata,
  SessionImagesSnapshot,
} from './domain.js';
import { HttpError } from './errors.js';
import { Store, toImageAssetSummary, type StoredImageAssetRow } from './store.js';
import {
  assertDeviceDirectoryAccess,
  resolveWorkspaceWorktreeMetadata,
  type ServerDevicePolicy,
} from './workspace.js';

const imageDataUrlPattern = /^data:(image\/(?:png|jpeg|webp|gif|avif));base64,([A-Za-z0-9+/=]+)$/;
const safeAssetIdPattern = /^(?!\.\.?$)[A-Za-z0-9._-]{1,200}$/;
const maximumImageBytes = 48 * 1024 * 1024;

export function assertSafeAssetId(id: string): string {
  if (!safeAssetIdPattern.test(id)) {
    throw new HttpError(400, 'Invalid image asset id');
  }
  return id;
}

const mimeExtensions: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'image/avif': 'avif',
};

function decodeImageDataUrl(dataUrl: string, label: string): { mimeType: string; bytes: Buffer; extension: string } {
  const match = imageDataUrlPattern.exec(dataUrl);
  if (!match) {
    throw new HttpError(400, `${label} must be a valid base64 PNG, JPEG, WebP, GIF, or AVIF data URL`);
  }
  const mimeType = match[1]!;
  const bytes = Buffer.from(match[2]!, 'base64');
  if (!bytes.length) {
    throw new HttpError(400, `${label} image data is empty`);
  }
  if (bytes.length > maximumImageBytes) {
    throw new HttpError(413, `${label} exceeds the 48 MiB image limit`);
  }
  return {
    mimeType,
    bytes,
    extension: mimeExtensions[mimeType] ?? 'png',
  };
}

async function writeAtomicBinaryFile(path: string, bytes: Buffer): Promise<void> {
  const tempPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(tempPath, bytes, { mode: 0o600 });
  try {
    await rename(tempPath, path);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

export interface SaveImageAssetInput {
  id?: string;
  lookupKey?: string | null;
  sessionId?: string | null;
  name: string;
  originalDataUrl: string;
  compositeDataUrl?: string;
  annotations: ImageAnnotation[];
  comments: ImageComment[];
  metadata?: Partial<ImageSourceMetadata>;
  deviceId?: string;
}

export interface PatchImageAssetInput {
  sessionId?: string | null;
  name?: string;
  compositeDataUrl?: string;
  annotations: ImageAnnotation[];
  comments: ImageComment[];
  metadata?: Partial<ImageSourceMetadata>;
  deviceId?: string;
}

export class ImageAssetService {
  private readonly rootDir: string;

  constructor(
    private readonly store: Store,
    dataDir: string,
    private readonly device: ServerDevicePolicy,
  ) {
    this.rootDir = join(dataDir, 'image-assets');
  }

  private assertDeviceAllowed(requestedDeviceId?: string): void {
    if (requestedDeviceId !== undefined && requestedDeviceId !== this.device.id) {
      throw new HttpError(403, `Target device "${requestedDeviceId}" does not match server device "${this.device.id}"`);
    }
  }

  private assertSessionWritable(sessionId: string | null | undefined): void {
    if (!sessionId) return;
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, 'Session not found');
    if (session.kind === 'worker') throw new HttpError(403, 'Worker sessions are read-only');
  }

  private async normalizeMetadata(
    raw: Partial<ImageSourceMetadata> | undefined,
    existing: StoredImageAssetRow | undefined,
    sessionId: string | null,
  ): Promise<ImageSourceMetadata> {
    const base = existing?.metadata;
    const sessionCwd = sessionId ? this.store.getSession(sessionId)?.cwd ?? null : null;
    const device = raw?.device ?? base?.device ?? {
      id: this.device.id,
      name: this.device.name,
      platform: this.device.platform,
      mode: this.device.mode,
    };
    let cwd = raw?.cwd !== undefined ? raw.cwd : (base?.cwd ?? sessionCwd);
    let worktree = raw?.worktree !== undefined ? raw.worktree : (base?.worktree ?? null);

    if (device.id === this.device.id && cwd) {
      cwd = await assertDeviceDirectoryAccess(cwd, this.device);
      if (worktree === null) {
        worktree = await resolveWorkspaceWorktreeMetadata(cwd);
      }
    }

    return {
      origin: raw?.origin ?? base?.origin ?? 'attachment',
      device,
      cwd,
      worktree,
      path: raw?.path !== undefined ? raw.path : (base?.path ?? null),
      sourceUrl: raw?.sourceUrl !== undefined ? raw.sourceUrl : (base?.sourceUrl ?? null),
    };
  }

  private async readDataUrl(assetId: string, fileName: string, mimeType: string): Promise<string> {
    const bytes = await readFile(join(this.rootDir, assetId, fileName));
    return `data:${mimeType};base64,${bytes.toString('base64')}`;
  }

  private async toDetail(row: StoredImageAssetRow): Promise<ImageAssetDetail> {
    const originalDataUrl = await this.readDataUrl(row.id, row.originalFile, row.originalMimeType);
    const compositeDataUrl = row.compositeFile === row.originalFile && row.compositeMimeType === row.originalMimeType
      ? originalDataUrl
      : await this.readDataUrl(row.id, row.compositeFile, row.compositeMimeType);
    return {
      ...toImageAssetSummary(row),
      originalDataUrl,
      compositeDataUrl,
    };
  }

  async save(input: SaveImageAssetInput): Promise<ImageAssetDetail> {
    this.assertDeviceAllowed(input.deviceId);
    if (input.id !== undefined) assertSafeAssetId(input.id);
    const lookupKey = input.lookupKey ?? null;
    const existing = (input.id ? this.store.getImageAssetRow(input.id) : undefined)
      ?? (lookupKey ? this.store.getImageAssetRowByLookupKey(lookupKey) : undefined);

    const targetSessionId = existing?.sessionId ?? input.sessionId ?? null;
    this.assertSessionWritable(input.sessionId);
    if (existing?.sessionId && existing.sessionId !== input.sessionId) {
      this.assertSessionWritable(existing.sessionId);
    }

    const assetId = assertSafeAssetId(existing?.id ?? input.id ?? randomUUID());
    const metadata = await this.normalizeMetadata(input.metadata, existing, targetSessionId);
    const assetDir = join(this.rootDir, assetId);
    await mkdir(assetDir, { recursive: true, mode: 0o700 });

    let originalMimeType = existing?.originalMimeType;
    let originalFile = existing?.originalFile;
    if (!existing) {
      const original = decodeImageDataUrl(input.originalDataUrl, 'originalDataUrl');
      originalMimeType = original.mimeType;
      originalFile = `original.${original.extension}`;
      await writeAtomicBinaryFile(join(assetDir, originalFile), original.bytes);
    }

    let compositeMimeType = originalMimeType!;
    let compositeFile = originalFile!;
    if (input.compositeDataUrl && input.compositeDataUrl !== input.originalDataUrl) {
      const composite = decodeImageDataUrl(input.compositeDataUrl, 'compositeDataUrl');
      compositeMimeType = composite.mimeType;
      compositeFile = `composite.${composite.extension}`;
      await writeAtomicBinaryFile(join(assetDir, compositeFile), composite.bytes);
    } else if (existing && input.annotations.length > 0 && input.compositeDataUrl) {
      const composite = decodeImageDataUrl(input.compositeDataUrl, 'compositeDataUrl');
      compositeMimeType = composite.mimeType;
      compositeFile = `composite.${composite.extension}`;
      await writeAtomicBinaryFile(join(assetDir, compositeFile), composite.bytes);
    }

    const saved = this.store.upsertImageAsset({
      id: assetId,
      lookupKey,
      sessionId: targetSessionId,
      name: input.name,
      originalMimeType,
      originalFile,
      compositeMimeType,
      compositeFile,
      annotations: input.annotations,
      comments: input.comments,
      metadata,
    });
    return this.toDetail(saved);
  }

  async patch(id: string, input: PatchImageAssetInput): Promise<ImageAssetDetail> {
    this.assertDeviceAllowed(input.deviceId);
    assertSafeAssetId(id);
    const existing = this.store.getImageAssetRow(id);
    if (!existing) throw new HttpError(404, 'Image asset not found');

    this.assertSessionWritable(existing.sessionId);
    this.assertSessionWritable(input.sessionId);

    const targetSessionId = existing.sessionId ?? input.sessionId ?? null;
    const metadata = await this.normalizeMetadata(input.metadata, existing, targetSessionId);
    const assetDir = join(this.rootDir, existing.id);
    await mkdir(assetDir, { recursive: true, mode: 0o700 });

    let compositeMimeType = existing.originalMimeType;
    let compositeFile = existing.originalFile;
    if (input.compositeDataUrl && input.annotations.length > 0) {
      const composite = decodeImageDataUrl(input.compositeDataUrl, 'compositeDataUrl');
      compositeMimeType = composite.mimeType;
      compositeFile = `composite.${composite.extension}`;
      await writeAtomicBinaryFile(join(assetDir, compositeFile), composite.bytes);
    }

    const updated = this.store.upsertImageAsset({
      id: existing.id,
      lookupKey: existing.lookupKey,
      sessionId: targetSessionId,
      name: input.name ?? existing.name,
      compositeMimeType,
      compositeFile,
      annotations: input.annotations,
      comments: input.comments,
      metadata,
    });
    return this.toDetail(updated);
  }

  private async verifyRowAccess(row: StoredImageAssetRow, requestedDeviceId?: string): Promise<void> {
    this.assertDeviceAllowed(requestedDeviceId);
    if (
      row.metadata.device.id === this.device.id
      && row.metadata.cwd
      && this.device.allowedRoots
      && this.device.allowedRoots.length > 0
    ) {
      await assertDeviceDirectoryAccess(row.metadata.cwd, this.device, requestedDeviceId);
    }
  }

  async get(id: string, requestedDeviceId?: string): Promise<ImageAssetDetail> {
    this.assertDeviceAllowed(requestedDeviceId);
    assertSafeAssetId(id);
    const row = this.store.getImageAssetRow(id);
    if (!row) throw new HttpError(404, 'Image asset not found');
    await this.verifyRowAccess(row, requestedDeviceId);
    return this.toDetail(row);
  }

  async getByLookupKey(lookupKey: string, requestedDeviceId?: string): Promise<ImageAssetDetail> {
    this.assertDeviceAllowed(requestedDeviceId);
    const row = this.store.getImageAssetRowByLookupKey(lookupKey);
    if (!row) throw new HttpError(404, 'Image asset not found');
    await this.verifyRowAccess(row, requestedDeviceId);
    return this.toDetail(row);
  }

  async listForSession(sessionId: string, requestedDeviceId?: string): Promise<SessionImagesSnapshot> {
    this.assertDeviceAllowed(requestedDeviceId);
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, 'Session not found');
    const rows = this.store.listSessionImageAssetRows(sessionId);
    const taskImages = this.store.listSessionTaskImages(sessionId);
    const assets = await Promise.all(rows.map(async row => {
      const summary = toImageAssetSummary(row);
      if (row.annotations.length > 0 || row.compositeFile !== row.originalFile) {
        const compositeDataUrl = await this.readDataUrl(row.id, row.compositeFile, row.compositeMimeType)
          .catch(() => undefined);
        return compositeDataUrl ? { ...summary, compositeDataUrl } : summary;
      }
      return summary;
    }));
    return { assets, taskImages };
  }

  async removeDirectories(assetIds: readonly string[]): Promise<void> {
    const safeIds = assetIds.filter(id => safeAssetIdPattern.test(id));
    await Promise.allSettled(
      safeIds.map(id => rm(join(this.rootDir, id), { recursive: true, force: true })),
    );
  }
}
