import { ensurePreviewSafe } from '../../utils/attachments/safety.ts';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { acquireAttachment } from '../../utils/attachments/fetchAttachment.ts';
import { detectKind, isImageKind } from '../../utils/attachments/attachmentKind.ts';
import { imageThumbnail, THUMBNAIL_BYTES_LIMIT } from '../../utils/attachments/image.ts';
import { useBlobUrl } from './usePreviewResource.ts';
let thumbnailQueue = Promise.resolve();
/** Serialize small thumbnail jobs so a visible row cannot reserve the entire blob budget. */
export default function AttachmentThumbnail({ path, filename, type, size, epoch, children }: { path?: string; filename?: string; type?: string; size?: number; epoch: number; children: ReactNode }) {
  const element = useRef<HTMLSpanElement>(null); const [visible, setVisible] = useState(false); const [thumbnail, setThumbnail] = useState<Blob>();
  const url = useBlobUrl(thumbnail); const candidate = isImageKind(detectKind(filename || '', type));
  // The provider size is known before any byte is fetched: a large image keeps
  // the file icon instead of filling the attachment cache for a 48 px chip.
  const oversized = (size || 0) > THUMBNAIL_BYTES_LIMIT;
  useEffect(() => {
    if (!element.current || !candidate || !path || oversized) return;
    const observer = new IntersectionObserver(entries => { if (entries.some(entry => entry.isIntersecting)) { setVisible(true); observer.disconnect(); } });
    observer.observe(element.current); return () => observer.disconnect();
  }, [candidate, path, oversized]);
  useEffect(() => {
    if (!visible || !path || oversized) return;
    const controller = new AbortController(); setThumbnail(undefined);
    const job = async () => {
      if (controller.signal.aborted) return;
      const lease = acquireAttachment(path, epoch); controller.signal.addEventListener('abort', lease.release, { once: true });
      try {
        const blob = await lease.promise; controller.signal.throwIfAborted();
        // Re-check the real size: provider metadata can be missing or stale.
        if (blob.size > THUMBNAIL_BYTES_LIMIT) return;
        await ensurePreviewSafe(blob, controller.signal);
        const head = new Uint8Array(await blob.slice(0, 1024 * 1024).arrayBuffer());
        const kind = detectKind(filename || '', type, head.subarray(0, 4096));
        if (!isImageKind(kind)) return;
        const png = await imageThumbnail(blob, kind, controller.signal, head);
        if (!controller.signal.aborted) setThumbnail(png);
      } finally { controller.signal.removeEventListener('abort', lease.release); lease.release(); }
    };
    // A failed optional thumbnail leaves the file icon and normal preview/download actions intact.
    thumbnailQueue = thumbnailQueue.then(job).catch(() => undefined);
    return () => controller.abort();
  }, [visible, path, filename, type, epoch, oversized]);
  return <span ref={element} className={url ? 'attachment-thumbnail' : undefined}>{url ? <img alt="" src={url} width={48} height={48} /> : children}</span>;
}
