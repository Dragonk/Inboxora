import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useStore } from '../store/index.ts';
import { useMobile } from '../hooks/useMobile.ts';
import { UNDO_WINDOW_MS } from '../utils/undoableAction.ts';

export default function NotificationToasts() {
  const notifications = useStore((s) => s.notifications);
  const removeNotification = useStore((s) => s.removeNotification);
  const isMobile = useMobile();

  const undoable = notifications.filter(notification => notification.onUndo);
  const regular = notifications.filter(notification => !notification.onUndo);

  if (isMobile) {
    return (
      <div style={{
        position: 'fixed',
        bottom: 'calc(var(--sab) + 20px)',
        left: 16,
        right: 92,
        display: 'flex', flexDirection: 'column-reverse', gap: 8,
        zIndex: 3000, pointerEvents: 'none',
      }}>
        {/* Action bars render first → appear at bottom (thumb-reachable) */}
        {undoable.map(n => (
          <ActionBar key={n.id} notification={n} onDismiss={() => removeNotification(n.id)} isMobile />
        ))}
        {regular.map(n => (
          <Toast key={n.id} notification={n} onDismiss={() => removeNotification(n.id)} isMobile />
        ))}
      </div>
    );
  }

  return (
    <div style={{
      position: 'fixed',
      bottom: 24, right: 24,
      display: 'flex', flexDirection: 'column-reverse', gap: 8,
      zIndex: 3000, pointerEvents: 'none',
      alignItems: 'flex-end',
    }}>
      {regular.map(n => (
        <Toast key={n.id} notification={n} onDismiss={() => removeNotification(n.id)} isMobile={false} />
      ))}
    </div>
  );
}

/** A toast notification as the toasts render it. */
interface ToastNotification {
  id: string;
  title?: string | null;
  body?: string | null;
  type?: string | null;
  actionLabel?: string | null;
  onAction?: () => void;
  onUndo?: () => void;
  undoDurationMs?: number;
  persistent?: boolean;
  allowWrap?: boolean;
  [key: string]: unknown;
}
function ActionBar({ notification, onDismiss, isMobile }: { notification: ToastNotification; onDismiss: () => void; isMobile: boolean }) {
  const { t } = useTranslation();
  const [exiting, setExiting] = useState(false);
  const hasDismissed = useRef(false);
  const dismissalTimer = useRef<ReturnType<typeof setTimeout>>();
  const undoDuration = notification.undoDurationMs ?? UNDO_WINDOW_MS;

  const dismiss = useCallback(() => {
    if (hasDismissed.current) return;

    hasDismissed.current = true;
    setExiting(true);
    dismissalTimer.current = setTimeout(onDismiss, 190);
  }, [onDismiss]);

  useEffect(() => () => {
    if (dismissalTimer.current !== undefined) clearTimeout(dismissalTimer.current);
  }, []);

  const handleUndo = () => {
    const onUndo = notification.onUndo;
    if (onUndo) onUndo();
    dismiss();
  };

  useEffect(() => {
    const timer = setTimeout(dismiss, undoDuration);
    return () => clearTimeout(timer);
  }, [dismiss, undoDuration]);

  return (
    <div
      className={exiting ? 'action-bar-exit' : 'action-bar-enter'}
      style={{
        position: 'relative',
        background: 'var(--bg-elevated)',
        border: '1px solid var(--border)',
        borderRadius: 10,
        padding: '10px 8px 10px 16px',
        display: 'flex', alignItems: 'center', gap: 10,
        width: isMobile ? '100%' : undefined,
        maxWidth: isMobile ? undefined : 360,
        boxShadow: 'var(--shadow-soft)',
        pointerEvents: 'all',
        overflow: 'hidden',
      }}
    >
      {/* Progress bar — empties over 4.5s (the undo window) */}
      <div style={{
        position: 'absolute',
        bottom: 0, left: 0,
        height: 2,
        background: 'var(--accent)',
        animation: `action-bar-progress ${undoDuration}ms linear forwards`,
      }} />

      <span style={{
        flex: 1, minWidth: 0,
        fontSize: 13, fontWeight: 500,
        color: 'var(--text-primary)',
        overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
      }}>
        {notification.title}
      </span>

      <button
        onClick={handleUndo}
        style={{
          background: 'var(--accent-dim)',
          border: '1px solid rgba(124,106,247,0.3)',
          borderRadius: 6,
          color: 'var(--accent)',
          fontSize: 12, fontWeight: 600,
          padding: '4px 12px',
          cursor: 'pointer', flexShrink: 0,
          transition: 'background 0.12s',
        }}
        onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'rgba(124,106,247,0.25)'; }}
        onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'var(--accent-dim)'; }}
      >
        {t('common.undo')}
      </button>

      <button
        onClick={dismiss}
        aria-label={t('common.dismiss')}
        style={{
          background: 'none', border: 'none',
          color: 'var(--text-tertiary)',
          cursor: 'pointer', padding: '4px 6px',
          display: 'flex', flexShrink: 0,
          transition: 'color 0.15s',
        }}
        onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.color = 'var(--text-primary)'; }}
        onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.color = 'var(--text-tertiary)'; }}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>
  );
}

