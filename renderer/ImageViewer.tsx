import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Check, ImagePlus, LoaderCircle, Pencil, Trash2, X } from 'lucide-react';
import { Icon } from './Icon';
import { trapDialogTab } from './focus';
import {
  annotationBounds,
  annotationsEqual,
  arrowHeadPoints,
  diamondPoints,
  downloadedImageName,
  ensureDataUrl,
  eraserHitsAnnotation,
  fitImageForComposer,
  fitImageForExport,
  flattenImage,
  heartPath,
  hitTestAnnotation,
  hitTestAnnotationBoundary,
  rectangleCornerRadius,
  starPoints,
  translateAnnotation,
  trianglePoints,
  type Annotation,
  type ImageComment,
  type ImagePoint,
} from './image-viewer-editor';
import {
  defaultLocalDeviceMetadata,
  fetchImageAssetFromServer,
  getCachedImageAsset,
  persistImageAssetToServer,
  setImageViewerOverlayOpen,
  type ImageViewerResource,
} from './image-viewer-context';
import type { ImageExportPayload, ImageSourceMetadata } from '../desktop/contracts.js';
import type { ComposerImage } from './model';
import './image-viewer.css';

type ViewerMode = 'idle' | 'annotate' | 'comment';
type AnnotationTool = 'select' | 'brush' | 'text' | 'shape' | 'eraser';
type ShapeValue = 'line' | 'arrow' | 'rectangle' | 'ellipse' | 'triangle' | 'diamond' | 'star' | 'heart';
type Menu = 'file' | 'zoom' | 'open' | 'colors' | 'shapes' | null;

interface Snapshot {
  baseSrc: string;
  compositeSrc: string;
  annotations: Annotation[];
  comments: ImageComment[];
}

interface EditorState extends Snapshot {
  undo: Snapshot[];
  redo: Snapshot[];
}

interface AnnotationBaseline {
  snapshot: Snapshot;
  undo: Snapshot[];
  redo: Snapshot[];
}

interface DraftStroke {
  kind: 'stroke' | 'shape' | 'eraser';
  points: ImagePoint[];
}

const zoomOptions = [0.25, 0.5, 1, 1.5, 2] as const;

const colorRow1 = ['#ffffff', '#6b7280', '#92400d', '#dc2626', '#f97316', '#f59e0b'] as const;
const colorRow2 = ['#16a34a', '#0d9488', '#06b6d4', '#2563eb', '#4f46e5', '#9333ea', '#db2777'] as const;
const presetColors: readonly string[] = [...colorRow1, ...colorRow2];

const shapeOptions: ReadonlyArray<{ value: ShapeValue; label: string }> = [
  { value: 'line', label: '直线' },
  { value: 'arrow', label: '箭头' },
  { value: 'rectangle', label: '矩形' },
  { value: 'ellipse', label: '椭圆' },
  { value: 'triangle', label: '三角形' },
  { value: 'diamond', label: '菱形' },
  { value: 'star', label: '星形' },
  { value: 'heart', label: '心形' },
];

function snapshot(editor: EditorState): Snapshot {
  return {
    baseSrc: editor.baseSrc,
    compositeSrc: editor.compositeSrc,
    annotations: editor.annotations,
    comments: editor.comments,
  };
}

function textAnnotation(
  position: ImagePoint,
  text: string,
  color: string,
  width: number,
): Annotation {
  return {
    id: crypto.randomUUID(),
    kind: 'text',
    x: position.x,
    y: position.y,
    text,
    color,
    width,
  };
}

function recordAnnotationsUndo(
  editor: EditorState,
  originalAnnotations: Annotation[],
): Pick<EditorState, 'undo' | 'redo'> {
  return {
    undo: [
      ...editor.undo,
      {
        baseSrc: editor.baseSrc,
        compositeSrc: editor.compositeSrc,
        annotations: originalAnnotations,
        comments: editor.comments,
      },
    ].slice(-80),
    redo: [],
  };
}

function initialEditor(resource: ImageViewerResource): EditorState {
  const cached = getCachedImageAsset(resource);
  if (cached) {
    return {
      baseSrc: cached.originalDataUrl,
      compositeSrc: cached.compositeDataUrl,
      annotations: cached.annotations,
      comments: cached.comments,
      undo: [],
      redo: [],
    };
  }
  return {
    baseSrc: resource.baseSrc ?? resource.src,
    compositeSrc: resource.src,
    annotations: resource.annotations ?? [],
    comments: resource.comments ?? [],
    undo: [],
    redo: [],
  };
}

function resourceMimeType(src: string, fallback: string): string {
  return /^data:(image\/[^;,]+)/i.exec(src)?.[1] ?? fallback;
}

function clamp(value: number, minimum: number, maximum: number): number {
  return Math.min(maximum, Math.max(minimum, value));
}

function pointInImage(event: ReactPointerEvent<Element>, width: number, height: number): ImagePoint {
  const bounds = event.currentTarget.getBoundingClientRect();
  return {
    x: clamp(((event.clientX - bounds.left) / bounds.width) * width, 0, width),
    y: clamp(((event.clientY - bounds.top) / bounds.height) * height, 0, height),
  };
}

function ShapeIcon({ shape }: { shape: ShapeValue }) {
  return (
    <svg
      width={18}
      height={18}
      viewBox="0 0 18 18"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {shape === 'line' && <line x1="3.5" y1="14.5" x2="14.5" y2="3.5" />}
      {shape === 'arrow' && (
        <>
          <line x1="3.5" y1="14.5" x2="14.5" y2="3.5" />
          <polyline points="8.5 3.5 14.5 3.5 14.5 9.5" />
        </>
      )}
      {shape === 'rectangle' && <rect x="3.5" y="3.5" width="11" height="11" rx="1.5" />}
      {shape === 'ellipse' && <circle cx="9" cy="9" r="5.5" />}
      {shape === 'triangle' && <polygon points="9 3.5 14.5 14 3.5 14" />}
      {shape === 'diamond' && <polygon points="9 3 15 9 9 15 3 9" />}
      {shape === 'star' && (
        <polygon points="9 2.7 10.9 6.6 15.2 7.2 12.1 10.2 12.8 14.5 9 12.5 5.2 14.5 5.9 10.2 2.8 7.2 7.1 6.6" />
      )}
      {shape === 'heart' && (
        <path d="M9 14.6C9 14.6 3.2 10.9 3.2 6.8C3.2 4.9 4.7 3.5 6.4 3.5C7.6 3.5 8.5 4.2 9 5.1C9.5 4.2 10.4 3.5 11.6 3.5C13.3 3.5 14.8 4.9 14.8 6.8C14.8 10.9 9 14.6 9 14.6Z" />
      )}
    </svg>
  );
}

function IconButton({
  icon,
  label,
  onClick,
  pressed,
  disabled,
  className = '',
}: {
  icon: string;
  label: string;
  onClick(): void;
  pressed?: boolean;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <button
      type="button"
      className={`image-viewer-icon-button ${className}`}
      aria-label={label}
      title={label}
      aria-pressed={pressed}
      disabled={disabled}
      onClick={onClick}
    >
      <Icon name={icon} size={20} />
    </button>
  );
}

function VerticalSizeSlider({
  label,
  min,
  max,
  value,
  previewColor,
  onDragStart,
  onChange,
  onDragEnd,
}: {
  label: string;
  min: number;
  max: number;
  value: number;
  previewColor: string;
  onDragStart?(): void;
  onChange(next: number, viaDrag: boolean): void;
  onDragEnd?(): void;
}) {
  const [dragging, setDragging] = useState(false);
  const sliderRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const pointerActiveRef = useRef(false);
  const latestRef = useRef({ value, min, max, onChange, onDragEnd });
  latestRef.current = { value, min, max, onChange, onDragEnd };

  const valueFromClientY = useCallback((clientY: number): number => {
    const current = latestRef.current;
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || rect.height <= 0) return current.value;
    const ratio = clamp((rect.bottom - clientY) / rect.height, 0, 1);
    return clamp(Math.round(current.min + ratio * (current.max - current.min)), current.min, current.max);
  }, []);

  useEffect(() => {
    const element = sliderRef.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const current = latestRef.current;
      const delta = event.deltaY < 0 ? 1 : -1;
      const next = clamp(current.value + delta, current.min, current.max);
      if (next !== current.value) current.onChange(next, false);
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    return () => element.removeEventListener('wheel', onWheel);
  }, []);

  useEffect(() => {
    const onWindowPointerMove = (event: PointerEvent) => {
      if (!pointerActiveRef.current) return;
      latestRef.current.onChange(valueFromClientY(event.clientY), true);
    };
    const finishWindowDrag = () => {
      if (!pointerActiveRef.current) return;
      pointerActiveRef.current = false;
      setDragging(false);
      latestRef.current.onDragEnd?.();
    };
    window.addEventListener('pointermove', onWindowPointerMove);
    window.addEventListener('pointerup', finishWindowDrag);
    window.addEventListener('pointercancel', finishWindowDrag);
    return () => {
      window.removeEventListener('pointermove', onWindowPointerMove);
      window.removeEventListener('pointerup', finishWindowDrag);
      window.removeEventListener('pointercancel', finishWindowDrag);
    };
  }, [valueFromClientY]);

  const ratio = max > min ? clamp((value - min) / (max - min), 0, 1) : 0;
  const previewDiameter = Math.min(36, Math.max(4, value));

  return (
    <div
      ref={sliderRef}
      className={`image-viewer-annotation-size ${dragging ? 'is-dragging' : ''}`}
      role="slider"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        event.currentTarget.focus();
        pointerActiveRef.current = true;
        setDragging(true);
        onDragStart?.();
        onChange(valueFromClientY(event.clientY), true);
      }}
      onKeyDown={(event) => {
        const next = event.key === 'ArrowUp' || event.key === 'ArrowRight' ? clamp(value + 1, min, max)
          : event.key === 'ArrowDown' || event.key === 'ArrowLeft' ? clamp(value - 1, min, max)
            : event.key === 'PageUp' ? clamp(value + 4, min, max)
              : event.key === 'PageDown' ? clamp(value - 4, min, max)
                : event.key === 'Home' ? min
                  : event.key === 'End' ? max
                    : null;
        if (next === null) return;
        event.preventDefault();
        event.stopPropagation();
        if (next !== value) onChange(next, false);
      }}
    >
      <div ref={trackRef} className="image-viewer-size-track" aria-hidden="true">
        <span className="image-viewer-size-thumb" style={{ bottom: `${ratio * 100}%` }} />
      </div>
      {dragging && (
        <div className="image-viewer-size-preview" aria-hidden="true">
          <span
            className="image-viewer-size-preview-dot"
            style={{
              width: previewDiameter,
              height: previewDiameter,
              backgroundColor: previewColor,
            }}
          />
          <span className="image-viewer-size-preview-value">{value}px</span>
        </div>
      )}
    </div>
  );
}

