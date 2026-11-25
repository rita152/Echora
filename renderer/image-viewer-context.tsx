import { createContext, useContext, useEffect, useState, type MouseEventHandler } from 'react';
import type {
  DesktopBootstrap,
  ImageAssetDetail,
  ImageDeviceMetadata,
  ImageSourceMetadata,
} from '../desktop/contracts.js';
import type { Annotation, ImageComment } from './image-viewer-editor';
import type { ComposerImage } from './model';

export interface ImageViewerResource {
  id: string;
  assetId?: string;
  lookupKey?: string;
  sessionId?: string | null;
  name: string;
  mimeType: string;
  src: string;
  baseSrc?: string;
  annotations?: Annotation[];
  comments?: ImageComment[];
  metadata?: ImageSourceMetadata;
  readOnly?: boolean;
  load?: () => Promise<{ src: string; mimeType: string; metadata?: ImageSourceMetadata }>;
}

export interface ImageViewerContextValue {
  open(resource: ImageViewerResource): void;
}

export const ImageViewerContext = createContext<ImageViewerContextValue | null>(null);

let overlayOpen = false;

export function setImageViewerOverlayOpen(open: boolean): void {
  overlayOpen = open;
}

export function isImageViewerOverlayOpen(): boolean {
  return overlayOpen;
}

let localDeviceMetadata: ImageDeviceMetadata = {
  id: 'local',
  name: '本机',
  platform: typeof navigator !== 'undefined' ? navigator.platform : 'local',
  mode: 'local',
};

export function setLocalDeviceDescriptor(device: DesktopBootstrap['device'] | null | undefined): void {
  if (!device) return;
  localDeviceMetadata = {
    id: device.id,
    name: device.name,
    platform: device.platform,
    mode: 'local',
  };
}

export function defaultLocalDeviceMetadata(): ImageDeviceMetadata {
  return { ...localDeviceMetadata };
}

let activeComposerDraftKey: string | null = null;

export function setActiveComposerDraftKey(key: string | null): void {
  activeComposerDraftKey = key;
}

export function getActiveComposerDraftKey(): string | null {
  return activeComposerDraftKey;
}

const resources = new Map<string, ImageViewerResource>();
const clientAssetsById = new Map<string, ImageAssetDetail>();
const clientAssetsByLookupKey = new Map<string, ImageAssetDetail>();
const assetListeners = new Set<(asset: ImageAssetDetail) => void>();

export function registerImageViewerResource(resource: ImageViewerResource): ImageViewerResource {
  resources.set(resource.id, resource);
  return resource;
}

export function getImageViewerResource(id: string): ImageViewerResource | null {
  const resource = resources.get(id);
  if (!resource) return null;
  const cached = getCachedImageAsset(resource);
  return cached ? mergeResourceWithAsset(resource, cached) : resource;
}

export function releaseImageViewerResource(id: string): void {
  resources.delete(id);
}

export function mergeResourceWithAsset(
  resource: ImageViewerResource,
  asset: ImageAssetDetail,
): ImageViewerResource {
  return {
    ...resource,
    assetId: asset.id,
    lookupKey: asset.lookupKey ?? resource.lookupKey,
    sessionId: asset.sessionId ?? resource.sessionId,
    name: asset.name || resource.name,
    mimeType: asset.compositeMimeType || resource.mimeType,
    src: asset.compositeDataUrl,
    baseSrc: asset.originalDataUrl,
    annotations: asset.annotations,
    comments: asset.comments,
    metadata: asset.metadata,
  };
}

export function getCachedImageAsset(ref: {
  assetId?: string;
  lookupKey?: string;
}): ImageAssetDetail | null {
  if (ref.assetId) {
    const byId = clientAssetsById.get(ref.assetId);
    if (byId) return byId;
  }
  if (ref.lookupKey) {
    const byKey = clientAssetsByLookupKey.get(ref.lookupKey);
    if (byKey) return byKey;
  }
  return null;
}

export function cacheImageAsset(asset: ImageAssetDetail): ImageAssetDetail {
  clientAssetsById.set(asset.id, asset);
  if (asset.lookupKey) clientAssetsByLookupKey.set(asset.lookupKey, asset);
  const resource = resources.get(asset.id);
  if (resource) {
    resources.set(asset.id, mergeResourceWithAsset(resource, asset));
  }
  for (const listener of assetListeners) listener(asset);
  return asset;
}

export function subscribeImageAssetChanges(listener: (asset: ImageAssetDetail) => void): () => void {
  assetListeners.add(listener);
  return () => {
    assetListeners.delete(listener);
  };
}

function isNotFoundError(cause: unknown): boolean {
  if (typeof cause === 'object' && cause !== null && 'statusCode' in cause) {
    return (cause as { statusCode?: unknown }).statusCode === 404;
  }
  return /\b404\b|not found/i.test(String(cause));
}

export async function fetchImageAssetFromServer(query: {
  assetId?: string;
  lookupKey?: string;
  deviceId?: string;
}): Promise<ImageAssetDetail | null> {
  if (typeof window === 'undefined' || !window.echora) return null;
  const deviceId = query.deviceId;
  try {
    let asset: ImageAssetDetail;
    if (query.assetId) {
      asset = await window.echora.request<ImageAssetDetail>(
        'GET',
        `/images/${encodeURIComponent(query.assetId)}`,
        undefined,
        deviceId,
      );
    } else if (query.lookupKey) {
      asset = await window.echora.request<ImageAssetDetail>(
        'GET',
        `/images?${new URLSearchParams({ lookupKey: query.lookupKey })}`,
        undefined,
        deviceId,
      );
    } else {
      return null;
    }
    return cacheImageAsset(asset);
  } catch (cause) {
    if (isNotFoundError(cause)) return null;
    throw cause;
  }
}

