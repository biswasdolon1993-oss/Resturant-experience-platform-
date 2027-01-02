'use client';

import { useCallback, useEffect, useState } from 'react';

type Step = 'LOADING' | 'IDENTITY' | 'OTP' | 'SECURITY' | 'COMPLETE' | 'UNAVAILABLE';

interface Bootstrap {
  readonly managerId: string;
  readonly authorizedEmailMasked: string;
}

interface ApiError {
  readonly message?: string;
}

const API_BASE_URL = (process.env.NEXT_PUBLIC_API_BASE_URL ?? '').replace(/\/+$/, '');

async function api<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    credentials: 'include',
    cache: 'no-store',
    headers: body === undefined ? { Accept: 'application/json' } : {
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const result = await response.json().catch(() => ({})) as ApiError;
  if (!response.ok) {
    throw new Error(result.message || 'Manager registration service is unavailable.');
  }
  return result as T;
}

function decodeBase64Url(value: string): Uint8Array {
  const padded = value.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - value.length % 4) % 4);
  const binary = window.atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

function encodeBase64Url(value: ArrayBuffer): string {
  const bytes = new Uint8Array(value);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

function credentialToJSON(credential: PublicKeyCredential): Record<string, unknown> {
  const response = credential.response;
  if (!(response instanceof AuthenticatorAttestationResponse)) {
    throw new Error('The authenticator returned an unsupported response.');
  }
  return {
    id: credential.id,
    rawId: encodeBase64Url(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: encodeBase64Url(response.clientDataJSON),
      attestationObject: encodeBase64Url(response.attestationObject),
      transports: typeof response.getTransports === 'function' ? response.getTransports() : [],
    },
    clientExtensionResults: credential.getClientExtensionResults(),
  };
}

export function ManagerSignupForm() {
  const [step, setStep] = useState<Step>('LOADING');
  const [invitationToken, setInvitationToken] = useState('');
  const [bootstrap, setBootstrap] = useState<Bootstrap | null>(null);
  const [fullName, setFullName] = useState('');
  const [confirmManagerId, setConfirmManagerId] = useState('');
  const [otp, setOtp] = useState('');
  const [pin, setPin] = useState('');
  const [confirmPin, setConfirmPin] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [cooldown, setCooldown] = useState(0);

  const initialize = useCallback(async (token: string) => {
    if (!token) {
      setError('This page must be opened from an active Owner-issued Manager invitation.');
      setStep('UNAVAILABLE');
      return;
    }
    setBusy(true);
    try {
      const result = await api<Bootstrap>(
        `/api/v1/manager-registration/bootstrap?invitation=${encodeURIComponent(token)}`,
      );
      if (!result.managerId || !result.authorizedEmailMasked) {
        throw new Error('The invitation response is incomplete.');
      }
      setBootstrap(result);
      setStep('IDENTITY');
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Unable to validate this invitation.');
      setStep('UNAVAILABLE');
    } finally {
      setBusy(false);
    }
  }, []);

  useEffect(() => {
    const token = new URLSearchParams(window.location.search).get('invitation') ?? '';
    setInvitationToken(token);
    void initialize(token);
  }, [initialize]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setTimeout(() => setCooldown((value) => Math.max(0, value - 1)), 1000);
    return () => window.clearTimeout(timer);
  }, [cooldown]);

  const sendOtp = async () => {
    if (!bootstrap || busy) return;
    if (fullName.trim().length < 2) {
      setError('Enter your full name (at least 2 characters).');
      return;
    }
    if (confirmManagerId.trim().toUpperCase() !== bootstrap.managerId.toUpperCase()) {
      setError('The confirmed Manager ID does not match the ID issued by Vyora.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api('/api/v1/manager-registration/otp/send', {
        invitationToken,
        fullName: fullName.trim(),
      });
      setOtp('');
      setCooldown(45);
      setStep('OTP');
      setNotice('A verification code was requested for the email authorized by the Owner.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not request the verification code.');
    } finally {
      setBusy(false);
    }
  };

  const verifyOtp = async () => {
    if (!/^\d{6}$/.test(otp)) {
      setError('Enter the 6-digit code sent to the authorized email.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await api('/api/v1/manager-registration/otp/verify', { invitationToken, otp });
      setStep('SECURITY');
      setNotice('Email verification was confirmed by the registration service.');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Verification failed.');
    } finally {
      setBusy(false);
    }
  };

  const enrollPasskey = async (): Promise<Record<string, unknown>> => {
    if (!window.PublicKeyCredential || !navigator.credentials?.create) {
      throw new Error('This browser does not support passkey enrollment.');
    }
    const options = await api<{
      publicKey: PublicKeyCredentialCreationOptions & { challenge: string; user: PublicKeyCredentialUserEntity & { id: string } };
      registrationSessionId: string;
    }>('/api/v1/manager-registration/webauthn/options', { invitationToken });
    const publicKey = {
      ...options.publicKey,
      challenge: decodeBase64Url(options.publicKey.challenge),
      user: { ...options.publicKey.user, id: decodeBase64Url(options.publicKey.user.id) },
    } as PublicKeyCredentialCreationOptions;
    const credential = await navigator.credentials.create({ publicKey });
    if (!(credential instanceof PublicKeyCredential)) {
      throw new Error('Passkey enrollment was cancelled or not completed.');
    }
    const verified = await api<{ verified: boolean }>('/api/v1/manager-registration/webauthn/verify', {
      invitationToken,
      registrationSessionId: options.registrationSessionId,
      credential: credentialToJSON(credential),
    });
    if (verified.verified !== true) throw new Error('The server did not verify the passkey.');
    return { verified: true };
  };

  const complete = async () => {
    if (!/^\d{4,6}$/.test(pin) || pin !== confirmPin) {
      setError('Enter a matching 4–6 digit PIN.');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await enrollPasskey();
      const result = await api<{ activated: boolean; managerId: string }>(
        '/api/v1/manager-registration/complete',
        { invitationToken, pin },
      );
      if (result.activated !== true || result.managerId !== bootstrap?.managerId) {
        throw new Error('The server did not confirm activation for this Manager ID.');
      }
      setPin('');
      setConfirmPin('');
      setStep('COMPLETE');
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Manager activation could not be completed.');
    } finally {
      setBusy(false);
    }
  };

  const inputClass = 'h-12 w-full rounded-xl border border-white/[0.11] bg-[#0A0D14] px-4 text-sm text-[#F5F2EA] placeholder-[#667184] outline-none transition focus:border-[#D8B778] focus:ring-2 focus:ring-[#D8B778]/10 disabled:opacity-50';
  const buttonClass = 'flex min-h-12 w-full items-center justify-center gap-2 rounded-xl bg-[#D8B778] px-5 py-3 text-[11px] font-bold uppercase tracking-[.14em] text-[#11141A] transition hover:bg-[#E6C991] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#F1D9A7] focus-visible:ring-offset-2 focus-visible:ring-offset-[#10141D] disabled:cursor-not-allowed disabled:opacity-50';

  const stageLabel = step === 'LOADING' ? 'Checking invitation' : step === 'IDENTITY' ? 'Your identity' : step === 'OTP' ? 'Email verification' : step === 'SECURITY' ? 'Secure your account' : step === 'COMPLETE' ? 'Enrollment complete' : 'Unable to continue';
  const stageNumber = step === 'IDENTITY' ? '01' : step === 'OTP' ? '02' : step === 'SECURITY' ? '03' : step === 'COMPLETE' ? '03' : '—';

  return (
    <section aria-label="Manager enrollment" className="overflow-hidden rounded-[1.6rem] border border-white/[.09] bg-[#121720]/95 shadow-[0_28px_90px_rgba(0,0,0,.42)] backdrop-blur-xl">
      <div className="border-b border-white/[.07] px-5 pb-5 pt-5 sm:px-7 sm:pt-6">
        <div className="flex items-center justify-between gap-3">
          <div>
            <p className="text-[9px] font-semibold uppercase tracking-[.2em] text-[#8F9BAC]">Secure enrollment</p>
            <h2 className="mt-1.5 font-serif text-2xl text-[#F4F0E8]">{stageLabel}</h2>
          </div>
          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl border border-[#D8B778]/25 bg-[#D8B778]/[.07] font-mono text-sm text-[#D8B778]">{stageNumber}</div>
        </div>
        <div className="mt-5 grid grid-cols-3 gap-2" aria-label="Enrollment progress">
          {[1, 2, 3].map((item) => {
            const active = (step === 'IDENTITY' && item === 1) || (step === 'OTP' && item <= 2) || (step === 'SECURITY' && item <= 3) || step === 'COMPLETE';
            return <div key={item} className="h-1 rounded-full bg-white/[.07]" aria-hidden="true"><div className={\`h-full rounded-full transition-all duration-300 \${active ? 'w-full bg-[#D8B778]' : 'w-0'}\`} /></div>;
          })}
        </div>
        <div className="mt-2 flex justify-between text-[9px] uppercase tracking-[.12em] text-[#768294]">
          <span>Identity</span><span>Email</span><span>Security</span>
        </div>
      </div>

      <div className="px-5 py-5 sm:px-7 sm:py-7">
        {error && <div role="alert" className="mb-5 flex gap-3 rounded-xl border border-rose-400/25 bg-rose-950/25 px-4 py-3 text-xs leading-5 text-rose-200"><span aria-hidden="true" className="font-semibold">!</span><p>{error}</p></div>}
        {notice && <div role="status" className="mb-5 flex gap-3 rounded-xl border border-emerald-400/20 bg-emerald-950/20 px-4 py-3 text-xs leading-5 text-emerald-200"><span aria-hidden="true">✓</span><p>{notice}</p></div>}

        {(step === 'LOADING' || step === 'UNAVAILABLE') && (
          <div className="py-4">
            <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-2xl border border-[#D8B778]/20 bg-[#D8B778]/[.06]">
              {step === 'LOADING' ? <span className="h-6 w-6 animate-spin rounded-full border-2 border-[#D8B778]/25 border-t-[#D8B778]" /> : <span className="text-xl text-[#D8B778]">!</span>}
            </div>
            <h3 className="text-center text-sm font-semibold text-[#F0ECE4]">{step === 'LOADING' ? 'Validating your invitation' : 'Enrollment is temporarily unavailable'}</h3>
            <p className="mx-auto mt-2 max-w-sm text-center text-xs leading-6 text-[#929DAD]">{step === 'LOADING' ? 'Vyora is checking the invitation issued by your restaurant Owner. This may take a moment.' : 'We could not validate this invitation. Check that you opened the original invitation link, then try again.'}</p>
            {step === 'UNAVAILABLE' && <button type="button" className={\`\${buttonClass} mt-6\`} disabled={busy || !invitationToken} onClick={() => void initialize(invitationToken)}>{busy ? 'Checking invitation…' : 'Try again'}</button>}
            {step === 'UNAVAILABLE' && !invitationToken && <p className="mt-3 text-center text-[10px] leading-5 text-[#778394]">An invitation link is required. Ask your restaurant Owner to issue or resend your invitation.</p>}
          </div>
        )}

        {step === 'IDENTITY' && bootstrap && (
          <form className="space-y-5" onSubmit={(event) => { event.preventDefault(); void sendOtp(); }}>
            <p className="text-xs leading-5 text-[#929DAD]">Enter your name and confirm the Manager ID assigned to this invitation. Your authorized email is fixed by the Owner.</p>
            <div>
              <label htmlFor="manager-name" className="mb-2 block text-[10px] font-semibold uppercase tracking-[.15em] text-[#C4CBD4]">Manager full name</label>
              <input id="manager-name" autoComplete="name" required minLength={2} value={fullName} onChange={(event) => setFullName(event.target.value)} className={inputClass} placeholder="Enter your full name" />
            </div>
            <div className="rounded-xl border border-[#D8B778]/25 bg-[#0B0F16] p-4">
              <div className="flex items-center justify-between gap-2">
                <p className="text-[9px] font-bold uppercase tracking-[.17em] text-[#D8B778]">Your Vyora Manager ID</p>
                <span className="rounded-full border border-[#D8B778]/20 px-2 py-1 text-[8px] uppercase tracking-[.12em] text-[#BFA477]">Issued</span>
              </div>
              <p className="mt-3 break-all font-mono text-xl font-semibold tracking-[.1em] text-[#F5F2EA]">{bootstrap.managerId}</p>
              <p className="mt-2 text-[10px] leading-5 text-[#7F8A9A]">This identifier is generated by Vyora and cannot be edited or replaced here.</p>
            </div>
            <div>
              <label htmlFor="confirm-manager-id" className="mb-2 block text-[10px] font-semibold uppercase tracking-[.15em] text-[#C4CBD4]">Confirm Manager ID</label>
              <input id="confirm-manager-id" required value={confirmManagerId} onChange={(event) => setConfirmManagerId(event.target.value.toUpperCase())} autoCapitalize="characters" spellCheck={false} className={inputClass} placeholder="Re-enter your assigned ID" />
            </div>
            <div className="rounded-xl border border-white/[.07] bg-white/[.025] p-4">
              <p className="text-[9px] font-semibold uppercase tracking-[.16em] text-[#8995A5]">Owner-authorized email</p>
              <p className="mt-2 break-all text-sm font-medium text-[#E9E6DF]">{bootstrap.authorizedEmailMasked}</p>
              <p className="mt-1.5 text-[10px] leading-5 text-[#7F8A9A]">Verification will be sent to this address. It cannot be changed during enrollment.</p>
            </div>
            <button type="submit" className={buttonClass} disabled={busy}>{busy ? 'Requesting verification…' : 'Send verification code'} <span aria-hidden="true">→</span></button>
            <p className="text-center text-[9px] leading-5 text-[#748092]">By continuing, you confirm that the details above match your Owner-issued invitation.</p>
          </form>
        )}

        {step === 'OTP' && bootstrap && (
          <div className="space-y-5">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl border border-[#D8B778]/25 bg-[#D8B778]/[.07] text-lg text-[#D8B778]">@</div>
            <div className="text-center">
              <h3 className="text-sm font-semibold text-[#F0ECE4]">Check your authorized email</h3>
              <p className="mt-2 text-xs leading-5 text-[#929DAD]">Enter the six-digit verification code sent to</p>
              <p className="mt-1 break-all text-xs font-medium text-[#E6D1A7]">{bootstrap.authorizedEmailMasked}</p>
            </div>
            <div className="rounded-xl border border-white/[.07] bg-[#0B0F16] px-4 py-3 text-center">
              <p className="text-[9px] uppercase tracking-[.15em] text-[#7F8A9A]">Manager ID</p>
              <p className="mt-1 font-mono text-xs tracking-wider text-[#C6CDD6]">{bootstrap.managerId}</p>
            </div>
            <div>
              <label htmlFor="manager-otp" className="mb-2 block text-center text-[10px] font-semibold uppercase tracking-[.15em] text-[#C4CBD4]">6-digit verification code</label>
              <input id="manager-otp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={otp} onChange={(event) => setOtp(event.target.value.replace(/\D/g, '').slice(0, 6))} className={\`\${inputClass} text-center font-mono text-2xl tracking-[.45em]\`} placeholder="••••••" aria-describedby="otp-help" />
              <p id="otp-help" className="mt-2 text-center text-[10px] text-[#788496]">The code is valid only for this enrollment attempt.</p>
            </div>
            <button type="button" className={buttonClass} disabled={busy || otp.length !== 6} onClick={() => void verifyOtp()}>{busy ? 'Verifying code…' : 'Verify email and continue'} <span aria-hidden="true">→</span></button>
            <button type="button" className="w-full py-2 text-[11px] font-medium text-[#D8B778] transition hover:text-[#F0D9A9] disabled:cursor-not-allowed disabled:text-[#697486]" disabled={busy || cooldown > 0} onClick={() => void sendOtp()}>{cooldown > 0 ? \`Resend code in \${cooldown}s\` : 'Resend verification code'}</button>
            <button type="button" className="w-full py-1 text-[10px] text-[#8490A0] hover:text-white" disabled={busy} onClick={() => { setError(null); setNotice(null); setOtp(''); setStep('IDENTITY'); }}>Back to identity details</button>
          </div>
        )}

        {step === 'SECURITY' && (
          <div className="space-y-5">
            <div className="rounded-xl border border-emerald-400/20 bg-emerald-950/20 px-4 py-3">
              <p className="text-[10px] font-semibold uppercase tracking-[.13em] text-emerald-300">Email verified</p>
              <p className="mt-1 text-[10px] leading-5 text-emerald-100/70">The registration service confirmed your email. Set your Vyora PIN and enroll a device passkey to continue.</p>
            </div>
            <div>
              <p className="mb-3 text-[10px] font-semibold uppercase tracking-[.15em] text-[#C4CBD4]">Create your private Vyora PIN</p>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label htmlFor="manager-pin" className="mb-2 block text-[9px] text-[#8995A5]">New PIN</label>
                  <input id="manager-pin" type="password" inputMode="numeric" autoComplete="new-password" maxLength={6} value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 6))} className={\`\${inputClass} px-2 text-center font-mono tracking-[.3em]\`} placeholder="••••" />
                </div>
                <div>
                  <label htmlFor="manager-pin-confirm" className="mb-2 block text-[9px] text-[#8995A5]">Confirm PIN</label>
                  <input id="manager-pin-confirm" type="password" inputMode="numeric" autoComplete="new-password" maxLength={6} value={confirmPin} onChange={(event) => setConfirmPin(event.target.value.replace(/\D/g, '').slice(0, 6))} className={\`\${inputClass} px-2 text-center font-mono tracking-[.3em]\`} placeholder="••••" />
                </div>
              </div>
              <p className="mt-2 text-[10px] leading-5 text-[#7F8A9A]">Use 4–6 digits. Your PIN is sent securely for server-side hashing; it is not stored in browser storage.</p>
            </div>
            <div className="rounded-xl border border-white/[.07] bg-[#0B0F16] p-4">
              <div className="flex items-center gap-3">
                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-[#D8B778]/20 bg-[#D8B778]/[.06] text-[#D8B778]">⌁</span>
                <div>
                  <p className="text-xs font-semibold text-[#EAE6DE]">Enroll a device passkey</p>
                  <p className="mt-1 text-[9px] uppercase tracking-[.1em] text-[#8490A0]">WebAuthn · Device-backed credential</p>
                </div>
              </div>
              <p className="mt-3 text-[10px] leading-5 text-[#929DAD]">Your device may offer a screen lock, fingerprint, or face authentication. The available method is controlled by your device and browser.</p>
            </div>
            <button type="button" className={buttonClass} disabled={busy || !/^\d{4,6}$/.test(pin) || pin !== confirmPin} onClick={() => void complete()}>{busy ? 'Enrolling credentials…' : 'Enroll passkey and activate'} <span aria-hidden="true">→</span></button>
            <p className="text-center text-[9px] leading-5 text-[#748092]">Activation is complete only after Vyora confirms it with the server.</p>
          </div>
        )}

        {step === 'COMPLETE' && bootstrap && (
          <div className="py-3 text-center">
            <div className="mx-auto flex h-16 w-16 items-center justify-center rounded-2xl border border-emerald-400/30 bg-emerald-950/25 text-2xl text-emerald-300">
              <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" className="h-8 w-8"><path d="M5 13l4 4L19 7" /></svg>
            </div>
            <p className="mt-5 text-[9px] font-bold uppercase tracking-[.22em] text-emerald-300">Server-confirmed activation</p>
            <h3 className="mt-2 font-serif text-2xl text-[#F5F2EA]">Welcome to Vyora</h3>
            <p className="mt-2 text-xs text-[#9AA5B4]">{fullName.trim()}</p>
            <div className="mt-5 rounded-xl border border-[#D8B778]/25 bg-[#0B0F16] p-4">
              <p className="text-[9px] uppercase tracking-[.16em] text-[#8792A3]">Your Manager ID</p>
              <p className="mt-2 break-all font-mono text-lg tracking-[.1em] text-[#E6D1A7]">{bootstrap.managerId}</p>
            </div>
            <p className="mt-4 text-xs leading-6 text-[#929DAD]">Vyora has confirmed your activation. Your restaurant and outlet membership are determined by the Owner-issued invitation.</p>
          </div>
        )}
      </div>
    </section>
  );
}