export function ImageViewer({
  resource,
  compact = false,
  active = true,
  onClose,
  onOpenSidePanel,
  onAddToComposer,
}: {
  resource: ImageViewerResource;
  compact?: boolean;
  active?: boolean;
  onClose?(): void;
  onOpenSidePanel?(resource: ImageViewerResource): void;
  onAddToComposer?(image: ComposerImage, sourceResource: ImageViewerResource): Promise<void> | void;
}) {
  const activeResource = resource;
  const fallbackBaseSrc = resource.baseSrc ?? resource.src;
  const requestKey = resource.assetId || resource.lookupKey
    ? `${resource.id}::${resource.assetId ?? ''}::${resource.lookupKey ?? ''}`
    : `${resource.id}:${fallbackBaseSrc.length}:${fallbackBaseSrc.slice(-24)}`;
  const [editor, setEditor] = useState<EditorState>(() => initialEditor(resource));
  const [assetMetadata, setAssetMetadata] = useState<ImageSourceMetadata | undefined>(
    () => getCachedImageAsset(resource)?.metadata ?? resource.metadata,
  );
  const [loadingAsset, setLoadingAsset] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [mode, setMode] = useState<ViewerMode>('idle');
  const [annotationTool, setAnnotationTool] = useState<AnnotationTool>('brush');
  const [annotationColor, setAnnotationColor] = useState('#dc2626');
  const [annotationWidth, setAnnotationWidth] = useState(7);
  const [shape, setShape] = useState<ShapeValue>('rectangle');
  const [menu, setMenu] = useState<Menu>(null);
  const [draft, setDraft] = useState<DraftStroke | null>(null);
  const [pendingComment, setPendingComment] = useState<ImagePoint | null>(null);
  const [commentText, setCommentText] = useState('');
  const [activeCommentId, setActiveCommentId] = useState<string | null>(null);
  const [editingCommentId, setEditingCommentId] = useState<string | null>(null);
  const [editingCommentText, setEditingCommentText] = useState('');
  const [pendingText, setPendingText] = useState<ImagePoint | null>(null);
  const [annotationText, setAnnotationText] = useState('');
  const [selectedAnnotation, setSelectedAnnotation] = useState<string | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [fitZoom, setFitZoom] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [toolbarOffset, setToolbarOffset] = useState({ x: 0, y: 0 });
  const [busy, setBusy] = useState<'side' | 'save-annotations' | 'composer' | 'clear' | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const canvas = useRef<HTMLDivElement>(null);
  const viewerRoot = useRef<HTMLElement>(null);
  const imageFrame = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const commentInput = useRef<HTMLInputElement>(null);
  const annotationInput = useRef<HTMLInputElement>(null);
  const panDrag = useRef<{ x: number; y: number; panX: number; panY: number } | null>(null);
  const toolbarDrag = useRef<{ x: number; y: number; offsetX: number; offsetY: number } | null>(null);
  const annotationBaselineRef = useRef<AnnotationBaseline | null>(null);
  const skipTextBlurRef = useRef(false);
  const persistedAssetIdRef = useRef<string | null>(getCachedImageAsset(resource)?.id ?? resource.assetId ?? null);
  const dirtyRef = useRef(false);
  const latestEditorRef = useRef(editor);
  latestEditorRef.current = editor;
  const selectionDragRef = useRef<{
    id: string;
    startPoint: ImagePoint;
    lastPoint: ImagePoint;
    originAnnotations: Annotation[];
    moved: boolean;
  } | null>(null);
  const widthDragRef = useRef<{
    id: string;
    originAnnotations: Annotation[];
    changed: boolean;
  } | null>(null);

  const scale = fitZoom
    ? (naturalSize && canvasSize.width && canvasSize.height
      ? Math.min(1, canvasSize.width / naturalSize.width, canvasSize.height / naturalSize.height)
      : 0.85)
    : zoom;
  const displayedZoom = Math.max(1, Math.round(scale * 100));
  const strokeWidthForDisplaySize = useCallback(
    (size: number) => Math.max(1, Math.round((size / Math.max(scale, 0.1)) * 10) / 10),
    [scale],
  );
  const effectiveStrokeWidth = strokeWidthForDisplaySize(annotationWidth);
  const minUndoCount = mode === 'annotate' && annotationBaselineRef.current
    ? annotationBaselineRef.current.undo.length
    : 0;
  const canUndo = !activeResource.readOnly && editor.undo.length > minUndoCount;
  const baselineAnnotations = annotationBaselineRef.current?.snapshot.annotations ?? [];
  const hasAnnotationChanges = !activeResource.readOnly && (
    !annotationsEqual(editor.annotations, baselineAnnotations)
    || Boolean(pendingText && annotationText.trim())
  );
  const canClearAnnotations = !activeResource.readOnly
    && (editor.annotations.length > 0 || Boolean(pendingText && annotationText.trim()));
  const isCustomColor = !presetColors.includes(annotationColor.toLowerCase());
  const displaySrc = mode === 'annotate' ? editor.baseSrc : editor.compositeSrc;
  const measureSrc = editor.baseSrc || editor.compositeSrc;

  useEffect(() => {
    const initial = initialEditor(resource);
    setEditor(initial);
    setAssetMetadata(getCachedImageAsset(resource)?.metadata ?? resource.metadata);
    setMode('idle');
    setMenu(null);
    setPendingComment(null);
    setActiveCommentId(null);
    setEditingCommentId(null);
    setPendingText(null);
    setAnnotationText('');
    setSelectedAnnotation(null);
    setDraft(null);
    setFitZoom(true);
    setPan({ x: 0, y: 0 });
    setError(null);
    setLoadFailed(false);
    annotationBaselineRef.current = null;
    selectionDragRef.current = null;
    widthDragRef.current = null;
    persistedAssetIdRef.current = getCachedImageAsset(resource)?.id ?? resource.assetId ?? null;
    dirtyRef.current = false;

    let cancelled = false;
    const needsLoad = !initial.baseSrc && Boolean(resource.load);
    const needsFetch = Boolean(resource.assetId || resource.lookupKey);
    if (!needsLoad && !needsFetch) {
      setLoadingAsset(false);
      return;
    }

    setLoadingAsset(needsLoad);
    void (async () => {
      try {
        let deviceId = resource.metadata?.device.id;
        if (needsLoad && resource.load) {
          const loaded = await resource.load();
          if (cancelled) return;
          if (loaded.metadata) {
            setAssetMetadata(loaded.metadata);
            deviceId = loaded.metadata.device.id;
          }
          if (!dirtyRef.current) {
            setEditor(current => ({
              ...current,
              baseSrc: loaded.src,
              compositeSrc: current.annotations.length > 0 ? current.compositeSrc : loaded.src,
            }));
          }
        }
        if (needsFetch) {
          const remote = await fetchImageAssetFromServer({
            assetId: resource.assetId,
            lookupKey: resource.lookupKey,
            deviceId,
          });
          if (cancelled) return;
          if (remote) {
            persistedAssetIdRef.current = remote.id;
            setAssetMetadata(remote.metadata);
            if (!dirtyRef.current) {
              setEditor(current => ({
                ...current,
                baseSrc: remote.originalDataUrl,
                compositeSrc: remote.compositeDataUrl,
                annotations: remote.annotations,
                comments: remote.comments,
              }));
            }
          }
        }
      } catch (cause) {
        if (!cancelled) {
          setError(cause instanceof Error ? cause.message : String(cause));
          if (needsLoad) setLoadFailed(true);
        }
      } finally {
        if (!cancelled) setLoadingAsset(false);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [requestKey]);

  useEffect(() => {
    if (compact) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    setImageViewerOverlayOpen(true);
    viewerRoot.current?.focus();
    return () => {
      setImageViewerOverlayOpen(false);
      document.body.style.overflow = overflow;
      previous?.focus();
    };
  }, [compact]);

  useEffect(() => {
    if (!measureSrc) {
      setNaturalSize(null);
      return;
    }
    let cancelled = false;
    const image = new Image();
    image.onload = () => {
      if (!cancelled) {
        setLoadFailed(false);
        setNaturalSize({ width: image.naturalWidth, height: image.naturalHeight });
      }
    };
    image.onerror = () => {
      if (!cancelled) {
        setLoadFailed(true);
        setError('无法加载图片');
      }
    };
    image.src = measureSrc;
    return () => {
      cancelled = true;
      image.onload = null;
      image.onerror = null;
    };
  }, [measureSrc]);

  useEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const measure = () => {
      const rect = element.getBoundingClientRect();
      setCanvasSize({ width: rect.width, height: rect.height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!pendingComment) return;
    requestAnimationFrame(() => commentInput.current?.focus());
  }, [pendingComment]);

  useEffect(() => {
    if (!pendingText) return;
    skipTextBlurRef.current = false;
    requestAnimationFrame(() => annotationInput.current?.focus());
  }, [pendingText]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2200);
    return () => clearTimeout(timer);
  }, [notice]);

  const persistEditorSnapshot = useCallback(async (
    target: Snapshot,
    options: { allowCreateEmpty?: boolean } = {},
  ): Promise<string | null> => {
    if (activeResource.readOnly) return persistedAssetIdRef.current;
    const hasLayers = target.annotations.length > 0 || target.comments.length > 0;
    const shouldPersist = Boolean(
      persistedAssetIdRef.current
      || activeResource.assetId
      || activeResource.lookupKey
      || hasLayers
      || options.allowCreateEmpty,
    );
    if (!shouldPersist || !target.baseSrc) return persistedAssetIdRef.current;
    const original = await ensureDataUrl(target.baseSrc, activeResource.mimeType);
    const composite = target.annotations.length > 0
      ? await ensureDataUrl(target.compositeSrc, 'image/png')
      : original;
    const metadata = assetMetadata ?? activeResource.metadata ?? {
      origin: 'attachment' as const,
      device: defaultLocalDeviceMetadata(),
      cwd: null,
      worktree: null,
      path: activeResource.name,
      sourceUrl: null,
    };
    const saved = await persistImageAssetToServer({
      id: persistedAssetIdRef.current ?? activeResource.assetId,
      lookupKey: activeResource.lookupKey ?? null,
      sessionId: activeResource.sessionId ?? null,
      name: activeResource.name,
      originalDataUrl: original.dataUrl,
      compositeDataUrl: composite.dataUrl,
      annotations: target.annotations,
      comments: target.comments,
      metadata,
      deviceId: metadata.device.id,
    });
    if (saved) {
      persistedAssetIdRef.current = saved.id;
      setAssetMetadata(saved.metadata);
      return saved.id;
    }
    return persistedAssetIdRef.current;
  }, [activeResource, assetMetadata]);

  const mutate = useCallback((operation: (current: EditorState) => EditorState, record = true) => {
    dirtyRef.current = true;
    setEditor((current) => {
      const next = operation(current);
      return {
        ...next,
        undo: record ? [...current.undo, snapshot(current)].slice(-80) : current.undo,
        redo: record ? [] : current.redo,
      };
    });
  }, []);

  const undo = useCallback(() => {
    if (busy !== null || activeResource.readOnly) return;
    const current = latestEditorRef.current;
    const floor = mode === 'annotate' && annotationBaselineRef.current
      ? annotationBaselineRef.current.undo.length
      : 0;
    if (current.undo.length <= floor) return;
    const previous = current.undo.at(-1);
    if (!previous) return;
    dirtyRef.current = true;
    setEditor({
      ...previous,
      undo: current.undo.slice(0, -1),
      redo: [snapshot(current), ...current.redo].slice(0, 80),
    });
    setDraft(null);
    setSelectedAnnotation(null);
    if (mode !== 'annotate') {
      void persistEditorSnapshot(previous).catch(cause => setError(String(cause)));
    }
  }, [activeResource.readOnly, busy, mode, persistEditorSnapshot]);

  const redo = useCallback(() => {
    if (busy !== null || activeResource.readOnly) return;
    const current = latestEditorRef.current;
    const next = current.redo[0];
    if (!next) return;
    dirtyRef.current = true;
    setEditor({
      ...next,
      undo: [...current.undo, snapshot(current)].slice(-80),
      redo: current.redo.slice(1),
    });
    setSelectedAnnotation(null);
    if (mode !== 'annotate') {
      void persistEditorSnapshot(next).catch(cause => setError(String(cause)));
    }
  }, [activeResource.readOnly, busy, mode, persistEditorSnapshot]);

  const leaveMode = useCallback(() => {
    setDraft(null);
    setPendingComment(null);
    setPendingText(null);
    setAnnotationText('');
    setSelectedAnnotation(null);
    setActiveCommentId(null);
    setEditingCommentId(null);
    setMenu(null);
    selectionDragRef.current = null;
    widthDragRef.current = null;
    setMode('idle');
  }, []);

  const cancelAnnotation = useCallback(() => {
    const baseline = annotationBaselineRef.current;
    if (baseline) {
      setEditor({
        ...baseline.snapshot,
        undo: baseline.undo,
        redo: baseline.redo,
      });
      annotationBaselineRef.current = null;
    }
    leaveMode();
  }, [leaveMode]);

  const close = useCallback(() => {
    if (menu) {
      setMenu(null);
      return;
    }
    if (pendingComment) {
      setPendingComment(null);
      setCommentText('');
      return;
    }
    if (editingCommentId) {
      setEditingCommentId(null);
      setEditingCommentText('');
      return;
    }
    if (activeCommentId) {
      setActiveCommentId(null);
      return;
    }
    if (pendingText) {
      skipTextBlurRef.current = true;
      setPendingText(null);
      setAnnotationText('');
      return;
    }
    if (mode === 'annotate') {
      cancelAnnotation();
      return;
    }
    if (mode !== 'idle') {
      leaveMode();
      return;
    }
    onClose?.();
  }, [
    activeCommentId,
    cancelAnnotation,
    editingCommentId,
    leaveMode,
    menu,
    mode,
    onClose,
    pendingComment,
    pendingText,
  ]);

  useEffect(() => {
    if (!menu) return;
    const pointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.image-viewer-menu, .image-viewer-action, .image-viewer-menu-trigger')) return;
      setMenu(null);
    };
    document.addEventListener('pointerdown', pointer);
    return () => document.removeEventListener('pointerdown', pointer);
  }, [menu]);

  function selectZoom(next: number | 'fit') {
    setMenu(null);
    setPan({ x: 0, y: 0 });
    if (next === 'fit') setFitZoom(true);
    else {
      setZoom(next);
      setFitZoom(false);
    }
  }

  function onWheel(event: React.WheelEvent<HTMLDivElement>) {
    if (mode === 'annotate' || mode === 'comment') return;
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const next = clamp(scale * (event.deltaY < 0 ? 1.08 : 0.92), 0.05, 8);
    const element = imageFrame.current;
    if (element) {
      const bounds = element.getBoundingClientRect();
      const pointerX = event.clientX - (bounds.left + bounds.width / 2);
      const pointerY = event.clientY - (bounds.top + bounds.height / 2);
      const ratio = next / scale;
      setPan(current => ({
        x: pointerX * (1 - ratio) + current.x * ratio,
        y: pointerY * (1 - ratio) + current.y * ratio,
      }));
    }
    setZoom(next);
    setFitZoom(false);
  }

  function startPan(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0 || mode !== 'idle') return;
    const target = event.target as Element;
    if (target.closest('button, input, .image-viewer-menu, .image-viewer-toolbar, .image-viewer-comment-card, .image-viewer-comment-bubble')) return;
    setActiveCommentId(null);
    setEditingCommentId(null);
    if (!target.closest('.image-viewer-image-frame')) {
      onClose?.();
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    panDrag.current = { x: event.clientX, y: event.clientY, panX: pan.x, panY: pan.y };
    event.currentTarget.dataset.dragging = 'true';
  }

  function movePan(event: ReactPointerEvent<HTMLDivElement>) {
    if (!panDrag.current) return;
    setPan({
      x: panDrag.current.panX + event.clientX - panDrag.current.x,
      y: panDrag.current.panY + event.clientY - panDrag.current.y,
    });
  }

  function endPan(event: ReactPointerEvent<HTMLDivElement>) {
    panDrag.current = null;
    delete event.currentTarget.dataset.dragging;
  }

  function commitPendingText(): boolean {
    if (!pendingText || busy !== null || activeResource.readOnly) return false;
    const trimmed = annotationText.trim();
    const position = pendingText;
    skipTextBlurRef.current = true;
    setPendingText(null);
    setAnnotationText('');
    if (!trimmed) return false;
    mutate(current => ({
      ...current,
      annotations: [
        ...current.annotations,
        textAnnotation(position, trimmed, annotationColor, effectiveStrokeWidth),
      ],
    }));
    return true;
  }

  function beginAnnotation(event: ReactPointerEvent<HTMLDivElement>) {
    if (!naturalSize || mode !== 'annotate' || busy !== null || activeResource.readOnly) return;
    const point = pointInImage(event, naturalSize.width, naturalSize.height);
    if (pendingText) commitPendingText();
    setSelectedAnnotation(null);
    if (annotationTool === 'select') {
      const tolerance = Math.max(8, 8 / Math.max(scale, 0.25));
      const reversed = [...editor.annotations].reverse();
      const selected = reversed.find(annotation => hitTestAnnotationBoundary(annotation, point, tolerance))
        ?? reversed.find(annotation => hitTestAnnotation(annotation, point, tolerance));
      setSelectedAnnotation(selected?.id ?? null);
      if (selected) {
        setAnnotationWidth(clamp(Math.round(selected.width * Math.max(scale, 0.1)), 2, 32));
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        selectionDragRef.current = {
          id: selected.id,
          startPoint: point,
          lastPoint: point,
          originAnnotations: editor.annotations,
          moved: false,
        };
      }
      return;
    }
    if (annotationTool === 'text') {
      setPendingText(point);
      setAnnotationText('');
      return;
    }
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    setDraft({
      kind: annotationTool === 'shape' ? 'shape' : annotationTool === 'eraser' ? 'eraser' : 'stroke',
      points: [point],
    });
  }

  function moveAnnotation(event: ReactPointerEvent<HTMLDivElement>) {
    if (!naturalSize || mode !== 'annotate' || busy !== null || activeResource.readOnly) return;
    const point = pointInImage(event, naturalSize.width, naturalSize.height);
    if (selectionDragRef.current) {
      const activeDrag = selectionDragRef.current;
      const dx = point.x - activeDrag.lastPoint.x;
      const dy = point.y - activeDrag.lastPoint.y;
      if (Math.hypot(point.x - activeDrag.startPoint.x, point.y - activeDrag.startPoint.y) > 1) {
        activeDrag.moved = true;
      }
      activeDrag.lastPoint = point;
      dirtyRef.current = true;
      setEditor(current => ({
        ...current,
        annotations: current.annotations.map(annotation =>
          annotation.id === activeDrag.id ? translateAnnotation(annotation, dx, dy) : annotation),
      }));
      return;
    }
    if (!draft) return;
    setDraft(current => {
      if (!current) return current;
      if (current.kind === 'shape') return { ...current, points: [current.points[0]!, point] };
      return { ...current, points: [...current.points, point] };
    });
  }

  function endAnnotation(event: ReactPointerEvent<HTMLDivElement>) {
    if (busy !== null || activeResource.readOnly) return;
    if (selectionDragRef.current) {
      event.currentTarget.releasePointerCapture?.(event.pointerId);
      const completedDrag = selectionDragRef.current;
      selectionDragRef.current = null;
      if (completedDrag.moved) {
        setEditor(current => ({
          ...current,
          ...recordAnnotationsUndo(current, completedDrag.originAnnotations),
        }));
      }
      return;
    }
    if (!draft) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const completed = draft;
    setDraft(null);
    if (completed.kind === 'eraser') {
      const eraserPoints = completed.points;
      if (!eraserPoints.length) return;
      const threshold = Math.max(12, effectiveStrokeWidth * 2);
      if (!editor.annotations.some(annotation => eraserHitsAnnotation(annotation, eraserPoints, threshold))) return;
      mutate(current => ({
        ...current,
        annotations: current.annotations.filter(annotation => !eraserHitsAnnotation(annotation, eraserPoints, threshold)),
      }));
      setSelectedAnnotation(null);
      return;
    }
    if (completed.kind === 'stroke') {
      if (completed.points.length < 1) return;
      mutate(current => ({
        ...current,
        annotations: [...current.annotations, {
          id: crypto.randomUUID(),
          kind: 'stroke',
          points: completed.points,
          color: annotationColor,
          width: effectiveStrokeWidth,
        }],
      }));
      return;
    }
    const end = completed.points[1];
    if (!end) return;
    mutate(current => ({
      ...current,
      annotations: [...current.annotations, {
        id: crypto.randomUUID(),
        kind: 'shape',
        shape,
        start: completed.points[0]!,
        end,
        color: annotationColor,
        width: effectiveStrokeWidth,
      }],
    }));
  }

  function applyAnnotationColor(nextColor: string, closeMenu: boolean) {
    setAnnotationColor(nextColor);
    if (annotationTool === 'select' && selectedAnnotation && busy === null && !activeResource.readOnly) {
      mutate(current => ({
        ...current,
        annotations: current.annotations.map(annotation =>
          annotation.id === selectedAnnotation ? { ...annotation, color: nextColor } : annotation),
      }));
    }
    if (closeMenu) setMenu(null);
  }

  function handleSizeDragStart() {
    if (mode !== 'annotate' || annotationTool !== 'select' || !selectedAnnotation || busy !== null || activeResource.readOnly) {
      widthDragRef.current = null;
      return;
    }
    widthDragRef.current = {
      id: selectedAnnotation,
      originAnnotations: editor.annotations,
      changed: false,
    };
  }

  function handleSizeChange(nextValue: number, viaDrag: boolean) {
    setAnnotationWidth(nextValue);
    if (mode !== 'annotate' || annotationTool !== 'select' || !selectedAnnotation || busy !== null || activeResource.readOnly) return;
    const nextWidth = strokeWidthForDisplaySize(nextValue);
    const activeDrag = widthDragRef.current;
    if (viaDrag && activeDrag && activeDrag.id === selectedAnnotation) {
      activeDrag.changed = true;
      dirtyRef.current = true;
      setEditor(current => ({
        ...current,
        annotations: current.annotations.map(annotation =>
          annotation.id === activeDrag.id ? { ...annotation, width: nextWidth } : annotation),
      }));
      return;
    }
    mutate(current => ({
      ...current,
      annotations: current.annotations.map(annotation =>
        annotation.id === selectedAnnotation ? { ...annotation, width: nextWidth } : annotation),
    }));
  }

  function handleSizeDragEnd() {
    const completed = widthDragRef.current;
    widthDragRef.current = null;
    if (!completed?.changed) return;
    setEditor(current => ({
      ...current,
      ...recordAnnotationsUndo(current, completed.originAnnotations),
    }));
  }

  function clickForComment(event: ReactPointerEvent<HTMLDivElement>) {
    if (mode !== 'comment' || !naturalSize) return;
    if ((event.target as Element).closest('button, input, .image-viewer-comment-bubble, .image-viewer-comment-card')) return;
    setActiveCommentId(null);
    setEditingCommentId(null);
    const point = pointInImage(event, naturalSize.width, naturalSize.height);
    setPendingComment(point);
    setCommentText('');
  }

  function submitComment() {
    if (!pendingComment || !commentText.trim() || activeResource.readOnly) return;
    const comment: ImageComment = {
      id: crypto.randomUUID(),
      x: pendingComment.x,
      y: pendingComment.y,
      text: commentText.trim(),
    };
    const current = latestEditorRef.current;
    const nextSnapshot: Snapshot = {
      ...snapshot(current),
      comments: [...current.comments, comment],
    };
    dirtyRef.current = true;
    setEditor({
      ...nextSnapshot,
      undo: [...current.undo, snapshot(current)].slice(-80),
      redo: [],
    });
    setPendingComment(null);
    setCommentText('');
    void persistEditorSnapshot(nextSnapshot).catch(cause => setError(String(cause)));
  }

  function saveEditedComment() {
    if (!editingCommentId || !editingCommentText.trim() || activeResource.readOnly) return;
    const nextText = editingCommentText.trim();
    const targetId = editingCommentId;
    const current = latestEditorRef.current;
    const nextSnapshot: Snapshot = {
      ...snapshot(current),
      comments: current.comments.map(comment =>
        comment.id === targetId ? { ...comment, text: nextText } : comment),
    };
    dirtyRef.current = true;
    setEditor({
      ...nextSnapshot,
      undo: [...current.undo, snapshot(current)].slice(-80),
      redo: [],
    });
    setEditingCommentId(null);
    setEditingCommentText('');
    void persistEditorSnapshot(nextSnapshot).catch(cause => setError(String(cause)));
  }

  function deleteComment(id: string) {
    if (activeResource.readOnly) return;
    const current = latestEditorRef.current;
    const nextSnapshot: Snapshot = {
      ...snapshot(current),
      comments: current.comments.filter(comment => comment.id !== id),
    };
    dirtyRef.current = true;
    setEditor({
      ...nextSnapshot,
      undo: [...current.undo, snapshot(current)].slice(-80),
      redo: [],
    });
    if (activeCommentId === id) setActiveCommentId(null);
    if (editingCommentId === id) {
      setEditingCommentId(null);
      setEditingCommentText('');
    }
    void persistEditorSnapshot(nextSnapshot).catch(cause => setError(String(cause)));
  }

  async function saveAnnotations() {
    if (busy !== null || activeResource.readOnly) return;
    const trimmed = annotationText.trim();
    const nextAnnotations: Annotation[] = pendingText && trimmed
      ? [
          ...editor.annotations,
          textAnnotation(pendingText, trimmed, annotationColor, effectiveStrokeWidth),
        ]
      : editor.annotations;
    const currentBaseline = annotationBaselineRef.current?.snapshot.annotations ?? [];
    if (annotationsEqual(nextAnnotations, currentBaseline)) return;
    setBusy('save-annotations');
    setError(null);
    dirtyRef.current = true;
    try {
      const nextComposite = nextAnnotations.length > 0
        ? await flattenImage(editor.baseSrc, nextAnnotations)
        : editor.baseSrc;
      const baseline = annotationBaselineRef.current;
      const nextSnapshot: Snapshot = {
        baseSrc: editor.baseSrc,
        compositeSrc: nextComposite,
        annotations: nextAnnotations,
        comments: editor.comments,
      };
      setEditor(current => ({
        ...nextSnapshot,
        undo: baseline
          ? [...baseline.undo, baseline.snapshot].slice(-80)
          : [...current.undo, snapshot(current)].slice(-80),
        redo: [],
      }));
      annotationBaselineRef.current = null;
      leaveMode();
      await persistEditorSnapshot(nextSnapshot);
      setNotice('已保存标注');
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function clearAllAnnotations() {
    if (busy !== null || activeResource.readOnly) return;
    setMenu(null);
    setError(null);
    skipTextBlurRef.current = true;
    setPendingText(null);
    setAnnotationText('');
    setSelectedAnnotation(null);
    setDraft(null);
    const current = latestEditorRef.current;
    if (!current.annotations.length) return;
    dirtyRef.current = true;
    if (mode === 'annotate') {
      mutate(state => ({
        ...state,
        compositeSrc: state.baseSrc,
        annotations: [],
      }));
      return;
    }
    setBusy('clear');
    try {
      const nextSnapshot: Snapshot = {
        baseSrc: current.baseSrc,
        compositeSrc: current.baseSrc,
        annotations: [],
        comments: current.comments,
      };
      setEditor({
        ...nextSnapshot,
        undo: [...current.undo, snapshot(current)].slice(-80),
        redo: [],
      });
      await persistEditorSnapshot(nextSnapshot);
      setNotice('已清空全部标注');
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function handleAddToComposer() {
    if (!onAddToComposer || busy !== null) return;
    setMenu(null);
    setBusy('composer');
    setError(null);
    try {
      const current = latestEditorRef.current;
      const trimmed = annotationText.trim();
      const nextAnnotations: Annotation[] = mode === 'annotate' && pendingText && trimmed
        ? [
            ...current.annotations,
            textAnnotation(pendingText, trimmed, annotationColor, effectiveStrokeWidth),
          ]
        : current.annotations;
      const rawComposite = nextAnnotations.length > 0
        ? await flattenImage(current.baseSrc, nextAnnotations)
        : (current.compositeSrc || current.baseSrc);
      const nextSnapshot: Snapshot = {
        baseSrc: current.baseSrc,
        compositeSrc: rawComposite,
        annotations: nextAnnotations,
        comments: current.comments,
      };
      if (mode === 'annotate') {
        dirtyRef.current = true;
        const baseline = annotationBaselineRef.current;
        setEditor({
          ...nextSnapshot,
          undo: baseline && !annotationsEqual(nextAnnotations, baseline.snapshot.annotations)
            ? [...baseline.undo, baseline.snapshot].slice(-80)
            : current.undo,
          redo: [],
        });
        annotationBaselineRef.current = null;
        leaveMode();
      }
      const fitted = await fitImageForComposer(rawComposite);
      const assetId = await persistEditorSnapshot(nextSnapshot, { allowCreateEmpty: true });
      const effectiveMetadata = assetMetadata ?? activeResource.metadata;
      const composerImage: ComposerImage = {
        id: activeResource.id,
        ...(assetId ? { assetId } : {}),
        name: downloadedImageName(activeResource.name, fitted.mimeType),
        mimeType: fitted.mimeType,
        data: fitted.data,
        dataUrl: fitted.dataUrl,
        baseDataUrl: current.baseSrc,
        annotations: nextAnnotations,
        comments: current.comments,
        metadata: effectiveMetadata,
      };
      await onAddToComposer(composerImage, {
        ...activeResource,
        ...(assetId ? { assetId } : {}),
        src: rawComposite,
        baseSrc: current.baseSrc,
        annotations: nextAnnotations,
        comments: current.comments,
        metadata: effectiveMetadata,
      });
      setNotice('已添加到输入区');
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function finalImage(preserveOriginal = true): Promise<{ src: string; resource: ImageViewerResource }> {
    const raw = editor.annotations.length === 0
      ? (preserveOriginal && /^data:image\/(?:png|jpeg);base64,/i.test(editor.baseSrc)
          ? editor.baseSrc
          : await flattenImage(editor.baseSrc, []))
      : await flattenImage(editor.baseSrc, editor.annotations);
    const src = await fitImageForExport(raw);
    return {
      src,
      resource: {
        ...activeResource,
        src,
        baseSrc: editor.baseSrc,
        annotations: editor.annotations,
        comments: editor.comments,
        metadata: assetMetadata ?? activeResource.metadata,
        mimeType: resourceMimeType(src, activeResource.mimeType),
      },
    };
  }

  async function exportImage<T>(
    action: (input: ImageExportPayload) => Promise<T>,
    successNotice?: string,
    preserveOriginal = true,
  ): Promise<T | undefined> {
    setMenu(null);
    setError(null);
    try {
      const { src, resource } = await finalImage(preserveOriginal);
      const result = await action({
        dataUrl: src,
        fileName: downloadedImageName(resource.name, resource.mimeType),
      });
      if (successNotice) setNotice(successNotice);
      return result;
    } catch (cause) {
      setError(String(cause));
      return undefined;
    }
  }

  async function saveImage() {
    const path = await exportImage(input => window.echora.saveImage(input));
    if (path) setNotice('图片已保存');
  }

  async function openImage() {
    await exportImage(input => window.echora.openImage(input));
  }

  async function revealImage() {
    await exportImage(input => window.echora.revealImage(input));
  }

  async function copyImage() {
    await exportImage(input => window.echora.copyImage(input), '图片已复制', false);
  }

  async function openSidePanel() {
    if (!onOpenSidePanel || busy !== null) return;
    setBusy('side');
    setError(null);
    try {
      const { src, resource } = await finalImage();
      const currentSnapshot: Snapshot = {
        baseSrc: editor.baseSrc || src,
        compositeSrc: editor.annotations.length > 0 ? src : (editor.compositeSrc || src),
        annotations: editor.annotations,
        comments: editor.comments,
      };
      const assetId = await persistEditorSnapshot(currentSnapshot, { allowCreateEmpty: true }).catch(() => null);
      onOpenSidePanel({
        ...resource,
        id: assetId ?? persistedAssetIdRef.current ?? activeResource.assetId ?? activeResource.id,
        ...(assetId ? { assetId } : persistedAssetIdRef.current ? { assetId: persistedAssetIdRef.current } : {}),
        lookupKey: activeResource.lookupKey,
        sessionId: activeResource.sessionId,
        readOnly: activeResource.readOnly,
      });
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(null);
    }
  }

  function startAnnotation() {
    if (activeResource.readOnly) return;
    setError(null);
    setMenu(null);
    setSelectedAnnotation(null);
    setActiveCommentId(null);
    setEditingCommentId(null);
    annotationBaselineRef.current = {
      snapshot: snapshot(editor),
      undo: editor.undo,
      redo: editor.redo,
    };
    setAnnotationTool('brush');
    setMode('annotate');
  }

  function dragToolbar(event: ReactPointerEvent<HTMLButtonElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    toolbarDrag.current = {
      x: event.clientX,
      y: event.clientY,
      offsetX: toolbarOffset.x,
      offsetY: toolbarOffset.y,
    };
  }

  function moveToolbar(event: ReactPointerEvent<HTMLButtonElement>) {
    if (!toolbarDrag.current) return;
    const element = toolbar.current;
    if (!element) return;
    const container = viewerRoot.current?.getBoundingClientRect() ?? element.parentElement!.getBoundingClientRect();
    const maxOffsetX = Math.max(0, (container.width - element.offsetWidth) / 2 - 16);
    const minOffsetY = -Math.max(0, container.height - element.offsetHeight - 72);
    const nextX = toolbarDrag.current.offsetX + event.clientX - toolbarDrag.current.x;
    const nextY = toolbarDrag.current.offsetY + event.clientY - toolbarDrag.current.y;
    setToolbarOffset({
      x: clamp(nextX, -maxOffsetX, maxOffsetX),
      y: clamp(nextY, minOffsetY, 16),
    });
  }

  function endToolbarDrag(event: ReactPointerEvent<HTMLButtonElement>) {
    toolbarDrag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }

  function moveToolbarWithKeyboard(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.key === 'Home') {
      event.preventDefault();
      setToolbarOffset({ x: 0, y: 0 });
      return;
    }
    const offset = event.key === 'ArrowLeft' ? { x: -8, y: 0 }
      : event.key === 'ArrowRight' ? { x: 8, y: 0 }
        : event.key === 'ArrowUp' ? { x: 0, y: -8 }
          : event.key === 'ArrowDown' ? { x: 0, y: 8 }
            : null;
    if (!offset) return;
    event.preventDefault();
    setToolbarOffset(current => ({ x: current.x + offset.x, y: current.y + offset.y }));
  }

  useEffect(() => {
    if (!active) return;
    const keydown = (event: KeyboardEvent) => {
      const target = event.target;
      const typing = target instanceof HTMLInputElement
        || target instanceof HTMLTextAreaElement
        || (target instanceof HTMLElement && target.isContentEditable);
      if (event.key === 'Escape') {
        event.preventDefault();
        close();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        if (mode === 'annotate' && hasAnnotationChanges) {
          void saveAnnotations();
        } else {
          void saveImage();
        }
        return;
      }
      if (typing) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'c') {
        event.preventDefault();
        void copyImage();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        redo();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'z') {
        event.preventDefault();
        undo();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && (event.key === '+' || event.key === '=')) {
        event.preventDefault();
        setZoom(current => clamp((fitZoom ? scale : current) * 1.1, 0.05, 8));
        setFitZoom(false);
        return;
      }
      if ((event.metaKey || event.ctrlKey) && event.key === '-') {
        event.preventDefault();
        setZoom(current => clamp((fitZoom ? scale : current) / 1.1, 0.05, 8));
        setFitZoom(false);
        return;
      }
      if (event.key === '0') {
        setFitZoom(true);
        setPan({ x: 0, y: 0 });
        return;
      }
      if (event.key === '1') {
        setZoom(1);
        setFitZoom(false);
        return;
      }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (busy !== null || activeResource.readOnly || mode !== 'annotate' || annotationTool !== 'select' || !selectedAnnotation) return;
        event.preventDefault();
        mutate(current => ({
          ...current,
          annotations: current.annotations.filter(annotation => annotation.id !== selectedAnnotation),
        }));
        setSelectedAnnotation(null);
      }
    };
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, [active, annotationTool, busy, close, editor, fitZoom, hasAnnotationChanges, mode, mutate, redo, scale, selectedAnnotation, undo]);

  const draftAnnotation = useMemo<Annotation | null>(() => {
    if (!draft || draft.kind === 'eraser') return null;
    if (draft.kind === 'stroke') {
      return {
        id: 'draft',
        kind: 'stroke',
        points: draft.points,
        color: annotationColor,
        width: effectiveStrokeWidth,
      };
    }
    const end = draft.points[1];
    if (!end) return null;
    return {
      id: 'draft',
      kind: 'shape',
      shape,
      start: draft.points[0]!,
      end,
      color: annotationColor,
      width: effectiveStrokeWidth,
    };
  }, [annotationColor, draft, effectiveStrokeWidth, shape]);

  const selectedBounds = useMemo(() => {
    if (mode !== 'annotate' || annotationTool !== 'select' || !selectedAnnotation) return null;
    const target = editor.annotations.find(annotation => annotation.id === selectedAnnotation);
    return target ? annotationBounds(target) : null;
  }, [annotationTool, editor.annotations, mode, selectedAnnotation]);

  const cursor = mode === 'annotate'
    ? annotationTool === 'select'
      ? (selectionDragRef.current ? 'grabbing' : 'default')
      : annotationTool === 'text'
        ? 'text'
        : 'crosshair'
    : mode === 'comment'
      ? 'crosshair'
      : panDrag.current
        ? 'grabbing'
        : 'grab';

  const selectionPad = 4 / Math.max(scale, 0.25);

  return (
    <section
      ref={viewerRoot}
      className={`image-viewer ${compact ? 'is-compact' : 'is-overlay'}`}
      role={compact ? 'region' : 'dialog'}
      aria-modal={compact ? undefined : true}
      aria-label="图片预览"
      tabIndex={compact ? undefined : -1}
      onKeyDown={(event) => {
        if (!compact) trapDialogTab(event, viewerRoot.current);
      }}
      onPointerDown={(event) => {
        if (event.target === event.currentTarget && mode === 'idle') onClose?.();
      }}
    >
      <h2 className="sr-only">图片预览</h2>
      <div className="image-viewer-layout">
        {mode === 'annotate' && (
          <VerticalSizeSlider
            label={annotationTool === 'text' ? '文字大小' : '笔画宽度'}
            min={2}
            max={32}
            value={annotationWidth}
            previewColor={annotationColor}
            onDragStart={handleSizeDragStart}
            onChange={handleSizeChange}
            onDragEnd={handleSizeDragEnd}
          />
        )}
        <div className="image-viewer-left-spacer" onClick={() => { if (mode === 'idle') onClose?.(); }} />
        <div
          className="image-viewer-stage"
          onWheel={onWheel}
          onPointerDown={(event) => {
            if (mode === 'idle') startPan(event as unknown as ReactPointerEvent<HTMLDivElement>);
          }}
          onPointerMove={(event) => {
            if (mode === 'idle') movePan(event as unknown as ReactPointerEvent<HTMLDivElement>);
          }}
          onPointerUp={(event) => {
            if (mode === 'idle') endPan(event as unknown as ReactPointerEvent<HTMLDivElement>);
          }}
          onPointerCancel={(event) => {
            if (mode === 'idle') endPan(event as unknown as ReactPointerEvent<HTMLDivElement>);
          }}
          onDoubleClick={(event) => {
            if (mode !== 'idle' || (event.target as Element).closest('button')) return;
            if (fitZoom) {
              setZoom(1);
              setFitZoom(false);
            } else {
              setFitZoom(true);
              setPan({ x: 0, y: 0 });
            }
          }}
        >
          <header className="image-viewer-header">
            <div className="image-viewer-popover-anchor">
              <button
                type="button"
                className="image-viewer-title image-viewer-action"
                aria-label={`${activeResource.name} 的文件操作`}
                aria-haspopup="menu"
                aria-expanded={menu === 'file'}
                onClick={() => setMenu(menu === 'file' ? null : 'file')}
              >
                <Icon name="image-viewer-headerFileIcon" size={16} />
                <span className="image-viewer-title-label">图像</span>
                <Icon name="image-viewer-headerChevron" size={16} />
              </button>
              {menu === 'file' && (
                <div className="image-viewer-menu image-viewer-file-menu" role="menu" aria-label="图像操作">
                  <div className="image-viewer-menu-file-row">
                    <Icon name="image-viewer-headerFileIcon" size={16} />
                    <span className="image-viewer-menu-heading">{activeResource.name}</span>
                  </div>
                  {assetMetadata && (
                    <div className="image-viewer-menu-metadata" aria-label="图片来源信息">
                      <div className="image-viewer-meta-row">
                        <span>设备</span>
                        <strong title={assetMetadata.device.id}>
                          {assetMetadata.device.name} ({assetMetadata.device.mode === 'local' ? '本机' : assetMetadata.device.id})
                        </strong>
                      </div>
                      {assetMetadata.worktree && (
                        <div className="image-viewer-meta-row">
                          <span>工作树</span>
                          <strong title={assetMetadata.worktree.rootPath ?? undefined}>
                            {assetMetadata.worktree.branch ?? 'HEAD'}
                            {assetMetadata.worktree.isWorktree ? ' · worktree' : ''}
                          </strong>
                        </div>
                      )}
                      {(assetMetadata.path || assetMetadata.sourceUrl || assetMetadata.cwd) && (
                        <div className="image-viewer-meta-row">
                          <span>路径</span>
                          <strong title={assetMetadata.sourceUrl ?? assetMetadata.path ?? assetMetadata.cwd ?? undefined}>
                            {assetMetadata.path ?? assetMetadata.sourceUrl ?? assetMetadata.cwd}
                          </strong>
                        </div>
                      )}
                      {(editor.annotations.length > 0 || editor.comments.length > 0) && (
                        <div className="image-viewer-meta-row">
                          <span>图层</span>
                          <strong>标注 {editor.annotations.length} · 评论 {editor.comments.length}</strong>
                        </div>
                      )}
                    </div>
                  )}
                  {(onAddToComposer || (!activeResource.readOnly && editor.annotations.length > 0)) && (
                    <span className="image-viewer-menu-separator" />
                  )}
                  {onAddToComposer && (
                    <button type="button" role="menuitem" disabled={busy !== null} onClick={() => void handleAddToComposer()}>
                      添加到输入区
                    </button>
                  )}
                  {!activeResource.readOnly && editor.annotations.length > 0 && (
                    <button type="button" role="menuitem" disabled={busy !== null} onClick={() => void clearAllAnnotations()}>
                      清空全部标注
                    </button>
                  )}
                </div>
              )}
            </div>
            <div className="image-viewer-header-actions">
              <div className="image-viewer-popover-anchor">
                <button
                  type="button"
                  className="image-viewer-pill image-viewer-zoom image-viewer-action"
                  aria-haspopup="menu"
                  aria-expanded={menu === 'zoom'}
                  aria-label={`缩放 ${displayedZoom}%`}
                  onClick={() => setMenu(menu === 'zoom' ? null : 'zoom')}
                >
                  <span>{displayedZoom}%</span>
                  <Icon name="image-viewer-zoomChevron" size={16} />
                </button>
                {menu === 'zoom' && (
                  <div className="image-viewer-menu image-viewer-zoom-menu" role="menu" aria-label="缩放">
                    {zoomOptions.map(option => (
                      <button type="button" role="menuitemradio" key={option}
                        aria-checked={!fitZoom && Math.abs(zoom - option) < 0.0001}
                        onClick={() => selectZoom(option)}>
                        <span>{Math.round(option * 100)}%</span>
                        {!fitZoom && Math.abs(zoom - option) < 0.0001 && <span className="image-viewer-menu-check">✓</span>}
                      </button>
                    ))}
                    <button type="button" role="menuitemradio" aria-checked={fitZoom} onClick={() => selectZoom('fit')}>
                      <span>缩放至适合窗口</span>
                      {fitZoom && <span className="image-viewer-menu-check">✓</span>}
                    </button>
                  </div>
                )}
              </div>
              <div className="image-viewer-popover-anchor">
                <span className="image-viewer-open-group image-viewer-action">
                  <button
                    type="button"
                    className="image-viewer-open"
                    aria-label="在默认应用中打开"
                    onClick={() => void openImage()}
                  >
                    <img
                      src={new URL('reference/icons/image-viewer-open.png', window.location.href).href}
                      alt=""
                    />
                    <span>打开</span>
                  </button>
                  <button
                    type="button"
                    className="image-viewer-open-chevron"
                    aria-label="打开选项菜单"
                    aria-haspopup="menu"
                    aria-expanded={menu === 'open'}
                    onClick={() => setMenu(menu === 'open' ? null : 'open')}
                  >
                    <Icon name="image-viewer-openMenu" size={20} />
                  </button>
                </span>
                {menu === 'open' && (
                  <div className="image-viewer-menu image-viewer-open-menu" role="menu" aria-label="打开选项">
                    <button type="button" role="menuitem" onClick={() => void openImage()}>在默认应用中打开</button>
                    <button type="button" role="menuitem" onClick={() => void revealImage()}>打开所在文件夹</button>
                    <span className="image-viewer-menu-separator" />
                    <button type="button" role="menuitem" onClick={() => void copyImage()}>复制图片</button>
                    <button type="button" role="menuitem" onClick={() => void saveImage()}>另存为…</button>
                    {onAddToComposer && (
                      <>
                        <span className="image-viewer-menu-separator" />
                        <button type="button" role="menuitem" disabled={busy !== null} onClick={() => void handleAddToComposer()}>
                          添加到输入区
                        </button>
                      </>
                    )}
                    {!activeResource.readOnly && editor.annotations.length > 0 && (
                      <button type="button" role="menuitem" disabled={busy !== null} onClick={() => void clearAllAnnotations()}>
                        清空全部标注
                      </button>
                    )}
                  </div>
                )}
              </div>
              <button
                type="button"
                className="image-viewer-pill image-viewer-round image-viewer-action"
                aria-label="下载"
                title="下载"
                onClick={() => void saveImage()}
              >
                <Icon name="image-viewer-download" size={16} />
              </button>
              {!compact && onOpenSidePanel && (
                <button
                  type="button"
                  className="image-viewer-pill image-viewer-side-open image-viewer-action"
                  aria-label="在侧面板中打开"
                  title="在侧面板中打开"
                  disabled={busy === 'side'}
                  onClick={() => void openSidePanel()}
                >
                  {busy === 'side'
                    ? <LoaderCircle className="spin" size={16} />
                    : <Icon name="image-viewer-sidePanel" size={16} />}
                  <span>在侧面板中打开</span>
                </button>
              )}
              {onClose && (
                <button
                  type="button"
                  className="image-viewer-pill image-viewer-round image-viewer-action"
                  aria-label="关闭查看器"
                  title="关闭查看器"
                  onClick={() => onClose?.()}
                >
                  <Icon name="image-viewer-close" size={16} />
                </button>
              )}
            </div>
          </header>
          <div className="image-viewer-canvas" ref={canvas}>
            {naturalSize && displaySrc && (
              <div
                ref={imageFrame}
                className="image-viewer-image-frame"
                style={{
                  width: naturalSize.width * scale,
                  height: naturalSize.height * scale,
                  transform: `translate(${pan.x}px, ${pan.y}px)`,
                  cursor,
                }}
                aria-label={activeResource.name}
              >
                <img
                  className="image-viewer-image"
                  src={displaySrc}
                  alt={activeResource.name}
                  draggable={false}
                />
                <svg
                  className="image-viewer-annotations"
                  viewBox={`0 0 ${naturalSize.width} ${naturalSize.height}`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {(mode === 'annotate'
                    ? [...editor.annotations, ...(draftAnnotation ? [draftAnnotation] : [])]
                    : []
                  ).map(annotation => {
                    if (annotation.kind === 'stroke') {
                      if (annotation.points.length === 1) {
                        const point = annotation.points[0]!;
                        return (
                          <circle
                            key={annotation.id}
                            cx={point.x}
                            cy={point.y}
                            r={annotation.width / 2}
                            fill={annotation.color}
                          />
                        );
                      }
                      return (
                        <polyline
                          key={annotation.id}
                          points={annotation.points.map(point => `${point.x},${point.y}`).join(' ')}
                          fill="none"
                          stroke={annotation.color}
                          strokeWidth={annotation.width}
                          strokeLinecap="round"
                          strokeLinejoin="round"
                        />
                      );
                    }
                    if (annotation.kind === 'text') {
                      return (
                        <text
                          key={annotation.id}
                          x={annotation.x}
                          y={annotation.y}
                          fill={annotation.color}
                          fontFamily="-apple-system, system-ui, sans-serif"
                          fontSize={annotation.width * 5}
                          fontWeight="600"
                          dominantBaseline="middle"
                        >
                          {annotation.text}
                        </text>
                      );
                    }
                    const common = {
                      fill: 'none',
                      stroke: annotation.color,
                      strokeWidth: annotation.width,
                      strokeLinecap: 'round' as const,
                      strokeLinejoin: 'round' as const,
                    };
                    if (annotation.shape === 'ellipse') {
                      return <ellipse key={annotation.id}
                        cx={(annotation.start.x + annotation.end.x) / 2}
                        cy={(annotation.start.y + annotation.end.y) / 2}
                        rx={Math.abs(annotation.end.x - annotation.start.x) / 2}
                        ry={Math.abs(annotation.end.y - annotation.start.y) / 2}
                        {...common} />;
                    }
                    if (annotation.shape === 'rectangle') {
                      const rectWidth = Math.abs(annotation.end.x - annotation.start.x);
                      const rectHeight = Math.abs(annotation.end.y - annotation.start.y);
                      return <rect key={annotation.id}
                        x={Math.min(annotation.start.x, annotation.end.x)}
                        y={Math.min(annotation.start.y, annotation.end.y)}
                        width={rectWidth}
                        height={rectHeight}
                        rx={rectangleCornerRadius(rectWidth, rectHeight, annotation.width)} {...common} />;
                    }
                    if (annotation.shape === 'line') {
                      return <line key={annotation.id} x1={annotation.start.x} y1={annotation.start.y}
                        x2={annotation.end.x} y2={annotation.end.y} {...common} />;
                    }
                    if (annotation.shape === 'triangle') {
                      return <polygon key={annotation.id}
                        points={trianglePoints(annotation.start, annotation.end)}
                        {...common} />;
                    }
                    if (annotation.shape === 'diamond') {
                      return <polygon key={annotation.id}
                        points={diamondPoints(annotation.start, annotation.end)}
                        {...common} />;
                    }
                    if (annotation.shape === 'star') {
                      return <polygon key={annotation.id}
                        points={starPoints(annotation.start, annotation.end)} {...common} />;
                    }
                    if (annotation.shape === 'heart') {
                      return <path key={annotation.id}
                        d={heartPath(annotation.start, annotation.end)} {...common} />;
                    }
                    const { left, right } = arrowHeadPoints(annotation.start, annotation.end);
                    return (
                      <g key={annotation.id} {...common}>
                        <line x1={annotation.start.x} y1={annotation.start.y} x2={annotation.end.x} y2={annotation.end.y} />
                        <line x1={left.x} y1={left.y} x2={annotation.end.x} y2={annotation.end.y} />
                        <line x1={right.x} y1={right.y} x2={annotation.end.x} y2={annotation.end.y} />
                      </g>
                    );
                  })}
                  {selectedBounds && (
                    <rect
                      className="image-viewer-selection-box"
                      x={selectedBounds.minX - selectionPad}
                      y={selectedBounds.minY - selectionPad}
                      width={Math.max(1, selectedBounds.maxX - selectedBounds.minX + selectionPad * 2)}
                      height={Math.max(1, selectedBounds.maxY - selectedBounds.minY + selectionPad * 2)}
                      fill="none"
                      stroke="#3b82f6"
                      strokeWidth={1.5}
                      strokeDasharray="4 3"
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                  {draft?.kind === 'eraser' && (
                    <polyline
                      className="image-viewer-annotation-eraser-trail"
                      points={draft.points.map(point => `${point.x},${point.y}`).join(' ')}
                      fill="none"
                      stroke="rgba(255, 255, 255, .45)"
                      strokeWidth={effectiveStrokeWidth * 1.5}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeDasharray="6 4"
                    />
                  )}
                </svg>
                <div
                  className="image-viewer-interaction-layer"
                  style={busy !== null ? { pointerEvents: 'none' } : undefined}
                  onPointerDown={(event) => {
                    if (mode === 'annotate') beginAnnotation(event);
                    else if (mode === 'comment') clickForComment(event);
                  }}
                  onPointerMove={(event) => {
                    if (mode === 'annotate') moveAnnotation(event);
                  }}
                  onPointerUp={(event) => {
                    if (mode === 'annotate') endAnnotation(event);
                  }}
                  onPointerCancel={(event) => {
                    if (mode === 'annotate') endAnnotation(event);
                  }}
                />
                {editor.comments.map((comment, index) => {
                  const flipped = comment.x / naturalSize.width > 0.65;
                  const isOpen = activeCommentId === comment.id;
                  const isEditing = editingCommentId === comment.id;
                  return (
                    <div key={comment.id}>
                      <button
                        type="button"
                        className={`image-viewer-comment-pin ${isOpen ? 'is-active' : ''}`}
                        aria-label={`评论 ${index + 1}: ${comment.text}`}
                        aria-expanded={isOpen}
                        title={comment.text}
                        style={{
                          left: `${(comment.x / naturalSize.width) * 100}%`,
                          top: `${(comment.y / naturalSize.height) * 100}%`,
                        }}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => {
                          event.stopPropagation();
                          setPendingComment(null);
                          setEditingCommentId(null);
                          setActiveCommentId(current => (current === comment.id ? null : comment.id));
                        }}
                      >
                        {index + 1}
                      </button>
                      {isOpen && (
                        <div
                          className={`image-viewer-comment-card ${flipped ? 'is-flipped' : ''}`}
                          style={{
                            left: `${(comment.x / naturalSize.width) * 100}%`,
                            top: `${(comment.y / naturalSize.height) * 100}%`,
                          }}
                          onPointerDown={(event) => event.stopPropagation()}
                        >
                          {isEditing ? (
                            <div className="image-viewer-comment-edit">
                              <input
                                aria-label="编辑评论"
                                value={editingCommentText}
                                autoFocus
                                onChange={event => setEditingCommentText(event.target.value)}
                                onKeyDown={(event) => {
                                  if (event.key === 'Escape') {
                                    event.preventDefault();
                                    setEditingCommentId(null);
                                    setEditingCommentText('');
                                  } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                                    event.preventDefault();
                                    saveEditedComment();
                                  }
                                }}
                              />
                              <button
                                type="button"
                                className="image-viewer-comment-action"
                                aria-label="保存评论"
                                disabled={!editingCommentText.trim()}
                                onClick={saveEditedComment}
                              >
                                <Check size={14} />
                              </button>
                              <button
                                type="button"
                                className="image-viewer-comment-action"
                                aria-label="取消编辑评论"
                                onClick={() => {
                                  setEditingCommentId(null);
                                  setEditingCommentText('');
                                }}
                              >
                                <X size={14} />
                              </button>
                            </div>
                          ) : (
                            <div className="image-viewer-comment-view">
                              <span className="image-viewer-comment-text">{comment.text}</span>
                              <button
                                type="button"
                                className="image-viewer-comment-action"
                                aria-label="编辑评论"
                                title="编辑评论"
                                disabled={activeResource.readOnly}
                                onClick={() => {
                                  setEditingCommentId(comment.id);
                                  setEditingCommentText(comment.text);
                                }}
                              >
                                <Pencil size={13} />
                              </button>
                              <button
                                type="button"
                                className="image-viewer-comment-action is-danger"
                                aria-label="删除评论"
                                title="删除评论"
                                disabled={activeResource.readOnly}
                                onClick={() => deleteComment(comment.id)}
                              >
                                <Trash2 size={13} />
                              </button>
                            </div>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })}
                {pendingComment && (
                  <>
                    <span
                      className="image-viewer-comment-pin is-draft"
                      style={{
                        left: `${(pendingComment.x / naturalSize.width) * 100}%`,
                        top: `${(pendingComment.y / naturalSize.height) * 100}%`,
                      }}
                    >
                      {editor.comments.length + 1}
                    </span>
                    <div
                      className={`image-viewer-comment-bubble ${pendingComment.x / naturalSize.width > 0.65 ? 'is-flipped' : ''}`}
                      style={{
                        left: `${(pendingComment.x / naturalSize.width) * 100}%`,
                        top: `${(pendingComment.y / naturalSize.height) * 100}%`,
                      }}
                      onPointerDown={(event) => event.stopPropagation()}
                    >
                      <input
                        ref={commentInput}
                        aria-label="添加评论"
                        placeholder="添加评论…"
                        value={commentText}
                        onChange={event => setCommentText(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                            event.preventDefault();
                            submitComment();
                          }
                        }}
                      />
                    </div>
                  </>
                )}
                {pendingText && (
                  <div
                    className={`image-viewer-text-bubble ${pendingText.x / naturalSize.width > 0.65 ? 'is-flipped' : ''}`}
                    style={{
                      left: `${(pendingText.x / naturalSize.width) * 100}%`,
                      top: `${(pendingText.y / naturalSize.height) * 100}%`,
                    }}
                  >
                    <input
                      ref={annotationInput}
                      aria-label="添加文本"
                      placeholder="添加文本…"
                      value={annotationText}
                      onChange={event => setAnnotationText(event.target.value)}
                      onBlur={() => {
                        if (skipTextBlurRef.current) {
                          skipTextBlurRef.current = false;
                          return;
                        }
                        commitPendingText();
                      }}
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          skipTextBlurRef.current = true;
                          setPendingText(null);
                          setAnnotationText('');
                        } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          commitPendingText();
                        }
                      }}
                    />
                  </div>
                )}
              </div>
            )}
            {!naturalSize && !loadFailed && (
              <div className="image-viewer-loading">
                <LoaderCircle className="spin" />
                {loadingAsset ? '正在加载图片…' : '正在加载图片…'}
              </div>
            )}
            {!naturalSize && loadFailed && (
              <div className="image-viewer-loading" role="alert">
                {error ?? '无法加载图片'}
              </div>
            )}
          </div>
          <div
            className="image-viewer-toolbar-wrap"
          >
            <div
              ref={toolbar}
              className={`image-viewer-toolbar ${mode === 'comment' ? 'is-comment' : ''}`}
              role="toolbar"
              aria-label="图像编辑工具"
              style={{ transform: `translate(${toolbarOffset.x}px, ${toolbarOffset.y}px)` }}
            >
              <button
                type="button"
                className="image-viewer-drag-handle"
                aria-label="移动工具栏"
                title="移动工具栏"
                aria-description="拖动或使用方向键移动。按 Home 键重置。"
                onPointerDown={dragToolbar}
                onPointerMove={moveToolbar}
                onPointerUp={endToolbarDrag}
                onPointerCancel={endToolbarDrag}
                onKeyDown={moveToolbarWithKeyboard}
              >
                <Icon name="image-viewer-drag" size={16} />
              </button>
              {mode === 'idle' && (
                <div className="image-viewer-toolbar-items">
                  <button
                    type="button"
                    className="image-viewer-tool"
                    title="标注"
                    disabled={activeResource.readOnly || !naturalSize}
                    onClick={startAnnotation}
                  >
                    <Icon name="image-viewer-annotateMenu" size={20} /><span>标注</span>
                  </button>
                  <button
                    type="button"
                    className="image-viewer-tool"
                    aria-label="添加评论"
                    title="添加评论"
                    disabled={activeResource.readOnly || !naturalSize}
                    onClick={() => { setMode('comment'); setMenu(null); }}
                  >
                    <Icon name="image-viewer-commentMenu" size={16} /><span>添加评论</span>
                  </button>
                  {onAddToComposer && (
                    editor.annotations.length > 0
                    || editor.comments.length > 0
                    || compact
                    || assetMetadata?.origin === 'browser'
                    || assetMetadata?.origin === 'mention'
                    || assetMetadata?.origin === 'workspace'
                  ) && (
                    <button
                      type="button"
                      className="image-viewer-tool image-viewer-tool-extra"
                      aria-label="添加到输入区"
                      title="添加到输入区"
                      disabled={busy !== null || !naturalSize}
                      onClick={() => void handleAddToComposer()}
                    >
                      <ImagePlus size={16} /><span>添加到输入区</span>
                    </button>
                  )}
                  {!activeResource.readOnly && editor.annotations.length > 0 && (
                    <button
                      type="button"
                      className="image-viewer-tool compact image-viewer-tool-clear"
                      aria-label="清空全部标注"
                      title="清空全部标注"
                      disabled={busy !== null}
                      onClick={() => void clearAllAnnotations()}
                    >
                      <Trash2 size={16} />
                    </button>
                  )}
                </div>
              )}
              {mode === 'annotate' && (
                <div className="image-viewer-toolbar-items annotation">
                  <IconButton icon="image-viewer-select" label="选择" pressed={annotationTool === 'select'} className="compact"
                    onClick={() => { setAnnotationTool('select'); setMenu(null); }} />
                  <IconButton icon="image-viewer-brush" label="画笔" pressed={annotationTool === 'brush'} className="compact"
                    onClick={() => { setAnnotationTool('brush'); setMenu(null); }} />
                  <IconButton icon="image-viewer-text" label="文本" pressed={annotationTool === 'text'} className="compact"
                    onClick={() => { setAnnotationTool('text'); setMenu(null); }} />
                  <div className="image-viewer-popover-anchor">
                    <button
                      type="button"
                      className={`image-viewer-tool compact image-viewer-menu-trigger ${annotationTool === 'shape' || menu === 'shapes' ? 'is-active' : ''}`}
                      aria-label="形状"
                      title="形状"
                      aria-haspopup="menu"
                      aria-expanded={menu === 'shapes'}
                      aria-pressed={annotationTool === 'shape'}
                      onClick={() => setMenu(menu === 'shapes' ? null : 'shapes')}
                    >
                      <Icon name="image-viewer-shape" size={20} />
                    </button>
                    {menu === 'shapes' && (
                      <div className="image-viewer-menu image-viewer-shapes" role="menu" aria-label="形状">
                        {shapeOptions.map(({ value, label }) => (
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={annotationTool === 'shape' && shape === value}
                            aria-label={label}
                            title={label}
                            key={value}
                            className={annotationTool === 'shape' && shape === value ? 'is-selected' : ''}
                            onClick={() => { setShape(value); setAnnotationTool('shape'); setMenu(null); }}
                          >
                            <ShapeIcon shape={value} />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <div className="image-viewer-popover-anchor">
                    <button
                      type="button"
                      className={`image-viewer-tool compact image-viewer-menu-trigger ${menu === 'colors' ? 'is-active' : ''}`}
                      aria-label="墨迹颜色"
                      title="墨迹颜色"
                      aria-haspopup="menu"
                      aria-expanded={menu === 'colors'}
                      onClick={() => setMenu(menu === 'colors' ? null : 'colors')}
                    >
                      <span className="image-viewer-color-dot" style={{ backgroundColor: annotationColor }} />
                    </button>
                    {menu === 'colors' && (
                      <div className="image-viewer-menu image-viewer-colors" role="menu" aria-label="墨迹颜色">
                        <label
                          className={`image-viewer-color-swatch is-wheel ${isCustomColor ? 'is-selected' : ''}`}
                          title="自定义颜色"
                        >
                          <input
                            type="color"
                            aria-label="自定义颜色"
                            value={annotationColor}
                            onChange={(event) => applyAnnotationColor(event.target.value, false)}
                          />
                        </label>
                        {presetColors.map(color => (
                          <button
                            type="button"
                            role="menuitemradio"
                            aria-checked={annotationColor.toLowerCase() === color}
                            key={color}
                            aria-label={`颜色 ${color}`}
                            className={`image-viewer-color-swatch ${annotationColor.toLowerCase() === color ? 'is-selected' : ''}`}
                            onClick={() => applyAnnotationColor(color, true)}
                          >
                            <span style={{ backgroundColor: color }} />
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                  <IconButton icon="image-viewer-annotationEraser" label="橡皮擦"
                    pressed={annotationTool === 'eraser'} className="compact"
                    onClick={() => { setAnnotationTool('eraser'); setMenu(null); }} />
                  <span className="image-viewer-toolbar-divider" aria-hidden="true" />
                  <IconButton icon="image-viewer-undo" label="撤销" className="compact" disabled={!canUndo} onClick={undo} />
                  <IconButton icon="image-viewer-redo" label="重做" className="compact" disabled={!editor.redo.length} onClick={redo} />
                  <button
                    type="button"
                    className="image-viewer-icon-button compact"
                    aria-label="清空全部标注"
                    title="清空全部标注"
                    disabled={!canClearAnnotations || busy !== null}
                    onClick={() => void clearAllAnnotations()}
                  >
                    <Trash2 size={17} />
                  </button>
                  <button
                    type="button"
                    className="image-viewer-send image-viewer-save"
                    disabled={!hasAnnotationChanges || busy !== null}
                    onClick={() => void saveAnnotations()}
                  >
                    Save
                  </button>
                  {onAddToComposer && (
                    <button
                      type="button"
                      className="image-viewer-icon-button compact"
                      aria-label="添加到输入区"
                      title="添加到输入区"
                      disabled={busy !== null}
                      onClick={() => void handleAddToComposer()}
                    >
                      <ImagePlus size={17} />
                    </button>
                  )}
                  <IconButton icon="image-viewer-cancelAnnotation" label="取消标注" className="compact"
                    onClick={cancelAnnotation} />
                </div>
              )}
              {mode === 'comment' && (
                <>
                  <span className="image-viewer-toolbar-hint">点击图像以添加评论</span>
                  <button type="button" className="image-viewer-send" disabled={!pendingComment || !commentText.trim()}
                    onClick={submitComment}>发送</button>
                  <IconButton icon="image-viewer-cancel" label="取消" className="compact" onClick={leaveMode} />
                </>
              )}
            </div>
          </div>
        </div>
      </div>
      {(notice || error) && (
        <div className={`image-viewer-toast ${error ? 'is-error' : ''}`} role={error ? 'alert' : 'status'}>
          {error ?? notice}
          {error && <button type="button" aria-label="关闭错误" onClick={() => setError(null)}><X size={12} /></button>}
        </div>
      )}
    </section>
  );
}
