import { inertOfficeDom } from '../../../utils/attachments/inertOfficeDom.ts';
import { sanitizeSvg } from '../../../utils/attachments/image.ts';
import { imageDimensions } from '../../../utils/attachments/imageDimensions.ts';
import { useTranslation } from 'react-i18next';
import { attachmentWork } from '../../../utils/attachments/workerClient.ts';
import { yieldToMain } from '../../../utils/yieldToMain.ts';
import type { PreviewFile } from '../../../utils/attachments/types.ts';
import { usePreviewResource } from '../usePreviewResource.ts';
import PreviewStatus from '../PreviewStatus.tsx';
import { SafeAttachmentHtml } from './HtmlPreview.tsx';

/** Remove external relationships before any converter can create an image/font node. */
export function cleanOfficeXmlResult(xml: string, relationships: boolean): { xml: string; changed: boolean } {
  if (xml.length > 2 * 1024 * 1024) throw new Error('LIMIT');
  if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('CORRUPT');
  const document = new DOMParser().parseFromString(xml, 'application/xml');
  if (document.querySelector('parsererror')) throw new Error('CORRUPT');
  let changed = false;
  for (const element of [...document.getElementsByTagName('*')]) {
    if (relationships && element.localName === 'Relationship') {
      const target = element.getAttribute('Target') || '';
      if (element.getAttribute('TargetMode')?.toLowerCase() === 'external' || /^[a-z][\w+.-]*:|^\/\//i.test(target)) { element.remove(); changed = true; }
    }
    // HTML altChunks, embedded objects and external linked images are not part of a passive preview.
    if (['altChunk', 'object', 'OLEObject', 'pict'].includes(element.localName)) { element.remove(); changed = true; }
    for (const attribute of [...element.attributes]) if (['src', 'href'].includes(attribute.localName) || attribute.localName.startsWith('on')) { element.removeAttributeNode(attribute); changed = true; }
  }
  return { xml: new XMLSerializer().serializeToString(document), changed };
}
export function cleanOfficeXml(xml: string, relationships: boolean): string {
  return cleanOfficeXmlResult(xml, relationships).xml;
}
async function safePackage(blob: Blob, signal: AbortSignal): Promise<Blob> {
  const entries = await attachmentWork('package', { blob }, signal);
  if (!entries.some(entry => entry.name === 'word/document.xml')) throw new Error('CORRUPT');
  const cleaned: Array<{ name: string; blob: Blob }> = [];
  let changed = false; let xmlBytes = 0; let sinceYield = 0;
  for (const entry of entries) {
    signal.throwIfAborted();
    const xml = /\.(xml|rels)$/i.test(entry.name);
    let value = entry.blob;
    if (xml) {
      xmlBytes += entry.blob.size; if (entry.blob.size > 2 * 1024 * 1024 || xmlBytes > 8 * 1024 * 1024) throw new Error('LIMIT');
      const result = cleanOfficeXmlResult(await entry.blob.text(), entry.name.endsWith('.rels'));
      if (result.changed) { changed = true; value = new Blob([result.xml]); }
    } else if (/\.svg$/i.test(entry.name)) {
      if (entry.blob.size > 2 * 1024 * 1024) throw new Error('LIMIT');
      const source = await entry.blob.text(); const sanitized = sanitizeSvg(source);
      if (sanitized !== source) { changed = true; value = new Blob([sanitized], { type: 'image/svg+xml' }); }
    } else if (/\.(png|jpe?g|gif|webp|avif|bmp)$/i.test(entry.name)) {
      if (!imageDimensions(new Uint8Array(await entry.blob.slice(0, 1024 * 1024).arrayBuffer()))) throw new Error('UNSUPPORTED');
    }
    cleaned.push({ name: entry.name, blob: value });
    sinceYield += entry.blob.size;
    // Parsing every XML entry is one long main-thread task; yield between
    // batches so the status indicator and Cancel stay responsive.
    if (sinceYield >= 1024 * 1024) { sinceYield = 0; await yieldToMain(); }
  }
  signal.throwIfAborted();
  // A package the cleaner did not modify is already exactly the verified
  // package, so the second archive (and its memory copy) is skipped entirely.
  if (!changed) return blob;
  // DOMParser is a Window API, so cleaning stays here; the archive writer
  // moves to the existing attachment worker.
  return attachmentWork('rezip', { entries: cleaned }, signal);
}
export default function DocxPreview({ file }: { file: PreviewFile }) {
  const { t } = useTranslation();
  const state = usePreviewResource(async signal => {
    const blob = await safePackage(file.blob, signal);
    const inert = inertOfficeDom();
    const container = inert.document.createElement('div');
    let fallback = false;
    try {
      const { renderAsync } = await import('docx-preview'); signal.throwIfAborted();
      await renderAsync(blob, container, container, { useBase64URL: true, renderAltChunks: false, ignoreFonts: true, ignoreWidth: false, ignoreHeight: false, breakPages: true, ignoreLastRenderedPageBreak: false, experimental: false, h: inert.h });
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof Error && error.message === 'LIMIT') throw error;
      fallback = true;
      const { convertToHtml } = await import('mammoth');
      const result = await convertToHtml({ arrayBuffer: await blob.arrayBuffer() });
      signal.throwIfAborted(); return { html: result.value, fallback };
    }
    signal.throwIfAborted(); return { html: container.innerHTML, fallback };
  }, [file.blob]);
  if (!state.value) return <PreviewStatus loading={state.loading} error={state.error} />;
  return <section className="attachment-docx">{state.value.fallback && <p role="status">{t('attachment.preview.docxFallback')}</p>}<SafeAttachmentHtml documentLayout html={state.value.html} /></section>;
}
