import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { LoaderCircle, X } from 'lucide-react';
import { Icon } from './Icon';
import { trapDialogTab } from './focus';
import {
  arrowHeadPoints,
  diamondPoints,
  downloadedImageName,
  eraseImageArea,
  fitImageForExport,
  flattenImage,
  heartPath,
  removeBackground,
  resizeImageToAspect,
  starPoints,
  trianglePoints,
  type Annotation,
  type ImageComment,
  type ImagePoint,
} from './image-viewer-editor';
import { setImageViewerOverlayOpen, type ImageViewerResource } from './image-viewer-context';
import type { ImageExportPayload } from '../desktop/contracts.js';
import './image-viewer.css';

type ViewerMode = 'idle' | 'annotate' | 'comment' | 'erase';
type AnnotationTool = 'select' | 'brush' | 'text' | 'shape' | 'eraser';
type ShapeValue = 'line' | 'arrow' | 'rectangle' | 'ellipse' | 'triangle' | 'diamond' | 'star' | 'heart';
type Menu = 'file' | 'zoom' | 'open' | 'colors' | 'shapes' | 'resize' | null;

interface Snapshot {
  src: string;
  annotations: Annotation[];
  comments: ImageComment[];
}

interface EditorState extends Snapshot {
  undo: Snapshot[];
  redo: Snapshot[];
}

interface DraftStroke {
  kind: 'stroke' | 'shape';
  points: ImagePoint[];
}

const zoomOptions = [0.25, 0.5, 1, 1.5, 2] as const;
const resizeOptions = [
  { label: '正方形', detail: '1:1', aspect: 1 },
  { label: '竖向', detail: '3:4', aspect: 3 / 4 },
  { label: '故事版式', detail: '9:16', aspect: 9 / 16 },
  { label: '横向', detail: '4:3', aspect: 4 / 3 },
  { label: '宽屏', detail: '16:9', aspect: 16 / 9 },
] as const;
const annotationColors = ['#dc2626', '#f5b62e', '#39a85b', '#4f8fd8', '#ffffff', '#111111'];

function snapshot(editor: EditorState): Snapshot {
  return {
    src: editor.src,
    annotations: editor.annotations,
    comments: editor.comments,
  };
}

