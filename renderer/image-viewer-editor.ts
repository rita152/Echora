import type { ImageAnnotation, ImageComment, ImagePoint } from '../src/domain.js';
import type { SupportedImageMimeType } from './model.js';

export type { ImageAnnotation, ImageComment, ImagePoint };
export type Annotation = ImageAnnotation;

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error('无法读取图片'));
    image.src = src;
  });
}

function imageName(name: string, extension: string): string {
  const stem = name.replace(/\.[^.]+$/, '') || 'image';
  return `${stem}.${extension}`;
}

export function downloadedImageName(name: string, mimeType: string): string {
  return imageName(name, mimeType === 'image/jpeg' ? 'jpg' : 'png');
}

function escapeXml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function arrowHeadPoints(
  start: ImagePoint,
  end: ImagePoint,
): { left: ImagePoint; right: ImagePoint } {
  const angle = Math.atan2(end.y - start.y, end.x - start.x);
  const head = Math.max(10, Math.hypot(end.x - start.x, end.y - start.y) * 0.12);
  return {
    left: {
      x: end.x - head * Math.cos(angle - Math.PI / 6),
      y: end.y - head * Math.sin(angle - Math.PI / 6),
    },
    right: {
      x: end.x - head * Math.cos(angle + Math.PI / 6),
      y: end.y - head * Math.sin(angle + Math.PI / 6),
    },
  };
}

function arrowPath(start: ImagePoint, end: ImagePoint): string {
  const { left, right } = arrowHeadPoints(start, end);
  return `<line x1="${start.x}" y1="${start.y}" x2="${end.x}" y2="${end.y}"/>`
    + `<line x1="${left.x}" y1="${left.y}" x2="${end.x}" y2="${end.y}"/>`
    + `<line x1="${right.x}" y1="${right.y}" x2="${end.x}" y2="${end.y}"/>`;
}

export function starVertices(start: ImagePoint, end: ImagePoint): ImagePoint[] {
  const cx = (start.x + end.x) / 2;
  const cy = (start.y + end.y) / 2;
  const radiusX = Math.abs(end.x - start.x) / 2;
  const radiusY = Math.abs(end.y - start.y) / 2;
  return Array.from({ length: 10 }, (_, index) => {
    const angle = -Math.PI / 2 + index * Math.PI / 5;
    const ratio = index % 2 === 0 ? 1 : 0.42;
    return {
      x: cx + Math.cos(angle) * radiusX * ratio,
      y: cy + Math.sin(angle) * radiusY * ratio,
    };
  });
}

export function starPoints(start: ImagePoint, end: ImagePoint): string {
  return starVertices(start, end).map(point => `${point.x},${point.y}`).join(' ');
}

export function triangleVertices(start: ImagePoint, end: ImagePoint): [ImagePoint, ImagePoint, ImagePoint] {
  const left = Math.min(start.x, end.x);
  const right = Math.max(start.x, end.x);
  const top = Math.min(start.y, end.y);
  const bottom = Math.max(start.y, end.y);
  return [
    { x: (left + right) / 2, y: top },
    { x: right, y: bottom },
    { x: left, y: bottom },
  ];
}

export function trianglePoints(start: ImagePoint, end: ImagePoint): string {
  return triangleVertices(start, end).map(point => `${point.x},${point.y}`).join(' ');
}

export function diamondVertices(start: ImagePoint, end: ImagePoint): [ImagePoint, ImagePoint, ImagePoint, ImagePoint] {
  const cx = (start.x + end.x) / 2;
  const cy = (start.y + end.y) / 2;
  return [
    { x: cx, y: start.y },
    { x: end.x, y: cy },
    { x: cx, y: end.y },
    { x: start.x, y: cy },
  ];
}

export function diamondPoints(start: ImagePoint, end: ImagePoint): string {
  return diamondVertices(start, end).map(point => `${point.x},${point.y}`).join(' ');
}