export async function persistImageAssetToServer(input: {
  id?: string;
  lookupKey?: string | null;
  sessionId?: string | null;
  name: string;
  originalDataUrl: string;
  compositeDataUrl?: string;
  annotations: Annotation[];
  comments: ImageComment[];
  metadata?: ImageSourceMetadata;
  deviceId?: string;
}): Promise<ImageAssetDetail | null> {
  if (typeof window === 'undefined' || !window.echora) return null;
  const deviceId = input.deviceId ?? input.metadata?.device.id;
  if (input.id && clientAssetsById.has(input.id)) {
    try {
      const patched = await window.echora.request<ImageAssetDetail>(
        'PATCH',
        `/images/${encodeURIComponent(input.id)}`,
        {
          ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
          name: input.name,
          ...(input.compositeDataUrl ? { compositeDataUrl: input.compositeDataUrl } : {}),
          annotations: input.annotations,
          comments: input.comments,
          ...(input.metadata ? { metadata: input.metadata } : {}),
        },
        deviceId,
      );
      return cacheImageAsset(patched);
    } catch (cause) {
      if (!isNotFoundError(cause)) throw cause;
    }
  }
  const saved = await window.echora.request<ImageAssetDetail>(
    'POST',
    '/images',
    {
      ...(input.id ? { id: input.id } : {}),
      ...(input.lookupKey !== undefined ? { lookupKey: input.lookupKey } : {}),
      ...(input.sessionId !== undefined ? { sessionId: input.sessionId } : {}),
      name: input.name,
      originalDataUrl: input.originalDataUrl,
      ...(input.compositeDataUrl ? { compositeDataUrl: input.compositeDataUrl } : {}),
      annotations: input.annotations,
      comments: input.comments,
      ...(input.metadata ? { metadata: input.metadata } : {}),
    },
    deviceId,
  );
  return cacheImageAsset(saved);
}

export function useImageViewer(): ImageViewerContextValue {
  const viewer = useContext(ImageViewerContext);
  if (!viewer) throw new Error('ImageViewerContext is missing');
  return viewer;
}

export function ImagePreviewButton({
  resource,
  className,
  ariaLabel,
  onContextMenu,
}: {
  resource: ImageViewerResource;
  className?: string;
  ariaLabel: string;
  onContextMenu?: MouseEventHandler<HTMLButtonElement>;
}) {
  const viewer = useImageViewer();
  const [cached, setCached] = useState<ImageAssetDetail | null>(() => getCachedImageAsset(resource));
  useEffect(() => {
    setCached(getCachedImageAsset(resource));
    if (!resource.assetId && !resource.lookupKey) return;
    return subscribeImageAssetChanges((asset) => {
      if (
        (resource.assetId && asset.id === resource.assetId)
        || (resource.lookupKey && asset.lookupKey === resource.lookupKey)
      ) {
        setCached(asset);
      }
    });
  }, [resource.assetId, resource.lookupKey]);
  const effective = cached ? mergeResourceWithAsset(resource, cached) : resource;
  return (
    <button
      type="button"
      className={className}
      aria-label={ariaLabel}
      onClick={() => viewer.open(effective)}
      onContextMenu={onContextMenu}
    >
      <img src={effective.src} alt={effective.name} />
    </button>
  );
}

export function composerImageViewerResource(
  image: ComposerImage,
  extra?: Pick<ImageViewerResource, 'sessionId' | 'lookupKey'>,
): ImageViewerResource {
  return {
    id: image.id,
    assetId: image.assetId ?? image.id,
    lookupKey: extra?.lookupKey ?? `composer:${image.id}`,
    sessionId: extra?.sessionId,
    name: image.name,
    mimeType: image.mimeType,
    src: image.dataUrl,
    baseSrc: image.baseDataUrl ?? image.dataUrl,
    annotations: image.annotations,
    comments: image.comments,
    metadata: image.metadata ?? {
      origin: 'attachment',
      device: defaultLocalDeviceMetadata(),
      cwd: null,
      worktree: null,
      path: image.name,
      sourceUrl: null,
    },
  };
}

export function dataImageViewerResource(
  id: string,
  name: string,
  mimeType: string,
  data: string,
  extra?: Partial<Omit<ImageViewerResource, 'id' | 'name' | 'mimeType' | 'src'>>,
): ImageViewerResource {
  return {
    id,
    name,
    mimeType,
    src: `data:${mimeType};base64,${data}`,
    ...extra,
  };
}

export function urlImageViewerResource(
  id: string,
  name: string,
  src: string,
  extra?: Partial<Omit<ImageViewerResource, 'id' | 'name' | 'mimeType' | 'src'>>,
): ImageViewerResource {
  const match = /^data:(image\/[^;,]+)(?:;base64)?,/i.exec(src);
  return {
    id,
    name,
    mimeType: match?.[1] ?? 'image/*',
    src,
    ...extra,
  };
}
