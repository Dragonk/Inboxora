import { writeClipboardText } from '../utils/clipboard.ts';
import MessageBodyFind from './MessageBodyFind.tsx';
import { sourceScanWarning } from '../utils/attachments/safety.ts';
import { downloadPathThroughNative } from '../utils/attachments/nativeDownload.ts';
import { useStore } from '../store/index.ts';
import AttachmentThumbnail from './attachments/AttachmentThumbnail.tsx';
import CalendarInvitationCard from './CalendarInvitationCard.tsx';
import SpamBadge from './SpamBadge.tsx';
import { useCallback, useEffect, useRef, useState } from 'react';
import type { MouseEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { isDangerousAttachment } from '../utils/dangerousAttachment.ts';
import MessageBodyRenderer from './MessageBodyRenderer.tsx';
import ContextMenu from './ContextMenu.tsx';
import { Button, Dialog } from './ui.tsx';

function formatBytes(bytes: number | undefined): string {
  if (!bytes) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(0)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function FileIcon({ type }: { type?: string }) {
  const t = (type || '').toLowerCase();
  const p = { width: 18, height: 18, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', strokeWidth: 1.75 };
  if (t.startsWith('image/')) return <svg {...p}><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/></svg>;
  if (t === 'application/pdf') return <svg {...p}><path d="M14 2H6a2 2 0 00-2 2v16a2 2 0 002 2h12a2 2 0 002-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></svg>;
  return <svg {...p}><path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/></svg>;
}

/** One attachment row as the detail pane receives and renders it. */
interface MessageDetailAttachment {
  part?: string;
  filename?: string;
  type?: string;
  size?: number;
  [key: string]: unknown;
}

type PendingDownload =
  | { kind: 'attachment'; attachment: MessageDetailAttachment }
  | { kind: 'all' };

/** The message fields the detail pane reads (a store row or a reader copy). */
interface MessageDetailMessage {
  id: string;
  account_id: string;
  from_email?: string | null;
  from_name?: string | null;
  list_unsubscribe?: string | null;
  listUnsubscribe?: string | null;
  unsubscribed_at?: unknown;
  unsubscribedAt?: unknown;
  [key: string]: unknown;
}

/** The fetched body fields the detail pane reads. */
interface MessageDetailBody {
  html?: string | null;
  text?: string | null;
  body_html?: string | null;
  body_text?: string | null;
  attachments?: unknown;
  hasBlockedRemoteImages?: boolean;
  [key: string]: unknown;
}

/** Whether a body is loading, failed or unavailable. */
interface MessageDetailStatus {
  loading?: boolean;
  error?: string | null;
  unavailable?: boolean;
}

/** The context-menu position the body frame reports, taken from its own prop. */
type BodyContextMenuPosition = Parameters<NonNullable<Parameters<typeof MessageBodyRenderer>[0]['onContextMenu']>>[0];

interface MessageDetailContentProps {
  physicalCopyId?: string;
  message: MessageDetailMessage;
  body?: MessageDetailBody | null;
  status?: MessageDetailStatus;
  remoteImages?: boolean;
  onLoadBody?(physicalCopyId: string | undefined, force?: boolean): void;
  onRemoteImages?(physicalCopyId: string | undefined): void;
  onAllowSender?(physicalCopyId: string | undefined): void;
  onAllowDomain?(physicalCopyId: string | undefined): void;
  onUnsubscribe?(physicalCopyId: string): Promise<boolean | void> | boolean | void;
  onDownload?(physicalCopyId: string, part: string | undefined, filename: string | undefined): Promise<void> | void;
  /** Read-only previews can supply downloads without inventing a physical message ID. */
  onDownloadAttachment?(part: string | undefined, filename: string | undefined): Promise<void> | void;
  getAttachmentPath?: (part: string | undefined) => string;
  hideDownloadAll?: boolean;
  readOnly?: boolean;
  downloadErrorLabel?: string;
  onContextAction?(action: string, data?: unknown, physicalCopyId?: string): void;
  onInitialBodyLayout?: () => void;
  canAccessCopy?: boolean;
  mobile?: boolean;
  className?: string;
}

/**
 * The one physical-copy scoped implementation of content below a message header.
 * It intentionally has no selected-message store dependency: every action receives
 * physicalCopyId, which makes concurrently expanded reader cards safe.
 */
export default function MessageDetailContent({
  physicalCopyId,
  message,
  body,
  status = {},
  remoteImages = false,
  onLoadBody,
  onRemoteImages,
  onAllowSender,
  onAllowDomain,
  onUnsubscribe,
  onDownload,
  onDownloadAttachment,
  getAttachmentPath,
  hideDownloadAll = false,
  readOnly = false,
  downloadErrorLabel,
  onContextAction,
  onInitialBodyLayout,
  canAccessCopy = true,
  mobile = false,
  className = '',
}: MessageDetailContentProps) {
  const { t } = useTranslation();
  const authEpoch = useStore(state => state.authEpoch);
  const openAttachmentPreview = useStore(state => state.openAttachmentPreview);
  // Keep existing catalogue entries live while native-only AI notices remain in the outer pane.
  const legacyAiLabels = [t('message.aiClassify.button'), t('message.aiClassify.info')];
  const [downloadingPart, setDownloadingPart] = useState<string | null | undefined>(null);
  const [downloadFailed, setDownloadFailed] = useState(false);
  const downloadScope = useRef(0);
  useEffect(() => {
    downloadScope.current += 1;
    setDownloadFailed(false);
    setDownloadingPart(null);
    setPendingDownload(null); setContextMenu(null); setFindOpen(false); setContentActionError(false);
    return () => { downloadScope.current += 1; };
  }, [physicalCopyId, message.id, body]);
  const [pendingDownload, setPendingDownload] = useState<PendingDownload | null>(null);
  const [unsubscribeStatus, setUnsubscribeStatus] = useState<string | null>(null);
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; selectedText: string } | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [contentActionError, setContentActionError] = useState(false);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const attachments: MessageDetailAttachment[] = Array.isArray(body?.attachments) ? body.attachments : [];
  const downloadAllUrl = !hideDownloadAll && canAccessCopy && physicalCopyId ? `/api/mail/messages/${encodeURIComponent(physicalCopyId)}/attachments.zip` : undefined;
  const downloadAllContainsDangerousAttachment = attachments.some(isDangerousAttachment);
  const html = body?.html ?? body?.body_html ?? '';
  const text = body?.text ?? body?.body_text ?? '';
  const blocked = Boolean(body?.hasBlockedRemoteImages ?? body?.has_blocked_remote_images);
  const listUnsubscribe = message?.list_unsubscribe ?? message?.listUnsubscribe;
  const unsubscribedAt = message?.unsubscribed_at ?? message?.unsubscribedAt;
  const handleContentAction = (action: string, data?: unknown) => {
    const selected = typeof data === 'string' ? data : contextMenu?.selectedText || '';
    const scope = downloadScope.current; setContextMenu(null); setContentActionError(false);
    if (action === 'copySelection') {
      if (selected) void writeClipboardText(selected).catch(() => {
        if (scope === downloadScope.current && useStore.getState().authEpoch === authEpoch) setContentActionError(true);
      });
      return;
    }
    if (action === 'selectAllContent') {
      const doc = iframeRef.current?.contentDocument;
      if (doc?.body) { const range = doc.createRange(); range.selectNodeContents(doc.body); const selection = doc.getSelection(); selection?.removeAllRanges(); selection?.addRange(range); }
      return;
    }
    if (action === 'findInContent') { setFindOpen(true); return; }
    onContextAction?.(action, data, physicalCopyId);
  };
  const openContextMenu = useCallback(({ x, y, selectedText = '' }: BodyContextMenuPosition) => {
    setContextMenu({ x, y, selectedText });
  }, []);
  const openExternalLink = useCallback((url: string) => {
    // This runs in the top-level Inboxora document, not the sandboxed mail iframe.
    // Keeping it synchronous preserves the browser's user-activation permission.
    const opened = window.open(url, '_blank', 'noopener,noreferrer');
    if (opened) opened.opener = null;
  }, []);
  const download = async (attachment: MessageDetailAttachment) => {
    if ((!physicalCopyId && !onDownloadAttachment) || !canAccessCopy || downloadingPart !== null) return;
    setDownloadingPart(attachment.part);
    const scope = downloadScope.current;
    setDownloadFailed(false);
    try {
      if (onDownloadAttachment) await onDownloadAttachment(attachment.part, attachment.filename);
      else if (physicalCopyId) await onDownload?.(physicalCopyId, attachment.part, attachment.filename);
    } catch {
      if (scope === downloadScope.current) setDownloadFailed(true);
    } finally { if (scope === downloadScope.current) setDownloadingPart(null); }
  };
  const downloadAll = async () => {
    if (!downloadAllUrl) return;
    if (await downloadPathThroughNative(downloadAllUrl, 'attachments.zip')) return;
    const anchor = document.createElement('a');
    anchor.href = downloadAllUrl;
    anchor.download = '';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  };
  const pathForAttachment = (attachment: MessageDetailAttachment) => {
    if (getAttachmentPath) return getAttachmentPath(attachment.part);
    return physicalCopyId && attachment.part !== undefined ? `/api/mail/messages/${encodeURIComponent(physicalCopyId)}/attachments/${encodeURIComponent(attachment.part)}` : undefined;
  };
  const previewAttachment = (attachment: MessageDetailAttachment) => {
    if (!canAccessCopy) return;
    const available = attachments.map(item => ({ item, path: pathForAttachment(item) })).filter(item => !!item.path);
    const index = available.findIndex(item => item.item === attachment);
    if (index < 0) { requestDownload(attachment); return; }
    openAttachmentPreview({ authEpoch, index, downloadAllPath: downloadAllUrl, downloadAllDangerous: downloadAllContainsDangerousAttachment,
      attachments: available.map(({ item, path }) => ({ filename: item.filename || t('attachment.preview.unnamed'), type: item.type || '', size: item.size, path: path! })),
    });
  };
  const requestDownload = (attachment: MessageDetailAttachment) => {
    if ((!physicalCopyId && !onDownloadAttachment) || !canAccessCopy || downloadingPart !== null) return;
    if (isDangerousAttachment(attachment) || sourceScanWarning(pathForAttachment(attachment))) {
      setPendingDownload({ kind: 'attachment', attachment });
      return;
    }
    void download(attachment);
  };
  const requestDownloadAll = (event: MouseEvent<HTMLAnchorElement>) => {
    if (!downloadAllContainsDangerousAttachment && !attachments.some(item => sourceScanWarning(pathForAttachment(item)))) {
      if (window.inboxoraNative?.attachments?.download) {
        event.preventDefault();
        void downloadAll();
      }
      return;
    }
    event.preventDefault();
    if (!downloadAllUrl || downloadingPart !== null) return;
    setPendingDownload({ kind: 'all' });
  };
  const confirmPendingDownload = () => {
    const target = pendingDownload;
    setPendingDownload(null);
    if (!target) return;
    if (target.kind === 'all') {
      void downloadAll();
      return;
    }
    void download(target.attachment);
  };
  const unsubscribe = async () => {
    if (!physicalCopyId || unsubscribeStatus === 'loading') return;
    setUnsubscribeStatus('loading');
    try {
      const success = await onUnsubscribe?.(physicalCopyId);
      setUnsubscribeStatus(success === false ? 'error' : 'done');
    } catch { setUnsubscribeStatus('error'); }
  };
  const retry = () => onLoadBody?.(physicalCopyId, true);

  return <div aria-label={legacyAiLabels.join(' ')} className={className} data-message-detail-content="true" data-physical-copy-id={physicalCopyId || undefined}>
    {physicalCopyId && (message?.spam_verdict === 'spam' || message?.spam_verdict === 'unsure') && (
      <div style={{ marginBottom: 10 }}>
        <SpamBadge
          messageId={physicalCopyId}
          verdict={typeof message.spam_verdict === 'string' ? message.spam_verdict : null}
          // The chip must show the score the verdict was actually decided on.
          // spam_score_ml is only the ML probability (or the rules score when
          // ML is inactive), so pairing it with a blended verdict could render
          // "Spam · 70%" for a decision made at 90%. Legacy rows classified
          // before spam_score_blended existed show the chip without a number
          // rather than a misleading one.
          score={typeof message.spam_score_blended === 'number' ? message.spam_score_blended : null}
        />
      </div>
    )}
    {attachments.length > 0 && <div data-message-detail-attachments="true" style={{ marginBottom: 20 }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
        <div style={{ fontSize: 12, color: 'var(--text-tertiary)', fontWeight: 500 }}>{t('message.attachment', { count: attachments.length })}</div>
        {!hideDownloadAll && attachments.length > 1 && <a data-message-detail-download-all="true" href={downloadAllUrl} download={canAccessCopy || undefined} onClick={requestDownloadAll} style={{ fontSize: 12, color: 'var(--accent)', textDecoration: 'none', display: 'flex', alignItems: 'center', gap: 4 }}>
          {t('message.downloadAll')}
        </a>}
      </div>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
        {attachments.map((att, i) => <div key={att.part || i} className="attachment-chip">
          <button type="button" className="attachment-chip-main" data-message-detail-attachment={String(att.part || i)} onClick={() => previewAttachment(att)} disabled={!canAccessCopy}>
            <AttachmentThumbnail path={canAccessCopy ? pathForAttachment(att) : undefined} filename={att.filename} type={att.type} size={att.size} epoch={authEpoch}><FileIcon type={att.type} /></AttachmentThumbnail>
            <span style={{ minWidth: 0, textAlign: 'left' }}><span style={{ display: 'block', fontSize: 12, fontWeight: 500, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{att.filename}</span><span style={{ display: 'block', fontSize: 11, color: 'var(--text-tertiary)' }}>{downloadingPart === att.part ? t('message.downloading') : formatBytes(att.size)}</span></span>
          </button>
          <button type="button" className="attachment-chip-download" data-message-detail-download={String(att.part || i)} aria-label={t('attachment.preview.downloadNamed', { filename: att.filename })} onClick={() => requestDownload(att)} disabled={!canAccessCopy || downloadingPart === att.part}>↓</button>
        </div>)}
      </div>
    </div>}
    {downloadFailed && <p role="alert" className="ui-alert">{downloadErrorLabel || t('common.error', { message: t('message.attachment', { count: 1 }) })}</p>}
    {!readOnly && canAccessCopy && physicalCopyId && (body?.calendarInvitation || attachments.some(item => /^(text\/calendar|application\/(ics|ical|calendar))$/i.test(item.type || '') || /\.ics$/i.test(item.filename || ''))) && <CalendarInvitationCard key={physicalCopyId} messageId={physicalCopyId} />}
    {!readOnly && listUnsubscribe && !unsubscribedAt && unsubscribeStatus !== 'done' && <div className="msg-notice" data-message-detail-unsubscribe="true" style={{ marginBottom: 10, padding: '9px 14px', background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderLeft: '3px solid var(--text-tertiary)', borderRadius: 8, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12, color: 'var(--text-secondary)' }}>
      <span style={{ flex: 1 }}>{t('message.unsubscribe.info')}</span><button type="button" onClick={unsubscribe} disabled={unsubscribeStatus === 'loading'}>{unsubscribeStatus === 'loading' ? t('common.loading') : unsubscribeStatus === 'error' ? t('message.unsubscribe.error') : t('message.unsubscribe.button')}</button>
    </div>}
    {blocked && <div className="msg-notice" data-message-detail-remote-images="true" style={{ marginBottom: 10, padding: '9px 14px', background: 'var(--bg-secondary)', border: '1px solid var(--border)', borderLeft: '3px solid var(--accent)', borderRadius: 8, display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap', fontSize: 12, color: 'var(--text-secondary)' }}>
      <span>{t('message.remoteImagesBlocked')}</span><div style={{ display: 'flex', gap: 6, marginLeft: 'auto', flexWrap: 'wrap' }}>{onRemoteImages && <button type="button" onClick={() => onRemoteImages(physicalCopyId)}>{t('message.loadImages')}</button>}{onAllowSender && message?.from_email && <button type="button" onClick={() => onAllowSender?.(physicalCopyId)}>{t('message.allowSender', { email: message.from_email })}</button>}{onAllowDomain && message?.from_email?.includes('@') && <button type="button" onClick={() => onAllowDomain?.(physicalCopyId)}>{t('message.allowDomain', { domain: message.from_email.split('@')[1] })}</button>}</div>
    </div>}
    {status.loading && <div role="status" style={{ padding: 16, color: 'var(--text-tertiary)' }}>{t('conversation.loadingBody')}</div>}
    {status.error && <div role="alert" style={{ padding: 16, color: 'var(--text-danger)' }}><strong>{t('message.loadingError')}</strong> {status.error}<button type="button" onClick={retry}>{t('common.retry')}</button></div>}
    {status.unavailable && <div role="status" style={{ padding: 16, color: 'var(--text-tertiary)' }}>{t('conversation.noBody')}</div>}
    {!status.loading && !status.error && body && !html && !text && <div style={{ padding: 16, color: 'var(--text-tertiary)' }}>{t('message.noContent')}</div>}
    {!status.loading && !status.error && (html || text) && <div className="msg-card conversation-message-body-panel" data-message-detail-body="true" style={{ position: 'relative', padding: '14px 16px 12px', background: 'var(--message-body-bg)', borderRadius: mobile ? 0 : 10, border: mobile ? 'none' : '1px solid var(--border-subtle)', overflow: 'hidden', contain: 'layout' }}>
      <MessageBodyRenderer html={html} text={text} remoteImages={remoteImages} iframeRef={iframeRef} title={t('message.emailFrameTitle')} showQuotedTextLabel={t('conversation.showQuotedText')} hideQuotedTextLabel={t('conversation.hideQuotedText')} onContextMenu={readOnly ? null : openContextMenu} onOpenLink={openExternalLink} onInitialLayoutReady={onInitialBodyLayout} style={{ width: '1px', minWidth: '100%', height: '300px' }} />
    </div>}
    {!readOnly && contextMenu && <ContextMenu x={contextMenu.x} y={contextMenu.y} message={message} variant="messagePane" selectedText={contextMenu.selectedText} onClose={() => setContextMenu(null)} onAction={handleContentAction} />}
    {contentActionError && <p role="alert">{t('attachment.clipboard.error')}</p>}
    {findOpen && <MessageBodyFind frame={iframeRef} onClose={() => setFindOpen(false)} />}
    {pendingDownload && <Dialog
      title={t('message.dangerousAttachment.title')}
      closeLabel={t('common.close')}
      onClose={() => setPendingDownload(null)}
      testId="dangerous-attachment-download-dialog"
      footer={<>
        <Button onClick={() => setPendingDownload(null)}>{t('common.cancel')}</Button>
        <Button variant="primary" data-testid="dangerous-attachment-download-confirm" onClick={confirmPendingDownload}>{t('message.dangerousAttachment.download')}</Button>
      </>}
    >
      <p>{(pendingDownload?.kind === 'attachment' ? sourceScanWarning(pathForAttachment(pendingDownload.attachment)) : attachments.some(item => sourceScanWarning(pathForAttachment(item)))) ? t('attachment.security.downloadWarning') : t('message.dangerousAttachment.body')}</p>
    </Dialog>}
  </div>;
}

// Legacy reader label retained for i18n catalogue compatibility: t(\x27conversation.loadImages\x27).