function heartBeziers(start: ImagePoint, end: ImagePoint): Array<[ImagePoint, ImagePoint, ImagePoint, ImagePoint]> {
  const left = Math.min(start.x, end.x);
  const right = Math.max(start.x, end.x);
  const top = Math.min(start.y, end.y);
  const bottom = Math.max(start.y, end.y);
  const width = right - left;
  const height = bottom - top;
  const centerX = (left + right) / 2;
  const p0 = { x: centerX, y: bottom };
  const p1 = { x: left + width * 0.22, y: top + height * 0.22 };
  const p2 = { x: centerX, y: top + height * 0.44 };
  const p3 = { x: right - width * 0.22, y: top + height * 0.22 };
  return [
    [p0, { x: left - width * 0.12, y: bottom - height * 0.38 }, { x: left, y: top + height * 0.22 }, p1],
    [p1, { x: left + width * 0.38, y: top + height * 0.22 }, { x: centerX, y: top + height * 0.34 }, p2],
    [p2, { x: centerX, y: top + height * 0.34 }, { x: right - width * 0.38, y: top + height * 0.22 }, p3],
    [p3, { x: right, y: top + height * 0.22 }, { x: right + width * 0.12, y: bottom - height * 0.38 }, p0],
  ];
}

export function heartPath(start: ImagePoint, end: ImagePoint): string {
  const curves = heartBeziers(start, end);
  const first = curves[0]![0];
  const segments = curves.map(([, c1, c2, target]) =>
    `C ${c1.x} ${c1.y}, ${c2.x} ${c2.y}, ${target.x} ${target.y}`);
  return `M ${first.x} ${first.y} ${segments.join(' ')} Z`;
}

function cubicBezierPoint(
  p0: ImagePoint,
  c1: ImagePoint,
  c2: ImagePoint,
  p3: ImagePoint,
  t: number,
): ImagePoint {
  const mt = 1 - t;
  const mt2 = mt * mt;
  const t2 = t * t;
  return {
    x: mt2 * mt * p0.x + 3 * mt2 * t * c1.x + 3 * mt * t2 * c2.x + t2 * t * p3.x,
    y: mt2 * mt * p0.y + 3 * mt2 * t * c1.y + 3 * mt * t2 * c2.y + t2 * t * p3.y,
  };
}

function closedSegments(vertices: readonly ImagePoint[]): Array<[ImagePoint, ImagePoint]> {
  return vertices.map((point, index) => [point, vertices[(index + 1) % vertices.length]!]);
}

function shapeBoundarySegments(
  shape: Extract<Annotation, { kind: 'shape' }>['shape'],
  start: ImagePoint,
  end: ImagePoint,
): Array<[ImagePoint, ImagePoint]> {
  if (shape === 'line') return [[start, end]];
  if (shape === 'arrow') {
    const { left, right } = arrowHeadPoints(start, end);
    return [[start, end], [left, end], [right, end]];
  }
  if (shape === 'rectangle') {
    const minX = Math.min(start.x, end.x);
    const maxX = Math.max(start.x, end.x);
    const minY = Math.min(start.y, end.y);
    const maxY = Math.max(start.y, end.y);
    return closedSegments([
      { x: minX, y: minY },
      { x: maxX, y: minY },
      { x: maxX, y: maxY },
      { x: minX, y: maxY },
    ]);
  }
  if (shape === 'triangle') return closedSegments(triangleVertices(start, end));
  if (shape === 'diamond') return closedSegments(diamondVertices(start, end));
  if (shape === 'star') return closedSegments(starVertices(start, end));
  if (shape === 'ellipse') {
    const cx = (start.x + end.x) / 2;
    const cy = (start.y + end.y) / 2;
    const rx = Math.abs(end.x - start.x) / 2;
    const ry = Math.abs(end.y - start.y) / 2;
    const steps = 32;
    const vertices = Array.from({ length: steps }, (_, index) => {
      const angle = (index / steps) * Math.PI * 2;
      return { x: cx + Math.cos(angle) * rx, y: cy + Math.sin(angle) * ry };
    });
    return closedSegments(vertices);
  }
  const points: ImagePoint[] = [];
  for (const [p0, c1, c2, p3] of heartBeziers(start, end)) {
    for (let step = 0; step < 10; step++) {
      points.push(cubicBezierPoint(p0, c1, c2, p3, step / 10));
    }
  }
  return closedSegments(points);
}

let textMeasureContext: CanvasRenderingContext2D | null | undefined;
const textWidthCache = new Map<string, number>();

function estimateTextWidth(text: string, fontSize: number): number {
  const key = `${fontSize}\u0000${text}`;
  const cached = textWidthCache.get(key);
  if (cached !== undefined) return cached;

  let width: number | null = null;
  if (typeof document !== 'undefined') {
    try {
      if (textMeasureContext === undefined) {
        textMeasureContext = document.createElement('canvas').getContext('2d');
      }
      if (textMeasureContext) {
        textMeasureContext.font = `600 ${fontSize}px -apple-system, system-ui, sans-serif`;
        const measured = textMeasureContext.measureText(text).width;
        if (Number.isFinite(measured)) width = measured;
      }
    } catch {
      textMeasureContext = null;
    }
  }
  if (width === null) {
    width = 0;
    for (const ch of text) {
      width += ch.charCodeAt(0) > 0xff ? fontSize : fontSize * 0.6;
    }
  }

  width = Math.max(fontSize * 0.8, width);
  if (textWidthCache.size >= 512) textWidthCache.clear();
  textWidthCache.set(key, width);
  return width;
}

