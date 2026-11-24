export interface ImagePoint {
  x: number;
  y: number;
}

export type Annotation =
  | {
      id: string;
      kind: 'stroke';
      color: string;
      width: number;
      points: ImagePoint[];
    }
  | {
      id: string;
      kind: 'text';
      color: string;
      width: number;
      x: number;
      y: number;
      text: string;
    }
  | {
      id: string;
      kind: 'shape';
      color: string;
      width: number;
      shape: 'line' | 'arrow' | 'rectangle' | 'ellipse' | 'triangle' | 'diamond' | 'star' | 'heart';
      start: ImagePoint;
      end: ImagePoint;
    };

export interface ImageComment {
  id: string;
  x: number;
  y: number;
  text: string;
}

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

export function starPoints(start: ImagePoint, end: ImagePoint): string {
  const cx = (start.x + end.x) / 2;
  const cy = (start.y + end.y) / 2;
  const radiusX = Math.abs(end.x - start.x) / 2;
  const radiusY = Math.abs(end.y - start.y) / 2;
  return Array.from({ length: 10 }, (_, index) => {
    const angle = -Math.PI / 2 + index * Math.PI / 5;
    const ratio = index % 2 === 0 ? 1 : 0.42;
    return `${cx + Math.cos(angle) * radiusX * ratio},${cy + Math.sin(angle) * radiusY * ratio}`;
  }).join(' ');
}

export function trianglePoints(start: ImagePoint, end: ImagePoint): string {
  return `${(start.x + end.x) / 2},${start.y} ${end.x},${end.y} ${start.x},${end.y}`;
}

export function diamondPoints(start: ImagePoint, end: ImagePoint): string {
  return `${(start.x + end.x) / 2},${start.y} ${end.x},${(start.y + end.y) / 2} ${(start.x + end.x) / 2},${end.y} ${start.x},${(start.y + end.y) / 2}`;
}

export function heartPath(start: ImagePoint, end: ImagePoint): string {
  const left = Math.min(start.x, end.x);
  const right = Math.max(start.x, end.x);
  const top = Math.min(start.y, end.y);
  const bottom = Math.max(start.y, end.y);
  const width = right - left;
  const height = bottom - top;
  const centerX = (left + right) / 2;
  return `M ${centerX} ${bottom} C ${left - width * .12} ${bottom - height * .38}, ${left} ${top + height * .22}, ${left + width * .22} ${top + height * .22} C ${left + width * .38} ${top + height * .22}, ${centerX} ${top + height * .34}, ${centerX} ${top + height * .44} C ${centerX} ${top + height * .34}, ${right - width * .38} ${top + height * .22}, ${right - width * .22} ${top + height * .22} C ${right} ${top + height * .22}, ${right + width * .12} ${bottom - height * .38}, ${centerX} ${bottom} Z`;
}

