// Augments express-session's SessionData with the fields this application
// stores on the session. Centralising them here keeps every route and
// middleware typed instead of relying on per-file casts.
import 'express-session';

declare module 'express-session' {
  interface SessionData {
    userId?: string;
    username?: string | null;
    isAdmin?: boolean;
    locked?: boolean;
    pendingUserId?: string;
    pendingTOTPSecret?: string | null;
    pendingTOTPExpiry?: number | null;
    pendingTOTPSetupExpiry?: number | null;
    pendingMFAEnrollment?: boolean;
    oauthNonce?: string;
    oauthUserId?: string;
    oidcIdToken?: string;
    oidcProviderId?: string;
    oidcPending?: {
      state: string;
      nonce: string;
      verifier: string;
      providerId: string;
      action: string;
      linkUserId?: string;
      expiresAt: number;
    };
    /**
     * Hard deadline of this session (epoch ms), set on first use by
     * `sessionSecurity`. Rolling refreshes never extend it.
     */
    absoluteExpiresAt?: number;
  }
}