function pointsBounds(points: readonly ImagePoint[]): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (const point of points) {
    if (point.x < minX) minX = point.x;
    if (point.y < minY) minY = point.y;
    if (point.x > maxX) maxX = point.x;
    if (point.y > maxY) maxY = point.y;
  }
  return { minX, minY, maxX, maxY };
}

export function annotationBounds(annotation: Annotation): {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
} {
  if (annotation.kind === 'text') {
    const fontSize = annotation.width * 5;
    const width = estimateTextWidth(annotation.text, fontSize);
    return {
      minX: annotation.x,
      minY: annotation.y - fontSize * 0.55,
      maxX: annotation.x + width,
      maxY: annotation.y + fontSize * 0.55,
    };
  }
  const pad = annotation.width / 2;
  if (annotation.kind === 'stroke') {
    const bounds = pointsBounds(annotation.points);
    return {
      minX: bounds.minX - pad,
      minY: bounds.minY - pad,
      maxX: bounds.maxX + pad,
      maxY: bounds.maxY + pad,
    };
  }
  const points = [annotation.start, annotation.end];
  if (annotation.shape === 'arrow') {
    const { left, right } = arrowHeadPoints(annotation.start, annotation.end);
    points.push(left, right);
  }
  const bounds = pointsBounds(points);
  return {
    minX: bounds.minX - pad,
    minY: bounds.minY - pad,
    maxX: bounds.maxX + pad,
    maxY: bounds.maxY + pad,
  };
}

function pointToSegmentDistance(point: ImagePoint, start: ImagePoint, end: ImagePoint): number {
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared === 0) return Math.hypot(point.x - start.x, point.y - start.y);
  const ratio = Math.min(1, Math.max(0, ((point.x - start.x) * dx + (point.y - start.y) * dy) / lengthSquared));
  return Math.hypot(point.x - (start.x + ratio * dx), point.y - (start.y + ratio * dy));
}

function orient(a: ImagePoint, b: ImagePoint, c: ImagePoint): number {
  return (b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x);
}

function onSegment(a: ImagePoint, b: ImagePoint, p: ImagePoint): boolean {
  return p.x >= Math.min(a.x, b.x) - 1e-6
    && p.x <= Math.max(a.x, b.x) + 1e-6
    && p.y >= Math.min(a.y, b.y) - 1e-6
    && p.y <= Math.max(a.y, b.y) + 1e-6;
}

function segmentsIntersect(a1: ImagePoint, a2: ImagePoint, b1: ImagePoint, b2: ImagePoint): boolean {
  const d1 = orient(b1, b2, a1);
  const d2 = orient(b1, b2, a2);
  const d3 = orient(a1, a2, b1);
  const d4 = orient(a1, a2, b2);
  if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
  if (Math.abs(d1) < 1e-6 && onSegment(b1, b2, a1)) return true;
  if (Math.abs(d2) < 1e-6 && onSegment(b1, b2, a2)) return true;
  if (Math.abs(d3) < 1e-6 && onSegment(a1, a2, b1)) return true;
  if (Math.abs(d4) < 1e-6 && onSegment(a1, a2, b2)) return true;
  return false;
}

function segmentToSegmentDistance(a1: ImagePoint, a2: ImagePoint, b1: ImagePoint, b2: ImagePoint): number {
  if (segmentsIntersect(a1, a2, b1, b2)) return 0;
  return Math.min(
    pointToSegmentDistance(a1, b1, b2),
    pointToSegmentDistance(a2, b1, b2),
    pointToSegmentDistance(b1, a1, a2),
    pointToSegmentDistance(b2, a1, a2),
  );
}

function pointInBounds(
  point: ImagePoint,
  bounds: { minX: number; minY: number; maxX: number; maxY: number },
  padding = 0,
): boolean {
  return point.x >= bounds.minX - padding
    && point.x <= bounds.maxX + padding
    && point.y >= bounds.minY - padding
    && point.y <= bounds.maxY + padding;
}