function Toast({ notification, onDismiss, isMobile }: { notification: ToastNotification; onDismiss: () => void; isMobile: boolean }) {
  const { t } = useTranslation();
  const [exiting, setExiting] = useState(false);
  const onDismissRef = useRef(onDismiss);
  const hasDismissed = useRef(false);
  const dismissalTimer = useRef<ReturnType<typeof setTimeout>>();

  useEffect(() => {
    onDismissRef.current = onDismiss;
  }, [onDismiss]);

  const dismiss = useCallback(() => {
    if (hasDismissed.current) return;

    hasDismissed.current = true;
    setExiting(true);
    dismissalTimer.current = setTimeout(() => onDismissRef.current(), 190);
  }, []);

  useEffect(() => () => {
    if (dismissalTimer.current !== undefined) clearTimeout(dismissalTimer.current);
  }, []);

  useEffect(() => {
    if (notification.persistent) return undefined;

    const duration = notification.onUndo ? (notification.undoDurationMs || UNDO_WINDOW_MS) : 5000;
    const timer = setTimeout(dismiss, duration);
    return () => clearTimeout(timer);
  }, [dismiss, notification.onUndo, notification.persistent, notification.undoDurationMs]);

  const handleUndo = () => {
    const onUndo = notification.onUndo;
    if (onUndo) onUndo();
    dismiss();
  };

  const enterClass = isMobile ? 'toast-enter-mobile' : 'toast-enter';
  const exitClass  = isMobile ? 'toast-exit-mobile'  : 'toast-exit';

  return (
    <div
      className={exiting ? exitClass : enterClass}
      style={{
        background: 'var(--bg-elevated)', border: '1px solid var(--border)',
        borderRadius: 10, padding: '12px 14px',
        display: 'flex', alignItems: 'flex-start', gap: 10,
        width: notification.allowWrap && !isMobile ? 380 : undefined,
        maxWidth: notification.allowWrap && !isMobile ? 'calc(100vw - 48px)' : isMobile ? '100%' : 340,
        boxShadow: 'var(--shadow-popover)',
        pointerEvents: 'all',
      }}
    >
      <div style={{
        width: 32, height: 32, borderRadius: 8, flexShrink: 0,
        background: notification.type === 'error' ? 'rgba(248,113,113,0.15)' : 'var(--accent-dim)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        color: notification.type === 'error' ? 'var(--red)' : 'var(--accent)',
      }}>
        {notification.type === 'error' ? (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/>
            <line x1="12" y1="16" x2="12.01" y2="16"/>
          </svg>
        ) : (
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
            <path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/>
            <polyline points="22,6 12,13 2,6"/>
          </svg>
        )}
      </div>
      <button type="button" className="notification-toast-content" disabled={!notification.onAction}
        onClick={() => { notification.onAction?.(); dismiss(); }}
        style={{ flex: 1, minWidth: 0, padding: 0, border: 0, background: 'none', textAlign: 'start', cursor: notification.onAction ? 'pointer' : 'default' }}>
        <span style={{ display: 'block', fontSize: 13, fontWeight: 500, color: 'var(--text-primary)', marginBottom: 2 }}>
          {notification.title}
        </span>
        <span style={{
          display: 'block', fontSize: 12, color: 'var(--text-tertiary)',
          overflow: notification.allowWrap ? 'visible' : 'hidden',
          textOverflow: notification.allowWrap ? 'clip' : 'ellipsis',
          whiteSpace: notification.allowWrap ? 'pre-wrap' : 'nowrap',
          lineHeight: notification.allowWrap ? 1.35 : undefined,
          overflowWrap: notification.allowWrap ? 'anywhere' : undefined,
        }}>
          {notification.body}
        </span>
      </button>
      {notification.onAction && (
        <button
          onClick={() => {
            const onAction = notification.onAction;
            if (onAction) onAction();
            dismiss();
          }}
          style={{
            background: 'var(--bg-tertiary)', border: '1px solid var(--border)',
            borderRadius: 5, color: 'var(--text-secondary)', fontSize: 11, fontWeight: 600,
            padding: '3px 10px', cursor: 'pointer', flexShrink: 0,
            transition: 'background 0.12s',
          }}
          onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'var(--bg-hover)'; }}
          onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'var(--bg-tertiary)'; }}
        >
          {notification.actionLabel || t('common.view')}
        </button>
      )}
      {notification.onUndo && (
        <button
          onClick={handleUndo}
          style={{
            background: 'var(--accent-dim)', border: '1px solid rgba(124,106,247,0.3)',
            borderRadius: 5, color: 'var(--accent)', fontSize: 11, fontWeight: 600,
            padding: '3px 10px', cursor: 'pointer', flexShrink: 0,
            transition: 'background 0.12s',
          }}
          onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'rgba(124,106,247,0.25)'; }}
          onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = 'var(--accent-dim)'; }}
        >
          {t('common.undo')}
        </button>
      )}
      <button
        onClick={dismiss}
        aria-label={t('common.dismiss')}
        style={{
          background: 'none', border: 'none', color: 'var(--text-tertiary)',
          cursor: 'pointer', padding: 2, display: 'flex', flexShrink: 0,
          transition: 'color 0.15s',
        }}
        onMouseEnter={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.color = 'var(--text-primary)'; }}
        onMouseLeave={ (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.color = 'var(--text-tertiary)'; }}
      >
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>
  );
}
