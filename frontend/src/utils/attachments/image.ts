import { imageDimensions } from './imageDimensions.ts';
import DOMPurify from 'dompurify';
import { IMAGE_PIXEL_LIMIT } from './types.ts';
import { attachmentWork } from './workerClient.ts';
/** A chip-sized thumbnail is never worth downloading or decoding a large attachment. */
export const THUMBNAIL_BYTES_LIMIT = 8 * 1024 * 1024;
export const THUMBNAIL_EDGE = 48;
/** The 48 px chip keeps the image's aspect ratio instead of stretching it. */
export function thumbnailSize(width: number, height: number, edge = THUMBNAIL_EDGE): { width: number; height: number } {
  const factor = Math.min(1, edge / Math.max(1, width, height));
  return { width: Math.max(1, Math.round(width * factor)), height: Math.max(1, Math.round(height * factor)) };
}
/** Paints the chip at its final size. `createImageBitmap` decodes straight to the
 * requested size where the browser supports it; the full-resolution canvas path
 * stays as the fallback for SVG/TIFF and for browsers without bitmap resizing. */
export async function imageThumbnail(blob: Blob, kind: string, signal: AbortSignal, head?: Uint8Array): Promise<Blob> {
  if (blob.size > THUMBNAIL_BYTES_LIMIT) throw new Error('LIMIT');
  if (kind === 'svg' || kind === 'tiff') return imagePng(await imageBlob(blob, kind, signal), signal, true);
  const prefix = head ?? new Uint8Array(await blob.slice(0, 1024 * 1024).arrayBuffer());
  signal.throwIfAborted();
  const dimensions = imageDimensions(prefix);
  if (!dimensions) throw new Error('UNSUPPORTED');
  const target = thumbnailSize(dimensions.width, dimensions.height);
  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | undefined;
    try {
      bitmap = await createImageBitmap(blob, { resizeWidth: target.width, resizeHeight: target.height, resizeQuality: 'low' });
      signal.throwIfAborted();
      const canvas = document.createElement('canvas'); canvas.width = target.width; canvas.height = target.height;
      const context = canvas.getContext('2d'); if (!context) throw new Error('UNSUPPORTED');
      context.drawImage(bitmap, 0, 0, target.width, target.height);
      const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('CORRUPT')), 'image/png'));
      canvas.width = 0; canvas.height = 0; signal.throwIfAborted(); return png;
    } catch (error) {
      // A cancelled thumbnail stays cancelled; any other bitmap failure falls back
      // to the canvas path, which reports CORRUPT/UNSUPPORTED for bad input.
      if (signal.aborted) throw error;
    } finally { bitmap?.close(); }
  }
  return imagePng(blob, signal, true);
}
/** Images never get an active SVG document or external resource references. */
export function sanitizeSvg(source: string): string {
  const safe = DOMPurify.sanitize(source, { USE_PROFILES: { svg: true, svgFilters: false, html: false },
    FORBID_TAGS: ['foreignObject', 'script', 'style', 'image', 'feImage', 'a', 'animate', 'animateTransform', 'set'],
    FORBID_ATTR: ['style', 'onload', 'onerror', 'onclick'] });
  const parsed = new DOMParser().parseFromString(safe, 'image/svg+xml');
  if (parsed.querySelector('parsererror') || parsed.documentElement.localName !== 'svg') throw new Error('CORRUPT');
  for (const element of parsed.querySelectorAll('*')) for (const attribute of [...element.attributes]) {
    const value = attribute.value.trim();
    if (attribute.localName === 'href' && !value.startsWith('#') || /url\s*\(/i.test(value) && !/^url\(\s*['"]?#[\w:.-]+['"]?\s*\)$/i.test(value)) element.removeAttributeNode(attribute);
  }
  const root = parsed.documentElement;
  const width = parseFloat(root.getAttribute('width') || '0'); const height = parseFloat(root.getAttribute('height') || '0');
  if (width * height > IMAGE_PIXEL_LIMIT || width > 32768 || height > 32768) throw new Error('LIMIT');
  return new XMLSerializer().serializeToString(root);
}
export async function imageBlob(blob: Blob, kind: string, signal: AbortSignal): Promise<Blob> {
  if (kind === 'svg') {
    if (blob.size > 2 * 1024 * 1024) throw new Error('LIMIT');
    const result = new Blob([sanitizeSvg(await blob.text())], { type: 'image/svg+xml' }); signal.throwIfAborted(); return result;
  }
  if (kind === 'tiff') {
    const { rgba, width, height } = await attachmentWork('tiff', { blob }, signal);
    const canvas = document.createElement('canvas'); canvas.width = width; canvas.height = height;
    const context = canvas.getContext('2d'); if (!context) throw new Error('UNSUPPORTED');
    context.putImageData(new ImageData(new Uint8ClampedArray(rgba), width, height), 0, 0);
    const png = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('CORRUPT')), 'image/png'));
    canvas.width = 0; canvas.height = 0; signal.throwIfAborted(); return png;
  }
  if (!imageDimensions(new Uint8Array(await blob.slice(0, 1024 * 1024).arrayBuffer()))) throw new Error('UNSUPPORTED');
  signal.throwIfAborted(); return blob;
}
export async function loadImage(blob: Blob, signal: AbortSignal): Promise<HTMLImageElement> {
  signal.throwIfAborted(); const url = URL.createObjectURL(blob); const image = new Image();
  try {
    await new Promise<void>((resolve, reject) => {
      const abort = () => { image.src = ''; reject(new DOMException('Preview cancelled', 'AbortError')); };
      const finish = () => signal.removeEventListener('abort', abort);
      signal.addEventListener('abort', abort, { once: true });
      image.onload = () => { finish(); resolve(); }; image.onerror = () => { finish(); reject(new Error('CORRUPT')); }; image.src = url;
    });
    if (image.naturalWidth * image.naturalHeight > IMAGE_PIXEL_LIMIT) throw new Error('LIMIT');
    return image;
  } finally { URL.revokeObjectURL(url); }
}
export async function imagePng(blob: Blob, signal: AbortSignal, thumbnail: boolean | number = false, rotation = 0): Promise<Blob> {
  const image = await loadImage(blob, signal); const canvas = document.createElement('canvas');
  const factor = thumbnail ? Math.min(1, (typeof thumbnail === 'number' ? Math.max(16, Math.min(256, thumbnail)) : 48) / Math.max(image.naturalWidth, image.naturalHeight)) : 1;
  const width = Math.max(1, Math.round(image.naturalWidth * factor)); const height = Math.max(1, Math.round(image.naturalHeight * factor));
  const angle = ((rotation % 360) + 360) % 360;
  canvas.width = angle % 180 ? height : width; canvas.height = angle % 180 ? width : height;
  const context = canvas.getContext('2d'); if (!context) throw new Error('UNSUPPORTED');
  context.translate(canvas.width / 2, canvas.height / 2); context.rotate(angle * Math.PI / 180);
  context.drawImage(image, -width / 2, -height / 2, width, height);
  try { const result = await new Promise<Blob>((resolve, reject) => canvas.toBlob(value => value ? resolve(value) : reject(new Error('CORRUPT')), 'image/png')); signal.throwIfAborted(); return result; }
  finally { canvas.width = 0; canvas.height = 0; image.src = ''; }
}