export function hitTestAnnotation(
  annotation: Annotation,
  point: ImagePoint,
  tolerance = 8,
): boolean {
  const threshold = Math.max(tolerance, annotation.width * 1.25);
  if (annotation.kind === 'text') {
    return pointInBounds(point, annotationBounds(annotation), tolerance);
  }
  if (annotation.kind === 'stroke') {
    const { points } = annotation;
    if (!points.length) return false;
    if (points.length === 1) return Math.hypot(points[0]!.x - point.x, points[0]!.y - point.y) <= threshold;
    for (let index = 1; index < points.length; index++) {
      if (pointToSegmentDistance(point, points[index - 1]!, points[index]!) <= threshold) return true;
    }
    return false;
  }
  const segments = shapeBoundarySegments(annotation.shape, annotation.start, annotation.end);
  if (segments.some(([s, e]) => pointToSegmentDistance(point, s, e) <= threshold)) return true;
  if (annotation.shape === 'line' || annotation.shape === 'arrow') return false;
  return pointInBounds(point, annotationBounds(annotation));
}

export function hitTestAnnotationBoundary(
  annotation: Annotation,
  point: ImagePoint,
  tolerance = 8,
): boolean {
  const threshold = Math.max(tolerance, annotation.width * 1.25);
  if (annotation.kind === 'text' || annotation.kind === 'stroke') {
    return hitTestAnnotation(annotation, point, tolerance);
  }
  const segments = shapeBoundarySegments(annotation.shape, annotation.start, annotation.end);
  return segments.some(([s, e]) => pointToSegmentDistance(point, s, e) <= threshold);
}

function polylineSegments(points: readonly ImagePoint[]): Array<[ImagePoint, ImagePoint]> {
  return points.length === 1
    ? [[points[0]!, points[0]!]]
    : points.slice(1).map((point, index) => [points[index]!, point]);
}

export function eraserHitsAnnotation(
  annotation: Annotation,
  eraserPoints: readonly ImagePoint[],
  threshold: number,
): boolean {
  if (!eraserPoints.length) return false;
  const eraserSegments = polylineSegments(eraserPoints);
  if (annotation.kind === 'text') {
    const bounds = annotationBounds(annotation);
    const boxEdges: Array<[ImagePoint, ImagePoint]> = [
      [{ x: bounds.minX, y: bounds.minY }, { x: bounds.maxX, y: bounds.minY }],
      [{ x: bounds.maxX, y: bounds.minY }, { x: bounds.maxX, y: bounds.maxY }],
      [{ x: bounds.maxX, y: bounds.maxY }, { x: bounds.minX, y: bounds.maxY }],
      [{ x: bounds.minX, y: bounds.maxY }, { x: bounds.minX, y: bounds.minY }],
    ];
    return eraserSegments.some(([s, e]) =>
      pointInBounds(s, bounds, threshold)
      || pointInBounds(e, bounds, threshold)
      || boxEdges.some(([b1, b2]) => segmentToSegmentDistance(s, e, b1, b2) <= threshold));
  }
  const effectiveThreshold = threshold + annotation.width / 2;
  if (annotation.kind === 'stroke') {
    const { points } = annotation;
    if (!points.length) return false;
    const strokeSegments = polylineSegments(points);
    return eraserSegments.some(([s1, e1]) =>
      strokeSegments.some(([s2, e2]) => segmentToSegmentDistance(s1, e1, s2, e2) <= effectiveThreshold));
  }
  const shapeSegments = shapeBoundarySegments(annotation.shape, annotation.start, annotation.end);
  return eraserSegments.some(([s1, e1]) =>
    shapeSegments.some(([s2, e2]) => segmentToSegmentDistance(s1, e1, s2, e2) <= effectiveThreshold));
}

export function translateAnnotation(annotation: Annotation, dx: number, dy: number): Annotation {
  if (annotation.kind === 'stroke') {
    return {
      ...annotation,
      points: annotation.points.map(point => ({ x: point.x + dx, y: point.y + dy })),
    };
  }
  if (annotation.kind === 'text') {
    return { ...annotation, x: annotation.x + dx, y: annotation.y + dy };
  }
  return {
    ...annotation,
    start: { x: annotation.start.x + dx, y: annotation.start.y + dy },
    end: { x: annotation.end.x + dx, y: annotation.end.y + dy },
  };
}

export function rectangleCornerRadius(width: number, height: number, strokeWidth: number): number {
  return Math.min(strokeWidth, Math.min(width, height) / 4);
}

