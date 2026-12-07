import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { api } from '../utils/api.ts';
import { toAppError } from '../utils/errors.ts';

/**
 * Landing page for the recovery-address confirmation link. The token is mailed to
 * the new address, so this can be opened while signed in or out and on any device.
 */
export default function RecoveryEmailConfirm({ token }: { token: string }) {
  const { t } = useTranslation();
  const [state, setState] = useState<'working' | 'done' | 'error'>('working');
  const [message, setMessage] = useState('');

  useEffect(() => {
    window.history.replaceState({}, '', '/');
    let active = true;
    api.confirmRecoveryEmail(token)
      .then(() => { if (active) setState('done'); })
      .catch(caught => {
        if (!active) return;
        setState('error');
        setMessage(toAppError(caught).message);
      });
    return () => { active = false; };
  }, [token]);

  return (
    <div style={{
      minHeight: 'var(--app-height, 100svh)', display: 'flex', alignItems: 'center',
      justifyContent: 'center', background: 'var(--bg-primary)', padding: 24,
    }}>
      <div style={{
        maxWidth: 420, width: '100%', textAlign: 'center', background: 'var(--bg-secondary)',
        border: '1px solid var(--border)', borderRadius: 12, padding: '32px 28px',
      }}>
        <div style={{ fontSize: 18, fontWeight: 600, color: 'var(--text-primary)', marginBottom: 12 }}>
          {state === 'working'
            ? t('recoveryEmailConfirm.working')
            : state === 'done'
              ? t('recoveryEmailConfirm.doneTitle')
              : t('recoveryEmailConfirm.errorTitle')}
        </div>
        <div style={{ fontSize: 14, color: 'var(--text-secondary)', lineHeight: 1.6, marginBottom: 20 }}>
          {state === 'working'
            ? t('recoveryEmailConfirm.workingDesc')
            : state === 'done'
              ? t('recoveryEmailConfirm.doneDesc')
              : message || t('recoveryEmailConfirm.errorDesc')}
        </div>
        {state !== 'working' && (
          <a href="/login" style={{ color: 'var(--accent)', fontSize: 14, textDecoration: 'none' }}>
            {t('recoveryEmailConfirm.backToLogin')}
          </a>
        )}
      </div>
    </div>
  );
}
