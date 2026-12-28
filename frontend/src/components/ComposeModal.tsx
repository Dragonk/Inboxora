import type { DraftPreviewSource } from '../utils/attachments/draftPreview.ts';
import { attachmentBatchIssue } from '../utils/attachmentUpload.ts';
import { useBackLayer } from '../hooks/useBackNavigation.ts';
import { useState, useRef, useEffect, useCallback, forwardRef, lazy, Suspense } from 'react';
import type { Editor } from '@tiptap/react';
import type { CSSProperties, MouseEventHandler, ReactNode } from 'react';
import type { ChangeEvent } from 'react';
import { shouldAutosave, isAutosaveDue } from '../utils/draftAutosave.ts';
import { isDraftSnapshotCurrent } from '../utils/draftSaveAcknowledgement.ts';
import { useTranslation } from 'react-i18next';
import DOMPurify from 'dompurify';
import { useStore } from '../store/index.ts';
import type { ComposeDraft } from '../store/index.ts';
import { createComposeTransactionGuard } from '../utils/composeTransactionGuard.ts';
import { isDefiniteQueueRejection } from '../utils/queuedSubmission.ts';
import SchedulePicker from './SchedulePicker.tsx';
import ComposeSignatureField from './ComposeSignatureField.tsx';
import { scheduledActionErrorKey } from '../utils/scheduledMail.ts';
import { Button, Dialog } from './ui.tsx';
import SendSplitButton from './SendSplitButton.tsx';
import { api } from '../utils/api.ts';
import { useMobile } from '../hooks/useMobile.ts';
import { useUiScale, descale } from '../hooks/useUiScale.ts';
import { useEditor, EditorContent, useEditorState, NodeViewWrapper, ReactNodeViewRenderer } from '@tiptap/react';
import { Extension } from '@tiptap/core';
import StarterKit from '@tiptap/starter-kit';
import Placeholder from '@tiptap/extension-placeholder';
import { TextStyle, Color as TiptapColor, FontFamily, BackgroundColor } from '@tiptap/extension-text-style';
import { TextAlign } from '@tiptap/extension-text-align';
import Image from '@tiptap/extension-image';
import { Table } from '@tiptap/extension-table';
import { TableRow } from '@tiptap/extension-table-row';
import { TableHeader } from '@tiptap/extension-table-header';
import { TableCell } from '@tiptap/extension-table-cell';
import { toAppError } from '../utils/errors.ts';
import { resolveComposeBodyIsHtml, shouldIncludeSignatureOverride, shouldShowSignatureEditor } from '../utils/composeFormat.ts';
import { normalizeMailbox, partitionRejectedRecipients } from '../utils/retryRecipients.ts';
import { postSendRefreshManager } from '../utils/postSendRefresh.ts';
import { DefaultRecipients, defaultRecipientsForSender, type RecipientField } from '../utils/defaultRecipients.ts';
import { initialComposeSender } from '../utils/composeSender.ts';
import { allowedCatchAllDomains, validateCatchAllSenderAddress } from '../utils/catchAllSenders.ts';

const ComposeAttachmentPreview = lazy(() => import('./attachments/ComposeAttachmentPreview.tsx'));

// Resize an image blob/file to max maxW pixels wide, preserving aspect ratio.
// Returns a Promise<string> of a base64 data URL.
export function resizeImageToDataUrl(file: File, maxW = 800): Promise<string> {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      const scale = img.width > maxW ? maxW / img.width : 1;
      const canvas = document.createElement('canvas');
      canvas.width = Math.round(img.width * scale);
      canvas.height = Math.round(img.height * scale);
      const ctx = canvas.getContext('2d');
      if (!ctx) { reject(new Error('2D canvas context unavailable')); return; }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      resolve(canvas.toDataURL(file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.85));
    };
    img.onerror = reject;
    img.src = url;
  });
}

function ResizableImageView({ node, updateAttributes, selected }: { node: { attrs: { src?: string; alt?: string | null; title?: string | null; width?: number; [key: string]: unknown } }; updateAttributes: (attrs: Record<string, unknown>) => void; selected?: boolean }) {
  const imgRef = useRef<HTMLImageElement | null>(null);
  const { src, alt, title, width } = node.attrs;

  const onMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = imgRef.current ? imgRef.current.offsetWidth : (width ?? 200);

    const onMouseMove = (ev: MouseEvent) => {
      const newWidth = Math.max(50, Math.round(startW + ev.clientX - startX));
      if (imgRef.current) imgRef.current.style.width = `${newWidth}px`;
    };
    const onMouseUp = (ev: MouseEvent) => {
      document.removeEventListener('mousemove', onMouseMove);
      document.removeEventListener('mouseup', onMouseUp);
      updateAttributes({ width: Math.max(50, Math.round(startW + ev.clientX - startX)) });
    };
    document.addEventListener('mousemove', onMouseMove);
    document.addEventListener('mouseup', onMouseUp);
  }, [width, updateAttributes]);

  return (
    <NodeViewWrapper as="span" style={{ display: 'inline-block', position: 'relative' }}>
      <img
        ref={imgRef}
        src={src}
        alt={alt || ''}
        title={title || undefined}
        draggable={false}
        style={{
          width: width ? `${width}px` : undefined,
          maxWidth: '100%',
          outline: selected ? '2px solid var(--accent)' : 'none',
        }}
      />
      {selected && (
        <span
          contentEditable={false}
          onMouseDown={onMouseDown}
          style={{
            position: 'absolute',
            right: -4,
            bottom: -4,
            width: 10,
            height: 10,
            background: 'var(--accent)',
            cursor: 'nwse-resize',
            borderRadius: 2,
            userSelect: 'none',
          }}
        />
      )}
    </NodeViewWrapper>
  );
}

const ResizableImage = Image.extend({
  addAttributes() {
    return {
      ...this.parent?.(),
      width: {
        default: null,
        parseHTML: el => parseInt(el.getAttribute('width') || el.style.width, 10) || null,
        renderHTML: attrs => attrs.width ? { width: String(attrs.width), style: `width: ${attrs.width}px; max-width: 100%;` } : {},
      },
    };
  },
  addNodeView() {
    return ReactNodeViewRenderer(ResizableImageView);
  },
});

function stripHtml(html: string): string {
  const div = document.createElement('div');
  div.innerHTML = html;
  return div.innerText || div.textContent || '';
}

// Normalize address arrays to comma-separated string
// Handles: plain strings, {email} objects, {name, email} objects
/** A recipient as it arrives from the store or a chip list. */
type RecipientInput = string | { email?: string; name?: string | null };

/** A contact suggestion returned by the /search/contacts endpoint. */
type ContactSuggestion = { email: string; name?: string | null };

/** The AI compose actions offered by the toolbar. */
type AiAction = 'draft' | 'improve' | 'shorten' | 'grammar';