export function annotationsSvg(annotations: readonly Annotation[], width: number, height: number): string {
  const body = annotations.map((annotation) => {
    if (annotation.kind === 'stroke') {
      if (annotation.points.length === 1) {
        const point = annotation.points[0]!;
        return `<circle cx="${point.x}" cy="${point.y}" r="${annotation.width / 2}" fill="${annotation.color}"/>`;
      }
      const points = annotation.points.map(point => `${point.x},${point.y}`).join(' ');
      return `<polyline points="${points}" fill="none" stroke="${annotation.color}" stroke-width="${annotation.width}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    if (annotation.kind === 'text') {
      return `<text x="${annotation.x}" y="${annotation.y}" fill="${annotation.color}" font-family="-apple-system, system-ui, sans-serif" font-size="${annotation.width * 5}" font-weight="600" dominant-baseline="middle">${escapeXml(annotation.text)}</text>`;
    }
    const { start, end, color, width: strokeWidth } = annotation;
    if (annotation.shape === 'ellipse') {
      const cx = (start.x + end.x) / 2;
      const cy = (start.y + end.y) / 2;
      return `<ellipse cx="${cx}" cy="${cy}" rx="${Math.abs(end.x - start.x) / 2}" ry="${Math.abs(end.y - start.y) / 2}" fill="none" stroke="${color}" stroke-width="${strokeWidth}"/>`;
    }
    if (annotation.shape === 'rectangle') {
      const rectWidth = Math.abs(end.x - start.x);
      const rectHeight = Math.abs(end.y - start.y);
      const rx = rectangleCornerRadius(rectWidth, rectHeight, strokeWidth);
      return `<rect x="${Math.min(start.x, end.x)}" y="${Math.min(start.y, end.y)}" width="${rectWidth}" height="${rectHeight}" rx="${rx}" fill="none" stroke="${color}" stroke-width="${strokeWidth}"/>`;
    }
    if (annotation.shape === 'line') {
      return `<line x1="${start.x}" y1="${start.y}" x2="${end.x}" y2="${end.y}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round"/>`;
    }
    if (annotation.shape === 'triangle') {
      return `<polygon points="${trianglePoints(start, end)}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linejoin="round"/>`;
    }
    if (annotation.shape === 'diamond') {
      return `<polygon points="${diamondPoints(start, end)}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linejoin="round"/>`;
    }
    if (annotation.shape === 'star') {
      return `<polygon points="${starPoints(start, end)}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linejoin="round"/>`;
    }
    if (annotation.shape === 'heart') {
      return `<path d="${heartPath(start, end)}" fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linejoin="round"/>`;
    }
    return `<g fill="none" stroke="${color}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round">${arrowPath(start, end)}</g>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`;
}

const maximumExportDataUrlLength = 48 * 1024 * 1024 - 1024;

export async function fitImageForExport(src: string): Promise<string> {
  if (src.length <= maximumExportDataUrlLength) return src;
  const image = await loadImage(src);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('无法创建图片画布');
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  let opaque = true;
  for (let index = 3; index < pixels.length; index += 4) {
    if (pixels[index] !== 255) { opaque = false; break; }
  }
  if (opaque) {
    const jpeg = canvas.toDataURL('image/jpeg', 0.92);
    if (jpeg.length <= maximumExportDataUrlLength) return jpeg;
  }
  let width = canvas.width;
  let height = canvas.height;
  for (;;) {
    width = Math.max(1, Math.floor(width * 0.9));
    height = Math.max(1, Math.floor(height * 0.9));
    const scaled = document.createElement('canvas');
    scaled.width = width;
    scaled.height = height;
    const scaledContext = scaled.getContext('2d');
    if (!scaledContext) throw new Error('无法创建图片画布');
    scaledContext.drawImage(canvas, 0, 0, width, height);
    const png = scaled.toDataURL('image/png');
    if (png.length <= maximumExportDataUrlLength || (width === 1 && height === 1)) return png;
  }
}

export async function flattenImage(
  src: string,
  annotations: readonly Annotation[],
): Promise<string> {
  const image = await loadImage(src);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建图片画布');
  context.drawImage(image, 0, 0);
  if (annotations.length) {
    const overlay = new Image();
    const svg = annotationsSvg(annotations, canvas.width, canvas.height);
    await new Promise<void>((resolve, reject) => {
      overlay.onload = () => resolve();
      overlay.onerror = () => reject(new Error('无法合成图片标注'));
      overlay.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
    });
    context.drawImage(overlay, 0, 0);
  }
  return canvas.toDataURL('image/png');
}

export function annotationsEqual(left: readonly Annotation[], right: readonly Annotation[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.id !== b.id || a.kind !== b.kind || a.color !== b.color || a.width !== b.width) return false;
    if (a.kind === 'stroke' && b.kind === 'stroke') {
      if (a.points.length !== b.points.length) return false;
      for (let p = 0; p < a.points.length; p++) {
        if (a.points[p]!.x !== b.points[p]!.x || a.points[p]!.y !== b.points[p]!.y) return false;
      }
    } else if (a.kind === 'text' && b.kind === 'text') {
      if (a.x !== b.x || a.y !== b.y || a.text !== b.text) return false;
    } else if (a.kind === 'shape' && b.kind === 'shape') {
      if (a.shape !== b.shape || a.start.x !== b.start.x || a.start.y !== b.start.y || a.end.x !== b.end.x || a.end.y !== b.end.y) {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

export function commentsEqual(left: readonly ImageComment[], right: readonly ImageComment[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index++) {
    const a = left[index]!;
    const b = right[index]!;
    if (a.id !== b.id || a.x !== b.x || a.y !== b.y || a.text !== b.text) return false;
  }
  return true;
}

const persistedDataUrlPattern = /^data:(image\/(?:png|jpeg|webp|gif|avif));base64,([A-Za-z0-9+/=]+)$/i;
const promptDataUrlPattern = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/=]+)$/i;
const maximumComposerImageDataUrlLength = 2_800_000;

export async function ensureDataUrl(
  src: string,
  _fallbackMimeType = 'image/png',
): Promise<{ dataUrl: string; mimeType: string }> {
  const existing = persistedDataUrlPattern.exec(src);
  if (existing) {
    return { dataUrl: src, mimeType: existing[1]!.toLowerCase() };
  }
  const image = await loadImage(src);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建图片画布');
  context.drawImage(image, 0, 0);
  try {
    const dataUrl = canvas.toDataURL('image/png');
    return { dataUrl, mimeType: 'image/png' };
  } catch (cause) {
    throw new Error(`无法读取或导出该图片：${String(cause)}`);
  }
}

export async function fitImageForComposer(
  src: string,
): Promise<{ dataUrl: string; mimeType: SupportedImageMimeType; data: string }> {
  const direct = promptDataUrlPattern.exec(src);
  if (direct && src.length <= maximumComposerImageDataUrlLength) {
    return {
      dataUrl: src,
      mimeType: direct[1]!.toLowerCase() as SupportedImageMimeType,
      data: direct[2]!,
    };
  }
  const image = await loadImage(src);
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, image.naturalWidth);
  canvas.height = Math.max(1, image.naturalHeight);
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('无法创建图片画布');
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
  let opaque = true;
  for (let index = 3; index < pixels.length; index += 4) {
    if (pixels[index] !== 255) {
      opaque = false;
      break;
    }
  }

  const encode = (sourceCanvas: HTMLCanvasElement): { dataUrl: string; mimeType: SupportedImageMimeType; data: string } => {
    const png = sourceCanvas.toDataURL('image/png');
    if (png.length <= maximumComposerImageDataUrlLength) {
      return {
        dataUrl: png,
        mimeType: 'image/png',
        data: png.slice('data:image/png;base64,'.length),
      };
    }
    if (opaque) {
      const jpeg = sourceCanvas.toDataURL('image/jpeg', 0.9);
      return {
        dataUrl: jpeg,
        mimeType: 'image/jpeg',
        data: jpeg.slice('data:image/jpeg;base64,'.length),
      };
    }
    return {
      dataUrl: png,
      mimeType: 'image/png',
      data: png.slice('data:image/png;base64,'.length),
    };
  };

  const initial = encode(canvas);
  if (initial.dataUrl.length <= maximumComposerImageDataUrlLength) return initial;

  let width = canvas.width;
  let height = canvas.height;
  for (;;) {
    width = Math.max(1, Math.floor(width * 0.85));
    height = Math.max(1, Math.floor(height * 0.85));
    const scaled = document.createElement('canvas');
    scaled.width = width;
    scaled.height = height;
    const scaledContext = scaled.getContext('2d');
    if (!scaledContext) throw new Error('无法创建图片画布');
    scaledContext.drawImage(canvas, 0, 0, width, height);
    const attempt = encode(scaled);
    if (attempt.dataUrl.length <= maximumComposerImageDataUrlLength || (width === 1 && height === 1)) {
      return attempt;
    }
  }
}
