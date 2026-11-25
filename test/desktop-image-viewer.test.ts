import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  annotationBounds,
  annotationsEqual,
  annotationsSvg,
  commentsEqual,
  eraserHitsAnnotation,
  hitTestAnnotation,
  hitTestAnnotationBoundary,
  translateAnnotation,
  trianglePoints,
  type Annotation,
  type ImageComment,
} from '../renderer/image-viewer-editor.js';

test('annotationBounds computes accurate bounds for strokes, text, and shapes', () => {
  const stroke: Annotation = {
    id: 's1',
    kind: 'stroke',
    color: '#dc2626',
    width: 10,
    points: [{ x: 20, y: 30 }, { x: 80, y: 90 }],
  };
  assert.deepEqual(annotationBounds(stroke), { minX: 15, minY: 25, maxX: 85, maxY: 95 });

  const text: Annotation = {
    id: 't1',
    kind: 'text',
    color: '#ffffff',
    width: 8,
    x: 100,
    y: 200,
    text: 'Test',
  };
  const tBounds = annotationBounds(text);
  assert.equal(tBounds.minX, 100);
  assert.ok(tBounds.maxX > 150);
  assert.ok(tBounds.minY < 200 && tBounds.maxY > 200);

  const arrow: Annotation = {
    id: 'a1',
    kind: 'shape',
    shape: 'arrow',
    color: '#2563eb',
    width: 6,
    start: { x: 50, y: 50 },
    end: { x: 150, y: 50 },
  };
  const aBounds = annotationBounds(arrow);
  assert.ok(aBounds.minY < 47);
  assert.ok(aBounds.maxY > 53);
});

test('hitTestAnnotation and hitTestAnnotationBoundary handle strokes, text, and shapes', () => {
  const rect: Annotation = {
    id: 'r1',
    kind: 'shape',
    shape: 'rectangle',
    color: '#dc2626',
    width: 6,
    start: { x: 100, y: 100 },
    end: { x: 300, y: 200 },
  };
  assert.equal(hitTestAnnotationBoundary(rect, { x: 200, y: 102 }, 8), true);
  assert.equal(hitTestAnnotationBoundary(rect, { x: 200, y: 150 }, 8), false);
  assert.equal(hitTestAnnotation(rect, { x: 200, y: 150 }, 8), true);
  assert.equal(hitTestAnnotation(rect, { x: 400, y: 400 }, 8), false);

  const stroke: Annotation = {
    id: 's2',
    kind: 'stroke',
    color: '#dc2626',
    width: 6,
    points: [{ x: 10, y: 10 }, { x: 110, y: 10 }],
  };
  assert.equal(hitTestAnnotation(stroke, { x: 60, y: 12 }, 8), true);
  assert.equal(hitTestAnnotation(stroke, { x: 60, y: 40 }, 8), false);

  const text: Annotation = {
    id: 't2',
    kind: 'text',
    color: '#ffffff',
    width: 8,
    x: 50,
    y: 50,
    text: 'Hello',
  };
  assert.equal(hitTestAnnotation(text, { x: 75, y: 50 }, 8), true);
  assert.equal(hitTestAnnotation(text, { x: 300, y: 300 }, 8), false);
});