function initialEditor(resource: ImageViewerResource): EditorState {
  return {
    src: resource.src,
    annotations: [],
    comments: [],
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

export function ImageViewer({
  resource,
  compact = false,
  active = true,
  onClose,
  onOpenSidePanel,
  onResizeCompleted,
}: {
  resource: ImageViewerResource;
  compact?: boolean;
  active?: boolean;
  onClose?(): void;
  onOpenSidePanel?(resource: ImageViewerResource): void;
  onResizeCompleted?(resource: ImageViewerResource): void;
}) {
  const activeResource = resource;
  const requestKey = `${resource.id}:${resource.src.length}:${resource.src.slice(-24)}`;
  const [editor, setEditor] = useState<EditorState>(() => initialEditor(resource));
  const [mode, setMode] = useState<ViewerMode>('idle');
  const [annotationTool, setAnnotationTool] = useState<AnnotationTool>('brush');
  const [annotationColor, setAnnotationColor] = useState(annotationColors[0]!);
  const [annotationWidth, setAnnotationWidth] = useState(7);
  const [shape, setShape] = useState<ShapeValue>('rectangle');
  const [eraseWidth, setEraseWidth] = useState(70);
  const [menu, setMenu] = useState<Menu>(null);
  const [draft, setDraft] = useState<DraftStroke | null>(null);
  const [eraseStrokes, setEraseStrokes] = useState<ImagePoint[][]>([]);
  const [pendingComment, setPendingComment] = useState<ImagePoint | null>(null);
  const [commentText, setCommentText] = useState('');
  const [pendingText, setPendingText] = useState<ImagePoint | null>(null);
  const [annotationText, setAnnotationText] = useState('');
  const [selectedAnnotation, setSelectedAnnotation] = useState<string | null>(null);
  const [naturalSize, setNaturalSize] = useState<{ width: number; height: number } | null>(null);
  const [canvasSize, setCanvasSize] = useState({ width: 0, height: 0 });
  const [fitZoom, setFitZoom] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [toolbarOffset, setToolbarOffset] = useState({ x: 0, y: 0 });
  const [busy, setBusy] = useState<'remove-background' | 'resize' | 'side' | null>(null);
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
  const scale = fitZoom
    ? (naturalSize && canvasSize.width && canvasSize.height
      ? Math.min(1, canvasSize.width / naturalSize.width, canvasSize.height / naturalSize.height)
      : 0.85)
    : zoom;
  const displayedZoom = Math.max(1, Math.round(scale * 100));

  useEffect(() => {
    setEditor(initialEditor(resource));
    setMode('idle');
    setMenu(null);
    setPendingComment(null);
    setPendingText(null);
    setEraseStrokes([]);
    setDraft(null);
    setFitZoom(true);
    setPan({ x: 0, y: 0 });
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
    setNaturalSize(null);
    const image = new Image();
    image.onload = () => setNaturalSize({ width: image.naturalWidth, height: image.naturalHeight });
    image.onerror = () => setError('无法加载图片');
    image.src = editor.src;
    return () => {
      image.onload = null;
      image.onerror = null;
    };
  }, [editor.src]);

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
    requestAnimationFrame(() => annotationInput.current?.focus());
  }, [pendingText]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 2200);
    return () => clearTimeout(timer);
  }, [notice]);

  const mutate = useCallback((operation: (current: EditorState) => EditorState, record = true) => {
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
    setEditor((current) => {
      const previous = current.undo.at(-1);
      if (!previous) return current;
      return {
        ...previous,
        undo: current.undo.slice(0, -1),
        redo: [snapshot(current), ...current.redo].slice(0, 80),
      };
    });
    setDraft(null);
    setEraseStrokes([]);
  }, []);

  const redo = useCallback(() => {
    setEditor((current) => {
      const next = current.redo[0];
      if (!next) return current;
      return {
        ...next,
        undo: [...current.undo, snapshot(current)].slice(-80),
        redo: current.redo.slice(1),
      };
    });
  }, []);

  function leaveMode() {
    setDraft(null);
    setEraseStrokes([]);
    setPendingComment(null);
    setPendingText(null);
    setSelectedAnnotation(null);
    setMenu(null);
    setMode('idle');
  }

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
    if (pendingText) {
      setPendingText(null);
      setAnnotationText('');
      return;
    }
    if (mode !== 'idle') {
      leaveMode();
      return;
    }
    onClose?.();
  }, [menu, mode, onClose, pendingComment, pendingText]);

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
        void saveImage();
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
      if (event.metaKey && event.key.toLowerCase() === 'z') {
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
        if (!selectedAnnotation) return;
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
  }, [active, close, editor, fitZoom, mutate, redo, scale, selectedAnnotation, undo]);

  useEffect(() => {
    if (!menu) return;
    const pointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (target.closest('.image-viewer-menu, .image-viewer-action')) return;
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
    if (mode === 'annotate' || mode === 'comment' || mode === 'erase') return;
    if (!event.ctrlKey && !event.metaKey) return;
    event.preventDefault();
    const next = clamp(scale * (event.deltaY < 0 ? 1.08 : 0.92), 0.05, 2);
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
    if (target.closest('button, .image-viewer-menu, .image-viewer-toolbar')) return;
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

  function beginAnnotation(event: ReactPointerEvent<HTMLDivElement>) {
    if (!naturalSize || mode !== 'annotate') return;
    const point = pointInImage(event, naturalSize.width, naturalSize.height);
    setSelectedAnnotation(null);
    if (annotationTool === 'select') {
      const selected = [...editor.annotations].reverse().find(annotation => {
        if (annotation.kind === 'text') {
          const width = Math.max(annotation.width * 5, annotation.text.length * annotation.width * 3);
          return point.x >= annotation.x
            && point.x <= annotation.x + width
            && point.y >= annotation.y - annotation.width * 5
            && point.y <= annotation.y + annotation.width * 2;
        }
        if (annotation.kind === 'stroke') {
          return annotation.points.some(candidate =>
            Math.hypot(candidate.x - point.x, candidate.y - point.y) <= annotation.width * 2);
        }
        const minimumX = Math.min(annotation.start.x, annotation.end.x);
        const maximumX = Math.max(annotation.start.x, annotation.end.x);
        const minimumY = Math.min(annotation.start.y, annotation.end.y);
        const maximumY = Math.max(annotation.start.y, annotation.end.y);
        return point.x >= minimumX - annotation.width
          && point.x <= maximumX + annotation.width
          && point.y >= minimumY - annotation.width
          && point.y <= maximumY + annotation.width;
      });
      setSelectedAnnotation(selected?.id ?? null);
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
      kind: annotationTool === 'shape' ? 'shape' : 'stroke',
      points: [point],
    });
  }

  function moveAnnotation(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draft || !naturalSize) return;
    const point = pointInImage(event, naturalSize.width, naturalSize.height);
    setDraft(current => {
      if (!current) return current;
      if (current.kind === 'shape') return { ...current, points: [current.points[0]!, point] };
      return { ...current, points: [...current.points, point] };
    });
  }

  function endAnnotation(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draft) return;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    const completed = draft;
    setDraft(null);
    if (annotationTool === 'eraser') {
      const eraserPoints = completed.points;
      if (!eraserPoints.length) return;
      const threshold = annotationWidth * 2;
      const hitsAnnotation = (annotation: Annotation): boolean => {
        if (annotation.kind === 'text') {
          return eraserPoints.some(point =>
            Math.hypot(annotation.x - point.x, annotation.y - point.y) <= threshold);
        }
        const points = annotation.kind === 'stroke'
          ? annotation.points
          : [annotation.start, annotation.end];
        return points.some(point => eraserPoints.some((end, index) => {
          const start = index === 0 ? end : eraserPoints[index - 1]!;
          const dx = end.x - start.x;
          const dy = end.y - start.y;
          const lengthSquared = dx * dx + dy * dy;
          const ratio = lengthSquared === 0 ? 0 : clamp(
            ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared,
            0,
            1,
          );
          return Math.hypot(point.x - (start.x + ratio * dx), point.y - (start.y + ratio * dy)) < threshold;
        }));
      };
      if (!editor.annotations.some(hitsAnnotation)) return;
      mutate(current => ({
        ...current,
        annotations: current.annotations.filter(annotation => !hitsAnnotation(annotation)),
      }));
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
          width: annotationWidth,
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
        width: annotationWidth,
      }],
    }));
  }

  function clickForComment(event: ReactPointerEvent<HTMLDivElement>) {
    if (mode !== 'comment' || !naturalSize) return;
    if ((event.target as Element).closest('button, input, .image-viewer-comment-bubble')) return;
    const point = pointInImage(event, naturalSize.width, naturalSize.height);
    setPendingComment(point);
    setCommentText('');
  }

  function submitComment() {
    if (!pendingComment || !commentText.trim()) return;
    const comment = {
      id: crypto.randomUUID(),
      x: pendingComment.x,
      y: pendingComment.y,
      text: commentText.trim(),
    };
    mutate(current => ({
      ...current,
      comments: [...current.comments, comment],
    }));
    setPendingComment(null);
    setCommentText('');
  }

  function submitAnnotationText() {
    if (!pendingText || !annotationText.trim()) return;
    mutate(current => ({
      ...current,
      annotations: [...current.annotations, {
        id: crypto.randomUUID(),
        kind: 'text',
        x: pendingText.x,
        y: pendingText.y,
        text: annotationText.trim(),
        color: annotationColor,
        width: annotationWidth,
      }],
    }));
    setPendingText(null);
    setAnnotationText('');
  }

  function beginErase(event: ReactPointerEvent<HTMLDivElement>) {
    if (mode !== 'erase' || !naturalSize) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    const point = pointInImage(event, naturalSize.width, naturalSize.height);
    setEraseStrokes(current => [...current, [point]]);
  }

  function moveErase(event: ReactPointerEvent<HTMLDivElement>) {
    if (mode !== 'erase' || !naturalSize || !eraseStrokes.length) return;
    const point = pointInImage(event, naturalSize.width, naturalSize.height);
    setEraseStrokes(current => {
      if (!current.length) return current;
      const next = [...current];
      next[next.length - 1] = [...next[next.length - 1]!, point];
      return next;
    });
  }

  function endErase(event: ReactPointerEvent<HTMLDivElement>) {
    event.currentTarget.releasePointerCapture?.(event.pointerId);
  }

  async function applyErase() {
    if (!eraseStrokes.length) return;
    setError(null);
    try {
      const src = await eraseImageArea(
        editor.src,
        eraseStrokes,
        eraseWidth / Math.max(scale, 0.01),
      );
      mutate(current => ({ ...current, src }));
      leaveMode();
      setNotice('已移除涂抹区域');
    } catch (cause) {
      setError(String(cause));
    }
  }

  async function removeEditorBackground() {
    setError(null);
    setBusy('remove-background');
    try {
      const src = await removeBackground(editor.src);
      mutate(current => ({ ...current, src }));
      setNotice('已移除背景');
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function applyAspect(aspect: number) {
    setMenu(null);
    setBusy('resize');
    setError(null);
    try {
      const flattened = await flattenImage(editor.src, editor.annotations);
      const src = await resizeImageToAspect(flattened, aspect);
      mutate(current => ({ ...current, src, annotations: [] }));
      setFitZoom(true);
      setPan({ x: 0, y: 0 });
      if (onResizeCompleted) {
        onResizeCompleted({
          ...activeResource,
          src,
          mimeType: resourceMimeType(src, activeResource.mimeType),
        });
      } else {
        setNotice('已调整画幅');
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(null);
    }
  }

  async function finalImage(preserveOriginal = true): Promise<{ src: string; resource: ImageViewerResource }> {
    const raw = preserveOriginal
      && editor.annotations.length === 0
      && /^data:image\/(?:png|jpeg);base64,/i.test(editor.src)
      ? editor.src
      : await flattenImage(editor.src, editor.annotations);
    const src = await fitImageForExport(raw);
    return {
      src,
      resource: {
        ...activeResource,
        src,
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
    if (!onOpenSidePanel) return;
    setBusy('side');
    setError(null);
    try {
      const { resource } = await finalImage();
      onOpenSidePanel(resource);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setBusy(null);
    }
  }

  function startAnnotation() {
    setError(null);
    setMenu(null);
    setSelectedAnnotation(null);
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
    const bounds = element.parentElement!.getBoundingClientRect();
    const nextX = toolbarDrag.current.offsetX + event.clientX - toolbarDrag.current.x;
    const nextY = toolbarDrag.current.offsetY + event.clientY - toolbarDrag.current.y;
    setToolbarOffset({
      x: clamp(nextX, -bounds.width / 2, bounds.width / 2),
      y: clamp(nextY, -bounds.height, 0),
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

  const draftAnnotation = useMemo<Annotation | null>(() => {
    if (!draft) return null;
    if (draft.kind === 'stroke') {
      return {
        id: 'draft',
        kind: 'stroke',
        points: draft.points,
        color: annotationColor,
        width: annotationWidth,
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
      width: annotationWidth,
    };
  }, [annotationColor, annotationWidth, draft, shape]);

  const cursor = mode === 'annotate'
    ? annotationTool === 'select'
      ? 'default'
      : annotationTool === 'text'
        ? 'text'
        : 'crosshair'
    : mode === 'comment'
      ? 'crosshair'
      : mode === 'erase'
        ? 'none'
        : panDrag.current
          ? 'grabbing'
          : 'grab';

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
            <div className="image-viewer-header-actions">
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
          {(mode === 'annotate' || mode === 'erase') && (
            <label className="image-viewer-annotation-size">
              <input
                className="image-viewer-size-range"
                type="range"
                aria-label={mode === 'erase'
                  ? '画笔大小'
                  : annotationTool === 'text' ? '文字大小' : '笔画宽度'}
                min={mode === 'erase' ? 5 : 2}
                max={mode === 'erase' ? 130 : 24}
                value={mode === 'erase' ? eraseWidth : annotationWidth}
                onChange={event => {
                  const value = Number(event.target.value);
                  if (mode === 'erase') setEraseWidth(value);
                  else setAnnotationWidth(value);
                }}
              />
            </label>
          )}
          <div className="image-viewer-canvas" ref={canvas}>
            {naturalSize && (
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
                  src={editor.src}
                  alt={activeResource.name}
                  draggable={false}
                />
                <svg
                  className="image-viewer-annotations"
                  viewBox={`0 0 ${naturalSize.width} ${naturalSize.height}`}
                  preserveAspectRatio="none"
                  aria-hidden="true"
                >
                  {[...editor.annotations, ...(draftAnnotation ? [draftAnnotation] : [])].map(annotation => {
                    if (annotation.kind === 'stroke') {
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
                          pointerEvents={annotationTool === 'select' ? 'all' : 'none'}
                          onPointerDown={annotationTool === 'select'
                            ? (event) => {
                                event.stopPropagation();
                                setSelectedAnnotation(annotation.id);
                              }
                            : undefined}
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
                      return <rect key={annotation.id}
                        x={Math.min(annotation.start.x, annotation.end.x)}
                        y={Math.min(annotation.start.y, annotation.end.y)}
                        width={Math.abs(annotation.end.x - annotation.start.x)}
                        height={Math.abs(annotation.end.y - annotation.start.y)}
                        rx={annotation.width} {...common} />;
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
                  {eraseStrokes.map((points, index) => (
                    <polyline
                      key={`erase-${index}`}
                      points={points.map(point => `${point.x},${point.y}`).join(' ')}
                      fill="none"
                      stroke="rgba(255, 255, 255, .36)"
                      strokeWidth={eraseWidth / Math.max(scale, 0.01)}
                      strokeLinecap="round"
                      strokeLinejoin="round"
                      strokeDasharray="12 8"
                    />
                  ))}
                </svg>
                <div
                  className="image-viewer-interaction-layer"
                  onPointerDown={(event) => {
                    if (mode === 'annotate') beginAnnotation(event);
                    else if (mode === 'erase') beginErase(event);
                    else if (mode === 'comment') clickForComment(event);
                  }}
                  onPointerMove={(event) => {
                    if (mode === 'annotate') moveAnnotation(event);
                    else if (mode === 'erase') moveErase(event);
                  }}
                  onPointerUp={(event) => {
                    if (mode === 'annotate') endAnnotation(event);
                    else if (mode === 'erase') endErase(event);
                  }}
                  onPointerCancel={(event) => {
                    if (mode === 'annotate') endAnnotation(event);
                    else if (mode === 'erase') endErase(event);
                  }}
                />
                {editor.comments.map((comment, index) => (
                  <button
                    type="button"
                    key={comment.id}
                    className="image-viewer-comment-pin"
                    aria-label={`评论 ${index + 1}: ${comment.text}`}
                    title={comment.text}
                    style={{
                      left: `${(comment.x / naturalSize.width) * 100}%`,
                      top: `${(comment.y / naturalSize.height) * 100}%`,
                    }}
                  >
                    {index + 1}
                  </button>
                ))}
                {pendingComment && (
                  <>
                    <span
                      className="image-viewer-comment-pin is-draft"
                      style={{
                        left: `${(pendingComment.x / naturalSize.width) * 100}%`,
                        top: `${(pendingComment.y / naturalSize.height) * 100}%`,
                      }}
                    >+</span>
                    <div
                      className="image-viewer-comment-bubble"
                      style={{
                        left: `${(pendingComment.x / naturalSize.width) * 100}%`,
                        top: `${(pendingComment.y / naturalSize.height) * 100}%`,
                      }}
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
                    className="image-viewer-text-bubble"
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
                      onKeyDown={(event) => {
                        if (event.key === 'Escape') {
                          event.preventDefault();
                          setPendingText(null);
                          setAnnotationText('');
                        } else if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                          event.preventDefault();
                          submitAnnotationText();
                        }
                      }}
                    />
                  </div>
                )}
                {mode === 'erase' && eraseWidth > 0 && (
                  <span
                    className="image-viewer-brush-size"
                    aria-label="画笔大小"
                    style={{ width: 32, height: 32 }}
                  >
                    <span style={{ width: Math.max(6, eraseWidth / 4), height: Math.max(6, eraseWidth / 4) }} />
                  </span>
                )}
              </div>
            )}
            {!naturalSize && <div className="image-viewer-loading"><LoaderCircle className="spin" />正在加载图片…</div>}
          </div>
          <div
            className={`image-viewer-toolbar-wrap ${mode === 'comment' || mode === 'erase' ? 'is-working' : ''}`}
          >
            <div
              ref={toolbar}
              className={`image-viewer-toolbar ${mode === 'comment' ? 'is-comment' : mode === 'erase' ? 'is-erase' : ''}`}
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
                  <button type="button" className="image-viewer-tool" title="标注"
                    onClick={startAnnotation}>
                    <Icon name="image-viewer-annotateMenu" size={20} /><span>标注</span>
                  </button>
                  <button type="button" className="image-viewer-tool" aria-label="添加评论" title="添加评论"
                    onClick={() => { setMode('comment'); setMenu(null); }}>
                    <Icon name="image-viewer-commentMenu" size={16} /><span>添加评论</span>
                  </button>
                  <button type="button" className="image-viewer-tool" aria-label="移除背景" title="移除背景"
                    disabled={busy === 'remove-background'} onClick={() => void removeEditorBackground()}>
                    {busy === 'remove-background'
                      ? <LoaderCircle className="spin" size={16} />
                      : <Icon name="image-viewer-removeBackgroundMenu" size={16} />}
                    <span>移除背景</span>
                  </button>
                  <button type="button" className="image-viewer-tool" aria-label="擦除" title="擦除"
                    onClick={() => { setMode('erase'); setEraseStrokes([]); setMenu(null); }}>
                    <Icon name="image-viewer-eraseMenu" size={16} /><span>擦除</span>
                  </button>
                  <button type="button" className="image-viewer-tool" aria-label="调整大小" title="调整大小"
                    disabled={busy === 'resize'} aria-haspopup="menu" aria-expanded={menu === 'resize'}
                    onClick={() => setMenu(menu === 'resize' ? null : 'resize')}>
                    {busy === 'resize'
                      ? <LoaderCircle className="spin" size={16} />
                      : <Icon name="image-viewer-resizeMenu" size={20} />}
                    <span>调整大小</span>
                  </button>
                </div>
              )}
              {mode === 'annotate' && (
                <div className="image-viewer-toolbar-items annotation">
                  <IconButton icon="image-viewer-select" label="选择" pressed={annotationTool === 'select'} className="compact"
                    onClick={() => setAnnotationTool('select')} />
                  <IconButton icon="image-viewer-brush" label="画笔" pressed={annotationTool === 'brush'} className="compact"
                    onClick={() => setAnnotationTool('brush')} />
                  <IconButton icon="image-viewer-text" label="文本" pressed={annotationTool === 'text'} className="compact"
                    onClick={() => setAnnotationTool('text')} />
                  <button type="button" className="image-viewer-tool compact" aria-label="形状" title="形状"
                    aria-haspopup="dialog" aria-expanded={menu === 'shapes'}
                    onClick={() => setMenu(menu === 'shapes' ? null : 'shapes')}>
                    <Icon name="image-viewer-shape" size={20} />
                  </button>
                  <button type="button" className="image-viewer-tool compact" aria-label="墨迹颜色" title="墨迹颜色"
                    aria-haspopup="dialog" aria-expanded={menu === 'colors'}
                    onClick={() => setMenu(menu === 'colors' ? null : 'colors')}>
                    <span className="image-viewer-color-dot" style={{ backgroundColor: annotationColor }} />
                  </button>
                  <IconButton icon="image-viewer-annotationEraser" label="橡皮擦"
                    pressed={annotationTool === 'eraser'} className="compact"
                    onClick={() => setAnnotationTool('eraser')} />
                  <IconButton icon="image-viewer-undo" label="撤销" className="compact" disabled={!editor.undo.length} onClick={undo} />
                  <IconButton icon="image-viewer-redo" label="重做" className="compact" disabled={!editor.redo.length} onClick={redo} />
                  <IconButton icon="image-viewer-cancelAnnotation" label="取消标注" className="compact"
                    onClick={leaveMode} />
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
              {mode === 'erase' && (
                <>
                  <span className="image-viewer-toolbar-hint">在要移除的内容上涂抹</span>
                  <button type="button" className="image-viewer-send" disabled={!eraseStrokes.length}
                    onClick={() => void applyErase()}>发送</button>
                  <IconButton icon="image-viewer-cancel" label="取消" className="compact" onClick={leaveMode} />
                </>
              )}
            </div>
          </div>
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
          {menu === 'open' && (
            <div className="image-viewer-menu image-viewer-open-menu" role="menu" aria-label="打开选项">
              <button type="button" role="menuitem" onClick={() => void openImage()}>在默认应用中打开</button>
              <button type="button" role="menuitem" onClick={() => void revealImage()}>打开所在文件夹</button>
              <span className="image-viewer-menu-separator" />
              <button type="button" role="menuitem" onClick={() => void saveImage()}>另存为…</button>
            </div>
          )}
          {menu === 'file' && (
            <div className="image-viewer-menu image-viewer-file-menu" role="menu" aria-label="图像操作">
              <span className="image-viewer-menu-heading">{activeResource.name}</span>
            </div>
          )}
          {menu === 'resize' && (
            <div className="image-viewer-menu image-viewer-resize-menu" role="menu" aria-label="调整大小">
              {resizeOptions.map(option => (
                <button type="button" role="menuitem" key={option.detail}
                  onClick={() => void applyAspect(option.aspect)}>
                  <span>{option.label}</span><small>{option.detail}</small>
                </button>
              ))}
            </div>
          )}
          {menu === 'colors' && (
            <div className="image-viewer-menu image-viewer-colors" role="menu" aria-label="墨迹颜色">
              {annotationColors.map(color => (
                <button type="button" role="menuitemradio" aria-checked={annotationColor === color} key={color}
                  aria-label={`颜色 ${color}`} onClick={() => { setAnnotationColor(color); setMenu(null); }}>
                  <span style={{ backgroundColor: color }} />
                </button>
              ))}
            </div>
          )}
          {menu === 'shapes' && (
            <div className="image-viewer-menu image-viewer-shapes" role="menu" aria-label="形状">
              {[
                ['line', '直线'],
                ['arrow', '箭头'],
                ['rectangle', '矩形'],
                ['ellipse', '椭圆'],
                ['triangle', '三角形'],
                ['diamond', '菱形'],
                ['star', '星形'],
                ['heart', '心形'],
              ].map(([value, label]) => (
                <button type="button" role="menuitemradio" aria-checked={shape === value} key={value}
                  onClick={() => { setShape(value as ShapeValue); setAnnotationTool('shape'); setMenu(null); }}>
                  {label}
                </button>
              ))}
            </div>
          )}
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