export function annotationsSvg(annotations: readonly Annotation[], width: number, height: number): string {
  const body = annotations.map((annotation) => {
    if (annotation.kind === 'stroke') {
      const points = annotation.points.map(point => `${point.x},${point.y}`).join(' ');
      return `<polyline points="${points}" fill="none" stroke="${annotation.color}" stroke-width="${annotation.width}" stroke-linecap="round" stroke-linejoin="round"/>`;
    }
    if (annotation.kind === 'text') {
      return `<text x="${annotation.x}" y="${annotation.y}" fill="${annotation.color}" font-family="-apple-system, system-ui, sans-serif" font-size="${annotation.width * 5}" font-weight="600">${escapeXml(annotation.text)}</text>`;
    }
    const { start, end, color, width: strokeWidth } = annotation;
    if (annotation.shape === 'ellipse') {
      const cx = (start.x + end.x) / 2;
      const cy = (start.y + end.y) / 2;
      return `<ellipse cx="${cx}" cy="${cy}" rx="${Math.abs(end.x - start.x) / 2}" ry="${Math.abs(end.y - start.y) / 2}" fill="none" stroke="${color}" stroke-width="${strokeWidth}"/>`;
    }
    if (annotation.shape === 'rectangle') {
      return `<rect x="${Math.min(start.x, end.x)}" y="${Math.min(start.y, end.y)}" width="${Math.abs(end.x - start.x)}" height="${Math.abs(end.y - start.y)}" rx="${strokeWidth}" fill="none" stroke="${color}" stroke-width="${strokeWidth}"/>`;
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

function paintLine(
  context: CanvasRenderingContext2D,
  points: readonly ImagePoint[],
  width: number,
) {
  if (!points.length) return;
  context.lineCap = 'round';
  context.lineJoin = 'round';
  context.lineWidth = width;
  context.beginPath();
  context.moveTo(points[0]!.x, points[0]!.y);
  if (points.length === 1) {
    context.lineTo(points[0]!.x + 0.01, points[0]!.y + 0.01);
  } else {
    for (const point of points.slice(1)) context.lineTo(point.x, point.y);
  }
  context.stroke();
}

export async function eraseImageArea(
  src: string,
  strokes: ReadonlyArray<readonly ImagePoint[]>,
  brushSize: number,
): Promise<string> {
  const image = await loadImage(src);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建图片画布');
  context.drawImage(image, 0, 0);
  context.globalCompositeOperation = 'destination-out';
  context.strokeStyle = '#000';
  for (const stroke of strokes) paintLine(context, stroke, brushSize);
  context.globalCompositeOperation = 'source-over';
  return canvas.toDataURL('image/png');
}

function colorDistance(
  left: [number, number, number, number],
  right: [number, number, number, number],
): number {
  return Math.hypot(
    left[0] - right[0],
    left[1] - right[1],
    left[2] - right[2],
    left[3] - right[3],
  );
}

export async function removeBackground(src: string): Promise<string> {
  const image = await loadImage(src);
  const canvas = document.createElement('canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) throw new Error('无法创建图片画布');
  context.drawImage(image, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  const { width, height, data } = pixels;
  const samples: Array<[number, number, number, number]> = [];
  const sample = (x: number, y: number) => {
    const offset = (y * width + x) * 4;
    samples.push([data[offset]!, data[offset + 1]!, data[offset + 2]!, data[offset + 3]!]);
  };
  for (let x = 0; x < width; x += Math.max(1, Math.floor(width / 80))) {
    sample(x, 0);
    sample(x, height - 1);
  }
  for (let y = 0; y < height; y += Math.max(1, Math.floor(height / 80))) {
    sample(0, y);
    sample(width - 1, y);
  }
  samples.sort((left, right) => left[0] + left[1] + left[2] - right[0] - right[1] - right[2]);
  const background = samples[Math.floor(samples.length / 2)] ?? [0, 0, 0, 255];
  const visited = new Uint8Array(width * height);
  const queue = new Int32Array(width * height);
  let head = 0;
  let tail = 0;
  const enqueue = (x: number, y: number) => {
    if (x < 0 || y < 0 || x >= width || y >= height) return;
    const index = y * width + x;
    if (visited[index]) return;
    const offset = index * 4;
    const color: [number, number, number, number] = [data[offset]!, data[offset + 1]!, data[offset + 2]!, data[offset + 3]!];
    if (colorDistance(color, background) > 34) return;
    visited[index] = 1;
    queue[tail++] = index;
  };
  for (let x = 0; x < width; x++) {
    enqueue(x, 0);
    enqueue(x, height - 1);
  }
  for (let y = 0; y < height; y++) {
    enqueue(0, y);
    enqueue(width - 1, y);
  }
  while (head < tail) {
    const index = queue[head++]!;
    data[index * 4 + 3] = 0;
    const x = index % width;
    const y = Math.floor(index / width);
    enqueue(x - 1, y);
    enqueue(x + 1, y);
    enqueue(x, y - 1);
    enqueue(x, y + 1);
  }
  context.putImageData(pixels, 0, 0);
  return canvas.toDataURL('image/png');
}

export async function resizeImageToAspect(src: string, aspect: number): Promise<string> {
  const image = await loadImage(src);
  const sourceWidth = image.naturalWidth;
  const sourceHeight = image.naturalHeight;
  const sourceAspect = sourceWidth / sourceHeight;
  let cropWidth = sourceWidth;
  let cropHeight = sourceHeight;
  if (sourceAspect > aspect) cropWidth = sourceHeight * aspect;
  else cropHeight = sourceWidth / aspect;
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(cropWidth));
  canvas.height = Math.max(1, Math.round(cropHeight));
  const context = canvas.getContext('2d');
  if (!context) throw new Error('无法创建图片画布');
  context.drawImage(
    image,
    Math.round((sourceWidth - cropWidth) / 2),
    Math.round((sourceHeight - cropHeight) / 2),
    Math.round(cropWidth),
    Math.round(cropHeight),
    0,
    0,
    canvas.width,
    canvas.height,
  );
  return canvas.toDataURL('image/png');
}
