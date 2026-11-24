import { createContext, useContext } from 'react';
import type { ComposerImage } from './model';

export interface ImageViewerResource {
  id: string;
  name: string;
  mimeType: string;
  src: string;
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

const resources = new Map<string, ImageViewerResource>();

export function registerImageViewerResource(resource: ImageViewerResource): ImageViewerResource {
  resources.set(resource.id, resource);
  return resource;
}

export function getImageViewerResource(id: string): ImageViewerResource | null {
  return resources.get(id) ?? null;
}

export function releaseImageViewerResource(id: string): void {
  resources.delete(id);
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
}: {
  resource: ImageViewerResource;
  className?: string;
  ariaLabel: string;
}) {
  const viewer = useImageViewer();
  return (
    <button
      type="button"
      className={className}
      aria-label={ariaLabel}
      onClick={() => viewer.open(resource)}
    >
      <img src={resource.src} alt={resource.name} />
    </button>
  );
}

export function composerImageViewerResource(image: ComposerImage): ImageViewerResource {
  return {
    id: image.id,
    name: image.name,
    mimeType: image.mimeType,
    src: image.dataUrl,
  };
}

export function dataImageViewerResource(
  id: string,
  name: string,
  mimeType: string,
  data: string,
): ImageViewerResource {
  return { id, name, mimeType, src: `data:${mimeType};base64,${data}` };
}

export function urlImageViewerResource(id: string, name: string, src: string): ImageViewerResource {
  const match = /^data:(image\/[^;,]+)(?:;base64)?,/i.exec(src);
  return { id, name, mimeType: match?.[1] ?? 'image/*', src };
}
