import { attachmentPath } from './fetchAttachment.ts';

function readHost(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object' && 'host' in value) {
    const host = (value as { host?: unknown }).host;
    return typeof host === 'string' ? host : null;
  }
  return null;
}

/**
 * In the Android WebView an <a download> click silently does nothing. Hand an
 * application attachment URL to the system DownloadManager instead, using the
 * saved server origin and the validated attachment path.
 *
 * Returns true only when the native layer actually queued the download; false
 * lets the caller fall back to the in-memory blob path.
 */
export async function downloadPathThroughNative(path: string, filename?: string): Promise<boolean> {
  if (typeof window === 'undefined') return false;
  const native = window.inboxoraNative?.attachments;
  if (!native?.download) return false;

  const validatedPath = attachmentPath(path);
  let hostValue: unknown;
  try {
    hostValue = await window.inboxoraNative?.getHost?.();
  } catch {
    return false;
  }
  const host = readHost(hostValue);
  if (!host || !/^https?:\/\//i.test(host)) return false;

  try {
    const result = await native.download(host.replace(/\/+$/, '') + validatedPath, filename);
    return result?.queued !== false;
  } catch {
    return false;
  }
}