function normalizeTo(arr: string | RecipientInput[] | null | undefined): string {
  if (!arr) return '';
  const list: RecipientInput[] = typeof arr === 'string' ? [arr] : arr;
  if (!list.length) return '';
  return list.map((t: RecipientInput) => {
    if (typeof t === 'string') return t;
    if (t && (t.email || t.name)) {
      if (t.name && t.email) {
        // Quote display names that contain characters parseChips treats as delimiters
        // (comma) or address syntax (< > "), so a name like "Lastname, FirstName" stays
        // a single recipient instead of splitting into two. Embedded quotes are stripped
        // rather than escaped so the quote-aware splitter never miscounts (backslash
        // escapes aren't handled there); a double-quote inside a display name is
        // vanishingly rare and cosmetic. The backend (parseAddress / nodemailer) parses
        // the quoted form correctly. Fixes #224.
        const name = /[",<>]/.test(t.name) ? `"${t.name.replace(/"/g, '')}"` : t.name;
        return `${name} <${t.email}>`;
      }
      return t.email || t.name || '';
    }
    return '';
  }).filter(Boolean).join(', ');
}

// Parse a normalizeTo string (or raw value) into an array of chips.
// Splits on commas that are not inside quoted strings ("...") or angle brackets (<...>),
// so display names like "Smith, John <j@example.com>" are kept intact.
function parseChips(val: unknown): string[] {
  const str = typeof val === 'string' ? val : normalizeTo(val as RecipientInput[] | null | undefined);
  if (!str) return [];
  const parts: string[] = [];
  let current = '';
  let inQuote = false;
  let inAngle = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '"' && !inAngle) {
      inQuote = !inQuote;
      current += ch;
    } else if (ch === '<' && !inQuote) {
      inAngle = true;
      current += ch;
    } else if (ch === '>' && !inQuote) {
      inAngle = false;
      current += ch;
    } else if (ch === ',' && !inQuote && !inAngle) {
      const trimmed = current.trim();
      if (trimmed) parts.push(trimmed);
      current = '';
    } else {
      current += ch;
    }
  }
  const trimmed = current.trim();
  if (trimmed) parts.push(trimmed);
  return parts;
}

/** Compose session-scoped immediate or queued mail with visible defaults and immutable retry identities. */
export default function ComposeModal() {
  const { t } = useTranslation();
  const { closeCompose, composeData, pendingComposeData, activatePendingCompose, cancelPendingCompose, isLocked,
    accounts, addNotification, setSelectedAccount, plaintextEmail: preferredPlaintext, undoSendSeconds, undoSendPreferencesStatus, undoSendSecondsSaving } = useStore();
  // A persisted draft owns its editor format; profile preference only seeds new compose sessions.
  const [bodyIsHtml] = useState(() => resolveComposeBodyIsHtml(composeData?.bodyIsHtml, preferredPlaintext));
  const plaintextCompose = !bodyIsHtml;
  const isMobile = useMobile();
  const uiScale = useUiScale();

  const isReply = !!(composeData?.isReply || composeData?.isReplyAll);
  const isForward = !!composeData?.isForward;
  const initialComposeDataRef = useRef(composeData);
  const hasPersistedSignature = Object.prototype.hasOwnProperty.call(initialComposeDataRef.current ?? {}, 'editedSignature');

  // Request order, document edits and recipient edits are intentionally separate:
  // a response may be newest while its snapshot is still older than the editor.
  const draftEditRevisionRef = useRef(0);
  const recipientRevisionRef = useRef({ to: 0, cc: 0, bcc: 0 });
  const recordDraftEdit = () => {
    draftEditRevisionRef.current += 1;
    lastEditAtRef.current = Date.now();
  };
  const recordRecipientEdit = (field: 'to' | 'cc' | 'bcc') => {
    recipientRevisionRef.current[field] += 1;
    recordDraftEdit();
  };
  const [recipientSeed] = useState(() => {
    const sender = initialComposeSender({ accounts, draft: composeData,
      selectedAccountId: useStore.getState().selectedAccountId,
      lastUsedAccountId: localStorage.getItem('mailflow_last_from_account') });
    const senderParts = sender.startsWith('alias:') ? sender.split(':') : null;
    const catchAllEnd = sender.startsWith('catchall:') ? sender.lastIndexOf(':') : -1;
    const accountId = senderParts ? senderParts[2]
      : catchAllEnd > 'catchall:'.length ? sender.slice(catchAllEnd + 1)
        : sender.replace('account:', '');
    const aliasId = senderParts?.[1] ?? null;
    const recipients = { to: parseChips(composeData?.to), cc: parseChips(composeData?.cc), bcc: parseChips(composeData?.bcc) };
    const account = accounts.find(candidate => candidate.id === accountId);
    const owner = new DefaultRecipients(defaultRecipientsForSender(account, aliasId), recipients,
      composeData?.draftUid != null || !!composeData?.draftRowId || !!composeData?.queuedMail, !!composeData?.isReplyAll);
    if (composeData?.queuedMail || composeData?.queuedRetryRecipients) owner.enterRetryMode();
    return { recipients, owner };
  });
  const [toChips, setToChipsState] = useState(() => recipientSeed.recipients.to);
  const [toInput, setToInputState] = useState('');
  const [ccChips, setCcChipsState] = useState(() => recipientSeed.recipients.cc);
  const [ccInput, setCcInputState] = useState('');
  const [bccChips, setBccChipsState] = useState(() => recipientSeed.recipients.bcc);
  const [bccInput, setBccInputState] = useState('');
  /** Apply manual chip edits while preserving draft revisions and relinquishing matching automatic recipients. */
  const setRecipientChips = (field: RecipientField, value: string[]) => {
    if (sendingRef.current || frozenQueueRef.current || !currentCompose()) return;
    const current = { to: toChips, cc: ccChips, bcc: bccChips };
    const next = recipientSeed.owner.editRecipients(field, value, current);
    if (next.to !== current.to) { recordRecipientEdit('to'); setToChipsState(next.to); }
    if (next.cc !== current.cc) { recordRecipientEdit('cc'); setCcChipsState(next.cc); }
    if (next.bcc !== current.bcc) { recordRecipientEdit('bcc'); setBccChipsState(next.bcc); }
  };
  /** Reconcile unfinished input before keyboard submission and record the affected draft fields. */
  const setRecipientInput = (field: RecipientField, value: string) => {
    if (sendingRef.current || frozenQueueRef.current || !currentCompose()) return;
    const current = { to: toChips, cc: ccChips, bcc: bccChips };
    const next = recipientSeed.owner.editPending(field, value, current);
    if (next.to !== current.to) { recordRecipientEdit('to'); setToChipsState(next.to); }
    if (next.cc !== current.cc) { recordRecipientEdit('cc'); setCcChipsState(next.cc); }
    if (next.bcc !== current.bcc) { recordRecipientEdit('bcc'); setBccChipsState(next.bcc); }
    recordRecipientEdit(field);
    if (field === 'to') setToInputState(value);
    else if (field === 'cc') setCcInputState(value);
    else setBccInputState(value);
  };
  /** Route committed TO edits through recipient ownership and draft tracking. */
  const setToChips = (value: string[]) => setRecipientChips('to', value);
  /** Route uncommitted TO edits through recipient ownership and draft tracking. */
  const setToInput = (value: string) => setRecipientInput('to', value);
  /** Route committed CC edits through recipient ownership and draft tracking. */
  const setCcChips = (value: string[]) => setRecipientChips('cc', value);
  /** Route uncommitted CC edits through recipient ownership and draft tracking. */
  const setCcInput = (value: string) => setRecipientInput('cc', value);
  /** Route committed BCC edits through recipient ownership and draft tracking. */
  const setBccChips = (value: string[]) => setRecipientChips('bcc', value);
  /** Route uncommitted BCC edits through recipient ownership and draft tracking. */
  const setBccInput = (value: string) => setRecipientInput('bcc', value);
  const [subject, setSubjectState] = useState(() => composeData?.subject || '');
  const setSubject = (value: React.SetStateAction<string>) => { recordDraftEdit(); setSubjectState(value); };
  const [body, setBodyState] = useState(() => composeData?.body || '');
  const setBody = (value: React.SetStateAction<string>) => { recordDraftEdit(); setBodyState(value); };
  const [quotedBody, setQuotedBodyState] = useState(() => composeData?.quotedBody || '');
  const setQuotedBody = (value: React.SetStateAction<string>) => { recordDraftEdit(); setQuotedBodyState(value); };
  const quotedBodyHtmlRef = useRef(composeData?.quotedBodyHtml || null);
  const quotedBodyHtml = quotedBodyHtmlRef.current;
  const [showDiscardSheet, setShowDiscardSheet] = useState(false);
  const [showEmptySubjectWarn, setShowEmptySubjectWarn] = useState(false);
  const [showForgottenAttachWarn, setShowForgottenAttachWarn] = useState(false);
  const [showCloseDialog, setShowCloseDialog] = useState(false);
  const [showAttachWarnForDraft, setShowAttachWarnForDraft] = useState(false);
  const [attachWarnDraftCloseAfter, setAttachWarnDraftCloseAfter] = useState(false);
  const [showPrioritySheet, setShowPrioritySheet] = useState(false);
  const [showCcBccMenu, setShowCcBccMenu] = useState(false);
  const [ccBccMenuPos, setCcBccMenuPos] = useState<{ top: number; right: number } | null>(null);
  const ccBccMenuBtnRef = useRef<HTMLButtonElement | null>(null);
  const [draftUid, setDraftUid] = useState(() => composeData?.draftUid ?? null);
  const [draftUidValidity, setDraftUidValidity] = useState(() => composeData?.draftUidValidity ?? null);
  const [draftFolder, setDraftFolder] = useState(() => composeData?.draftFolder ?? null);
  const [draftAccountId, setDraftAccountId] = useState(() => composeData?.accountId ?? null);
  const [savingDraft, setSavingDraftState] = useState(false);
  const savingDraftRef = useRef(false);
  /** Synchronize the save mutex before React renders submission disabled states. */
  const setSavingDraft = (value: boolean) => { savingDraftRef.current = value; setSavingDraftState(value); };
  // A response may arrive after another draft request has started. Only the
  // latest invocation is allowed to advance the saved baseline.
  const draftSaveVersionRef = useRef(0);
  const [attachments, setAttachmentsState] = useState<Array<{ name?: string; size?: number; [key: string]: unknown }>>(() => (composeData?.attachments ?? []).map(a => ({ name: a.filename, data: a.content, type: a.contentType, size: Math.floor(a.content.length * 3 / 4) })));
  const attachmentValues = useRef(attachments);
  const setAttachments = (value: React.SetStateAction<typeof attachments>) => {
    const next = typeof value === 'function' ? value(attachmentValues.current) : value;
    attachmentValues.current = next; recordDraftEdit(); setAttachmentsState(next);
  };
  /**
   * The limits the sending account's transport is measured against, asked of the server (P06).
   *
   * The server stays authoritative — every refusal it answers still carries the same domain code — but a file
   * the server would refuse does not have to be read into memory and uploaded first to learn that. A limit
   * reported as `null` is one the transport does not have, which is not the same as zero.
   */
  const [sendLimits, setSendLimits] = useState<{ transport?: string; limits?: { singleAttachmentBytes?: number | null; totalAttachmentBytes?: number | null; inlineImageBytes?: number | null } } | null>(null);
  const [fwdAttachments, setFwdAttachmentsState] = useState(() => composeData?.forwardedAttachments || []);
  const forwardedValues = useRef(fwdAttachments);
  const setFwdAttachments = (value: React.SetStateAction<typeof fwdAttachments>) => {
    const next = typeof value === 'function' ? value(forwardedValues.current) : value;
    forwardedValues.current = next; recordDraftEdit(); setFwdAttachmentsState(next);
  };
  const warningMiB = useStore(state => state.attachmentWarningMiB);
  const pendingReads = useRef(new Map<FileReader, File>());
  const readGeneration = useRef(0);
  const [readingFiles, setReadingFiles] = useState(false);
  const [fileDropActive, setFileDropActive] = useState(false);
  const dragDepth = useRef(0);
  const cancelAttachmentReads = () => {
    readGeneration.current++;
    for (const reader of pendingReads.current.keys()) reader.abort();
    pendingReads.current.clear(); setReadingFiles(false);
  };
  useEffect(() => () => { readGeneration.current++; for (const reader of pendingReads.current.keys()) reader.abort(); pendingReads.current.clear(); }, []);

  // Baseline values captured at open time — updated after each successful keep-open save
  // so isDirty() reflects changes since the last save, not since the modal opened.
  const initialBodyRef = useRef(composeData?.body || '');
  const initialSubjectRef = useRef(composeData?.subject || '');
  const initialToRef = useRef(recipientSeed.recipients.to.join(', '));
  const initialCcRef = useRef(recipientSeed.recipients.cc.join(', '));
  const initialBccRef = useRef(recipientSeed.recipients.bcc.join(', '));
  const initialFromRef = useRef<string | null>(null);
  const initialQuotedBodyRef = useRef(composeData?.quotedBody || '');
  const initialQuotedBodyHtmlRef = useRef<string | null>(composeData?.quotedBodyHtml || null);
  const initialEditedSignatureRef = useRef<string | null>(composeData?.editedSignature ?? null);
  // Start at fwdAttachments.length so pre-loaded forwarded attachments aren't dirty.
  const savedAttachmentCountRef = useRef((composeData?.forwardedAttachments || []).length + (composeData?.attachments ?? []).length);
  // True when the compose was opened by clicking an existing draft from the list.
  // Used by handleClose to decide whether to prompt about an unmodified draft.
  const draftWasPreExisting = useRef(composeData?.draftUid != null);
  const [showCc, setShowCc] = useState(() => recipientSeed.recipients.cc.length > 0);
  const [showBcc, setShowBcc] = useState(() => recipientSeed.recipients.bcc.length > 0);

  // Re-apply the compose data captured at mount. Later store changes belong to other
  // compose sessions and must not overwrite edits in this one.
  useEffect(() => {
    const initialComposeData = initialComposeDataRef.current;
    if (initialComposeData?.subject) setSubjectState(initialComposeData.subject);
    if (initialComposeData?.body !== undefined) setBodyState(initialComposeData.body);
    if (initialComposeData?.quotedBody !== undefined) setQuotedBodyState(initialComposeData.quotedBody);
  }, []);

  /** Resolve the initial sender once from loaded account preferences and the compose intent. */
  const initialFromValue = () => initialComposeSender({
    accounts,
    draft: composeData,
    selectedAccountId: useStore.getState().selectedAccountId,
    lastUsedAccountId: localStorage.getItem('mailflow_last_from_account'),
  });
  const [fromValue, setFromValueState] = useState(initialFromValue);
  const [customFrom, setCustomFromState] = useState(() => {
    const stored = composeData?.fromAddress;
    if (typeof stored === 'string' && stored.trim()) return stored;
    if (fromValue.startsWith('catchall:')) {
      const end = fromValue.lastIndexOf(':');
      if (end > 'catchall:'.length) return fromValue.slice('catchall:'.length, end);
    }
    return '';
  });
  if (initialFromRef.current === null) initialFromRef.current = fromValue;

  const resolveFrom = (val: string | null | undefined) => {
    if (!val) return { accountId: '', aliasId: null, fromAddress: null };
    if (val.startsWith('alias:')) {
      const parts = val.split(':');
      return { aliasId: parts[1], accountId: parts[2], fromAddress: null };
    }
    if (val.startsWith('catchall:')) {
      const end = val.lastIndexOf(':');
      if (end > 'catchall:'.length) {
        return { accountId: val.slice(end + 1), aliasId: null, fromAddress: val.slice('catchall:'.length, end) };
      }
      return { accountId: '', aliasId: null, fromAddress: null };
    }
    return { accountId: val.replace('account:', ''), aliasId: null, fromAddress: null };
  };

  const fromResolved = resolveFrom(fromValue);
  const fromAccount = accounts.find(a => a.id === fromResolved.accountId);
  const fromCatchAllDomains = allowedCatchAllDomains(fromAccount);
  const customFromValidation = fromResolved.fromAddress !== null
    ? validateCatchAllSenderAddress(fromResolved.fromAddress, fromCatchAllDomains)
    : null;
  const customFromError = customFromValidation && !('address' in customFromValidation)
    ? t(customFromValidation.error === 'domain' ? 'compose.fromDomainNotAllowed' : 'compose.fromInvalidAddress')
    : '';
  const resolvedFromAddress = customFromValidation && 'address' in customFromValidation ? customFromValidation.address : null;
  const showCustomFrom = fromCatchAllDomains.length > 0 || customFrom.length > 0 || fromResolved.fromAddress !== null;
  const senderBaseKey = fromResolved.fromAddress !== null ? `account:${fromResolved.accountId}` : fromValue;

  const renderFromOptions = () => (
    <>
      {accounts.map(a => {
        const aliases = a.aliases || [];
        const displayName = a.sender_name || a.name;
        if (!aliases.length) {
          return (
            <option key={a.id} value={`account:${a.id}`} style={{ background: 'var(--bg-tertiary)' }}>
              {displayName} &lt;{a.email_address}&gt;
            </option>
          );
        }
        return (
          <optgroup key={a.id} label={a.name ?? undefined} style={{ background: 'var(--bg-tertiary)' }}>
            <option value={`account:${a.id}`} style={{ background: 'var(--bg-tertiary)' }}>
              {displayName} &lt;{a.email_address}&gt;
            </option>
            {aliases.map(alias => (
              <option key={alias.id} value={`alias:${alias.id}:${a.id}`} style={{ background: 'var(--bg-tertiary)' }}>
                {alias.name} &lt;{alias.email}&gt;
              </option>
            ))}
          </optgroup>
        );
      })}
      {customFrom.trim() && fromResolved.fromAddress !== null && (
        <option value={fromValue} style={{ background: 'var(--bg-tertiary)' }}>
          {t('compose.customSenderOption', { address: customFrom.trim() })}
        </option>
      )}
    </>
  );

  const switchSenderDefaults = (resolved: { accountId: string; aliasId: string | null }) => {
    const account = accounts.find(candidate => candidate.id === resolved.accountId);
    const next = recipientSeed.owner.switchAccount(defaultRecipientsForSender(account, resolved.aliasId),
      { to: toChips, cc: ccChips, bcc: bccChips }, { to: toInput, cc: ccInput, bcc: bccInput });
    setToChipsState(next.to); setCcChipsState(next.cc); setBccChipsState(next.bcc);
    for (const field of ['to', 'cc', 'bcc'] as const) recipientRevisionRef.current[field] += 1;
    if (next.cc.length) setShowCc(true);
    if (next.bcc.length) setShowBcc(true);
  };

  /** Change the sender while retaining explicit recipients and the partial-delivery retry destination set. */
  const setFromValue = (value: string) => {
    if (sendingRef.current || frozenQueueRef.current || !currentCompose()) return;
    const resolved = resolveFrom(value);
    switchSenderDefaults(resolved);
    cancelAttachmentReads(); setSendLimits(null);
    recordDraftEdit(); setFromValueState(value);
  };

  const handleFromSelectChange = (value: string) => {
    if (sendingRef.current || frozenQueueRef.current || !currentCompose()) return;
    const resolved = resolveFrom(value);
    setCustomFromState(resolved.fromAddress ?? '');
    setFromValue(value);
  };

  /** Edit a catch-all From without resetting the signature or cancelling attachment work. */
  const setCustomFrom = (value: string) => {
    if (sendingRef.current || frozenQueueRef.current || !currentCompose()) return;
    const accountId = fromResolved.accountId;
    if (!accountId) return;
    setCustomFromState(value);
    recordDraftEdit();
    if (fromResolved.aliasId) switchSenderDefaults({ accountId, aliasId: null });
    if (!value.trim()) {
      setFromValueState(`account:${accountId}`);
      return;
    }
    setFromValueState(`catchall:${value}:${accountId}`);
  };

  const sendingAccountId = fromResolved.accountId;
  // Ask once per sending account; a late answer must not apply to a later session or another account.
  useEffect(() => {
    if (!sendingAccountId) { setSendLimits(null); return; }
    let cancelled = false; setSendLimits(null);
    api.getSendLimits(sendingAccountId)
      .then((data: { transport?: string; limits?: { singleAttachmentBytes?: number | null; totalAttachmentBytes?: number | null; inlineImageBytes?: number | null } }) => {
        if (!cancelled) setSendLimits(data ?? null);
      })
      .catch(() => { if (!cancelled) setSendLimits(null); });
    return () => { cancelled = true; };
  }, [sendingAccountId]);

  const limitTransportName = (transport?: string) => transport === 'microsoft_graph'
    ? t('compose.limitTransportGraph')
    : transport === 'gmail_api'
      ? t('compose.limitTransportGmail')
      : t('compose.limitTransportSmtp');
  const fromAlias = fromResolved.aliasId
    ? fromAccount?.aliases?.find(al => al.id === fromResolved.aliasId)
    : null;
  const fromSignature = fromAlias
    ? (fromAlias.signature !== null && fromAlias.signature !== undefined ? fromAlias.signature : fromAccount?.signature || null)
    : (fromAccount?.signature || null);

  const getSuggestions = useCallback(async (q: string): Promise<ContactSuggestion[]> => {
    try {
      const data = await api.suggestContacts(q);
      return data.contacts || [];
    } catch { return []; }
  }, []);

  const [replyAll, setReplyAll] = useState(() => !!composeData?.isReplyAll);
  const [sending, setSendingState] = useState(false);
  const sendingRef = useRef(false);
  /** Lock recipient mutations synchronously, including callbacks captured before React rerenders. */
  const setSending = (value: boolean) => {
    sendingRef.current = value;
    setSendingState(value);
  };
  const [error, setError] = useState('');
  const [priority, setPriorityState] = useState<string>(composeData?.priority ?? 'normal');
  const setPriority = (value: string) => { recordDraftEdit(); setPriorityState(value); };
  const initialPriorityRef = useRef(priority);
  const initialAttachmentsRef = useRef(JSON.stringify({ attachments, fwdAttachments }));
  const [showSchedule, setShowSchedule] = useState(false);
  const [showMergeConfirm, setShowMergeConfirm] = useState(false);
  const mergeConfirmedRef = useRef(false);
  const mergeRecipientCount = new Set([...toChips, toInput, ...ccChips, ccInput, ...bccChips, bccInput]
    .map(value => value.trim()).filter(Boolean).map(normalizeMailbox)).size;
  const mergePendingRef = useRef(false);
  const queuedRevisionRef = useRef(composeData?.queuedMail?.revision);
  const scheduleSelectionRef = useRef<{ scheduledAt: string; timeZone: string } | null>(null);
  const frozenQueueRef = useRef<{ path: string; body: Record<string, unknown>; method: 'POST' | 'PUT' } | null>(null);
  const [queueRetry, setQueueRetry] = useState(false);
  // A replay closes over the original snapshot and revision, independently of explicit submissions.
  const autosaveReceiptRef = useRef<(() => Promise<void>) | null>(null);
  const [autosavePending, setAutosavePending] = useState(false);
  const queuedConflictRef = useRef(false);
  const [queuedConflict, setQueuedConflict] = useState(false);
  const composeEpochRef = useRef(useStore.getState().authEpoch);
  const composeAliveRef = useRef(true);
  useEffect(() => { composeAliveRef.current = true; return () => { composeAliveRef.current = false; }; }, []);
  /** Fence asynchronous completions and mutations to the original unlocked compose session. */
  const currentCompose = () => composeAliveRef.current && useStore.getState().authEpoch === composeEpochRef.current
    && !useStore.getState().isLocked && useStore.getState().composing && useStore.getState().composeData === initialComposeDataRef.current;
  const [draftPreview, setDraftPreview] = useState<{ files: DraftPreviewSource[]; index: number } | null>(null);
  const [minimized, setMinimized] = useState(false);
  const [maximized, setMaximized] = useState(false);
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const [customSize, setCustomSize] = useState(() => {
    try {
      const saved = localStorage.getItem('mailflow_compose_size');
      if (!saved) return null;
      const { width, height } = JSON.parse(saved);
      return {
        width:  Math.min(Math.max(360, width),  window.innerWidth  - 16),
        height: Math.min(Math.max(200, height), window.innerHeight - 40),
      };
    } catch { return null; }
  });
  const [showReplyType, setShowReplyType] = useState(false);
  const [htmlMode, setHtmlModeState] = useState(false);
  const setHtmlMode = (value: React.SetStateAction<boolean>) => { recordDraftEdit(); setHtmlModeState(value); };
  const [htmlSource, setHtmlSourceState] = useState('');
  const setHtmlSource = (value: React.SetStateAction<string>) => { recordDraftEdit(); setHtmlSourceState(value); };
  const [aiStatus, setAiStatus] = useState<{ enabled?: boolean; features?: { summarize?: boolean; compose?: boolean; [key: string]: unknown }; [key: string]: unknown } | null>(null);
  const [aiPanel, setAiPanel] = useState<{ text?: string; status?: string; [key: string]: unknown } | null>(null);
  const aiAbortRef = useRef<AbortController | null>(null);
  // Stable idempotency key for the current logical send. Generated on the first send
  // attempt, reused across retries (so a retry after a lost response dedupes rather than
  // double-sending), and cleared on success. Fixes audit finding [1].
  const idempotencyKeyRef = useRef<string | null>(null);
  /**
   * True once the server answered `SEND_OUTCOME_UNKNOWN` for the current key.
   *
   * The key is deliberately **kept** in that state: an ordinary click then lands on the same durable intent and
   * the server refuses to dispatch a second message, so a lost answer cannot silently become a duplicate
   * (MAIL-05). Sending again is an explicit action below, which names the duplicate risk and mints a new key so
   * the server treats it as a genuinely new operation.
   */
  const sendOutcomeUnknownRef = useRef(false);
  const replyTypeRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const shouldPositionCursorRef = useRef(isReply || isForward);
  const initialFocusRef = useRef(document.activeElement);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const signatureRef = useRef<HTMLDivElement | null>(null);
  const quotedHtmlRef = useRef<HTMLDivElement | null>(null);
  const composeWindowRef = useRef<HTMLDivElement | null>(null);
  const posRef = useRef<{ x: number; y: number } | null>(null);
  const customSizeRef = useRef<{ width?: number; height?: number } | null>(null);
  const dragCleanupRef = useRef<((options?: { commit?: boolean }) => void) | null>(null);
  posRef.current = pos;
  customSizeRef.current = customSize;

  const [plainSig, setPlainSigState] = useState(() => composeData?.editedSignature !== undefined ? (composeData.editedSignatureIsHtml === false ? (composeData.editedSignature || '') : stripHtml(composeData.editedSignature || '')) : (fromSignature ? stripHtml(fromSignature) : ''));
  const setPlainSig = (value: React.SetStateAction<string>) => { recordDraftEdit(); setPlainSigState(value); };
  // Tracks the user's current (possibly edited) rich-text signature; kept current by onInput.
  const signatureContentRef = useRef(composeData?.editedSignature ?? '');
  // Prevents the signature from being reset by a store refresh (same fromValue, accounts updated).
  const signatureInitializedRef = useRef(composeData?.editedSignature !== undefined);
  const prevSenderBaseKeyRef = useRef(senderBaseKey);
  // Refs avoid a component render on every editor transaction.
  const lastEditAtRef = useRef(Date.now());
  const lastSaveAtRef = useRef(Date.now());

  const editor = useEditor({
    extensions: [
      Extension.create({ name: 'frozenComposeGuard', addProseMirrorPlugins: () => [createComposeTransactionGuard(() => sendingRef.current || !!frozenQueueRef.current || !currentCompose())] }),
      StarterKit.configure({
        link: { openOnClick: false },
      }),
      TextStyle,
      TiptapColor,
      FontFamily,
      BackgroundColor,
      FontSize,
      TextAlign.configure({ types: ['heading', 'paragraph'] }),
      ResizableImage.configure({ inline: true, allowBase64: true }),
      Table.configure({ resizable: false }),
      TableRow,
      TableHeader,
      TableCell,
      Placeholder.configure({ placeholder: t('compose.bodyPh') }),
    ],
    content: composeData?.body || '',
    onUpdate: () => { lastEditAtRef.current = Date.now(); recordDraftEdit(); },
    // TipTap's deferred autofocus can steal a field already chosen by the user.
    // Focus synchronously at creation, and only while the original focus is unchanged.
    autofocus: false,
    onCreate: ({ editor: createdEditor }) => {
      if (!(isReply || isForward) || plaintextCompose || !currentCompose() || createdEditor.isDestroyed) return;
      if (minimized || showDiscardSheet || showCloseDialog || showAttachWarnForDraft || showEmptySubjectWarn
        || showForgottenAttachWarn || showSchedule || showMergeConfirm || showPrioritySheet || showReplyType || showCcBccMenu) return;
      const active = document.activeElement;
      if (active !== document.body && active !== initialFocusRef.current) return;
      createdEditor.commands.setTextSelection(0);
      createdEditor.view.focus();
    },
    immediatelyRender: false,
    editorProps: {
      attributes: { spellcheck: 'true' },
      handlePaste(view, event) {
        // If clipboard has HTML containing a table (e.g. from Excel), let
        // TipTap parse it natively — Excel provides both image/png and text/html;
        // without this check the image path wins and the table is lost.
        const html = event.clipboardData?.getData('text/html') ?? '';
        if (html && /<table[\s>]/i.test(html)) return false;
        const items = Array.from(event.clipboardData?.items || []);
        const imageItem = items.find(it => it.type.startsWith('image/'));
        if (!imageItem) return false;
        event.preventDefault();
        const file = imageItem.getAsFile();
        if (file) {
          resizeImageToDataUrl(file).then(dataUrl => {
            if (!currentCompose() || sendingRef.current || frozenQueueRef.current) return;
            view.dispatch(view.state.tr.replaceSelectionWith(
              view.state.schema.nodes.image.create({ src: dataUrl })
            ));
          }).catch(() => {});
        }
        return true;
      },
    },
  });

  const editorFrozen = sending || queueRetry || (!!composeData?.queuedMail && savingDraft && !!frozenQueueRef.current);
  useEffect(() => { editor?.setEditable(!editorFrozen); }, [editor, editorFrozen]);

  useEffect(() => {
    if (!editor || isReply || isForward) return;
    const size = localStorage.getItem('mailflow_compose_font_size') || DEFAULT_FONT_SIZE;
    const family = localStorage.getItem('mailflow_compose_font_family');
    editor.commands.setFontSize(size);
    if (family) editor.commands.setFontFamily(family);
  }, [editor, isReply, isForward]);

  const insertImageIntoEditor = useCallback(async (file: File): Promise<void> => {
    if (!file || !file.type.startsWith('image/')) return;
    try {
      const dataUrl = await resizeImageToDataUrl(file);
      editor?.chain().focus().setImage({ src: dataUrl }).run();
    } catch { /* intentional */ }
  }, [editor]);

  // Track visible viewport height so the compose panel shrinks with the keyboard.
  // Also pin the panel's top edge to the visual viewport to prevent it shifting
  // up when iOS scrolls the layout viewport after a keyboard appears.
  const [viewportHeight, setViewportHeight] = useState(
    () => window.visualViewport?.height ?? window.innerHeight
  );
  const composePanelRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!isMobile) return;
    const vv = window.visualViewport;
    if (!vv) return;
    const update = () => {
      setViewportHeight(vv.height);
      // Apply top and height directly to the DOM — avoids a re-render on every
      // scroll/resize tick. Updating height here (not just top) ensures the panel
      // shrinks immediately when the keyboard opens rather than waiting a frame,
      // which would leave it extending behind the keyboard.
      if (composePanelRef.current) {
        composePanelRef.current.style.top = vv.offsetTop + 'px';
        composePanelRef.current.style.height = vv.height + 'px';
      }
    };
    vv.addEventListener('resize', update);
    vv.addEventListener('scroll', update);
    return () => {
      vv.removeEventListener('resize', update);
      vv.removeEventListener('scroll', update);
    };
  }, [isMobile]);

  useEffect(() => {
    const clamp = () => {
      if (!posRef.current) return;
      const w = customSizeRef.current?.width || 540;
      setPos(prev => prev ? {
        x: Math.max(0, Math.min(window.innerWidth - w, prev.x)),
        y: Math.max(0, Math.min(window.innerHeight - 40, prev.y)),
      } : prev);
    };
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
  }, []);

  // On mobile, prevent iOS from auto-zooming when inputs are focused.
  // All inputs already use 16px font-size but iOS can still scale on focus
  // inside position:fixed overlays. Restore the original content on unmount.
  useEffect(() => {
    if (!isMobile) return;
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!meta) return;
    const original = meta.content;
    if (!original.includes('maximum-scale')) {
      meta.content = original + ', maximum-scale=1';
    }
    return () => { meta.content = original; };
  }, [isMobile]);

  useEffect(() => {
    api.ai.status().then(setAiStatus).catch(() => {});
    return () => { aiAbortRef.current?.abort(); };
  }, []);

  // Position the initial reply/forward cursor once without stealing focus later.
  useEffect(() => {
    if (shouldPositionCursorRef.current && textareaRef.current) {
      textareaRef.current.setSelectionRange(0, 0);
      textareaRef.current.focus();
    }
  }, []);

  // Close reply type dropdown on outside click
  useEffect(() => {
    if (!showReplyType) return;
    const handler = (e: MouseEvent) => {
      if (replyTypeRef.current && e.target instanceof Node && !replyTypeRef.current.contains(e.target)) {
        setShowReplyType(false);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [showReplyType]);

  const handleTitleDragStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest('button, select, a')) return;
    if (maximized) return;
    e.preventDefault();
    const el = composeWindowRef.current;
    if (!el) return;
    // Cancel any in-progress interaction before starting a new one.
    dragCleanupRef.current?.({ commit: false });
    const captureEl = e.currentTarget;
    const pointerId = e.pointerId;
    captureEl.setPointerCapture(pointerId);
    // Finish any entry animation so getBoundingClientRect reflects the final position.
    el.getAnimations().forEach(a => a.finish());
    const rect = el.getBoundingClientRect();
    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const startX = rect.left;
    const startY = rect.top;
    const w = rect.width;
    const h = rect.height;
    // Immediately switch from bottom/right to top/left in the DOM — no re-render
    // needed, so there is no frame where the window jumps to a stale position.
    el.style.bottom = '';
    el.style.right = '';
    el.style.top = startY + 'px';
    el.style.left = startX + 'px';
    // Sync React state so subsequent re-renders use the pos !== null style branch.
    setPos({ x: startX, y: startY });
    document.body.style.cursor = 'grabbing';
    document.body.style.userSelect = 'none';
    let curX = startX;
    let curY = startY;
    // Mutate the DOM directly during drag — avoids a React re-render on every
    // pointermove event, which was the source of lag and jerkiness.
    const onMove = (ev: PointerEvent) => {
      curX = Math.max(0, Math.min(window.innerWidth - w, startX + ev.clientX - startMouseX));
      curY = Math.max(0, Math.min(Math.max(0, window.innerHeight - h), startY + ev.clientY - startMouseY));
      el.style.left = curX + 'px';
      el.style.top = curY + 'px';
    };
    const cleanup = ({ commit = true } = {}) => {
      captureEl.removeEventListener('pointermove', onMove);
      captureEl.removeEventListener('pointerup', onPointerUp);
      captureEl.removeEventListener('pointercancel', cleanupNoCommit);
      window.removeEventListener('blur', cleanupNoCommit);
      if (captureEl.hasPointerCapture?.(pointerId)) captureEl.releasePointerCapture(pointerId);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      dragCleanupRef.current = null;
      // Commit final position to React state; React will reconcile to the same
      // pixel values already in the DOM so there is no visible jump.
      if (commit) setPos({ x: curX, y: curY });
    };
    const cleanupNoCommit = () => cleanup({ commit: false });
    // cleanup takes options, so the listener wraps it rather than being it.
    const onPointerUp = () => cleanup();
    dragCleanupRef.current = cleanup;
    captureEl.addEventListener('pointermove', onMove);
    captureEl.addEventListener('pointerup', onPointerUp);
    captureEl.addEventListener('pointercancel', cleanupNoCommit);
    window.addEventListener('blur', cleanupNoCommit);
  }, [maximized]);

  const handleResizeDragStart = useCallback((e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    const el = composeWindowRef.current;
    if (!el) return;
    // Cancel any in-progress interaction before starting a new one.
    dragCleanupRef.current?.({ commit: false });
    const captureEl = e.currentTarget;
    const pointerId = e.pointerId;
    captureEl.setPointerCapture(pointerId);
    el.getAnimations().forEach(a => a.finish());
    const rect = el.getBoundingClientRect();
    const startMouseX = e.clientX;
    const startMouseY = e.clientY;
    const startWidth = rect.width;
    const startHeight = rect.height;
    // Switch to top/left positioning if not already positioned.
    el.style.bottom = '';
    el.style.right = '';
    if (!el.style.top) el.style.top = rect.top + 'px';
    if (!el.style.left) el.style.left = rect.left + 'px';
    setPos(prev => prev ?? { x: rect.left, y: rect.top });
    document.body.style.cursor = 'nwse-resize';
    document.body.style.userSelect = 'none';
    let curW = startWidth;
    let curH = startHeight;
    const onMove = (ev: PointerEvent) => {
      curW = Math.min(window.innerWidth - 16, Math.max(360, startWidth + ev.clientX - startMouseX));
      curH = Math.min(window.innerHeight - 40, Math.max(200, startHeight + ev.clientY - startMouseY));
      el.style.width = curW + 'px';
      el.style.height = curH + 'px';
    };
    const cleanup = ({ commit = true } = {}) => {
      captureEl.removeEventListener('pointermove', onMove);
      captureEl.removeEventListener('pointerup', onPointerUp);
      captureEl.removeEventListener('pointercancel', cleanupNoCommit);
      window.removeEventListener('blur', cleanupNoCommit);
      if (captureEl.hasPointerCapture?.(pointerId)) captureEl.releasePointerCapture(pointerId);
      document.body.style.cursor = '';
      document.body.style.userSelect = '';
      dragCleanupRef.current = null;
      if (commit) {
        setCustomSize({ width: curW, height: curH });
        try { localStorage.setItem('mailflow_compose_size', JSON.stringify({ width: curW, height: curH })); } catch { /* localStorage unavailable */ }
      }
    };
    const cleanupNoCommit = () => cleanup({ commit: false });
    // cleanup takes options, so the listener wraps it rather than being it.
    const onPointerUp = () => cleanup();
    dragCleanupRef.current = cleanup;
    captureEl.addEventListener('pointermove', onMove);
    captureEl.addEventListener('pointerup', onPointerUp);
    captureEl.addEventListener('pointercancel', cleanupNoCommit);
    window.addEventListener('blur', cleanupNoCommit);
  }, []);

  useEffect(() => { return () => { dragCleanupRef.current?.({ commit: false }); }; }, []);

  useEffect(() => {
    const initialSignature = initialComposeDataRef.current?.editedSignature;
    if (initialSignature !== undefined && signatureRef.current) signatureRef.current.innerHTML = DOMPurify.sanitize(initialSignature || '');
  }, []);

  // Initialise/reset the signature when the From identity changes, or when the
  // signature first becomes available (accounts loaded after component mount).
  // Does NOT reset on plain accounts-data refreshes (same fromValue, new array
  // reference) so that user edits survive background IMAP sync re-renders.
  useEffect(() => {
    if (initialComposeDataRef.current?.queuedMail) return;
    const fromValueChanged = senderBaseKey !== prevSenderBaseKeyRef.current;
    if (fromValueChanged) {
      prevSenderBaseKeyRef.current = senderBaseKey;
      signatureInitializedRef.current = false;
    }
    if (!signatureInitializedRef.current && fromSignature != null) {
      signatureInitializedRef.current = true;
      const sanitized = DOMPurify.sanitize(fromSignature);
      if (signatureRef.current) signatureRef.current.innerHTML = sanitized;
      signatureContentRef.current = sanitized;
      if (initialEditedSignatureRef.current === null) initialEditedSignatureRef.current = sanitized;
      setPlainSigState(stripHtml(fromSignature));
    } else if (fromValueChanged && fromSignature == null) {
      signatureContentRef.current = '';
      setPlainSigState('');
    }
  }, [senderBaseKey, fromSignature]);

  // Initialise quoted HTML from the compose snapshot without React managing its editable DOM.
  useEffect(() => {
    if (quotedHtmlRef.current && quotedBodyHtml) {
      // Strip <style> blocks — marketing emails use global rules like "div { margin: 0 !important }"
      // that leak out of contentEditable into the app UI. Inline style attributes are preserved.
      quotedHtmlRef.current.innerHTML = DOMPurify.sanitize(quotedBodyHtml, { FORBID_TAGS: ['style'] });
      initialQuotedBodyHtmlRef.current = quotedHtmlRef.current.innerHTML;
    }
  }, [quotedBodyHtml]);

  // Chrome re-evaluates spell check state for all contentEditable elements whenever new ones
  // are added to the DOM (e.g. signature + quoted body divs in reply/forward). Setting the
  // IDL property directly after all elements are mounted is more reliable than the HTML
  // attribute alone for programmatically-created editors.
  useEffect(() => {
    if (editor?.view?.dom) {
      editor.view.dom.spellcheck = true;
    }
  }, [editor]);

  const attachmentBytes = () => attachmentValues.current.reduce((sum, value) => sum + (Number(value.size) || 0), 0)
    + forwardedValues.current.reduce((sum, value) => sum + (Number(value.size) || 0), 0);
  const reportAttachmentLimit = (issue: NonNullable<ReturnType<typeof attachmentBatchIssue>>) => {
    const values = { name: issue.name, actual: byteSize(issue.actual), limit: byteSize(issue.limit), transport: limitTransportName(sendLimits?.transport) };
    if (issue.kind === 'single') setError(t('compose.limitAttachmentTooLarge', values));
    else setError(t('compose.limitTooLarge', values));
  };
  const addAttachmentFiles = (candidates: File[]) => {
    if (!currentCompose() || sendingRef.current || frozenQueueRef.current) return;
    const names = new Set([...attachmentValues.current.map(value => value.name), ...[...pendingReads.current.values()].map(file => file.name)]);
    const files = candidates.filter(file => { if (names.has(file.name)) return false; names.add(file.name); return true; });
    if (!files.length) return;
    if (files.length + attachmentValues.current.length + forwardedValues.current.length + pendingReads.current.size > 100) {
      setError(t('attachment.compose.tooMany')); return;
    }
    // Use conservative installation defaults until the account's authoritative response arrives.
    const limits = { singleAttachmentBytes: sendLimits?.limits?.singleAttachmentBytes ?? 25 * 1024 * 1024,
      totalAttachmentBytes: sendLimits?.limits?.totalAttachmentBytes ?? 25 * 1024 * 1024 };
    const pending = [...pendingReads.current.values()].reduce((sum, file) => sum + file.size, 0);
    const issue = attachmentBatchIssue(files, attachmentBytes(), pending, limits);
    if (issue) { reportAttachmentLimit(issue); return; }
    const generation = readGeneration.current;
    const batch = files.map(file => { const reader = new FileReader(); pendingReads.current.set(reader, file); return { file, reader }; });
    setReadingFiles(true);
    for (const { file, reader } of batch) {
      const finish = () => { pendingReads.current.delete(reader); if (generation === readGeneration.current && currentCompose()) setReadingFiles(pendingReads.current.size > 0); };
      reader.onload = () => {
        try {
          if (generation !== readGeneration.current || !currentCompose() || sendingRef.current || frozenQueueRef.current) return;
          if (typeof reader.result !== 'string' || !reader.result.includes(',')) { setError(t('attachment.compose.readError')); return; }
          const data = reader.result.slice(reader.result.indexOf(',') + 1);
          setAttachments(previous => [...previous, { name: file.name, size: file.size, type: file.type, data }]);
        } finally { finish(); }
      };
      reader.onerror = () => { if (generation === readGeneration.current && currentCompose()) setError(t('attachment.compose.readError')); finish(); };
      reader.onabort = finish;
      try { reader.readAsDataURL(file); } catch { if (currentCompose()) setError(t('attachment.compose.readError')); finish(); }
    }
  };
  const previewComposerAttachment = (index: number, forwarded = false) => {
    if (!currentCompose() || sendingRef.current || frozenQueueRef.current) return;
    const files: DraftPreviewSource[] = [];
    for (const item of forwardedValues.current) {
      if (!item.messageId || !item.part) { setError(t('attachment.compose.readError')); return; }
      files.push({ filename: item.filename || t('attachment.preview.unnamed'), type: '', size: item.size ?? undefined,
        path: `/api/mail/messages/${encodeURIComponent(item.messageId)}/attachments/${encodeURIComponent(item.part)}` });
    }
    for (const item of attachmentValues.current) files.push({
      filename: String(item.name || t('attachment.preview.unnamed')), type: typeof item.type === 'string' ? item.type : '',
      size: item.size, content: typeof item.data === 'string' ? item.data : '',
    });
    setDraftPreview({ files, index: index + (forwarded ? 0 : forwardedValues.current.length) });
  };

  const handleFileSelect = (event: ChangeEvent<HTMLInputElement>) => {
    addAttachmentFiles(Array.from(event.target.files || [])); event.target.value = '';
  };
  const fileDrag = (event: React.DragEvent) => Array.from(event.dataTransfer.types).includes('Files');
  const dropHandlers = {
    onDragEnterCapture: (event: React.DragEvent) => {
      if (!fileDrag(event)) return; event.preventDefault(); event.stopPropagation();
      dragDepth.current++; if (!sendingRef.current && !frozenQueueRef.current) setFileDropActive(true);
    },
    onDragOverCapture: (event: React.DragEvent) => {
      if (!fileDrag(event)) return; event.preventDefault(); event.stopPropagation();
      event.dataTransfer.dropEffect = sendingRef.current || frozenQueueRef.current ? 'none' : 'copy';
    },
    onDragLeaveCapture: (event: React.DragEvent) => {
      if (!fileDrag(event)) return; event.stopPropagation(); dragDepth.current = Math.max(0, dragDepth.current - 1);
      if (!dragDepth.current) setFileDropActive(false);
    },
    onDropCapture: (event: React.DragEvent) => {
      if (!fileDrag(event)) return; event.preventDefault(); event.stopPropagation();
      dragDepth.current = 0; setFileDropActive(false); addAttachmentFiles(Array.from(event.dataTransfer.files));
    },
  };
  const attachmentNotice = <>
    {readingFiles && <p role="status" className="compose-attachment-notice">{t('attachment.compose.reading')}</p>}
    {warningMiB > 0 && attachmentBytes() > warningMiB * 1024 * 1024 && <p role="status" className="compose-attachment-notice compose-attachment-warning">{t('attachment.compose.largeWarning', { size: warningMiB })}</p>}
  </>;

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
      e.preventDefault();
      if (showEmptySubjectWarn || showForgottenAttachWarn || showSchedule || showMergeConfirm || showCloseDialog || showDiscardSheet || showAttachWarnForDraft) return;
      mergePendingRef.current = false;
      scheduleSelectionRef.current = null;
      handleSend();
    }
  };

  const handleAiAction = async (action: AiAction) => {
    aiAbortRef.current?.abort();
    const controller = new AbortController();
    aiAbortRef.current = controller;

    const currentText = plaintextCompose ? body
      : (htmlMode ? htmlSource.replace(/<[^>]+>/g, ' ') : (editor?.getText() ?? ''));

    const toStr = [...toChips, ...(toInput.trim() ? [toInput.trim()] : [])].join(', ');
    const PROMPTS = {
      draft: {
        system: 'You are a professional email writing assistant. Write a complete, well-structured email based on the provided subject and recipient context. Return only the email body text. Use plain text with no markdown or HTML. Use double newlines between paragraphs.',
        user: `Subject: ${subject || '(none)'}\nTo: ${toStr || '(none)'}\n\nWrite a complete professional email.`,
      },
      improve: {
        system: 'You are a professional email writing assistant. Improve the following email for clarity, tone, and professionalism. Return only the improved email body text. Use plain text with no markdown or HTML.',
        user: currentText.trim() || '(empty)',
      },
      shorten: {
        system: 'You are a professional email writing assistant. Shorten the following email while preserving all key information. Return only the shortened email body text. Use plain text with no markdown or HTML.',
        user: currentText.trim() || '(empty)',
      },
      grammar: {
        system: 'You are a professional email writing assistant. Fix the grammar, spelling, and punctuation in the following email without changing its meaning. Return only the corrected text. Use plain text with no markdown or HTML.',
        user: currentText.trim() || '(empty)',
      },
    };
    const { system, user } = PROMPTS[action] || PROMPTS.draft;
    const messages = [
      { role: 'system', content: system },
      { role: 'user', content: user.slice(0, 16000) },
    ];

    setAiPanel({ action, status: 'generating', text: '' });

    try {
      const fullText = await api.ai.chat(messages, {
        signal: controller.signal,
        onDelta: (text) => setAiPanel(p => p ? { ...p, text } : p),
      });
      setAiPanel(p => p ? { ...p, status: 'done', text: fullText } : p);
    } catch (err) {
      if (!(typeof err === 'object' && err !== null && 'name' in err && err.name === 'AbortError')) {
        setAiPanel(p => p ? { ...p, status: 'error', text: toAppError(err).message } : p);
      }
    }
  };

  const applyAiText = () => {
    if (!aiPanel?.text || !editor) return;
    const html = '<p>' + aiPanel.text.trim().replace(/\n\n+/g, '</p><p>').replace(/\n/g, '<br>') + '</p>';
    editor.commands.setContent(html);
    setAiPanel(null);
  };

  /** Capture the complete queued payload, including attachment bytes and explicit sender identity. */
  const buildMessage = () => {
    const { accountId, aliasId } = resolveFrom(fromValue);
    const toFinal = [...toChips, ...(toInput.trim() ? [toInput.trim()] : [])];
    const ccFinal = [...ccChips, ...(ccInput.trim() ? [ccInput.trim()] : [])];
    const bccFinal = [...bccChips, ...(bccInput.trim() ? [bccInput.trim()] : [])];
    const bodyToSend = plaintextCompose ? body : (htmlMode ? htmlSource : (editor?.getHTML() ?? ''));
    const signatureToSend = plaintextCompose ? plainSig : signatureContentRef.current;
    const hasSignatureOverride = shouldIncludeSignatureOverride(signatureToSend, hasPersistedSignature, fromSignature);
    return {
        accountId,
        ...(aliasId ? { aliasId } : {}),
        ...(resolvedFromAddress ? { fromAddress: resolvedFromAddress } : {}),
        // The saved draft this send supersedes. The backend consumes the provider draft
        // and its local rows once delivery is confirmed, so no draft survives the message
        // it became — including sends routed through the undo/scheduled queue or a merge,
        // which carry this same body to the same send pipeline.
        ...(draftUid != null && draftFolder != null && draftAccountId
          ? { existingDraft: { accountId: draftAccountId, uid: draftUid, folder: draftFolder, ...(draftUidValidity != null ? { uidValidity: draftUidValidity } : {}) } }
          : {}),
        to: toFinal,
        cc: ccFinal,
        bcc: bccFinal,
        subject,
        body: bodyToSend,
        bodyIsHtml: !plaintextCompose,
        ...(quotedBody ? { quotedBody } : {}),
        ...(!plaintextCompose && (quotedBodyHtml != null || quotedHtmlRef.current)
          ? { quotedBodyHtml: quotedHtmlRef.current ? quotedHtmlRef.current.innerHTML : quotedBodyHtml }
          : {}),
        ...(hasSignatureOverride ? { editedSignature: signatureToSend, editedSignatureIsHtml: !plaintextCompose } : {}),
        inReplyTo: composeData?.inReplyTo,
        references: composeData?.references || undefined,
        // MAIL-03: what this send semantically is. A provider with its own reply action needs it to create the
        // message as a reply rather than as a new message that merely carries RFC headers.
        sendKind: composeData?.sendKind ?? (composeData?.isForward ? 'forward'
          // Reply All is user intent, not an accidental consequence of whether
          // the deduplicated recipient set still has a Cc address.
          : (composeData?.replyToMessageId || composeData?.inReplyTo) ? (composeData?.isReplyAll ? 'reply_all' : 'reply')
            : 'new'),
        ...(composeData?.replyToMessageId ? { replyToMessageId: composeData.replyToMessageId } : {}),
        ...(composeData?.replyParentMessageId ? { replyParentMessageId: composeData.replyParentMessageId } : {}),
        ...(composeData?.replyParentAccountId ? { replyParentAccountId: composeData.replyParentAccountId } : {}),
        ...(priority !== 'normal' ? { priority } : {}),
        ...(attachments.length ? {
          attachments: attachments.map(a => ({
            filename: a.name,
            content: a.data,
            encoding: 'base64',
            contentType: a.type || 'application/octet-stream',
          })),
        } : {}),
        ...(fwdAttachments.length ? {
          forwardedAttachments: fwdAttachments.map(a => ({ messageId: a.messageId, part: a.part })),
        } : {}),
      };
  };

  /** Submit only after all autosave acknowledgements reconcile the queued revision. */
  const handleSend = async ({ skipSubjectWarn = false, skipAttachWarn = false, merge = false } = {}) => {
    // A frozen request already contains the validated sender snapshot; replay it
    // even if settings changed since, so an uncertain receipt can be reconciled.
    if (customFromError && !frozenQueueRef.current) return;
    if (pendingReads.current.size) { setError(t('attachment.compose.reading')); return; }
    if (!frozenQueueRef.current) {
      const known = attachmentBatchIssue([...attachmentValues.current, ...forwardedValues.current].map(value => ({ name: String(value.name || value.filename || ''), size: Number(value.size) || 0 })), 0, 0, sendLimits?.limits || {});
      if (known) { reportAttachmentLimit(known); return; }
    }
    if (sendingRef.current || savingDraftRef.current || autosaveReceiptRef.current || queuedConflictRef.current || !currentCompose()) return;
    if (merge && composeData?.queuedMail) { setError(t('queue.mergeQueuedBlocked')); return; }
    if (!frozenQueueRef.current && (undoSendPreferencesStatus !== 'ready' || undoSendSecondsSaving)) { setError(t('queue.preferencesLoading')); return; }
    if (sending) return; // guard against a rapid double-submit (e.g. double Ctrl/Cmd+Enter)
    // A saved draft is identified by its account, folder and compatibility number. `uidValidity` is the
    // IMAP guard that confirms the identity; a provider account's draft has none (its identity is the
    // provider's immutable id, held server-side), so requiring it here would strand every provider draft.
    const sentDraftIdentity = draftUid != null && draftFolder != null && draftAccountId
      ? { accountId: draftAccountId, uid: draftUid, folder: draftFolder, ...(draftUidValidity != null ? { uidValidity: draftUidValidity } : {}) }
      : null;
    const { accountId } = resolveFrom(fromValue);
    const toFinal = [...toChips, ...(toInput.trim() ? [toInput.trim()] : [])];
    const ccFinal = [...ccChips, ...(ccInput.trim() ? [ccInput.trim()] : [])];
    const bccFinal = [...bccChips, ...(bccInput.trim() ? [bccInput.trim()] : [])];
    if (!frozenQueueRef.current && ((!toFinal.length && !ccFinal.length && !bccFinal.length) || !accountId)) return;

    if (!frozenQueueRef.current && !skipSubjectWarn && subject.trim() === '') {
      setShowEmptySubjectWarn(true);
      return;
    }

    if (!frozenQueueRef.current && !skipAttachWarn) {
      const composedText = plaintextCompose
        ? body
        : (htmlMode ? htmlSource.replace(/<[^>]+>/g, ' ') : (editor?.getText() ?? ''));
      const keywords = t('compose.attachmentKeywords').split('|');
      const lower = composedText.toLowerCase();
      const hasAttachmentWord = keywords.some(kw => lower.includes(kw.toLowerCase()));
      const hasNoAttachment = attachments.length === 0 && fwdAttachments.length === 0;
      if (hasAttachmentWord && hasNoAttachment) {
        setShowForgottenAttachWarn(true);
        return;
      }
    }

    const requestAuthEpoch = useStore.getState().authEpoch;
    const isCurrentSession = () => useStore.getState().authEpoch === requestAuthEpoch;
    const isCurrentOperation = () => isCurrentSession() && currentCompose();
    localStorage.setItem('mailflow_last_from_account', accountId);
    // An earlier send whose outcome the server could not confirm. An ordinary click must not dispatch again:
    // the kept key makes the server answer with the same uncertain state. Sending a second copy is a separate,
    // deliberate action, and the question says what the risk is (MAIL-05).
    if (sendOutcomeUnknownRef.current) {
      const confirmed = window.confirm(`${t('compose.sendUncertainTitle')}\n\n${t('compose.sendUncertainBody')}\n\n${t('compose.sendUncertainResend')}`);
      if (!confirmed) return;
      idempotencyKeyRef.current = null;
      sendOutcomeUnknownRef.current = false;
    }
    setSending(true);
    setShowReplyType(false);
    setShowCcBccMenu(false);
    setError('');
    // crypto.randomUUID needs a secure context; fall back for plain-HTTP LAN deployments.
    if (!idempotencyKeyRef.current) {
      idempotencyKeyRef.current = crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    }
    try {
      const message = buildMessage();
      if (frozenQueueRef.current || merge || scheduleSelectionRef.current || composeData?.queuedMail || undoSendSeconds > 0) {
        if (!frozenQueueRef.current) {
          const selection = scheduleSelectionRef.current;
          const timeZone = selection?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
          frozenQueueRef.current = merge
            ? { method: 'POST', path: '/mail/merge', body: { message } }
            : composeData?.queuedMail
            ? { method: 'PUT', path: `/mail/scheduled/${encodeURIComponent(composeData.queuedMail.id)}`,
                body: { revision: queuedRevisionRef.current, message, ...(selection ?? { sendNow: true, timeZone }) } }
            : { method: 'POST', path: '/mail/scheduled', body: { message,
                mode: selection ? 'schedule' : 'undo', timeZone, ...(selection ? { scheduledAt: selection.scheduledAt } : {}) } };
        }
        const frozen = frozenQueueRef.current;
        const isMergeQueue = frozen.path === '/mail/merge';
        const queued = frozen.method === 'PUT' ? await api.put(frozen.path, frozen.body)
          : await api.post(frozen.path, frozen.body, { 'X-Idempotency-Key': idempotencyKeyRef.current });
        if (!isCurrentOperation()) return;
        frozenQueueRef.current = null;
        idempotencyKeyRef.current = null;
        mergePendingRef.current = false;
        window.dispatchEvent(new Event('inboxora:scheduled-changed'));
        if (frozen.body.keepEditing === true) {
          queuedRevisionRef.current = queued.revision;
          setSending(false); setQueueRetry(false); setError('');
          return;
        }
        addNotification({ title: isMergeQueue ? t('queue.mergeQueued', { count: queued.count }) : t('queue.queued'), body: subject || t('common.noSubject'),
          actionLabel: t('queue.title'), onAction: () => { if (isCurrentSession()) window.dispatchEvent(new CustomEvent('inboxora:open-scheduled', { detail: { id: queued.id } })); } });
        closeCompose();
        if (sentDraftIdentity) api.deleteDraft(sentDraftIdentity.accountId, sentDraftIdentity.uid, sentDraftIdentity.folder, sentDraftIdentity.uidValidity ?? null).catch(() => {});
        return;
      }
      const sendResult = await api.post('/mail/send', message, { 'X-Idempotency-Key': idempotencyKeyRef.current });
      if (!isCurrentSession()) return;
      if (!isCurrentOperation()) return;
      // Send confirmed — clear the key so a subsequent send from a reused modal gets a fresh one.
      idempotencyKeyRef.current = null;
      const rejectedRecipients = Array.isArray(sendResult?.rejected) ? sendResult.rejected.map(String) : [];
      if (sendResult?.partialDelivery || rejectedRecipients.length) {
        // SMTP may accept some RCPT commands while rejecting others. Keep the editor
        // and its draft open, and turn it into an explicit retry for only addresses
        // that were definitely not accepted, retaining their To/CC/BCC roles.
        const retryRecipients = partitionRejectedRecipients(rejectedRecipients, { to: toFinal, cc: ccFinal, bcc: bccFinal });
        recipientSeed.owner.enterRetryMode();
        setSending(false);
        setToChips(retryRecipients.to);
        setToInput('');
        setCcChips(retryRecipients.cc);
        setCcInput('');
        setShowCc(retryRecipients.cc.length > 0);
        setBccChips(retryRecipients.bcc);
        setBccInput('');
        setShowBcc(retryRecipients.bcc.length > 0);
        addNotification({
          type: 'warning',
          persistent: true,
          title: t('compose.partialDeliveryTitle'),
          body: t('compose.partialDeliveryBody', { recipients: rejectedRecipients.join(', ') || t('compose.partialDeliveryRecipients') }),
        });
        return;
      }
      const replyThreadId = isReply ? composeData?.threadId : null;
      const replyThreadCacheId = isReply ? (composeData?.threadCacheId || replyThreadId) : null;
      closeCompose();
      if (sentDraftIdentity) {
        api.deleteDraft(sentDraftIdentity.accountId, sentDraftIdentity.uid, sentDraftIdentity.folder, sentDraftIdentity.uidValidity ?? null).catch(() => {});
      }
      // Prefer the Sent folder the backend actually resolved to; fall back to the account's
      // mapping only if the response didn't carry one. Avoids navigating "View" to a stale
      // mapping (e.g. a non-selectable "[Gmail]" parent) that the send path bypassed (#386).
      const sentFolder = sendResult?.sentFolder
        || accounts.find(a => a.id === accountId)?.folder_mappings?.sent
        || 'Sent';
      // The message was delivered; sentCopySaved:false means it couldn't be saved to the
      // account's Sent folder — tell the user so they know their record is incomplete.
      const sentCopyFailed = sendResult?.sentCopySaved === false;
      addNotification({
        title: sentCopyFailed ? t('compose.sent.noCopy') : t('compose.sent.title'),
        body: subject || t('common.noSubject'),
        // When the Sent copy wasn't saved, omit the "View" action — it would navigate to a
        // Sent folder that doesn't contain the message.
        ...(sentCopyFailed ? {} : {
          onAction: () => { if (isCurrentSession()) setSelectedAccount(accountId, sentFolder); },
          actionLabel: t('compose.sent.action'),
        }),
      });
      postSendRefreshManager.schedule({
        accountId,
        threadId: replyThreadId || null,
        threadCacheId: replyThreadCacheId || null,
        conversationId: composeData?.conversationId,
      });
    } catch (err) {
      if (!isCurrentOperation()) return;
      if (frozenQueueRef.current) {
        const queueError = toAppError(err);
        if (isDefiniteQueueRejection(queueError)) {
          frozenQueueRef.current = null; idempotencyKeyRef.current = null; setQueueRetry(false);
          setError(t(scheduledActionErrorKey(queueError)));
        } else { setQueueRetry(true); setError(t('queue.pendingAcknowledgement')); }
        setSending(false);
        window.dispatchEvent(new Event('inboxora:scheduled-changed'));
        return;
      }
      const appError = toAppError(err);
      // The server answers a size refusal with a domain code, the dimension it refused on and the two byte
      // figures — never with English prose a client would have to match.
      const figures = appError as { actualBytes?: number; limitBytes?: number; filename?: string; transport?: string };
      const limitRequested = ['ATTACHMENT_TOO_LARGE', 'ATTACHMENTS_TOO_LARGE', 'INLINE_IMAGES_TOO_LARGE',
        'MESSAGE_TOO_LARGE', 'PROVIDER_MESSAGE_TOO_LARGE', 'PROVIDER_UPLOAD_TOO_LARGE', 'REQUEST_TOO_LARGE'].includes(appError.code ?? '');
      if (limitRequested && typeof figures.actualBytes === 'number') {
        const values = {
          actual: byteSize(figures.actualBytes),
          limit: byteSize(figures.limitBytes ?? 0),
          transport: limitTransportName(figures.transport),
        };
        if (appError.code === 'ATTACHMENT_TOO_LARGE' || appError.code === 'PROVIDER_UPLOAD_TOO_LARGE') {
          setError(t('compose.limitAttachmentTooLarge', { ...values, name: figures.filename ?? '' }));
        } else {
          setError(t('compose.limitTooLarge', values));
        }
      } else if (appError.code === 'ATTACHMENT_FETCH_FAILED') {
        setError(t('compose.attachmentFetchFailed'));
      } else if (appError.code === 'SEND_OUTCOME_UNKNOWN') {
        // The message was handed over and the answer was lost. Saying so, and where to look, is all the interface
        // can honestly do — and it is more than the server's sentence in another language.
        setError(t('compose.sendUncertainBody'));
        addNotification({ type: 'info', title: t('compose.sendUncertainTitle'), message: t('compose.sendUncertainBody') });
        // The key is **kept**: the durable intent it created is the record of the uncertain delivery, and the
        // next click must find that intent (and be refused) rather than dispatch a second message. Clearing it
        // here — which is what this used to do — turned the user's next ordinary click into a fresh send and
        // lost the protection exactly when it was needed (MAIL-05). The explicit re-send lives above handleSend.
        sendOutcomeUnknownRef.current = true;
      } else {
        setError(appError.message);
      }
      setSending(false);
    }
  };

  /** Confirm the unique audience before handing one private batch to the server. */
  const startMerge = () => {
    if (composeData?.queuedMail) { setError(t('queue.mergeQueuedBlocked')); return; }
    if (frozenQueueRef.current || sendingRef.current || savingDraftRef.current || autosaveReceiptRef.current || queuedConflictRef.current || !currentCompose()) return;
    const recipients = [...toChips, toInput, ...ccChips, ccInput, ...bccChips, bccInput]
      .map(value => value.trim()).filter(Boolean);
    if (recipients.some(value => !/^[^\s<>@,;]+@[^\s<>@,;]+$/.test(normalizeMailbox(value))
      || /[\r\n\0]/.test(value) || (value.includes('<') && !/^[^<>]*<[^<>]+>\s*$/.test(value)))) {
      setError(t('queue.mergeInvalidRecipient'));
      return;
    }
    const count = new Set(recipients.map(normalizeMailbox)).size;
    if (!count) { setError(t('queue.mergeInvalidRecipient')); return; }
    mergeConfirmedRef.current = false;
    setShowMergeConfirm(true);
  };

  const pausedNotice = composeData?.queuedMail && <div className="ui-alert" role="note" data-testid="compose-queue-paused"
    style={{ flexShrink: 0, padding: '8px 14px', margin: 0, fontSize: 12 }}>{t('queue.editingNotice')}</div>;

  const scheduleControls = <>
    {draftPreview && <Suspense fallback={null}><ComposeAttachmentPreview files={draftPreview.files} initialIndex={draftPreview.index} epoch={composeEpochRef.current} onClose={() => setDraftPreview(null)} /></Suspense>}
    {autosavePending && !savingDraft && <button type="button" data-testid="compose-autosave-retry" onClick={() => void doSaveDraft({ silent: true })}>{t('queue.retryEnqueue')}</button>}
    {(undoSendPreferencesStatus !== 'ready' || undoSendSecondsSaving) && <span role="status" data-testid="compose-preferences-loading">{t(undoSendPreferencesStatus === 'error' ? 'queue.preferencesError' : 'queue.preferencesLoading')}{undoSendPreferencesStatus === 'error' && <button type="button" onClick={() => void useStore.getState().loadPreferences()}>{t('queue.refresh')}</button>}</span>}
    {showMergeConfirm && <Dialog title={t('queue.startMailMerge')} closeLabel={t('common.close')}
      className="scheduled-dialog" testId="mail-merge-dialog"
      busy={sending || savingDraft || autosavePending || queuedConflict || queueRetry || undoSendSecondsSaving || undoSendPreferencesStatus !== 'ready'}
      onClose={() => setShowMergeConfirm(false)} footer={<>
        <Button disabled={sending || savingDraft} onClick={() => setShowMergeConfirm(false)}>{t('common.cancel')}</Button>
        <Button variant="primary" data-testid="mail-merge-confirm"
          disabled={!mergeRecipientCount || sending || savingDraft || autosavePending || queuedConflict || queueRetry || undoSendSecondsSaving || undoSendPreferencesStatus !== 'ready'}
          aria-busy={sending} onClick={() => {
            if (mergeConfirmedRef.current || sendingRef.current || savingDraftRef.current || autosaveReceiptRef.current
              || queuedConflictRef.current || frozenQueueRef.current || !currentCompose()
              || undoSendPreferencesStatus !== 'ready' || undoSendSecondsSaving) return;
            mergeConfirmedRef.current = true;
            mergePendingRef.current = true;
            scheduleSelectionRef.current = null;
            setShowMergeConfirm(false);
            void handleSend({ merge: true });
          }}>{t('queue.startMailMerge')}</Button>
      </>}><p className="scheduled-merge-summary">{t('queue.mergeConfirm', { count: mergeRecipientCount })}</p></Dialog>}
    {showSchedule && <SchedulePicker busy={sending || savingDraft || autosavePending || queuedConflict || queueRetry || undoSendSecondsSaving || undoSendPreferencesStatus !== 'ready'}
      initialScheduledAt={composeData?.queuedMail?.scheduledAt} onCancel={() => setShowSchedule(false)}
      onConfirm={selection => {
        if (sendingRef.current || savingDraftRef.current || autosaveReceiptRef.current || queuedConflictRef.current || frozenQueueRef.current || !currentCompose()
          || undoSendPreferencesStatus !== 'ready' || undoSendSecondsSaving) return;
        scheduleSelectionRef.current = selection; setShowSchedule(false); void handleSend();
      }} />}
  </>;

  const hasRecipients = toChips.length > 0 || !!toInput.trim()
    || ccChips.length > 0 || !!ccInput.trim()
    || bccChips.length > 0 || !!bccInput.trim();

  /** Compare live edits with the last acknowledged snapshot, including detached rich-text fields. */
  const isDirty = () => {
    const currentBody = plaintextCompose ? body : (htmlMode ? htmlSource : (editor?.isEmpty ? '' : (editor?.getHTML() ?? '')));
    const currentQuotedBodyHtml = quotedHtmlRef.current ? quotedHtmlRef.current.innerHTML : quotedBodyHtml;
    const currentSignature = plaintextCompose ? plainSig : signatureContentRef.current;
    return (
      currentBody !== initialBodyRef.current ||
      priority !== initialPriorityRef.current ||
      JSON.stringify({ attachments, fwdAttachments }) !== initialAttachmentsRef.current ||
      subject !== initialSubjectRef.current ||
      fromValue !== initialFromRef.current ||
      normalizeTo(toChips) !== initialToRef.current ||
      toInput.trim() !== '' ||
      normalizeTo(ccChips) !== initialCcRef.current ||
      ccInput.trim() !== '' ||
      normalizeTo(bccChips) !== initialBccRef.current ||
      bccInput.trim() !== '' ||
      quotedBody !== initialQuotedBodyRef.current ||
      currentQuotedBodyHtml !== initialQuotedBodyHtmlRef.current ||
      (initialEditedSignatureRef.current !== null && currentSignature !== initialEditedSignatureRef.current) ||
      attachments.length + fwdAttachments.length !== savedAttachmentCountRef.current
    );
  };

  /** Serialize saves; replay an uncertain autosave verbatim before capturing any newer edits. */
  const doSaveDraft = async ({ closeAfter = false, silent = false } = {}) => {
    if (sendingRef.current || frozenQueueRef.current || savingDraftRef.current || !currentCompose()) return;
    if (queuedConflictRef.current) return;
    if (autosaveReceiptRef.current) {
      await autosaveReceiptRef.current();
      // Reconciliation acknowledges only the old snapshot. An explicit Save must
      // then capture the latest rendered edits at the acknowledged queue revision,
      // rather than reuse the click's closure or report those edits as saved.
      if (!silent && currentCompose() && !autosaveReceiptRef.current && !queuedConflictRef.current) {
        await autosaveRef.current?.doSaveDraft({ closeAfter, silent });
      }
      return;
    }
    // Retained receipt replay above uses its immutable snapshot; only fresh
    // saves must validate the live catch-all sender selection.
    if (customFromError) return;
    const { accountId, aliasId } = resolveFrom(fromValue);
    if (!accountId) return;
    const requestAuthEpoch = useStore.getState().authEpoch;
    const requestComposeData = initialComposeDataRef.current;
    /** Ignore late acknowledgements after logout, lock, unmount or compose replacement. */
    const isCurrentComposeSession = () => currentCompose() && useStore.getState().authEpoch === requestAuthEpoch
      && useStore.getState().composing
      && useStore.getState().composeData === requestComposeData;
    setSavingDraft(true);
    // Capture every persisted field before awaiting. The editor and controls remain
    // interactive while a request is in flight, so reading them after the response
    // would incorrectly claim later edits were saved.
    const pendingTo = toInput.trim();
    const pendingCc = ccInput.trim();
    const pendingBcc = bccInput.trim();
    const draftSnapshot = {
      version: ++draftSaveVersionRef.current,
      editRevision: draftEditRevisionRef.current,
      recipientRevisions: { ...recipientRevisionRef.current },
      accountId,
      aliasId,
      fromAddress: resolvedFromAddress,
      fromValue,
      to: [...toChips, ...(pendingTo ? [pendingTo] : [])],
      cc: [...ccChips, ...(pendingCc ? [pendingCc] : [])],
      bcc: [...bccChips, ...(pendingBcc ? [pendingBcc] : [])],
      subject,
      body: plaintextCompose ? body : (htmlMode ? htmlSource : (editor?.isEmpty ? '' : (editor?.getHTML() ?? ''))),
      bodyIsHtml: !plaintextCompose,
      quotedBody,
      includeQuotedBodyHtml: !plaintextCompose && (quotedBodyHtml != null || quotedHtmlRef.current),
      quotedBodyHtml: quotedHtmlRef.current ? quotedHtmlRef.current.innerHTML : quotedBodyHtml,
      includeEditedSignature: Boolean(signatureContentRef.current || fromSignature != null),
      editedSignature: plaintextCompose ? plainSig : signatureContentRef.current,
      inReplyTo: composeData?.inReplyTo || null,
      references: composeData?.references || null,
      // The physical parent is required by Graph createReply after reopening a draft.
      replyToMessageId: composeData?.replyToMessageId || null,
      // A row UUID can change after MOVE; retain a same-account RFC identity so
      // the send route can re-resolve a current physical copy.
      replyParentMessageId: composeData?.replyParentMessageId || null,
      replyParentAccountId: composeData?.replyParentAccountId || null,
      // Graph has distinct createReply and createReplyAll actions; preserve the
      // original intent instead of inferring it from editable recipient chips.
      replyKind: composeData?.isReplyAll ? 'reply_all' : composeData?.isReply ? 'reply' : null,
      existingDraft: draftUid != null && draftFolder != null && draftAccountId
        ? { accountId: draftAccountId, uid: draftUid, folder: draftFolder, ...(draftUidValidity != null ? { uidValidity: draftUidValidity } : {}) }
        : null,
      attachmentCount: attachments.length + fwdAttachments.length,
      attachmentSnapshot: JSON.stringify({ attachments, fwdAttachments }),
      priority,
    };
    const pausedSave = composeData?.queuedMail ? { method: 'PUT' as const, path: `/mail/scheduled/${encodeURIComponent(composeData.queuedMail.id)}`,
      body: { revision: queuedRevisionRef.current, message: structuredClone(buildMessage()), keepEditing: true } } : null;
    /** Reconcile only this immutable request; later edits retain their own dirty baseline. */
    const persistSnapshot = async () => {
      if (!isCurrentComposeSession()) return;
      setSavingDraft(true);
      try {
        const result = pausedSave ? await api.put(pausedSave.path, pausedSave.body) : await api.saveDraft({
          accountId: draftSnapshot.accountId,
          ...(draftSnapshot.aliasId ? { aliasId: draftSnapshot.aliasId } : {}),
          ...(draftSnapshot.fromAddress ? { fromAddress: draftSnapshot.fromAddress } : {}),
          to: draftSnapshot.to,
          cc: draftSnapshot.cc,
          bcc: draftSnapshot.bcc,
          subject: draftSnapshot.subject,
          body: draftSnapshot.body,
          bodyIsHtml: draftSnapshot.bodyIsHtml,
          ...(draftSnapshot.quotedBody ? { quotedBody: draftSnapshot.quotedBody } : {}),
          ...(draftSnapshot.includeQuotedBodyHtml ? { quotedBodyHtml: draftSnapshot.quotedBodyHtml } : {}),
          // Draft snapshots always carry the signature value, including an intentional removal.
          editedSignature: draftSnapshot.editedSignature,
          editedSignatureIsHtml: !plaintextCompose,
          ...(draftSnapshot.inReplyTo ? { inReplyTo: draftSnapshot.inReplyTo } : {}),
          ...(draftSnapshot.references ? { references: draftSnapshot.references } : {}),
          ...(draftSnapshot.replyToMessageId ? { replyToMessageId: draftSnapshot.replyToMessageId } : {}),
          ...(draftSnapshot.replyParentMessageId ? { replyParentMessageId: draftSnapshot.replyParentMessageId } : {}),
          ...(draftSnapshot.replyParentAccountId ? { replyParentAccountId: draftSnapshot.replyParentAccountId } : {}),
          ...(draftSnapshot.replyKind ? { replyKind: draftSnapshot.replyKind } : {}),
          ...(draftSnapshot.existingDraft ? { existingDraft: draftSnapshot.existingDraft } : {}),
        });
        if (!isCurrentComposeSession()) return;
        if (!currentCompose() || sendingRef.current) return;
        // A newer request owns the current draft baseline, even when an older
        // response finishes later. Leaving the editor dirty is safer than losing it.
        if (draftSnapshot.version !== draftSaveVersionRef.current) return;
        if (pausedSave) { queuedRevisionRef.current = result.revision; frozenQueueRef.current = null; autosaveReceiptRef.current = null; setAutosavePending(false); setError(''); window.dispatchEvent(new Event('inboxora:scheduled-changed')); }
        if (result.uid != null) {
          setDraftUid(result.uid);
          setDraftFolder(result.folder);
          setDraftUidValidity(typeof result.uidValidity === 'number' && Number.isSafeInteger(result.uidValidity) && result.uidValidity > 0 ? result.uidValidity : null);
          setDraftAccountId(draftSnapshot.accountId);
        }
        const snapshotStillCurrent = isDraftSnapshotCurrent(draftSnapshot.editRevision, draftEditRevisionRef.current);
        if (!closeAfter) {
          // Promote a pending address only when both parts of that recipient field
          // remain unchanged. A removal, replacement, Enter or blur increments the
          // revision and acknowledgement then leaves the newer state untouched.
          if (pendingTo && isDraftSnapshotCurrent(draftSnapshot.recipientRevisions.to, recipientRevisionRef.current.to)) {
            setToChipsState(prev => [...prev, pendingTo]);
            setToInputState(value => value === pendingTo ? '' : value);
          }
          if (pendingCc && isDraftSnapshotCurrent(draftSnapshot.recipientRevisions.cc, recipientRevisionRef.current.cc)) {
            setCcChipsState(prev => [...prev, pendingCc]);
            setCcInputState(value => value === pendingCc ? '' : value);
          }
          if (pendingBcc && isDraftSnapshotCurrent(draftSnapshot.recipientRevisions.bcc, recipientRevisionRef.current.bcc)) {
            setBccChipsState(prev => [...prev, pendingBcc]);
            setBccInputState(value => value === pendingBcc ? '' : value);
          }
        }

        // Advance baselines to the exact request snapshot, never current editor
        // state. Later edits remain dirty and are retained for the next save.
        initialBodyRef.current = draftSnapshot.body;
        initialSubjectRef.current = draftSnapshot.subject;
        initialToRef.current = normalizeTo(draftSnapshot.to);
        initialCcRef.current = normalizeTo(draftSnapshot.cc);
        initialBccRef.current = normalizeTo(draftSnapshot.bcc);
        initialFromRef.current = draftSnapshot.fromValue;
        initialQuotedBodyRef.current = draftSnapshot.quotedBody;
        initialQuotedBodyHtmlRef.current = draftSnapshot.quotedBodyHtml;
        initialEditedSignatureRef.current = draftSnapshot.editedSignature || '';
        savedAttachmentCountRef.current = draftSnapshot.attachmentCount;
        initialPriorityRef.current = draftSnapshot.priority;
        initialAttachmentsRef.current = draftSnapshot.attachmentSnapshot;
        if (closeAfter && snapshotStillCurrent) {
          closeCompose();
        } else if (!silent) {
          addNotification({ title: t('compose.draftSaved'), body: draftSnapshot.subject || t('common.noSubject') });
        }
      } catch (err) {
        if (isCurrentComposeSession()) {
          if (pausedSave) {
            const queueError = toAppError(err);
            if (isDefiniteQueueRejection(queueError)) { frozenQueueRef.current = null; autosaveReceiptRef.current = null; setAutosavePending(false); setQueueRetry(false); if (queueError.status === 409) { queuedConflictRef.current = true; setQueuedConflict(true); } setError(t(scheduledActionErrorKey(queueError))); }
            else { if (!silent) setQueueRetry(true); setError(t('queue.pendingAcknowledgement')); }
          }
          else { setError(toAppError(err).message); console.error('Save draft failed:', toAppError(err).message); }
        }
      } finally {
        if (isCurrentComposeSession()) setSavingDraft(false);
      }
    };
    if (pausedSave) {
      if (silent) { autosaveReceiptRef.current = persistSnapshot; setAutosavePending(true); }
      else frozenQueueRef.current = pausedSave;
    }
    await persistSnapshot();
  };

  const currentComposeRef = useRef(currentCompose);
  currentComposeRef.current = currentCompose;
  const isDirtyRef = useRef(isDirty);
  isDirtyRef.current = isDirty;
  const pendingDialogRequestedRef = useRef<ComposeDraft | null>(null);
  // A second compose request never replaces the live editor: it waits in the store until this
  // draft is saved, sent or discarded. A pristine editor can hand over losslessly; a dirty one
  // resolves through the existing save/discard dialog, so neither draft disappears silently.
  useEffect(() => {
    if (!pendingComposeData) { pendingDialogRequestedRef.current = null; return; }
    if (isLocked) return;
    if (sending || savingDraft || autosavePending || queuedConflict || queueRetry) return;
    if (!currentComposeRef.current()) return;
    if (!isDirtyRef.current()) { activatePendingCompose(); return; }
    if (showCloseDialog || showDiscardSheet || showAttachWarnForDraft || showSchedule || showMergeConfirm) return;
    if (pendingDialogRequestedRef.current === pendingComposeData) return;
    pendingDialogRequestedRef.current = pendingComposeData;
    if (minimized) setMinimized(false);
    if (isMobile) setShowDiscardSheet(true); else setShowCloseDialog(true);
  }, [pendingComposeData, isLocked, sending, savingDraft, autosavePending, queuedConflict, queueRetry,
      showCloseDialog, showDiscardSheet, showAttachWarnForDraft, showSchedule, showMergeConfirm, isMobile, minimized,
      activatePendingCompose]);

  // Compose state is local to this modal. Autosave preserves edits across a
  // refresh/tab switch without running attachment prompts or noisy notifications.
  type AutosaveState = {
    isDirty: () => boolean;
    doSaveDraft: (options?: { closeAfter?: boolean; silent?: boolean }) => Promise<void>;
    sending: boolean;
    savingDraft: boolean;
    fromValue: string;
    resolveFrom: (val: string | null | undefined) => ReturnType<typeof resolveFrom>;
    dialogOpen: boolean;
  };
  const autosaveRef = useRef<AutosaveState | null>(null);
  const autosaveInFlightRef = useRef(false);
  useEffect(() => {
    autosaveRef.current = { isDirty, doSaveDraft, sending, savingDraft, fromValue, resolveFrom,
      dialogOpen: showCloseDialog || showDiscardSheet || showAttachWarnForDraft };
  });

  /** Coalesce timer and visibility saves while retaining uncertain requests for exact replay. */
  const runAutosave = useCallback(async () => {
    try {
      const state = autosaveRef.current;
      if (!state || !shouldAutosave({
        dirty: state.isDirty(),
        hasAccount: Boolean(state.resolveFrom(state.fromValue).accountId),
        sending: state.sending,
        savingDraft: state.savingDraft,
        inFlight: autosaveInFlightRef.current,
        dialogOpen: state.dialogOpen,
      })) return;
      autosaveInFlightRef.current = true;
      try {
        await state.doSaveDraft({ silent: true });
        lastSaveAtRef.current = Date.now();
      } finally {
        autosaveInFlightRef.current = false;
      }
    } catch (err) {
      console.error('Draft autosave failed:', err instanceof Error ? err.message : err);
    }
  }, []);

  const mountedRef = useRef(false);
  useEffect(() => {
    if (!mountedRef.current) { mountedRef.current = true; return; }
    lastEditAtRef.current = Date.now();
  }, [subject, toChips, ccChips, bccChips, toInput, ccInput, bccInput, body, htmlSource,
      attachments, fwdAttachments, plaintextCompose, htmlMode]);

  useEffect(() => {
    const id = setInterval(() => {
      if (isAutosaveDue({ now: Date.now(), lastEditAt: lastEditAtRef.current, lastSaveAt: lastSaveAtRef.current,
        idleMs: AUTOSAVE_IDLE_MS, minGapMs: AUTOSAVE_MIN_GAP_MS, maxMs: AUTOSAVE_MAX_MS })) runAutosave();
    }, AUTOSAVE_TICK_MS);
    return () => clearInterval(id);
  }, [runAutosave]);

  useEffect(() => {
    const onVisibility = () => { if (document.visibilityState === 'hidden') runAutosave(); };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [runAutosave]);

  useEffect(() => {
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!autosaveRef.current?.isDirty()) return;
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, []);

  /** Explicit saves reconcile any prior autosave before accepting further submission work. */
  const handleSaveDraft = (closeAfter = false) => {
    if (!composeData?.queuedMail && (attachments.length > 0 || fwdAttachments.length > 0) && !showAttachWarnForDraft) {
      setAttachWarnDraftCloseAfter(closeAfter);
      setShowAttachWarnForDraft(true);
      return;
    }
    setShowAttachWarnForDraft(false);
    doSaveDraft({ closeAfter });
  };

  /** Keep uncertain queue receipts attached to their compose until acknowledgement. */
  const handleClose = () => {
    if (sending || savingDraft) return;
    if (frozenQueueRef.current || autosaveReceiptRef.current) { setError(t('queue.pendingAcknowledgement')); return; }
    if (isDirty() || (draftUid != null && draftWasPreExisting.current)) {
      if (isMobile) setShowDiscardSheet(true);
      else setShowCloseDialog(true);
    } else closeCompose();
  };
  const handleCloseRef = useRef(handleClose);
  handleCloseRef.current = handleClose;

  useBackLayer(true, () => handleCloseRef.current(), 2001);
  useBackLayer(showDiscardSheet || showCloseDialog || showAttachWarnForDraft || showForgottenAttachWarn || showEmptySubjectWarn || showPrioritySheet || showReplyType || showCcBccMenu, () => {
    if (showDiscardSheet) setShowDiscardSheet(false);
    else if (showCloseDialog) setShowCloseDialog(false);
    else if (showAttachWarnForDraft) setShowAttachWarnForDraft(false);
    else if (showForgottenAttachWarn) setShowForgottenAttachWarn(false);
    else if (showEmptySubjectWarn) setShowEmptySubjectWarn(false);
    else if (showPrioritySheet) setShowPrioritySheet(false);
    else if (showReplyType) setShowReplyType(false);
    else { setShowCcBccMenu(false); setCcBccMenuPos(null); }
  }, 2101);

  const renderSignatureEditor = () => (
    <ComposeSignatureField
      html={!plaintextCompose}
      value={plaintextCompose ? plainSig : signatureContentRef.current}
      disabled={editorFrozen}
      htmlRef={signatureRef}
      onChange={value => {
        if (plaintextCompose) setPlainSig(value);
        else { signatureContentRef.current = value; recordDraftEdit(); }
      }}
    />
  );

  const modeLabel = isReply
    ? (replyAll ? t('compose.replyAll') : t('compose.reply'))
    : isForward ? t('compose.forward') : t('compose.newMessage');

  const sendSpinner = (
    <div style={{
      width: 14, height: 14, borderRadius: '50%',
      border: '2px solid rgba(255,255,255,0.35)', borderTopColor: 'white',
      animation: 'spin 0.7s linear infinite', flexShrink: 0,
    }} />
  );
  const sendIcon = (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
      <line x1="22" y1="2" x2="11" y2="13"/>
      <polygon points="22 2 15 22 11 13 2 9 22 2"/>
    </svg>
  );

  const sendButton = <SendSplitButton mobile={isMobile} disabled={sending || savingDraft || autosavePending || queuedConflict || (!queueRetry && (!hasRecipients || undoSendPreferencesStatus !== 'ready' || undoSendSecondsSaving))}
    menuDisabled={sending || savingDraft || autosavePending || queuedConflict || queueRetry || undoSendPreferencesStatus !== 'ready' || undoSendSecondsSaving}
    sendLabel={sending ? t('compose.sending') : queueRetry ? t('queue.retryEnqueue') : t('compose.send')}
    scheduleLabel={t('queue.scheduleSend')} mergeLabel={t('queue.startMailMerge')} menuLabel={t('queue.sendOptions')}
    title={sending ? undefined : t('compose.sendTooltip')}
    onSend={() => { mergePendingRef.current = false; scheduleSelectionRef.current = null; void handleSend(); }}
    onSchedule={() => { mergePendingRef.current = false; setShowSchedule(true); }} onMerge={startMerge}>{!isMobile && (sending ? sendSpinner : sendIcon)}</SendSplitButton>;

  /** Share reply-mode transitions between desktop and mobile without overriding retry recipients. */
  const switchReplyMode = (all: boolean) => {
    if (sendingRef.current || frozenQueueRef.current || !currentCompose()) return;
    const next = recipientSeed.owner.switchReply(all, parseChips(composeData?.allRecipients || []),
      { to: toChips, cc: ccChips, bcc: bccChips }, { to: toInput, cc: ccInput, bcc: bccInput });
    recordRecipientEdit('cc'); setCcChipsState(next.cc);
    recordRecipientEdit('bcc'); setBccChipsState(next.bcc);
    if (next.bcc.length) setShowBcc(true);
    if (next.cc.length || ccInput) setShowCc(true);
    setReplyAll(all); setShowReplyType(false);
  };

  // ── Mobile full-screen compose ──────────────────────────────────────────────
  if (isMobile) {
    const switchToReply = () => switchReplyMode(false);
    const switchToReplyAll = () => switchReplyMode(true);

    const fieldStyle = {
      display: 'flex', alignItems: 'center',
      borderBottom: '1px solid var(--border-subtle)',
      padding: '0 16px', flexShrink: 0,
    };
    const labelStyle = {
      fontSize: 13, color: 'var(--text-tertiary)',
      width: 60, flexShrink: 0,
    };
    const mobileInputStyle = {
      flex: 1, padding: '12px 0',
      background: 'transparent', border: 'none',
      color: 'var(--text-primary)', fontSize: 16,
      outline: 'none', width: '100%',
    };

    return (
      <>
      <div style={{
        position: 'fixed', inset: 0, zIndex: 1999,
        background: 'rgba(0,0,0,0.25)',
        animation: 'backdrop-enter var(--motion-fast) var(--ease-standard) both',
      }} />
      <div
        ref={composePanelRef}
        data-testid="compose-editor"
        onKeyDown={handleKeyDown}
      onClickCapture={event => { if ((sendingRef.current || frozenQueueRef.current || !currentCompose()) && !(event.target instanceof Element && event.target.closest('[data-testid="compose-send"]'))) { event.preventDefault(); event.stopPropagation(); } }}
      onKeyDownCapture={event => { if ((sendingRef.current || frozenQueueRef.current || !currentCompose()) && event.key !== 'Tab' && !(event.target instanceof Element && event.target.closest('[data-testid="compose-send"]'))) { event.preventDefault(); event.stopPropagation(); } }}
      onPointerDownCapture={event => { if ((sendingRef.current || frozenQueueRef.current || !currentCompose()) && !(event.target instanceof Element && event.target.closest('[data-testid="compose-send"]'))) { event.preventDefault(); event.stopPropagation(); } }}
      onMouseDownCapture={event => { if ((sendingRef.current || frozenQueueRef.current || !currentCompose()) && !(event.target instanceof Element && event.target.closest('[data-testid="compose-send"]'))) { event.preventDefault(); event.stopPropagation(); } }}
      onBeforeInputCapture={event => { if (sendingRef.current || frozenQueueRef.current || !currentCompose()) { event.preventDefault(); event.stopPropagation(); } }}
        style={{
          position: 'fixed', top: 0, left: 0, right: 0,
          height: viewportHeight,
          paddingTop: 'var(--sat)',
          background: 'var(--bg-secondary)',
          zIndex: 2000,
          display: 'flex', flexDirection: 'column',
          animation: 'sheet-enter var(--motion-normal) var(--ease-emphasized) both',
        }}
      >
        <input ref={fileInputRef} type="file" multiple onChange={handleFileSelect} style={{ display: 'none' }} />
        {/* Header */}
        <div style={{
          display: 'flex', alignItems: 'center',
          padding: '10px 14px', flexShrink: 0,
          borderBottom: '1px solid var(--border-subtle)',
        }}>
          <button
            onClick={handleClose}
            style={{
              background: 'none', border: 'none',
              color: 'var(--accent)', fontSize: 16,
              cursor: 'pointer', padding: '4px 0', minWidth: 60,
              WebkitTapHighlightColor: 'transparent',
            }}
          >
            {t('common.cancel')}
          </button>
          <span style={{
            flex: 1, textAlign: 'center',
            fontSize: 16, fontWeight: 600, color: 'var(--text-primary)',
          }}>
            {modeLabel}
          </span>
          <div style={{ display: 'flex', alignItems: 'center', gap: 2, minWidth: 60, justifyContent: 'flex-end' }}>
            <button
              onClick={() => setShowPrioritySheet(true)}
              style={{
                background: 'none', border: 'none', padding: '4px 8px',
                cursor: 'pointer', display: 'flex', alignItems: 'center',
                color: priority === 'high' ? 'var(--red)' : priority === 'low' ? '#4dabf7' : 'var(--text-tertiary)',
                WebkitTapHighlightColor: 'transparent',
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                <path d="M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"/>
                <line x1="4" y1="22" x2="4" y2="15" stroke="currentColor" strokeWidth="2" fill="none"/>
              </svg>
            </button>
            {sendButton}
            {scheduleControls}
          </div>
        </div>

        {pausedNotice}
        {/* Reply/Reply All toggle */}
        {isReply && (
          <div style={{
            display: 'flex',
            borderBottom: '1px solid var(--border-subtle)',
            flexShrink: 0,
          }}>
            {[
              { label: t('compose.reply'), active: !replyAll, onTap: switchToReply },
              { label: t('compose.replyAll'), active: replyAll, onTap: switchToReplyAll },
            ].map(({ label, active, onTap }) => (
              <button
                key={label}
                disabled={sending || queueRetry}
                onClick={onTap}
                style={{
                  flex: 1, padding: '9px 0',
                  background: 'none', border: 'none',
                  borderBottom: active ? '2px solid var(--accent)' : '2px solid transparent',
                  color: active ? 'var(--accent)' : 'var(--text-tertiary)',
                  fontSize: 13, fontWeight: active ? 600 : 400,
                  cursor: 'pointer',
                  WebkitTapHighlightColor: 'transparent',
                  transition: 'color 0.15s, border-color 0.15s',
                }}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {/* Scrollable fields + body */}
        <div {...dropHandlers} data-file-drag={fileDropActive} data-testid="compose-body-scroll" style={{ flex: 1, overflowY: 'auto', display: 'flex', flexDirection: 'column' }}>
          {/* From */}
          <div style={{ ...fieldStyle, alignItems: showCustomFrom || customFromError ? 'flex-start' : 'center' }}>
            <span style={{ ...labelStyle, paddingTop: showCustomFrom ? 13 : 0 }}>{t('compose.from')}</span>
            <div style={{ flex: 1, minWidth: 0 }}>
              <select
                value={fromValue}
                aria-label={t('compose.from')}
                aria-invalid={Boolean(customFromError)}
                data-testid="compose-from"
                disabled={sending || queueRetry}
                onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => handleFromSelectChange(e.target.value)}
                style={{ ...mobileInputStyle, flex: 'none', cursor: 'pointer' }}
              >
                {renderFromOptions()}
              </select>
              {showCustomFrom && (
                <input
                  type="text"
                  value={customFrom}
                  onChange={event => setCustomFrom(event.target.value)}
                  disabled={sending || queueRetry}
                  aria-label={t('compose.customFromLabel')}
                  aria-invalid={Boolean(customFromError)}
                  data-testid="compose-from-custom"
                  placeholder={t('compose.customFromPlaceholder')}
                  autoComplete="off"
                  spellCheck={false}
                  style={{ ...mobileInputStyle, flex: 'none', padding: '10px 0', fontSize: 14, borderTop: '1px solid var(--border-subtle)' }}
                />
              )}
              {customFromError && (
                <div role="alert" data-testid="compose-from-error" style={{ color: 'var(--red)', fontSize: 12, padding: '0 0 8px' }}>
                  {customFromError}
                </div>
              )}
            </div>
          </div>

          {/* To */}
          <div style={fieldStyle}>
            <span style={labelStyle}>{t('compose.to')}</span>
            <ChipInput
              disabled={sending || queueRetry} inputTestId="compose-to" chips={toChips} onChipsChange={setToChips}
              value={toInput} onChange={setToInput}
              placeholder={t('compose.toPh')}
              autoFocus={!isReply && !isForward}
              inputStyle={mobileInputStyle}
              getSuggestions={getSuggestions}
              containerStyle={{ padding: 0 }}
            />
            {(!showCc || !showBcc) && (
              <button
                ref={ccBccMenuBtnRef}
                onClick={() => {
                  const r = ccBccMenuBtnRef.current?.getBoundingClientRect();
                  if (r) setCcBccMenuPos({ top: r.bottom + 4, right: window.innerWidth - r.right });
                  setShowCcBccMenu(m => !m);
                }}
                style={{
                  background: 'none', border: 'none', padding: '10px 0 10px 8px',
                  cursor: 'pointer', color: 'var(--text-tertiary)', flexShrink: 0,
                  display: 'flex', alignItems: 'center',
                  WebkitTapHighlightColor: 'transparent',
                }}
              >
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <polyline points="6 9 12 15 18 9"/>
                </svg>
              </button>
            )}
          </div>

          {/* Cc */}
          {showCc && (
            <div style={fieldStyle}>
              <span style={labelStyle}>{t('compose.cc')}</span>
              <ChipInput
                disabled={sending || queueRetry} inputTestId="compose-cc" chips={ccChips} onChipsChange={setCcChips}
                value={ccInput} onChange={setCcInput}
                placeholder={t('compose.ccPh')}
                inputStyle={mobileInputStyle}
                getSuggestions={getSuggestions}
                containerStyle={{ padding: 0 }}
              />
            </div>
          )}

          {/* Bcc */}
          {showBcc && (
            <div style={fieldStyle}>
              <span style={labelStyle}>{t('compose.bcc')}</span>
              <ChipInput
                disabled={sending || queueRetry} inputTestId="compose-bcc" chips={bccChips} onChipsChange={setBccChips}
                value={bccInput} onChange={setBccInput}
                placeholder={t('compose.bccPh')}
                inputStyle={mobileInputStyle}
                getSuggestions={getSuggestions}
                containerStyle={{ padding: 0 }}
              />
            </div>
          )}

          {/* Subject */}
          <div style={fieldStyle}>
            <span style={labelStyle}>{t('compose.subject')}</span>
            <input
              type="text" value={subject} onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setSubject(e.target.value)}
              placeholder={t('compose.subjectPh')}
              style={mobileInputStyle}
            />
          </div>

          {/* Body */}
          {plaintextCompose ? (
            <textarea
              ref={textareaRef}
              value={body}
              onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setBody(e.target.value)}
              placeholder={t('compose.bodyPh')}
              autoFocus={isReply || isForward}
              style={{
                flex: 1, minHeight: 200,
                padding: '14px 16px',
                background: 'transparent', border: 'none',
                color: 'var(--text-primary)', fontSize: 16, lineHeight: 1.7,
                resize: 'none', outline: 'none',
                fontFamily: 'var(--font-sans, DM Sans, sans-serif)',
                boxSizing: 'border-box', whiteSpace: 'pre-wrap',
              }}
            />
          ) : (
            <div className="tiptap-compose" style={{ flex: '1 0 auto', minHeight: 200, display: 'flex', flexDirection: 'column' }}>
              {editor && !editorFrozen && <RichToolbar editor={editor} onAttach={() => fileInputRef.current?.click()}
                htmlMode={htmlMode}
                onToggleHtml={() => {
                  if (!htmlMode) { setHtmlSource(editor?.getHTML() ?? ''); setHtmlMode(true); }
                  else { editor?.commands.setContent(htmlSource, { emitUpdate: false }); setHtmlMode(false); }
                }}
                isMobile
                aiEnabled={!htmlMode && aiStatus?.enabled && aiStatus?.features?.compose}
                onAiAction={handleAiAction}
                aiPanelOpen={!!aiPanel}
              />}
              {aiPanel && !htmlMode && (
                <div style={{ borderBottom: '1px solid var(--border-subtle)', background: 'var(--bg-secondary)', padding: '10px 16px' }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>{t('compose.toolbar.aiPanelTitle')}</span>
                    <button
                      onClick={() => { aiAbortRef.current?.abort(); setAiPanel(null); }}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-tertiary)', fontSize: 16, lineHeight: 1, padding: '0 2px' }}
                    >×</button>
                  </div>
                  {aiPanel.status === 'generating' && !aiPanel.text && (
                    <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{t('compose.toolbar.aiGenerating')}</div>
                  )}
                  {aiPanel.status === 'error' ? (
                    <div style={{ fontSize: 12, color: 'var(--red)' }}>{t('compose.toolbar.aiError', { message: aiPanel.text })}</div>
                  ) : (
                    <div style={{ fontSize: 13, color: 'var(--text-primary)', whiteSpace: 'pre-wrap', maxHeight: 160, overflowY: 'auto', lineHeight: 1.5 }}>
                      {aiPanel.text}
                    </div>
                  )}
                  {aiPanel.status === 'done' && (
                    <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
                      <button
                        onClick={applyAiText}
                        style={{ fontSize: 13, padding: '8px 18px', background: 'var(--accent)', color: 'var(--accent-text)', border: 'none', borderRadius: 8, cursor: 'pointer', fontWeight: 500, WebkitTapHighlightColor: 'transparent' }}
                      >{t('compose.toolbar.aiApply')}</button>
                      <button
                        onClick={() => setAiPanel(null)}
                        style={{ fontSize: 13, padding: '8px 18px', background: 'none', border: '1px solid var(--border)', borderRadius: 8, color: 'var(--text-secondary)', cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
                      >{t('compose.toolbar.aiDismiss')}</button>
                    </div>
                  )}
                </div>
              )}
              {htmlMode ? (
                <textarea
                  value={htmlSource}
                  onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setHtmlSource(e.target.value)}
                  spellCheck={false}
                  style={{
                    flex: 1, minHeight: 200, padding: '12px 14px',
                    background: 'var(--bg-secondary)', border: 'none',
                    color: 'var(--text-primary)', fontSize: 12, lineHeight: 1.6,
                    fontFamily: 'monospace', resize: 'none', outline: 'none',
                    boxSizing: 'border-box',
                  }}
                />
              ) : (
                <EditorContent editor={editor} />
              )}
            </div>
          )}

          {/* Signature */}
          {shouldShowSignatureEditor(fromSignature, hasPersistedSignature) && (
            <div style={{ padding: '0 16px 12px' }}>
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', margin: '8px 0 6px', userSelect: 'none' }}>
                -- {t('admin.accounts.signatureSection')}
              </div>
              {renderSignatureEditor()}
            </div>
          )}

          {/* Quoted body */}
          {(quotedBody || quotedBodyHtml) && (
            !plaintextCompose && quotedBodyHtml ? (
              <div
                ref={quotedHtmlRef}
                contentEditable={!editorFrozen}
                onInput={recordDraftEdit}
                spellCheck={false}
                style={{
                  padding: '10px 16px', borderTop: '1px solid var(--border-subtle)',
                  color: 'var(--text-secondary)', fontSize: 13, lineHeight: 1.6,
                  outline: 'none', minHeight: 80, overflowY: 'auto',
                }}
              />
            ) : (
              <textarea
                value={quotedBody}
                onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setQuotedBody(e.target.value)}
                style={{
                  width: '100%', minHeight: 120,
                  padding: '10px 16px',
                  background: 'transparent',
                  border: 'none', borderTop: '1px solid var(--border-subtle)',
                  color: 'var(--text-tertiary)', fontSize: 13, lineHeight: 1.6,
                  resize: 'none', outline: 'none',
                  fontFamily: 'var(--font-sans, DM Sans, sans-serif)',
                  boxSizing: 'border-box', whiteSpace: 'pre-wrap',
                }}
              />
            )
          )}

          {fwdAttachments.length > 0 && (
            <AttachmentChips attachments={fwdAttachments.map(a => ({ name: a.filename, size: a.size }))} onPreview={i => previewComposerAttachment(i, true)} onRemove={i => setFwdAttachments(prev => prev.filter((_, j) => j !== i))} mobile />
          )}
          {attachments.length > 0 && (
            <AttachmentChips attachments={attachments} onPreview={i => previewComposerAttachment(i)} onRemove={i => setAttachments(prev => prev.filter((_, j) => j !== i))} mobile />
          )}

          {attachmentNotice}
          {/* Error */}
          {error && (
            <div style={{
              padding: '10px 16px', flexShrink: 0,
              fontSize: 13, color: 'var(--red)',
            }}>
              {error}
            </div>
          )}

          {/* Bottom safe area spacer */}
          <div style={{ height: 'var(--sab)', flexShrink: 0 }} />
        </div>
      </div>

      {/* Cc/Bcc dropdown */}
      {showCcBccMenu && ccBccMenuPos && (
        <>
          <div onClick={() => { setShowCcBccMenu(false); setCcBccMenuPos(null); }} style={{ position: 'fixed', inset: 0, zIndex: 2050 }} />
          <div style={{
            position: 'fixed', top: descale(ccBccMenuPos.top, uiScale), right: descale(ccBccMenuPos.right, uiScale),
            zIndex: 2051,
            background: 'var(--bg-elevated)', border: '1px solid var(--border)',
            borderRadius: 10, overflow: 'hidden', boxShadow: 'var(--shadow-popover)',
            minWidth: 110,
          }}>
            {!showCc && (
              <button
                onClick={() => { setShowCc(true); setShowCcBccMenu(false); setCcBccMenuPos(null); }}
                style={{ width: '100%', padding: '13px 18px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-primary)', fontSize: 15, cursor: 'pointer', borderBottom: !showBcc ? '1px solid var(--border-subtle)' : 'none', WebkitTapHighlightColor: 'transparent' }}
              >
                {t('compose.cc')}
              </button>
            )}
            {!showBcc && (
              <button
                onClick={() => { setShowBcc(true); setShowCcBccMenu(false); setCcBccMenuPos(null); }}
                style={{ width: '100%', padding: '13px 18px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-primary)', fontSize: 15, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
              >
                {t('compose.bcc')}
              </button>
            )}
          </div>
        </>
      )}

      {/* Discard/save-draft confirmation sheet */}
      {showDiscardSheet && (
        <>
          <div
            onClick={() => setShowDiscardSheet(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
          />
          <div style={{
            position: 'fixed', left: 0, right: 0, bottom: 0,
            zIndex: 2101, background: 'var(--bg-elevated)',
            borderRadius: '16px 16px 0 0',
            paddingBottom: 'calc(var(--sab) + 8px)',
            boxShadow: 'var(--shadow-modal)',
            animation: 'sheet-enter 0.22s var(--ease-emphasized) both',
          }}>
            <div style={{ padding: '16px 20px 8px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {isDirty() ? t('compose.closeDraft.title') : t('compose.discardDraft.title')}
            </div>
            {isDirty() && (
              <button
                onClick={() => { setShowDiscardSheet(false); handleSaveDraft(true); }}
                disabled={savingDraft}
                style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--accent)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
              >
                {savingDraft ? t('compose.savingDraft') : t('compose.closeDraft.save')}
              </button>
            )}
            <button
              onClick={() => {
                setShowDiscardSheet(false);
                if (draftUid != null && draftFolder != null && draftAccountId) {
                  api.deleteDraft(draftAccountId, draftUid, draftFolder, draftUidValidity ?? null).catch(() => {});
                }
                closeCompose();
              }}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--red)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
            >
              {isDirty() ? t('compose.closeDraft.discard') : t('compose.discardDraft.discard')}
            </button>
            <button
              onClick={() => { setShowDiscardSheet(false); if (pendingComposeData) cancelPendingCompose(); }}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
            >
              {isDirty() ? t('compose.closeDraft.keepEditing') : t('compose.discardDraft.keepEditing')}
            </button>
          </div>
        </>
      )}

      {/* Draft attachment warning sheet */}
      {showAttachWarnForDraft && (
        <>
          <div onClick={() => setShowAttachWarnForDraft(false)} style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }} />
          <div style={{ position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 2101, background: 'var(--bg-elevated)', borderRadius: '16px 16px 0 0', paddingBottom: 'calc(var(--sab) + 8px)', boxShadow: 'var(--shadow-modal)', animation: 'sheet-enter 0.22s var(--ease-emphasized) both' }}>
            <div style={{ padding: '16px 20px 4px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.saveDraft')}
            </div>
            <div style={{ padding: '10px 20px 12px', fontSize: 13, color: 'var(--text-secondary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.draftHasAttachments')}
            </div>
            <button
              onClick={() => { setShowAttachWarnForDraft(false); doSaveDraft({ closeAfter: attachWarnDraftCloseAfter }); }}
              disabled={savingDraft}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--accent)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
            >
              {savingDraft ? t('compose.savingDraft') : t('compose.closeDraft.save')}
            </button>
            <button
              onClick={() => setShowAttachWarnForDraft(false)}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
            >
              {t('compose.closeDraft.keepEditing')}
            </button>
          </div>
        </>
      )}

      {/* Empty subject warning sheet */}
      {showEmptySubjectWarn && (
        <>
          <div
            onClick={() => setShowEmptySubjectWarn(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
          />
          <div style={{
            position: 'fixed', left: 0, right: 0, bottom: 0,
            zIndex: 2101, background: 'var(--bg-elevated)',
            borderRadius: '16px 16px 0 0',
            paddingBottom: 'calc(var(--sab) + 8px)',
            boxShadow: 'var(--shadow-modal)',
            animation: 'sheet-enter 0.22s var(--ease-emphasized) both',
          }}>
            <div style={{ padding: '16px 20px 8px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.emptySubject.title')}
            </div>
            <button
              onClick={() => { setShowEmptySubjectWarn(false); handleSend({ skipSubjectWarn: true, merge: mergePendingRef.current }); }}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--accent)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
            >
              {t('compose.emptySubject.sendAnyway')}
            </button>
            <button
              onClick={() => setShowEmptySubjectWarn(false)}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
            >
              {t('compose.emptySubject.cancel')}
            </button>
          </div>
        </>
      )}

      {/* Forgotten attachment warning sheet */}
      {showForgottenAttachWarn && (
        <>
          <div
            onClick={() => setShowForgottenAttachWarn(false)}
            style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
          />
          <div style={{
            position: 'fixed', left: 0, right: 0, bottom: 0,
            zIndex: 2101, background: 'var(--bg-elevated)',
            borderRadius: '16px 16px 0 0',
            paddingBottom: 'calc(var(--sab) + 8px)',
            boxShadow: 'var(--shadow-modal)',
            animation: 'sheet-enter 0.22s var(--ease-emphasized) both',
          }}>
            <div style={{ padding: '16px 20px 4px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.forgottenAttachment.title')}
            </div>
            <div style={{ padding: '10px 20px 12px', fontSize: 13, color: 'var(--text-secondary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.forgottenAttachment.body')}
            </div>
            <button
              onClick={() => { setShowForgottenAttachWarn(false); handleSend({ skipSubjectWarn: true, skipAttachWarn: true, merge: mergePendingRef.current }); }}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--accent)', fontSize: 16, fontWeight: 500, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', WebkitTapHighlightColor: 'transparent' }}
            >
              {t('compose.forgottenAttachment.sendAnyway')}
            </button>
            <button
              onClick={() => setShowForgottenAttachWarn(false)}
              style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}
            >
              {t('compose.forgottenAttachment.cancel')}
            </button>
          </div>
        </>
      )}

      {/* Priority picker sheet */}
      {showPrioritySheet && (
        <>
          <div onClick={() => setShowPrioritySheet(false)} style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }} />
          <div style={{ position: 'fixed', left: 0, right: 0, bottom: 0, zIndex: 2101, background: 'var(--bg-elevated)', borderRadius: '16px 16px 0 0', paddingBottom: 'calc(var(--sab) + 8px)', boxShadow: 'var(--shadow-modal)', animation: 'sheet-enter 0.22s var(--ease-emphasized) both' }}>
            <div style={{ padding: '16px 20px 8px', fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', borderBottom: '1px solid var(--border-subtle)' }}>
              {t('compose.priority')}
            </div>
            {[
              { value: 'high', label: t('compose.priorityHigh'), color: 'var(--red)' },
              { value: 'normal', label: t('compose.priorityNormal'), color: 'var(--text-primary)' },
              { value: 'low', label: t('compose.priorityLow'), color: '#4dabf7' },
            ].map(({ value, label, color }) => (
              <button key={value}
                onClick={() => { setPriority(value); setShowPrioritySheet(false); }}
                style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: priority === value ? 'var(--accent)' : color, fontSize: 16, fontWeight: priority === value ? 600 : 400, cursor: 'pointer', borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', justifyContent: 'space-between', WebkitTapHighlightColor: 'transparent' }}>
                {label}
                {priority === value && (
                  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5"><polyline points="20 6 9 17 4 12"/></svg>
                )}
              </button>
            ))}
            <button onClick={() => setShowPrioritySheet(false)} style={{ width: '100%', padding: '16px 20px', textAlign: 'left', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 16, fontWeight: 500, cursor: 'pointer', WebkitTapHighlightColor: 'transparent' }}>
              {t('common.cancel')}
            </button>
          </div>
        </>
      )}
      </>
    );
  }

  // ── Desktop compose ─────────────────────────────────────────────────────────

  const inputStyle = {
    width: '100%', padding: '8px 12px',
    background: 'var(--bg-primary)', border: 'none',
    borderBottom: '1px solid var(--border-subtle)',
    color: 'var(--text-primary)', fontSize: 13,
    outline: 'none',
  };

  if (minimized) {
    return (
      <div
        onClick={() => setMinimized(false)}
        style={{
          position: 'fixed', bottom: 0, right: 24,
          background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
          borderBottom: 'none', borderRadius: '10px 10px 0 0',
          padding: '10px 16px', cursor: 'pointer',
          display: 'flex', alignItems: 'center', gap: 10,
          color: 'var(--text-primary)', fontSize: 13, fontWeight: 500,
          boxShadow: 'var(--shadow-soft)', zIndex: 1000,
        }}
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2">
          <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/>
          <polyline points="22,6 12,13 2,6"/>
        </svg>
        {subject || modeLabel}
      </div>
    );
  }

  return (
    <>
      {maximized && (
        <div
          onClick={() => setMaximized(false)}
          style={{
            position: 'fixed', inset: 0, zIndex: 999,
            background: 'rgba(0,0,0,0.35)',
            backdropFilter: 'blur(4px)', WebkitBackdropFilter: 'blur(4px)',
          }}
        />
      )}
    <div
      ref={composeWindowRef}
      data-testid="compose-editor"
      className="compose-window"
      onKeyDown={handleKeyDown}
      onClickCapture={event => { if ((sendingRef.current || frozenQueueRef.current || !currentCompose()) && !(event.target instanceof Element && event.target.closest('[data-testid="compose-send"]'))) { event.preventDefault(); event.stopPropagation(); } }}
      onKeyDownCapture={event => { if ((sendingRef.current || frozenQueueRef.current || !currentCompose()) && event.key !== 'Tab' && !(event.target instanceof Element && event.target.closest('[data-testid="compose-send"]'))) { event.preventDefault(); event.stopPropagation(); } }}
      onPointerDownCapture={event => { if ((sendingRef.current || frozenQueueRef.current || !currentCompose()) && !(event.target instanceof Element && event.target.closest('[data-testid="compose-send"]'))) { event.preventDefault(); event.stopPropagation(); } }}
      onMouseDownCapture={event => { if ((sendingRef.current || frozenQueueRef.current || !currentCompose()) && !(event.target instanceof Element && event.target.closest('[data-testid="compose-send"]'))) { event.preventDefault(); event.stopPropagation(); } }}
      onBeforeInputCapture={event => { if (sendingRef.current || frozenQueueRef.current || !currentCompose()) { event.preventDefault(); event.stopPropagation(); } }}
      style={maximized ? {
        position: 'fixed', top: 28, left: 28, right: 28, bottom: 28,
        background: 'var(--bg-secondary)', border: '1px solid var(--border)',
        borderRadius: 12, boxShadow: 'var(--shadow-modal)',
        zIndex: 1000, display: 'flex', flexDirection: 'column',
      } : pos ? {
        position: 'fixed', top: pos.y, left: pos.x,
        width: customSize?.width || 600,
        ...(customSize?.height ? { height: customSize.height } : { maxHeight: 'var(--compose-max-height, 75vh)' }),
        maxWidth: 'calc(100vw - 16px)',
        background: 'var(--bg-secondary)', border: '1px solid var(--border)',
        borderRadius: 10, boxShadow: 'var(--shadow-modal)',
        zIndex: 1000, display: 'flex', flexDirection: 'column',
      } : {
        // Bottom-right sheet, per the compose mock-up: attached to the bottom
        // edge (no bottom border/radius) on the elevated surface.
        position: 'fixed', bottom: 0, right: 24,
        width: customSize?.width || 600, maxWidth: 'calc(100vw - 48px)',
        ...(customSize?.height ? { height: customSize.height } : { maxHeight: 'var(--compose-max-height, 75vh)' }),
        background: 'var(--bg-elevated)', border: '1px solid var(--border-subtle)',
        borderBottom: 'none', borderRadius: '10px 10px 0 0',
        boxShadow: 'var(--shadow-modal)',
        zIndex: 1000, display: 'flex', flexDirection: 'column',
        animation: 'compose-enter var(--motion-normal) var(--ease-emphasized) backwards',
      }}
    >
      <input ref={fileInputRef} type="file" multiple onChange={handleFileSelect} style={{ display: 'none' }} />
      <input ref={imageInputRef} type="file" accept="image/*" onChange={ (e: React.ChangeEvent<HTMLInputElement>) => { const f = e.target.files?.[0]; if (f) insertImageIntoEditor(f); e.target.value = ''; }} style={{ display: 'none' }} />
      {/* Title bar */}
      <div
        onPointerDown={handleTitleDragStart}
        style={{
          padding: '10px 14px', display: 'flex', alignItems: 'center',
          justifyContent: 'space-between', borderBottom: '1px solid var(--border-subtle)',
          flexShrink: 0, cursor: maximized ? 'default' : 'grab',
        }}
      >
        {isReply ? (
          <div ref={replyTypeRef} style={{ position: 'relative' }}>
            <button
              disabled={sending || queueRetry}
              onClick={() => setShowReplyType(!showReplyType)}
              style={{
                display: 'flex', alignItems: 'center', gap: 6,
                background: 'none', border: 'none', padding: '2px 6px',
                color: 'var(--text-primary)', cursor: 'pointer',
                fontSize: 13, fontWeight: 500, borderRadius: 5,
              }}
              onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => e.currentTarget.style.background = 'var(--bg-tertiary)'}
              onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => e.currentTarget.style.background = 'none'}
            >
              {replyAll ? (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                  <polyline points="7 17 2 12 7 7"/><polyline points="12 17 7 12 12 7"/>
                  <path d="M22 18v-2a4 4 0 00-4-4H7"/>
                </svg>
              ) : (
                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75">
                  <polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 00-4-4H4"/>
                </svg>
              )}
              {replyAll ? t('compose.replyAll') : t('compose.reply')}
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                <polyline points="6 9 12 15 18 9"/>
              </svg>
            </button>

            {showReplyType && (
              <div style={{
                position: 'absolute', top: '100%', left: 0, marginTop: 4,
                background: 'var(--bg-elevated)', border: '1px solid var(--border)',
                borderRadius: 8, overflow: 'hidden', zIndex: 10,
                boxShadow: '0 4px 20px rgba(0,0,0,0.3)', minWidth: 160,
              }}>
                <DropItem
                  icon={<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="9 17 4 12 9 7"/><path d="M20 18v-2a4 4 0 00-4-4H4"/></svg>}
                  label={t('compose.reply')}
                  active={!replyAll}
                  onClick={() => {
                    switchReplyMode(false);
                  }}
                />
                <DropItem
                  icon={<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75"><polyline points="7 17 2 12 7 7"/><polyline points="12 17 7 12 12 7"/><path d="M22 18v-2a4 4 0 00-4-4H7"/></svg>}
                  label={t('compose.replyAll')}
                  active={replyAll}
                  onClick={() => {
                    switchReplyMode(true);
                  }}
                />
              </div>
            )}
          </div>
        ) : (
          <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--text-primary)' }}>
            {modeLabel}
          </span>
        )}

        <div style={{ display: 'flex', gap: 4 }}>
          <TitleBtn onClick={() => setMinimized(true)} title={t('compose.toolbar.minimize')}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="5" y1="12" x2="19" y2="12"/>
            </svg>
          </TitleBtn>
          <TitleBtn onClick={() => setMaximized(m => !m)} title={maximized ? t('compose.toolbar.restore') : t('compose.toolbar.maximize')}>
            {maximized ? (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="4 14 10 14 10 20"/><polyline points="20 10 14 10 14 4"/>
                <line x1="10" y1="14" x2="3" y2="21"/><line x1="21" y1="3" x2="14" y2="10"/>
              </svg>
            ) : (
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
                <polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/>
                <line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/>
              </svg>
            )}
          </TitleBtn>
          <TitleBtn onClick={handleClose} danger title={t('compose.toolbar.close')}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </TitleBtn>
        </div>
      </div>

      {pausedNotice}
      {/* Bound expanded copy fields without pushing the editor or Send outside the viewport.
          Leave the ordinary From/To/Subject layout unchanged when both copy fields are closed.
          The rich toolbar remains a sibling so its dropdowns are not clipped. */}
      <div data-testid="compose-recipient-fields" style={showCc || showBcc
        ? { flexShrink: 1, minHeight: 0, maxHeight: '35vh', overflowY: 'auto' }
        : { flexShrink: 0 }}>
        {/* From */}
        <div style={{ display: 'flex', alignItems: showCustomFrom || customFromError ? 'flex-start' : 'center', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
          <span style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--text-tertiary)', width: 52, flexShrink: 0, paddingTop: showCustomFrom ? 10 : 0 }}>{t('compose.from')}</span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <select
              value={fromValue}
              aria-label={t('compose.from')}
              aria-invalid={Boolean(customFromError)}
              data-testid="compose-from"
              disabled={sending || queueRetry}
              onChange={(e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => handleFromSelectChange(e.target.value)}
              style={{ width: '100%', padding: '8px 4px', background: 'transparent', border: 'none', color: 'var(--text-primary)', fontSize: 13, outline: 'none', cursor: 'pointer' }}
            >
              {renderFromOptions()}
            </select>
            {showCustomFrom && (
              <input
                type="text"
                value={customFrom}
                onChange={event => setCustomFrom(event.target.value)}
                disabled={sending || queueRetry}
                aria-label={t('compose.customFromLabel')}
                aria-invalid={Boolean(customFromError)}
                data-testid="compose-from-custom"
                placeholder={t('compose.customFromPlaceholder')}
                autoComplete="off"
                spellCheck={false}
                style={{ width: '100%', padding: '7px 4px', background: 'transparent', border: 'none', borderTop: '1px solid var(--border-subtle)', color: 'var(--text-primary)', fontSize: 12, outline: 'none' }}
              />
            )}
            {customFromError && (
              <div role="alert" data-testid="compose-from-error" style={{ color: 'var(--red)', fontSize: 11, padding: '0 0 6px' }}>
                {customFromError}
              </div>
            )}
          </div>
        </div>

        {/* To */}
        <div style={{ display: 'flex', alignItems: 'flex-start', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
          <span style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--text-tertiary)', width: 52, flexShrink: 0, paddingTop: 9 }}>{t('compose.to')}</span>
          <ChipInput
            disabled={sending || queueRetry} inputTestId="compose-to" chips={toChips} onChipsChange={setToChips}
            value={toInput} onChange={setToInput}
            placeholder={t('compose.toPh')}
            autoFocus={!isReply && !isForward}
            inputStyle={{ ...inputStyle, borderBottom: 'none', padding: '6px 4px' }}
            getSuggestions={getSuggestions}
          />
          {(!showCc || !showBcc) && (
            <div className="compose-ccbcc-quickadd" style={{ display: 'flex', flexShrink: 0 }}>
              {!showCc && (
                <button onClick={() => setShowCc(true)} style={{ background: 'none', border: 'none', color: 'var(--text-tertiary)', cursor: 'pointer', fontSize: 11, padding: '9px 0 4px 6px' }}>
                  {t('compose.cc')}
                </button>
              )}
              {!showBcc && (
                <button onClick={() => setShowBcc(true)} style={{ background: 'none', border: 'none', color: 'var(--text-tertiary)', cursor: 'pointer', fontSize: 11, padding: '9px 0 4px 6px' }}>
                  {t('compose.bcc')}
                </button>
              )}
            </div>
          )}
        </div>

        {/* Cc */}
        {showCc && (
          <div style={{ display: 'flex', alignItems: 'flex-start', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
            <span style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--text-tertiary)', width: 52, flexShrink: 0, paddingTop: 9 }}>{t('compose.cc')}</span>
            <ChipInput
              disabled={sending || queueRetry} inputTestId="compose-cc" chips={ccChips} onChipsChange={setCcChips}
              value={ccInput} onChange={setCcInput}
              placeholder={t('compose.ccPh')}
              inputStyle={{ ...inputStyle, borderBottom: 'none', padding: '6px 4px' }}
              getSuggestions={getSuggestions}
            />
          </div>
        )}

        {/* Bcc */}
        {showBcc && (
          <div style={{ display: 'flex', alignItems: 'flex-start', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
            <span style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--text-tertiary)', width: 52, flexShrink: 0, paddingTop: 9 }}>{t('compose.bcc')}</span>
            <ChipInput
              disabled={sending || queueRetry} inputTestId="compose-bcc" chips={bccChips} onChipsChange={setBccChips}
              value={bccInput} onChange={setBccInput}
              placeholder={t('compose.bccPh')}
              inputStyle={{ ...inputStyle, borderBottom: 'none', padding: '6px 4px' }}
              getSuggestions={getSuggestions}
            />
          </div>
        )}

        {/* Subject */}
        <div style={{ display: 'flex', alignItems: 'center', borderBottom: '1px solid var(--border-subtle)', padding: '0 12px' }}>
          <span style={{ fontFamily: 'var(--font-mono, ui-monospace, monospace)', fontSize: 10, letterSpacing: '0.06em', textTransform: 'uppercase', color: 'var(--text-tertiary)', width: 52, flexShrink: 0 }}>{t('compose.subject')}</span>
          <input
            type="text" value={subject} onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setSubject(e.target.value)}
            placeholder={t('compose.subject')}
            style={{ flex: 1, ...inputStyle, borderBottom: 'none', padding: '8px 4px' }}
          />
        </div>
      </div>

      {/* Toolbar — sits outside overflow container so dropdowns are never clipped */}
      {!plaintextCompose && editor && !editorFrozen && <RichToolbar editor={editor} onAttach={() => fileInputRef.current?.click()} onInsertImage={() => imageInputRef.current?.click()}
        htmlMode={htmlMode}
        onToggleHtml={() => {
          if (!htmlMode) { setHtmlSource(editor?.getHTML() ?? ''); setHtmlMode(true); }
          else { editor?.commands.setContent(htmlSource, { emitUpdate: false }); setHtmlMode(false); }
        }}
        aiEnabled={!htmlMode && aiStatus?.enabled && aiStatus?.features?.compose}
        onAiAction={handleAiAction}
        aiPanelOpen={!!aiPanel}
      />}
      {aiPanel && !plaintextCompose && !htmlMode && (
        <div style={{ borderBottom: '1px solid var(--border-subtle)', background: 'var(--bg-secondary)', padding: '10px 14px' }}>
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', marginBottom: 8 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>{t('compose.toolbar.aiPanelTitle')}</span>
            <button
              onClick={() => { aiAbortRef.current?.abort(); setAiPanel(null); }}
              style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-tertiary)', fontSize: 16, lineHeight: 1, padding: '0 2px' }}
            >×</button>
          </div>
          {aiPanel.status === 'generating' && !aiPanel.text && (
            <div style={{ fontSize: 12, color: 'var(--text-tertiary)' }}>{t('compose.toolbar.aiGenerating')}</div>
          )}
          {aiPanel.status === 'error' ? (
            <div style={{ fontSize: 12, color: 'var(--red)' }}>{t('compose.toolbar.aiError', { message: aiPanel.text })}</div>
          ) : (
            <div style={{ fontSize: 13, color: 'var(--text-primary)', whiteSpace: 'pre-wrap', maxHeight: 160, overflowY: 'auto', lineHeight: 1.5 }}>
              {aiPanel.text}
            </div>
          )}
          {aiPanel.status === 'done' && (
            <div style={{ marginTop: 8, display: 'flex', gap: 8 }}>
              <button
                onClick={applyAiText}
                style={{ fontSize: 12, padding: '5px 14px', background: 'var(--accent)', color: 'var(--accent-text)', border: 'none', borderRadius: 6, cursor: 'pointer', fontWeight: 500 }}
              >{t('compose.toolbar.aiApply')}</button>
              <button
                onClick={() => setAiPanel(null)}
                style={{ fontSize: 12, padding: '5px 14px', background: 'none', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', cursor: 'pointer' }}
              >{t('compose.toolbar.aiDismiss')}</button>
            </div>
          )}
        </div>
      )}
      {fwdAttachments.length > 0 && (
        <AttachmentChips attachments={fwdAttachments.map(a => ({ name: a.filename, size: a.size }))} onPreview={i => previewComposerAttachment(i, true)} onRemove={i => setFwdAttachments(prev => prev.filter((_, j) => j !== i))} />
      )}
      {attachments.length > 0 && (
        <AttachmentChips attachments={attachments} onPreview={i => previewComposerAttachment(i)} onRemove={i => setAttachments(prev => prev.filter((_, j) => j !== i))} />
      )}

      {attachmentNotice}
      {/* Scrollable body area */}
      <div {...dropHandlers} data-file-drag={fileDropActive} data-testid="compose-body-scroll" style={{ flex: 1, overflow: 'auto', minHeight: 0 }}>
        {/* Body */}
        {plaintextCompose ? (
          <textarea
            ref={textareaRef}
            value={body}
            onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setBody(e.target.value)}
            placeholder={t('compose.bodyPh')}
            autoFocus={isReply || isForward}
            style={{
              width: '100%', minHeight: isReply || isForward ? 120 : 200,
              padding: '12px 14px',
              background: 'transparent', border: 'none',
              color: 'var(--text-primary)', fontSize: 13, lineHeight: 1.7,
              resize: 'vertical', outline: 'none',
              fontFamily: 'var(--font-sans, DM Sans, sans-serif)',
              boxSizing: 'border-box', whiteSpace: 'pre-wrap',
            }}
          />
        ) : htmlMode ? (
          <textarea
            value={htmlSource}
            onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setHtmlSource(e.target.value)}
            spellCheck={false}
            style={{
              width: '100%', minHeight: isReply || isForward ? 120 : 200,
              padding: '12px 14px',
              background: 'var(--bg-secondary)', border: 'none',
              color: 'var(--text-primary)', fontSize: 12, lineHeight: 1.6,
              fontFamily: 'monospace', resize: 'vertical', outline: 'none',
              boxSizing: 'border-box',
            }}
          />
        ) : (
          <div className="tiptap-compose" style={{ minHeight: isReply || isForward ? 120 : 200 }}>
            <EditorContent editor={editor} />
          </div>
        )}

        {shouldShowSignatureEditor(fromSignature, hasPersistedSignature) ? (
          <div style={{ padding: '0 14px 10px' }}>
            <div style={{ fontSize: 11, color: 'var(--text-tertiary)', marginBottom: 6, userSelect: 'none' }}>
              -- {t('admin.accounts.signatureSection')}
            </div>
            {renderSignatureEditor()}
          </div>
        ) : null}

        {(quotedBody || quotedBodyHtml) ? (
          !plaintextCompose && quotedBodyHtml ? (
            <div
              ref={quotedHtmlRef}
              contentEditable={!editorFrozen}
              onInput={recordDraftEdit}
              spellCheck={false}
              style={{
                width: '100%', minHeight: 120,
                padding: '10px 14px',
                borderTop: '1px solid var(--border-subtle)',
                color: 'var(--text-secondary)', fontSize: 12, lineHeight: 1.6,
                outline: 'none', overflowY: 'auto',
                boxSizing: 'border-box',
              }}
            />
          ) : (
            <textarea
              value={quotedBody}
              onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setQuotedBody(e.target.value)}
              style={{
                width: '100%', minHeight: 120,
                padding: '10px 14px',
                background: 'transparent',
                borderTop: '1px solid var(--border-subtle)', borderBottom: 'none',
                borderLeft: 'none', borderRight: 'none',
                color: 'var(--text-tertiary)', fontSize: 12, lineHeight: 1.6,
                resize: 'vertical', outline: 'none',
                fontFamily: 'var(--font-sans, DM Sans, sans-serif)',
                boxSizing: 'border-box', whiteSpace: 'pre-wrap',
              }}
            />
          )
        ) : null}
      </div>

      {/* Footer */}
      <div style={{
        padding: '10px 14px', borderTop: '1px solid var(--border-subtle)',
        display: 'flex', alignItems: 'center', gap: 10, flexShrink: 0,
      }}>
        {sendButton}
        {scheduleControls}

        {plaintextCompose && (
          <button
            type="button"
            title={t('compose.toolbar.attachFile')}
            onClick={() => fileInputRef.current?.click()}
            style={{
              background: 'none', border: 'none', borderRadius: 5, padding: '4px 8px',
              color: 'var(--text-tertiary)', cursor: 'pointer', display: 'flex', alignItems: 'center',
            }}
          >
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
            </svg>
          </button>
        )}

        {error && <span style={{ fontSize: 12, color: 'var(--red)', flex: 1 }}>{error}</span>}

        <select
          value={priority}
          onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setPriority(e.target.value)}
          title={t('compose.priority')}
          style={{
            marginLeft: 'auto',
            background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
            borderRadius: 4, fontSize: 11, padding: '2px 4px',
            cursor: 'pointer', outline: 'none',
            color: priority === 'high' ? 'var(--red)' : priority === 'low' ? 'var(--text-tertiary)' : 'var(--text-secondary)',
          }}
        >
          <option value="high">{t('compose.priorityHigh')}</option>
          <option value="normal">{t('compose.priorityNormal')}</option>
          <option value="low">{t('compose.priorityLow')}</option>
        </select>

        <button
          onClick={() => handleSaveDraft()}
          disabled={savingDraft}
          style={{ background: 'none', border: 'none', color: 'var(--text-tertiary)', cursor: savingDraft ? 'default' : 'pointer', fontSize: 12, padding: '4px 8px' }}
        >
          {savingDraft ? t('compose.savingDraft') : t('compose.saveDraft')}
        </button>
      </div>

      {!maximized && (
        <div
          onPointerDown={handleResizeDragStart}
          style={{ position: 'absolute', bottom: 0, right: 0, width: 18, height: 18, cursor: 'nwse-resize' }}
        >
          <svg
            width="8" height="8" viewBox="0 0 8 8" fill="none"
            stroke="var(--text-tertiary)" strokeWidth="1.5" strokeLinecap="round"
            style={{ position: 'absolute', bottom: 3, right: 3, display: 'block', opacity: 0.5 }}
          >
            <path d="M7 2L2 7M7 5L5 7"/>
          </svg>
        </div>
      )}
    </div>

    {/* Empty subject warning dialog */}
    {showEmptySubjectWarn && (
      <>
        <div
          onClick={() => setShowEmptySubjectWarn(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
        />
        <div style={{
          position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
          zIndex: 2101, background: 'var(--bg-elevated)',
          borderRadius: 12, boxShadow: 'var(--shadow-modal)',
          minWidth: 280, maxWidth: 360, padding: '20px 24px 16px',
        }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 16 }}>
            {t('compose.emptySubject.title')}
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button
              onClick={() => setShowEmptySubjectWarn(false)}
              style={{ padding: '7px 14px', background: 'none', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer' }}
            >
              {t('compose.emptySubject.cancel')}
            </button>
            <button
              onClick={() => { setShowEmptySubjectWarn(false); handleSend({ skipSubjectWarn: true, merge: mergePendingRef.current }); }}
              style={{ padding: '7px 14px', background: 'var(--accent)', border: 'none', borderRadius: 6, color: 'var(--accent-text)', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
            >
              {t('compose.emptySubject.sendAnyway')}
            </button>
          </div>
        </div>
      </>
    )}

    {/* Forgotten attachment warning dialog */}
    {showForgottenAttachWarn && (
      <>
        <div
          onClick={() => setShowForgottenAttachWarn(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
        />
        <div style={{
          position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
          zIndex: 2101, background: 'var(--bg-elevated)',
          borderRadius: 12, boxShadow: 'var(--shadow-modal)',
          minWidth: 280, maxWidth: 360, padding: '20px 24px 16px',
        }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>
            {t('compose.forgottenAttachment.title')}
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 16 }}>
            {t('compose.forgottenAttachment.body')}
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button
              onClick={() => setShowForgottenAttachWarn(false)}
              style={{ padding: '7px 14px', background: 'none', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer' }}
            >
              {t('compose.forgottenAttachment.cancel')}
            </button>
            <button
              onClick={() => { setShowForgottenAttachWarn(false); handleSend({ skipSubjectWarn: true, skipAttachWarn: true, merge: mergePendingRef.current }); }}
              style={{ padding: '7px 14px', background: 'var(--accent)', border: 'none', borderRadius: 6, color: 'var(--accent-text)', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
            >
              {t('compose.forgottenAttachment.sendAnyway')}
            </button>
          </div>
        </div>
      </>
    )}

    {/* Close / save draft dialog */}
    {showCloseDialog && (
      <>
        <div
          onClick={() => setShowCloseDialog(false)}
          style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }}
        />
        <div style={{
          position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)',
          zIndex: 2101, background: 'var(--bg-elevated)',
          borderRadius: 12, boxShadow: 'var(--shadow-modal)',
          minWidth: 280, maxWidth: 380, padding: '20px 24px 16px',
        }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 16 }}>
            {isDirty() ? t('compose.closeDraft.title') : t('compose.discardDraft.title')}
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            {isDirty() && (
              <button
                onClick={() => { setShowCloseDialog(false); handleSaveDraft(true); }}
                disabled={savingDraft}
                style={{ padding: '8px 16px', background: 'var(--accent)', border: 'none', borderRadius: 7, color: 'var(--accent-text)', fontSize: 13, fontWeight: 600, cursor: 'pointer', textAlign: 'center' }}
              >
                {savingDraft ? t('compose.savingDraft') : t('compose.closeDraft.save')}
              </button>
            )}
            <button
              onClick={() => {
                setShowCloseDialog(false);
                if (draftUid != null && draftFolder != null && draftAccountId) {
                  api.deleteDraft(draftAccountId, draftUid, draftFolder, draftUidValidity ?? null).catch(() => {});
                }
                closeCompose();
              }}
              style={{ padding: '8px 16px', background: 'none', border: '1px solid var(--border)', borderRadius: 7, color: 'var(--red)', fontSize: 13, cursor: 'pointer', textAlign: 'center' }}
            >
              {isDirty() ? t('compose.closeDraft.discard') : t('compose.discardDraft.discard')}
            </button>
            <button
              onClick={() => { setShowCloseDialog(false); if (pendingComposeData) cancelPendingCompose(); }}
              style={{ padding: '8px 16px', background: 'none', border: 'none', color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer', textAlign: 'center' }}
            >
              {isDirty() ? t('compose.closeDraft.keepEditing') : t('compose.discardDraft.keepEditing')}
            </button>
          </div>
        </div>
      </>
    )}

    {/* Desktop draft attachment warning */}
    {showAttachWarnForDraft && (
      <>
        <div onClick={() => setShowAttachWarnForDraft(false)} style={{ position: 'fixed', inset: 0, zIndex: 2100, background: 'rgba(0,0,0,0.4)' }} />
        <div style={{ position: 'fixed', top: '50%', left: '50%', transform: 'translate(-50%,-50%)', zIndex: 2101, background: 'var(--bg-elevated)', borderRadius: 12, boxShadow: 'var(--shadow-modal)', minWidth: 280, maxWidth: 380, padding: '20px 24px 16px' }}>
          <div style={{ fontSize: 15, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 8 }}>
            {t('compose.saveDraft')}
          </div>
          <div style={{ fontSize: 13, color: 'var(--text-secondary)', marginBottom: 16 }}>
            {t('compose.draftHasAttachments')}
          </div>
          <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
            <button onClick={() => setShowAttachWarnForDraft(false)} style={{ padding: '7px 14px', background: 'none', border: '1px solid var(--border)', borderRadius: 6, color: 'var(--text-secondary)', fontSize: 13, cursor: 'pointer' }}>
              {t('compose.closeDraft.keepEditing')}
            </button>
            <button
              onClick={() => { setShowAttachWarnForDraft(false); doSaveDraft({ closeAfter: attachWarnDraftCloseAfter }); }}
              disabled={savingDraft}
              style={{ padding: '7px 14px', background: 'var(--accent)', border: 'none', borderRadius: 6, color: 'var(--accent-text)', fontSize: 13, fontWeight: 600, cursor: 'pointer' }}
            >
              {savingDraft ? t('compose.savingDraft') : t('compose.closeDraft.save')}
            </button>
          </div>
        </div>
      </>
    )}
    </>
  );
}

const COLORS = ['#000000','#444444','#888888','#ffffff','#e03131','#f76707','#f59f00','#2f9e44','#1971c2','#7048e8','#c2255c'];
const HIGHLIGHT_COLORS = ['#ffd43b','#ffa94d','#ff8787','#f783ac','#da77f2','#748ffc','#4dabf7','#38d9a9','#69db7c','#a9e34b'];
const FontSize = Extension.create({
  name: 'fontSize',
  addOptions() { return { types: ['textStyle'] }; },
  addGlobalAttributes() {
    return [{
      types: this.options.types,
      attributes: {
        fontSize: {
          default: null,
          parseHTML: el => el.style.fontSize || null,
          renderHTML: attrs => attrs.fontSize ? { style: `font-size: ${attrs.fontSize}` } : {},
        },
      },
    }];
  },
  addCommands() {
    return {
      setFontSize: size => ({ chain }) => chain().setMark('textStyle', { fontSize: size }).run(),
      unsetFontSize: () => ({ chain }) => chain().setMark('textStyle', { fontSize: null }).removeEmptyTextStyle().run(),
    };
  },
});

const DEFAULT_FONT_SIZE = '14px';
const AUTOSAVE_TICK_MS = 5000;
const AUTOSAVE_IDLE_MS = 5000;
const AUTOSAVE_MIN_GAP_MS = 15000;
const AUTOSAVE_MAX_MS = 30000;

const FONT_SIZES = [
  { label: '10', value: '10px' },
  { label: '11', value: '11px' },
  { label: '12', value: '12px' },
  { label: '13', value: '13px' },
  { label: '14', value: '14px' },
  { label: '16', value: '16px' },
  { label: '18', value: '18px' },
  { label: '20', value: '20px' },
  { label: '24', value: '24px' },
  { label: '28', value: '28px' },
  { label: '36', value: '36px' },
];

const FONT_GROUPS = [
  { label: 'Sans-serif', fonts: [
    { label: 'Arial', value: 'Arial, Helvetica, sans-serif' },
    { label: 'Calibri', value: 'Calibri, Candara, "Segoe UI", sans-serif' },
    { label: 'Helvetica Neue', value: '"Helvetica Neue", Helvetica, Arial, sans-serif' },
    { label: 'Optima', value: 'Optima, Candara, "Noto Sans", sans-serif' },
    { label: 'Segoe UI', value: '"Segoe UI", system-ui, sans-serif' },
    { label: 'Tahoma', value: 'Tahoma, Geneva, sans-serif' },
    { label: 'Trebuchet MS', value: '"Trebuchet MS", Helvetica, sans-serif' },
    { label: 'Verdana', value: 'Verdana, Geneva, sans-serif' },
  ]},
  { label: 'Serif', fonts: [
    { label: 'Garamond', value: 'Garamond, "Times New Roman", serif' },
    { label: 'Georgia', value: 'Georgia, serif' },
    { label: 'Palatino', value: '"Palatino Linotype", "Book Antiqua", Palatino, serif' },
    { label: 'Times New Roman', value: '"Times New Roman", Times, serif' },
  ]},
  { label: 'Monospace', fonts: [
    { label: 'Consolas', value: 'Consolas, "Courier New", monospace' },
    { label: 'Courier New', value: '"Courier New", Courier, monospace' },
  ]},
  { label: 'Display', fonts: [
    { label: 'Comic Sans MS', value: '"Comic Sans MS", "Comic Sans", cursive' },
    { label: 'Impact', value: 'Impact, Haettenschweiler, "Arial Narrow Bold", sans-serif' },
  ]},
];

// Defined at module level so React never remounts it due to reference change
interface TBtnProps {
  active?: boolean;
  title?: string;
  onMouseDown?: MouseEventHandler<HTMLButtonElement>;
  children?: ReactNode;
}

const TBtn = forwardRef<HTMLButtonElement, TBtnProps>(function TBtn({ active = false, title, onMouseDown, children }, ref) {
  return (
    <button
      ref={ref}
      title={title}
      onMouseDown={onMouseDown}
      style={{
        background: active ? 'var(--bg-hover)' : 'none',
        border: 'none', borderRadius: 4, padding: '3px 6px',
        color: active ? 'var(--accent)' : 'var(--text-secondary)',
        cursor: 'pointer', fontSize: 12, fontWeight: 600,
        display: 'inline-flex', alignItems: 'center',
      }}
    >
      {children}
    </button>
  );
});

function Sep() {
  return <span style={{ width: 1, background: 'var(--border-subtle)', margin: '2px 4px', alignSelf: 'stretch' }} />;
}

export function RichToolbar({ editor, onAttach, onInsertImage = undefined, htmlMode, onToggleHtml, isMobile = false, aiEnabled = false, onAiAction = () => {}, aiPanelOpen = false }: { editor: Editor; onAttach?: () => void; onInsertImage?: () => void; htmlMode: boolean; onToggleHtml: () => void; isMobile?: boolean; aiEnabled?: boolean; onAiAction?: (id: AiAction) => void; aiPanelOpen?: boolean }) {
  const { t } = useTranslation();
  const uiScale = useUiScale();
  const savedSelectionRef = useRef<{ from: number; to: number } | null>(null);
  const [aiMenuPos, setAiMenuPos] = useState<{ top: number; left: number } | null>(null);
  const aiBtnRef = useRef<HTMLButtonElement | null>(null);
  const aiMenuRef = useRef<HTMLDivElement | null>(null);
  const [colorPos, setColorPos] = useState<{ top: number; left: number } | null>(null);
  const [highlightPos, setHighlightPos] = useState<{ top: number; left: number } | null>(null);
  const [emojiPos, setEmojiPos] = useState<{ top?: number; bottom?: number; left: number } | null>(null);
  const emojiPickerRef = useRef<{ Picker: React.ComponentType<Record<string, unknown>>; data: unknown } | null>(null);
  const [linkPos, setLinkPos] = useState<{ top: number; left: number } | null>(null);
  const [tablePos, setTablePos] = useState<{ top: number; left: number } | null>(null);
  const [linkUrl, setLinkUrl] = useState('');
  const colorBtnRef = useRef<HTMLButtonElement | null>(null);
  const highlightBtnRef = useRef<HTMLButtonElement | null>(null);
  const emojiBtnRef = useRef<HTMLButtonElement | null>(null);
  const linkBtnRef = useRef<HTMLButtonElement | null>(null);
  const tableBtnRef = useRef<HTMLButtonElement | null>(null);
  const tablePopRef = useRef<HTMLDivElement | null>(null);
  const colorPopRef = useRef<HTMLDivElement | null>(null);
  const highlightPopRef = useRef<HTMLDivElement | null>(null);
  const emojiPopRef = useRef<HTMLDivElement | null>(null);
  const linkPopRef = useRef<HTMLDivElement | null>(null);
  const linkInputRef = useRef<HTMLInputElement | null>(null);
  const [showMobileMore, setShowMobileMore] = useState(false);
  useBackLayer(showMobileMore || colorPos || highlightPos || emojiPos || linkPos || tablePos, () => {
    setShowMobileMore(false); setColorPos(null); setHighlightPos(null); setEmojiPos(null); setLinkPos(null); setTablePos(null);
  }, 2200);

  // Refs on the toolbar rows so we can keep their controls out of the Tab order (#266).
  const desktopBarRef = useRef<HTMLDivElement | null>(null);
  const mobileBarRef = useRef<HTMLDivElement | null>(null);
  const mobileMoreRef = useRef<HTMLDivElement | null>(null);

  // Keep every formatting-toolbar control out of the Tab sequence so Tab from the
  // Subject field lands directly in the editor body (#266). Formatting stays reachable
  // by mouse and the standard editor shortcuts (Ctrl/Cmd+B, +I, etc.). Re-applied after
  // each render so conditionally-mounted controls (AI, HTML source, mobile "more") are
  // covered too. The popovers render outside these rows, so their inputs stay focusable.
  useEffect(() => {
    [desktopBarRef, mobileBarRef, mobileMoreRef].forEach(r =>
      r.current?.querySelectorAll<HTMLElement>('button, select').forEach(el => { el.tabIndex = -1; })
    );
  });

  // Focus the link URL input without triggering a browser scroll — autoFocus
  // causes Chromium/Linux to scroll the viewport when the input is near the
  // right edge, making the compose window appear to shift left.
  useEffect(() => {
    if (linkPos && linkInputRef.current) {
      linkInputRef.current.focus({ preventScroll: true });
    }
  }, [linkPos]);

  useEffect(() => {
    if (!colorPos && !highlightPos && !emojiPos && !linkPos && !tablePos && !aiMenuPos) return;
    const handler = (e: Event) => {
      const target = e.target;
      if (!(target instanceof Node)) return;
      if (colorPos && colorBtnRef.current && !colorBtnRef.current.contains(target) && colorPopRef.current && !colorPopRef.current.contains(target)) setColorPos(null);
      if (highlightPos && highlightBtnRef.current && !highlightBtnRef.current.contains(target) && highlightPopRef.current && !highlightPopRef.current.contains(target)) setHighlightPos(null);
      if (emojiPos && emojiBtnRef.current && !emojiBtnRef.current.contains(target) && emojiPopRef.current && !emojiPopRef.current.contains(target)) setEmojiPos(null);
      if (linkPos && linkBtnRef.current && !linkBtnRef.current.contains(target) && linkPopRef.current && !linkPopRef.current.contains(target)) setLinkPos(null);
      if (tablePos && tableBtnRef.current && !tableBtnRef.current.contains(target) && tablePopRef.current && !tablePopRef.current.contains(target)) setTablePos(null);
      if (aiMenuPos && aiBtnRef.current && !aiBtnRef.current.contains(target) && aiMenuRef.current && !aiMenuRef.current.contains(target)) setAiMenuPos(null);
    };
    document.addEventListener('mousedown', handler);
    document.addEventListener('touchstart', handler, { passive: true });
    return () => {
      document.removeEventListener('mousedown', handler);
      document.removeEventListener('touchstart', handler);
    };
  }, [colorPos, highlightPos, emojiPos, linkPos, tablePos, aiMenuPos]);

  const es = useEditorState({
    editor,
    selector: ({ editor: ed }) => ed ? {
      bold: ed.isActive('bold'),
      italic: ed.isActive('italic'),
      underline: ed.isActive('underline'),
      strike: ed.isActive('strike'),
      bulletList: ed.isActive('bulletList'),
      orderedList: ed.isActive('orderedList'),
      link: ed.isActive('link'),
      alignLeft: ed.isActive({ textAlign: 'left' }) || !ed.isActive({ textAlign: 'center' }) && !ed.isActive({ textAlign: 'right' }) && !ed.isActive({ textAlign: 'justify' }),
      alignCenter: ed.isActive({ textAlign: 'center' }),
      alignRight: ed.isActive({ textAlign: 'right' }),
      color: ed.getAttributes('textStyle').color,
      backgroundColor: ed.getAttributes('textStyle').backgroundColor,
      fontFamily: ed.getAttributes('textStyle').fontFamily,
      fontSize: ed.getAttributes('textStyle').fontSize,
    } : {},
  });

  if (!editor) return null;

  const openColor = (e: React.MouseEvent) => {
    e.preventDefault();
    if (colorPos) { setColorPos(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left, window.innerWidth - 140));
    setColorPos({ top: r.bottom + 4, left });
    setHighlightPos(null); setEmojiPos(null); setLinkPos(null);
  };
  const openHighlight = (e: React.MouseEvent) => {
    e.preventDefault();
    if (highlightPos) { setHighlightPos(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left, window.innerWidth - 140));
    setHighlightPos({ top: r.bottom + 4, left });
    setColorPos(null); setEmojiPos(null); setLinkPos(null);
  };
  const openEmoji = async (e: React.MouseEvent) => {
    e.preventDefault();
    if (emojiPos) { setEmojiPos(null); return; }
    if (!emojiPickerRef.current) {
      const [{ default: Picker }, { default: data }] = await Promise.all([
        import('@emoji-mart/react'),
        import('@emoji-mart/data'),
      ]);
      emojiPickerRef.current = { Picker, data };
    }
    const r = e.currentTarget.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left, window.innerWidth - 220));
    const spaceBelow = window.innerHeight - r.bottom;
    const spaceAbove = r.top;
    const pos = spaceBelow >= 420 || spaceBelow >= spaceAbove
      ? { top: r.bottom + 4, left }
      : { bottom: window.innerHeight - r.top + 4, left };
    setEmojiPos(pos);
    setColorPos(null); setHighlightPos(null); setLinkPos(null);
  };
  const openLink = (e: React.MouseEvent) => {
    e.preventDefault();
    if (linkPos) { setLinkPos(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left, window.innerWidth - 300));
    setLinkPos({ top: r.bottom + 4, left });
    setColorPos(null); setHighlightPos(null); setEmojiPos(null);
    setLinkUrl(editor.getAttributes('link').href || '');
  };
  const submitLink = () => {
    if (linkUrl) {
      const href = linkUrl.startsWith('http') ? linkUrl : 'https://' + linkUrl;
      editor.chain().focus().setLink({ href }).run();
      // unsetMark() skips collapsed selections and never touches storedMarks,
      // so we go through the ProseMirror transaction API directly to remove
      // the link mark from storedMarks — otherwise the next typed char is linked.
      const linkMark = editor.schema.marks.link;
      if (linkMark) {
        const tr = editor.state.tr;
        tr.removeStoredMark(linkMark);
        editor.view.dispatch(tr);
      }
    } else {
      editor.chain().focus().unsetLink().run();
    }
    setLinkPos(null);
    setLinkUrl('');
  };

  const openTable = (e: React.MouseEvent) => {
    e.preventDefault();
    if (tablePos) { setTablePos(null); return; }
    const r = e.currentTarget.getBoundingClientRect();
    const left = Math.max(4, Math.min(r.left, window.innerWidth - 200));
    setTablePos({ top: r.bottom + 4, left });
    setColorPos(null); setHighlightPos(null); setEmojiPos(null); setLinkPos(null);
  };

  const tb = (active: boolean | undefined, title: string, onMD: MouseEventHandler<HTMLButtonElement>, children: ReactNode) => (
    <TBtn key={title} active={active} title={title} onMouseDown={onMD}>{children}</TBtn>
  );

  const mtb = (active: boolean | undefined, title: string, onMD: MouseEventHandler<HTMLButtonElement>, children: ReactNode) => (
    <button key={title} title={title} onMouseDown={onMD} style={{ background: active ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4, padding: '6px 4px', color: active ? 'var(--accent)' : 'var(--text-secondary)', cursor: 'pointer', fontSize: 14, fontWeight: 600, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, WebkitTapHighlightColor: 'transparent' }}>{children}</button>
  );

  return (
    <>
      {isMobile ? (
        <>
          <div ref={mobileBarRef} style={{ borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', padding: '2px 0' }}>
            {mtb(es.bold, t('signatureEditor.bold'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleBold().run(); }, <b>B</b>)}
            {mtb(es.italic, t('signatureEditor.italic'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleItalic().run(); }, <i>I</i>)}
            {mtb(es.underline, t('signatureEditor.underline'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleUnderline().run(); }, <u>U</u>)}
            {mtb(es.strike, t('signatureEditor.strikethrough'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleStrike().run(); }, <s>S</s>)}
            {onAttach && (
              <button title={t('compose.toolbar.attachFile')} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); onAttach(); }}
                style={{ background: 'none', border: 'none', borderRadius: 4, padding: '6px 4px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, color: 'var(--text-secondary)', WebkitTapHighlightColor: 'transparent' }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
                </svg>
              </button>
            )}
            <button ref={linkBtnRef} title={t('compose.toolbar.insertLink')} onMouseDown={openLink}
              style={{ background: es.link ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4, padding: '6px 4px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, color: es.link ? 'var(--accent)' : 'var(--text-secondary)', WebkitTapHighlightColor: 'transparent' }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/></svg>
            </button>
            {aiEnabled && (
              <button ref={aiBtnRef} title={t('compose.toolbar.aiAssist')} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                if (aiMenuPos) { setAiMenuPos(null); return; }
                const r = e.currentTarget.getBoundingClientRect();
                const left = Math.max(4, Math.min(r.left, window.innerWidth - 160));
                setAiMenuPos({ top: r.bottom + 4, left });
              }} style={{
                background: (aiMenuPos || aiPanelOpen) ? 'var(--accent-dim)' : 'none', border: 'none', borderRadius: 4,
                padding: '6px 4px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                flex: 1, color: (aiMenuPos || aiPanelOpen) ? 'var(--accent)' : 'var(--text-secondary)', WebkitTapHighlightColor: 'transparent',
              }}>
                <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                  <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
                  <path d="M5 3v4M19 17v4M3 5h4M17 19h4"/>
                </svg>
              </button>
            )}
            <button title={t('compose.toolbar.moreFormatting')} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); setShowMobileMore(m => !m); }}
              style={{ background: showMobileMore ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4, padding: '6px 4px', color: showMobileMore ? 'var(--accent)' : 'var(--text-secondary)', cursor: 'pointer', fontSize: 18, fontWeight: 300, lineHeight: 1, display: 'inline-flex', alignItems: 'center', justifyContent: 'center', flex: 1, WebkitTapHighlightColor: 'transparent' }}>+</button>
          </div>
          {showMobileMore && (
            <div ref={mobileMoreRef} style={{ borderBottom: '1px solid var(--border-subtle)', display: 'flex', alignItems: 'center', padding: '2px 0', flexWrap: 'wrap' }}>
              <button ref={colorBtnRef} title={t('compose.toolbar.textColor')} onMouseDown={openColor}
                style={{ background: 'none', border: 'none', borderRadius: 4, padding: '6px 10px', cursor: 'pointer', display: 'inline-flex', flexDirection: 'column', alignItems: 'center', gap: 1, WebkitTapHighlightColor: 'transparent' }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--text-secondary)', lineHeight: 1 }}>A</span>
                <span style={{ width: 14, height: 3, borderRadius: 1, background: es.color || 'var(--text-primary)' }} />
              </button>
              <button ref={highlightBtnRef} title={t('compose.toolbar.highlight')} onMouseDown={openHighlight}
                style={{ background: 'none', border: 'none', borderRadius: 4, padding: '6px 10px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', WebkitTapHighlightColor: 'transparent' }}>
                <span style={{ fontSize: 13, fontWeight: 700, color: '#1a1a1a', lineHeight: 1, background: es.backgroundColor || '#ffd43b', padding: '0 2px', borderRadius: 2, border: '1px solid rgba(0,0,0,0.2)' }}>A</span>
              </button>
              <Sep />
              {mtb(es.alignLeft, t('compose.toolbar.alignLeft'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().setTextAlign('left').run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="15" y2="12"/><line x1="3" y1="18" x2="18" y2="18"/></svg>)}
              {mtb(es.alignCenter, t('compose.toolbar.alignCenter'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().setTextAlign('center').run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="6" y1="12" x2="18" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/></svg>)}
              {mtb(es.alignRight, t('compose.toolbar.alignRight'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().setTextAlign('right').run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="9" y1="12" x2="21" y2="12"/><line x1="6" y1="18" x2="21" y2="18"/></svg>)}
              <Sep />
              {mtb(es.bulletList, t('richTextEditor.bulletList'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleBulletList().run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="4" cy="6" r="1.5" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1.5" fill="currentColor" stroke="none"/></svg>)}
              {mtb(es.orderedList, t('richTextEditor.orderedList'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleOrderedList().run(); }, <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="10" y1="6" x2="21" y2="6"/><line x1="10" y1="12" x2="21" y2="12"/><line x1="10" y1="18" x2="21" y2="18"/><text x="1" y="8" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">1.</text><text x="1" y="14" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">2.</text><text x="1" y="20" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">3.</text></svg>)}
              {onToggleHtml && (
                <>
                  <Sep />
                  <button title={htmlMode ? t('compose.toolbar.backToRichText') : t('signatureEditor.sourceMode')} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); onToggleHtml(); }}
                    style={{ background: htmlMode ? 'var(--accent-dim)' : 'none', border: 'none', borderRadius: 4, padding: '6px 10px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', color: htmlMode ? 'var(--accent)' : 'var(--text-secondary)', fontFamily: 'monospace', fontSize: 11, fontWeight: 600, letterSpacing: '-0.5px', WebkitTapHighlightColor: 'transparent' }}>{'</>'}</button>
                </>
              )}
            </div>
          )}
        </>
      ) : (
      <div ref={desktopBarRef} style={{ borderBottom: '1px solid var(--border-subtle)', display: 'flex', gap: 2, padding: '4px 10px', flexWrap: 'wrap', alignItems: 'center' }}>
        {/* Font picker */}
        <select
          value={es.fontFamily || localStorage.getItem('mailflow_compose_font_family') || ''}
          onMouseDown={() => {
            const { from, to } = editor.state.selection;
            savedSelectionRef.current = { from, to };
          }}
          onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
            const family = e.target.value;
            const sel = savedSelectionRef.current;
            if (family) { editor.chain().focus().setTextSelection(sel ?? editor.state.selection).setFontFamily(family).run(); localStorage.setItem('mailflow_compose_font_family', family); }
            else { editor.chain().focus().setTextSelection(sel ?? editor.state.selection).unsetFontFamily().run(); localStorage.removeItem('mailflow_compose_font_family'); }
          }}
          style={{
            background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
            borderRadius: 4, color: 'var(--text-secondary)', fontSize: 11,
            padding: '2px 4px', cursor: 'pointer', outline: 'none', maxWidth: 100,
          }}
        >
          <option value="">{t('compose.toolbar.fontDefault')}</option>
          {FONT_GROUPS.map(g => (
            <optgroup key={g.label} label={g.label}>
              {g.fonts.map(f => <option key={f.value} value={f.value}>{f.label}</option>)}
            </optgroup>
          ))}
        </select>

        {/* Font size picker */}
        <select
          value={es.fontSize || localStorage.getItem('mailflow_compose_font_size') || DEFAULT_FONT_SIZE}
          onMouseDown={() => {
            const { from, to } = editor.state.selection;
            savedSelectionRef.current = { from, to };
          }}
          onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => {
            const size = e.target.value;
            const sel = savedSelectionRef.current;
            editor.chain().focus().setTextSelection(sel ?? editor.state.selection).setFontSize(size).run();
            localStorage.setItem('mailflow_compose_font_size', size);
          }}
          style={{
            background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
            borderRadius: 4, color: 'var(--text-secondary)', fontSize: 11,
            padding: '2px 4px', cursor: 'pointer', outline: 'none', width: 50,
          }}
        >
          {FONT_SIZES.map(s => <option key={s.value} value={s.value}>{s.label}</option>)}
        </select>

        {onAttach && (
          <button title={t('compose.toolbar.attachFile')} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); onAttach(); }}
            style={{ background: 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', color: 'var(--text-secondary)' }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
            </svg>
          </button>
        )}

        <Sep />

        {tb(es.bold, t('signatureEditor.bold'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleBold().run(); }, <b>B</b>)}
        {tb(es.italic, t('signatureEditor.italic'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleItalic().run(); }, <i>I</i>)}
        {tb(es.underline, t('signatureEditor.underline'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleUnderline().run(); }, <u>U</u>)}
        {tb(es.strike, t('signatureEditor.strikethrough'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleStrike().run(); }, <s>S</s>)}

        <Sep />

        <button ref={colorBtnRef} title={t('compose.toolbar.textColor')} onMouseDown={openColor}
          style={{ background: 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', flexDirection: 'column', alignItems: 'center', gap: 1 }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: 'var(--text-secondary)', lineHeight: 1 }}>A</span>
          <span style={{ width: 12, height: 3, borderRadius: 1, background: es.color || 'var(--text-primary)' }} />
        </button>

        <button ref={highlightBtnRef} title={t('compose.toolbar.highlight')} onMouseDown={openHighlight}
          style={{ background: 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center' }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: '#1a1a1a', lineHeight: 1, background: es.backgroundColor || '#ffd43b', padding: '0 2px', borderRadius: 2, border: '1px solid rgba(0,0,0,0.2)' }}>A</span>
        </button>

        <Sep />

        {tb(es.alignLeft, t('compose.toolbar.alignLeft'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().setTextAlign('left').run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="15" y2="12"/><line x1="3" y1="18" x2="18" y2="18"/></svg>)}
        {tb(es.alignCenter, t('compose.toolbar.alignCenter'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().setTextAlign('center').run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="6" y1="12" x2="18" y2="12"/><line x1="4" y1="18" x2="20" y2="18"/></svg>)}
        {tb(es.alignRight, t('compose.toolbar.alignRight'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().setTextAlign('right').run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="3" y1="6" x2="21" y2="6"/><line x1="9" y1="12" x2="21" y2="12"/><line x1="6" y1="18" x2="21" y2="18"/></svg>)}

        <Sep />

        {tb(es.bulletList, t('richTextEditor.bulletList'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleBulletList().run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="9" y1="6" x2="20" y2="6"/><line x1="9" y1="12" x2="20" y2="12"/><line x1="9" y1="18" x2="20" y2="18"/><circle cx="4" cy="6" r="1.5" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="4" cy="18" r="1.5" fill="currentColor" stroke="none"/></svg>)}
        {tb(es.orderedList, t('richTextEditor.orderedList'), (e: React.MouseEvent) => { e.preventDefault(); editor.chain().focus().toggleOrderedList().run(); },
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><line x1="10" y1="6" x2="21" y2="6"/><line x1="10" y1="12" x2="21" y2="12"/><line x1="10" y1="18" x2="21" y2="18"/><text x="1" y="8" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">1.</text><text x="1" y="14" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">2.</text><text x="1" y="20" fontSize="7" fill="currentColor" stroke="none" fontFamily="sans-serif">3.</text></svg>)}

        <Sep />

        <TBtn ref={linkBtnRef} active={es.link} title={t('compose.toolbar.insertLink')} onMouseDown={openLink}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="M10 13a5 5 0 007.54.54l3-3a5 5 0 00-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 00-7.54-.54l-3 3a5 5 0 007.07 7.07l1.71-1.71"/></svg>
        </TBtn>
        <button ref={emojiBtnRef} title={t('compose.toolbar.emoji')} onMouseDown={openEmoji}
          style={{ background: 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center' }}>
          <span style={{ fontSize: 13, lineHeight: 1 }}>😀</span>
        </button>

        <Sep />

        {onInsertImage && (
          <button title={t('compose.toolbar.insertImage')} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); onInsertImage(); }}
            style={{ background: 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', color: 'var(--text-secondary)' }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
              <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/><circle cx="8.5" cy="8.5" r="1.5"/><polyline points="21 15 16 10 5 21"/>
            </svg>
          </button>
        )}

        <button ref={tableBtnRef} title={t('compose.toolbar.insertTable')} onMouseDown={openTable}
          style={{ background: tablePos ? 'var(--bg-hover)' : 'none', border: 'none', borderRadius: 4, padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center', color: 'var(--text-secondary)' }}>
          <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <rect x="3" y="3" width="18" height="18" rx="1"/><line x1="3" y1="9" x2="21" y2="9"/><line x1="3" y1="15" x2="21" y2="15"/><line x1="9" y1="3" x2="9" y2="21"/><line x1="15" y1="3" x2="15" y2="21"/>
          </svg>
        </button>

        {aiEnabled && (
          <>
            <Sep />
            <button ref={aiBtnRef} title={t('compose.toolbar.aiAssist')} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => {
              e.preventDefault();
              if (aiMenuPos) { setAiMenuPos(null); return; }
              const r = e.currentTarget.getBoundingClientRect();
              const left = Math.max(4, Math.min(r.left, window.innerWidth - 160));
              setAiMenuPos({ top: r.bottom + 4, left });
            }} style={{
              background: (aiMenuPos || aiPanelOpen) ? 'var(--accent-dim)' : 'none', border: 'none', borderRadius: 4,
              padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
              color: (aiMenuPos || aiPanelOpen) ? 'var(--accent)' : 'var(--text-secondary)',
            }}>
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round">
                <path d="m12 3-1.912 5.813a2 2 0 0 1-1.275 1.275L3 12l5.813 1.912a2 2 0 0 1 1.275 1.275L12 21l1.912-5.813a2 2 0 0 1 1.275-1.275L21 12l-5.813-1.912a2 2 0 0 1-1.275-1.275L12 3Z"/>
                <path d="M5 3v4M19 17v4M3 5h4M17 19h4"/>
              </svg>
            </button>
          </>
        )}

        {onToggleHtml && (
          <>
            <Sep />
            <button title={htmlMode ? t('compose.toolbar.backToRichText') : t('signatureEditor.sourceMode')} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); onToggleHtml(); }}
              style={{
                background: htmlMode ? 'var(--accent-dim)' : 'none', border: 'none', borderRadius: 4,
                padding: '3px 6px', cursor: 'pointer', display: 'inline-flex', alignItems: 'center',
                color: htmlMode ? 'var(--accent)' : 'var(--text-secondary)',
                fontFamily: 'monospace', fontSize: 11, fontWeight: 600, letterSpacing: '-0.5px',
              }}>
              {'</>'}
            </button>
          </>
        )}

      </div>
      )}

      {/* Popups — position:fixed so they escape any overflow clipping */}
      {colorPos && (
        <div ref={colorPopRef} style={{
          position: 'fixed', top: descale(colorPos.top, uiScale), left: descale(colorPos.left, uiScale), zIndex: 9900,
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderRadius: 8, padding: 8, boxShadow: 'var(--shadow-popover)',
          display: 'flex', flexWrap: 'wrap', gap: 4, width: 136,
        }}>
          {COLORS.map(c => (
            <button key={c} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); editor.chain().focus().setColor(c).run(); setColorPos(null); }}
              style={{ width: 18, height: 18, borderRadius: 4, background: c, border: '1px solid var(--border)', cursor: 'pointer', padding: 0,
                outline: editor.isActive('textStyle', { color: c }) ? '2px solid var(--accent)' : 'none', outlineOffset: 1 }} />
          ))}
          <button onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); editor.chain().focus().unsetColor().run(); setColorPos(null); }}
            title={t('compose.toolbar.removeColor')}
            style={{ width: 18, height: 18, borderRadius: 4, border: '1px solid var(--border)', cursor: 'pointer', padding: 0,
              background: 'linear-gradient(to bottom right, white calc(50% - 1px), #e03131 calc(50% - 1px), #e03131 calc(50% + 1px), white calc(50% + 1px))' }} />
        </div>
      )}

      {highlightPos && (
        <div ref={highlightPopRef} style={{
          position: 'fixed', top: descale(highlightPos.top, uiScale), left: descale(highlightPos.left, uiScale), zIndex: 9900,
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderRadius: 8, padding: 8, boxShadow: 'var(--shadow-popover)',
          display: 'flex', flexWrap: 'wrap', gap: 4, width: 136,
        }}>
          {HIGHLIGHT_COLORS.map(c => (
            <button key={c} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); editor.chain().focus().setBackgroundColor(c).run(); setHighlightPos(null); }}
              style={{ width: 18, height: 18, borderRadius: 4, background: c, border: '1px solid var(--border)', cursor: 'pointer', padding: 0,
                outline: editor.isActive('textStyle', { backgroundColor: c }) ? '2px solid var(--accent)' : 'none', outlineOffset: 1 }} />
          ))}
          <button onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); editor.chain().focus().unsetBackgroundColor().run(); setHighlightPos(null); }}
            title={t('compose.toolbar.removeHighlight')}
            style={{ width: 18, height: 18, borderRadius: 4, border: '1px solid var(--border)', cursor: 'pointer', padding: 0,
              background: 'linear-gradient(to bottom right, white calc(50% - 1px), #e03131 calc(50% - 1px), #e03131 calc(50% + 1px), white calc(50% + 1px))' }} />
        </div>
      )}

      {linkPos && (
        <div ref={linkPopRef} style={{
          position: 'fixed', top: descale(linkPos.top, uiScale), left: descale(linkPos.left, uiScale), zIndex: 9900,
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderRadius: 8, padding: '10px 12px', boxShadow: 'var(--shadow-popover)',
          display: 'flex', flexDirection: 'column', gap: 8, width: 280,
        }}>
          <span style={{ fontSize: 11, color: 'var(--text-tertiary)', fontWeight: 500 }}>{t('compose.toolbar.insertLink')}</span>
          <div style={{ display: 'flex', gap: 6 }}>
            <input ref={linkInputRef} value={linkUrl} onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => setLinkUrl(e.target.value)}
              onKeyDown={ (e: React.KeyboardEvent) => { if (e.key === 'Enter') { e.preventDefault(); submitLink(); } if (e.key === 'Escape') setLinkPos(null); }}
              placeholder="https://..."
              style={{ flex: 1, background: 'var(--bg-tertiary)', border: '1px solid var(--border)', borderRadius: 5, padding: '6px 8px', color: 'var(--text-primary)', fontSize: 12, outline: 'none' }} />
            <button onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); submitLink(); }}
              style={{ background: 'var(--accent)', border: 'none', borderRadius: 5, color: 'var(--accent-text)', fontSize: 12, padding: '6px 12px', cursor: 'pointer', flexShrink: 0 }}>{t('compose.toolbar.apply')}</button>
          </div>
          {es.link && (
            <button onMouseDown={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); editor.chain().focus().unsetLink().run(); setLinkPos(null); }}
              style={{ background: 'none', border: 'none', color: 'var(--red)', fontSize: 11, cursor: 'pointer', padding: 0, textAlign: 'left' }}>
              {t('compose.toolbar.removeLink')}
            </button>
          )}
        </div>
      )}

      {emojiPos && emojiPickerRef.current && (
        <div ref={emojiPopRef} style={{ position: 'fixed', top: descale(emojiPos.top, uiScale), bottom: descale(emojiPos.bottom, uiScale), left: descale(emojiPos.left, uiScale), zIndex: 9900, height: 284, overflow: 'hidden', borderRadius: 8 }}>
          <emojiPickerRef.current.Picker data={emojiPickerRef.current.data} onEmojiSelect={(emoji: { native: string }) => { editor.chain().focus().insertContent(emoji.native).run(); setEmojiPos(null); }}
            theme="auto" previewPosition="none" skinTonePosition="none"
            perLine={7} emojiSize={18} emojiButtonSize={26} maxFrequentRows={1} />
        </div>
      )}

      {tablePos && (
        <div ref={tablePopRef} style={{
          position: 'fixed', top: descale(tablePos.top, uiScale), left: descale(tablePos.left, uiScale), zIndex: 9900,
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderRadius: 8, padding: '10px 12px', boxShadow: 'var(--shadow-popover)',
          display: 'flex', flexDirection: 'column', gap: 8,
        }}>
          <span style={{ fontSize: 11, color: 'var(--text-tertiary)', fontWeight: 500 }}>{t('compose.toolbar.insertTable')}</span>
          <div style={{ display: 'flex', gap: 6 }}>
            {[
              { label: '3×3', rows: 3, cols: 3 },
              { label: '3×4', rows: 3, cols: 4 },
              { label: '4×4', rows: 4, cols: 4 },
            ].map(({ label, rows, cols }) => (
              <button key={label} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => {
                e.preventDefault();
                editor.chain().focus().insertTable({ rows, cols, withHeaderRow: true }).run();
                setTablePos(null);
              }} style={{
                background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
                borderRadius: 5, padding: '5px 10px', cursor: 'pointer',
                fontSize: 12, color: 'var(--text-primary)',
              }}>{label}</button>
            ))}
          </div>
          <button onMouseDown={ (e: React.MouseEvent<HTMLElement>) => {
            e.preventDefault();
            if (editor.isActive('table')) editor.chain().focus().deleteTable().run();
            setTablePos(null);
          }} style={{
            background: 'none', border: 'none', color: 'var(--red)',
            fontSize: 11, cursor: 'pointer', padding: 0, textAlign: 'left',
            display: editor.isActive('table') ? 'block' : 'none',
          }}>{t('compose.toolbar.removeTable')}</button>
        </div>
      )}
      {aiMenuPos && (
        <div ref={aiMenuRef} style={{
          position: 'fixed', top: descale(aiMenuPos.top, uiScale), left: descale(aiMenuPos.left, uiScale), zIndex: 9999,
          background: 'var(--bg-elevated)', border: '1px solid var(--border)',
          borderRadius: 8, boxShadow: '0 4px 16px rgba(0,0,0,0.18)',
          padding: '4px 0', minWidth: 148,
        }}>
          {([
            { key: 'draft', label: t('compose.toolbar.aiWriteDraft') },
            { key: 'improve', label: t('compose.toolbar.aiImprove') },
            { key: 'shorten', label: t('compose.toolbar.aiShorten') },
            { key: 'grammar', label: t('compose.toolbar.aiFixGrammar') },
          ] as const).map(({ key, label }) => (
            <button key={key} onMouseDown={ (e: React.MouseEvent<HTMLElement>) => {
              e.preventDefault();
              setAiMenuPos(null);
              onAiAction(key);
            }} style={{
              display: 'block', width: '100%', textAlign: 'left',
              background: 'none', border: 'none', padding: '7px 14px',
              fontSize: 13, color: 'var(--text-primary)', cursor: 'pointer',
            }}
              onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'var(--bg-hover)'; }}
              onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'none'; }}
            >{label}</button>
          ))}
        </div>
      )}
    </>
  );
}

function TitleBtn({ children, onClick, danger = false, title }: { children?: ReactNode; onClick?: () => void; danger?: boolean; title?: string }) {
  const [hov, setHov] = useState(false);
  return (
    <button onClick={onClick} title={title}
      onMouseEnter={() => setHov(true)} onMouseLeave={() => setHov(false)}
      style={{
        background: hov ? (danger ? 'var(--red)' : 'var(--bg-hover)') : 'var(--bg-elevated)',
        border: 'none', borderRadius: 4, padding: '4px',
        color: hov && danger ? 'white' : 'var(--text-tertiary)',
        cursor: 'pointer', display: 'flex', alignItems: 'center', transition: 'all 0.1s',
      }}
    >
      {children}
    </button>
  );
}

function DropItem({ icon, label, active, onClick }: { icon?: ReactNode; label?: string; active?: boolean; onClick?: () => void }) {
  const [hov, setHov] = useState(false);
  return (
    <div onClick={onClick}
      onMouseEnter={() => setHov(true)} onMouseLeave={() => setHov(false)}
      style={{
        display: 'flex', alignItems: 'center', gap: 10,
        padding: '9px 14px', cursor: 'pointer',
        background: hov ? 'var(--bg-hover)' : 'transparent',
        color: active ? 'var(--accent)' : 'var(--text-primary)',
        fontSize: 13, transition: 'background 0.08s',
      }}
    >
      <span style={{ color: active ? 'var(--accent)' : 'var(--text-tertiary)' }}>{icon}</span>
      {label}
      {active && (
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5" style={{ marginLeft: 'auto' }}>
          <polyline points="20 6 9 17 4 12"/>
        </svg>
      )}
    </div>
  );
}


function formatBytes(bytes: number | null | undefined): string {
  const n = Number(bytes);
  if (n < 1024) return `${bytes}B`;
  if (n < 1048576) return `${(n / 1024).toFixed(0)}KB`;
  return `${(n / 1048576).toFixed(1)}MB`;
}

export function AttachmentChips({ attachments, onRemove, onPreview, mobile = false }: { attachments: Array<{ filename?: string | null; name?: string | null; size?: number | null; [key: string]: unknown }>; onRemove?: (index: number) => void; onPreview: (index: number) => void; mobile?: boolean }) {
  const { t } = useTranslation();
  return (
    <div style={{
      display: 'flex', flexWrap: 'wrap', gap: 6,
      padding: mobile ? '6px 16px' : '6px 14px',
      borderBottom: '1px solid var(--border-subtle)',
      flexShrink: 0,
    }}>
      {attachments.map((a, i) => {
        const displayName = String(a.name || a.filename || t('attachment.preview.unnamed'));
        return (
        <span key={i} style={{
          display: 'inline-flex', alignItems: 'center', gap: 4,
          background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
          borderRadius: 6, padding: '3px 6px 3px 8px', fontSize: 11,
          color: 'var(--text-secondary)', maxWidth: 240,
        }}>
          <button type="button" className="compose-attachment-preview" aria-label={t('attachment.compose.preview', { filename: displayName })} title={t('attachment.compose.preview', { filename: displayName })} onClick={() => onPreview(i)}>
          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" style={{ flexShrink: 0 }}>
            <path d="M21.44 11.05l-9.19 9.19a6 6 0 01-8.49-8.49l9.19-9.19a4 4 0 015.66 5.66l-9.2 9.19a2 2 0 01-2.83-2.83l8.49-8.48"/>
          </svg>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{displayName}</span>
          <span style={{ color: 'var(--text-tertiary)', flexShrink: 0 }}>{formatBytes(a.size)}</span>
          </button>
          {onRemove && <button
            aria-label={t('attachment.compose.remove', { filename: displayName })}
            type="button"
            onClick={() => onRemove(i)}
            style={{ background: 'none', border: 'none', padding: '0 0 0 2px', cursor: 'pointer', color: 'var(--text-tertiary)', display: 'flex', lineHeight: 1, flexShrink: 0 }}
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>}
        </span>);
      })}

    </div>
  );
}

/** Render editable recipient chips with suggestions and an accessible, independently testable text input. */
export function ChipInput({ disabled = false, inputTestId, chips, onChipsChange, value, onChange, placeholder, autoFocus = false, inputStyle, getSuggestions, containerStyle = undefined, ariaLabel }: { disabled?: boolean; inputTestId?: string; ariaLabel?: string; chips: string[]; onChipsChange: (chips: string[]) => void; value: string; onChange: (value: string) => void; placeholder?: string; autoFocus?: boolean; inputStyle?: CSSProperties; getSuggestions?: (query: string) => Promise<ContactSuggestion[]> | ContactSuggestion[]; containerStyle?: CSSProperties }) {
  const { t } = useTranslation();
  const uiScale = useUiScale();
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  const [suggestions, setSuggestions] = useState<ContactSuggestion[]>([]);
  const [suggIdx, setSuggIdx] = useState(-1);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [dropStyle, setDropStyle] = useState<Record<string, unknown> | null>(null);
  const [menu, setMenu] = useState<{ x: number; y: number; index: number } | null>(null); // { x, y, index } | null — recipient chip context menu
  useBackLayer(menu, () => setMenu(null), 2200);
  const longPressRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  // Debounce contact suggestions — only when getSuggestions is wired up
  useEffect(() => {
    if (disabled) { setSuggestions([]); setSuggIdx(-1); setDropStyle(null); setMenu(null); return; }
    if (!getSuggestions) return;
    let active = true;
    if (debounceRef.current !== null) clearTimeout(debounceRef.current);
    const q = value.trim();
    if (q.length < 2) { setSuggestions([]); setSuggIdx(-1); setDropStyle(null); return; }
    debounceRef.current = setTimeout(async () => {
      try {
        const results = await getSuggestions(q);
        if (!active || disabledRef.current) return;
        if (!results.length) { setSuggestions([]); setDropStyle(null); return; }
        // Measure wrapper position for the fixed dropdown — escapes overflow:auto containers
        if (wrapperRef.current) {
          const rect = wrapperRef.current.getBoundingClientRect();
          // Cap the height so a long list overflows and scrolls inside its own box
          // rather than extending behind the mobile keyboard (which lets the drag
          // fall through and scroll the page underneath).
          const avail = (window.visualViewport?.height || window.innerHeight) - rect.bottom - 16;
          setDropStyle({ top: rect.bottom + 2, left: rect.left, width: Math.max(rect.width, 220), maxHeight: Math.max(120, Math.min(240, avail)) });
        }
        setSuggestions(results);
        setSuggIdx(-1);
      } catch { /* intentional */ }
    }, 200);
    return () => { active = false; if (debounceRef.current !== null) clearTimeout(debounceRef.current); };
  }, [value, getSuggestions, disabled]);

  const clearSuggestions = () => { setSuggestions([]); setSuggIdx(-1); setDropStyle(null); };

  const commitInput = () => {
    if (disabledRef.current) return;
    const trimmed = value.trim();
    if (trimmed) { onChipsChange([...chips, trimmed]); onChange(''); }
    clearSuggestions();
  };

  const commitSuggestion = (contact: ContactSuggestion) => {
    if (disabledRef.current) return;
    const formatted = contact.name ? `${contact.name} <${contact.email}>` : contact.email;
    onChipsChange([...chips, formatted]);
    onChange('');
    clearSuggestions();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (disabledRef.current) return;
    if (suggestions.length > 0) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setSuggIdx(i => Math.min(i + 1, suggestions.length - 1)); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setSuggIdx(i => Math.max(i - 1, -1)); return; }
      if (e.key === 'Escape') { clearSuggestions(); return; }
      // Enter/Tab with the dropdown open: use the highlighted suggestion; if none is
      // highlighted, commit a fully-typed email literally, otherwise take the top
      // suggestion. Previously an un-highlighted Enter fell through and committed the
      // raw typed text (e.g. a name like "tommy"), which then failed recipient
      // validation at send time.
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        if (suggIdx >= 0) commitSuggestion(suggestions[suggIdx]);
        else if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value.trim())) commitInput();
        else commitSuggestion(suggestions[0]);
        return;
      }
    }
    if (e.key === ',' || e.key === 'Enter' || e.key === 'Tab') {
      if (value.trim()) { e.preventDefault(); commitInput(); }
    } else if (e.key === 'Backspace' && !value && chips.length) {
      onChipsChange(chips.slice(0, -1));
    }
  };

  // Pull the bare email out of a chip string ("Jane <jane@x.com>" -> "jane@x.com").
  const chipEmail = (chip: string) => {
    const m = (chip || '').match(/<([^>]+)>/);
    return (m ? m[1] : chip || '').trim();
  };
  const copyText = (text: string) => { navigator.clipboard?.writeText(text).catch(() => {}); };

  // Load a chip back into the input for editing, preserving any half-typed text.
  const startEdit = (i: number) => {
    if (disabledRef.current) return;
    const chipText = chips[i];
    const rest = chips.filter((_, j) => j !== i);
    const pending = value.trim();
    onChipsChange(pending ? [...rest, pending] : rest);
    onChange(chipText);
    clearSuggestions();
    setMenu(null);
    setTimeout(() => inputRef.current?.focus(), 0);
  };

  // Open the chip menu, clamped so it stays within the viewport.
  const openMenu = (clientX: number, clientY: number, index: number) => {
    if (disabledRef.current) return;
    setMenu({ x: Math.min(clientX, window.innerWidth - 176), y: Math.min(clientY, window.innerHeight - 168), index });
  };
  const onChipTouchStart = (e: React.TouchEvent, i: number) => {
    if (disabledRef.current) return;
    const touch = e.touches[0];
    if (longPressRef.current !== null) clearTimeout(longPressRef.current);
    longPressRef.current = setTimeout(() => openMenu(touch.clientX, touch.clientY, i), 500);
  };
  const cancelLongPress = () => { if (longPressRef.current !== null) clearTimeout(longPressRef.current); };

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setMenu(null); };
    document.addEventListener('pointerdown', close);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('pointerdown', close); document.removeEventListener('keydown', onKey); };
  }, [menu]);

  const menuItems = menu ? [
    { label: t('common.edit'),                   fn: () => startEdit(menu.index) },
    { label: t('compose.recipientMenu.copy'),    fn: () => { copyText(chipEmail(chips[menu.index])); setMenu(null); } },
    { label: t('compose.recipientMenu.copyAll'), fn: () => { copyText(chips.map(chipEmail).join(', ')); setMenu(null); } },
    { label: t('common.remove'),                 fn: () => { onChipsChange(chips.filter((_, j) => j !== menu.index)); setMenu(null); }, danger: true },
  ] : [];

  return (
    <div ref={wrapperRef} style={{ display: 'flex', flexWrap: 'wrap', gap: 4, flex: 1, alignItems: 'center', padding: '5px 0', minWidth: 0, ...containerStyle }}>
      {chips.map((chip, i) => (
        <span key={i}
          title={chip}
          onDoubleClick={() => startEdit(i)}
          onContextMenu={ (e: React.MouseEvent<HTMLElement>) => { e.preventDefault(); openMenu(e.clientX, e.clientY, i); }}
          onTouchStart={ (e: React.TouchEvent) => onChipTouchStart(e, i)}
          onTouchEnd={cancelLongPress}
          onTouchMove={cancelLongPress}
          style={{
            display: 'inline-flex', alignItems: 'center', gap: 3,
            background: 'var(--bg-tertiary)', color: 'var(--text-secondary)',
            border: '1px solid var(--border-subtle)',
            borderRadius: 999, padding: '1px 4px 1px 9px', fontSize: 12,
            maxWidth: 220, cursor: 'default', userSelect: 'none',
          }}>
          <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', minWidth: 0 }}>{chip}</span>
          <button
            type="button"
            aria-label={`${t('common.remove')} ${chip}`}
            disabled={disabled}
            onClick={() => onChipsChange(chips.filter((_, j) => j !== i))}
            style={{ background: 'none', border: 'none', padding: '1px', cursor: 'pointer', color: 'var(--text-tertiary)', display: 'flex', lineHeight: 1, flexShrink: 0, borderRadius: '50%' }}
          >
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
              <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
            </svg>
          </button>
        </span>
      ))}
      <input
        ref={inputRef}
        data-testid={inputTestId}
        aria-label={ariaLabel}
        disabled={disabled}
        type="text"
        value={value}
        onChange={ (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) => onChange(e.target.value)}
        onKeyDown={handleKeyDown}
        onBlur={commitInput}
        placeholder={chips.length ? '' : placeholder}
        autoFocus={autoFocus}
        style={{ ...inputStyle, flex: '1 1 80px', minWidth: 80 }}
      />
      {!disabled && suggestions.length > 0 && dropStyle && (
        <div
          onMouseDown={ (e: React.MouseEvent<HTMLElement>) => e.preventDefault()} /* keep the input focused; don't clear on interaction */
          data-swipe-surface={ true }
          style={{
            position: 'fixed',
            top: descale(dropStyle.top, uiScale), left: descale(dropStyle.left, uiScale), width: descale(dropStyle.width, uiScale),
            maxHeight: descale(dropStyle.maxHeight, uiScale),
            zIndex: 9800,
            background: 'var(--bg-elevated)', border: '1px solid var(--border)',
            borderRadius: 8, boxShadow: 'var(--shadow-popover)',
            overflowY: 'auto', overflowX: 'hidden', touchAction: 'pan-y pinch-zoom',
            WebkitOverflowScrolling: 'touch', overscrollBehavior: 'contain',
          }}>
          {suggestions.map((contact, i) => (
            <div
              key={contact.email}
              onClick={() => commitSuggestion(contact)}
              onMouseEnter={() => setSuggIdx(i)}
              style={{
                padding: '8px 12px', cursor: 'pointer',
                background: i === suggIdx ? 'var(--bg-hover)' : 'transparent',
                borderBottom: i < suggestions.length - 1 ? '1px solid var(--border-subtle)' : 'none',
                transition: 'background 0.08s',
              }}
            >
              {contact.name && (
                <div style={{ fontSize: 13, color: 'var(--text-primary)', fontWeight: 500, lineHeight: 1.3 }}>
                  {contact.name}
                </div>
              )}
              <div style={{ fontSize: 11, color: 'var(--text-tertiary)', lineHeight: 1.3 }}>
                {contact.email}
              </div>
            </div>
          ))}
        </div>
      )}
      {!disabled && menu && (
        <div
          onPointerDown={e => e.stopPropagation()}
          style={{
            position: 'fixed', top: descale(menu.y, uiScale), left: descale(menu.x, uiScale), zIndex: 9900, minWidth: 160,
            background: 'var(--bg-elevated)', border: '1px solid var(--border)',
            borderRadius: 8, boxShadow: 'var(--shadow-popover)', overflow: 'hidden', padding: 4,
          }}
        >
          {menuItems.map(item => (
            <div
              key={item.label}
              onClick={item.fn}
              style={{
                padding: '8px 12px', fontSize: 13, cursor: 'pointer', borderRadius: 6,
                color: item.danger ? 'var(--red)' : 'var(--text-primary)', whiteSpace: 'nowrap',
              }}
              onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => e.currentTarget.style.background = 'var(--bg-hover)'}
              onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => e.currentTarget.style.background = 'transparent'}
            >
              {item.label}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

/** Bytes as a short human figure: a size message is for a person, not for a log. */
function byteSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KiB`;
  return `${bytes} B`;
}