test('eraserHitsAnnotation detects wiping across edges of all shapes, strokes, and text', () => {
  const shapes: Array<Extract<Annotation, { kind: 'shape' }>['shape']> = [
    'line',
    'arrow',
    'rectangle',
    'ellipse',
    'triangle',
    'diamond',
    'star',
    'heart',
  ];
  for (const shape of shapes) {
    const item: Annotation = {
      id: shape,
      kind: 'shape',
      shape,
      color: '#dc2626',
      width: 6,
      start: { x: 100, y: 100 },
      end: { x: 300, y: 300 },
    };
    // Wipe horizontally right through the middle/edge of the shape
    assert.equal(
      eraserHitsAnnotation(item, [{ x: 50, y: 200 }, { x: 350, y: 200 }], 12),
      true,
      `Expected eraser sweep to hit ${shape}`,
    );
    // Wipe far away
    assert.equal(
      eraserHitsAnnotation(item, [{ x: 400, y: 400 }, { x: 450, y: 450 }], 12),
      false,
      `Expected distant eraser sweep to miss ${shape}`,
    );
  }

  // Hollow interior of large rectangle should not be erased when only wiping the center
  const largeRect: Annotation = {
    id: 'big-rect',
    kind: 'shape',
    shape: 'rectangle',
    color: '#dc2626',
    width: 6,
    start: { x: 100, y: 100 },
    end: { x: 500, y: 500 },
  };
  assert.equal(eraserHitsAnnotation(largeRect, [{ x: 280, y: 280 }, { x: 320, y: 320 }], 12), false);
  // Crossing just the top edge should hit it
  assert.equal(eraserHitsAnnotation(largeRect, [{ x: 300, y: 80 }, { x: 300, y: 120 }], 12), true);

  const singleDot: Annotation = {
    id: 'dot',
    kind: 'stroke',
    color: '#dc2626',
    width: 10,
    points: [{ x: 200, y: 200 }],
  };
  assert.equal(eraserHitsAnnotation(singleDot, [{ x: 195, y: 195 }, { x: 205, y: 205 }], 8), true);

  const text: Annotation = {
    id: 't3',
    kind: 'text',
    color: '#ffffff',
    width: 8,
    x: 100,
    y: 100,
    text: 'Note',
  };
  assert.equal(eraserHitsAnnotation(text, [{ x: 110, y: 90 }, { x: 130, y: 110 }], 8), true);
});

test('translateAnnotation shifts stroke, text, and shape coordinates', () => {
  const stroke: Annotation = {
    id: 's',
    kind: 'stroke',
    color: '#dc2626',
    width: 6,
    points: [{ x: 10, y: 20 }, { x: 30, y: 40 }],
  };
  assert.deepEqual(translateAnnotation(stroke, 15, -5), {
    ...stroke,
    points: [{ x: 25, y: 15 }, { x: 45, y: 35 }],
  });

  const text: Annotation = {
    id: 't',
    kind: 'text',
    color: '#ffffff',
    width: 8,
    x: 50,
    y: 60,
    text: 'Hi',
  };
  assert.deepEqual(translateAnnotation(text, -10, 20), { ...text, x: 40, y: 80 });

  const shape: Annotation = {
    id: 'sh',
    kind: 'shape',
    shape: 'ellipse',
    color: '#2563eb',
    width: 6,
    start: { x: 0, y: 0 },
    end: { x: 100, y: 80 },
  };
  assert.deepEqual(translateAnnotation(shape, 5, 10), {
    ...shape,
    start: { x: 5, y: 10 },
    end: { x: 105, y: 90 },
  });
});

test('trianglePoints draws upright triangle regardless of vertical drag direction', () => {
  assert.equal(trianglePoints({ x: 10, y: 10 }, { x: 50, y: 50 }), '30,10 50,50 10,50');
  assert.equal(trianglePoints({ x: 50, y: 50 }, { x: 10, y: 10 }), '30,10 50,50 10,50');
});

test('annotationsSvg renders single-point strokes as circles and text with middle baseline', () => {
  const svg = annotationsSvg([
    { id: 'dot', kind: 'stroke', color: '#dc2626', width: 10, points: [{ x: 25, y: 35 }] },
    { id: 'txt', kind: 'text', color: '#ffffff', width: 6, x: 40, y: 50, text: 'A&B' },
  ], 200, 200);
  assert.match(svg, /<circle cx="25" cy="35" r="5" fill="#dc2626"\/>/);
  assert.match(svg, /dominant-baseline="middle">A&amp;B<\/text>/);
});

test('annotationsEqual and commentsEqual compare vector annotations and pins by value', () => {
  const arrow: Annotation = {
    id: 'a-1',
    kind: 'shape',
    shape: 'arrow',
    color: '#dc2626',
    width: 6,
    start: { x: 10, y: 20 },
    end: { x: 60, y: 80 },
  };
  assert.equal(annotationsEqual([arrow], [{ ...arrow, start: { ...arrow.start }, end: { ...arrow.end } }]), true);
  assert.equal(annotationsEqual([arrow], [{ ...arrow, end: { x: 61, y: 80 } }]), false);

  const comment: ImageComment = { id: 'c-1', x: 120, y: 140, text: '对齐间距' };
  assert.equal(commentsEqual([comment], [{ ...comment }]), true);
  assert.equal(commentsEqual([comment], [{ ...comment, text: '修改对齐间距' }]), false);
});
