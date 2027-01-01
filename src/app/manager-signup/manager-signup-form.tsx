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

const API_BASE_URL = (process.env.NEXT_PUBLIC_API_BASE_URL ?? '').replace(/\\/+$/, '');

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

  const inputClass = 'h-12 w-full rounded-xl border border-white/[0.1] bg-[#090A0F] px-4 text-sm text-[#F8FAFC] placeholder-[#475569] focus:border-[#E5B96F] focus:outline-none';
  const buttonClass = 'flex h-13 min-h-12 w-full items-center justify-center rounded-xl bg-[#E5B96F] px-5 text-xs font-semibold uppercase tracking-[0.16em] text-[#090A0F] transition-colors hover:bg-[#edd08b] disabled:cursor-not-allowed disabled:opacity-50';

  return (
    <div className="rounded-2xl border border-white/[0.08] bg-[#12141D] p-5 shadow-[0_24px_64px_rgba(0,0,0,0.65)] sm:p-8">
      <div className="mb-7">
        <div className="mb-2.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-[0.18em] text-[#94A3B8]">
          <span>{step === 'LOADING' ? 'Validating Invitation' : step === 'IDENTITY' ? 'Step 01 • Identity' : step === 'OTP' ? 'Step 02 • Email Proof' : step === 'SECURITY' ? 'Step 03 • Security Enrollment' : step === 'COMPLETE' ? 'Enrollment Confirmed' : 'Enrollment Unavailable'}</span>
          <span className="text-[#E5B96F]">{step === 'IDENTITY' ? '01 / 03' : step === 'OTP' ? '02 / 03' : step === 'SECURITY' ? '03 / 03' : ''}</span>
        </div>
        <div className="grid grid-cols-3 gap-2">
          {[1, 2, 3].map((item) => <div key={item} className={`h-1 rounded-full ${(step === 'IDENTITY' && item === 1) || (step === 'OTP' && item <= 2) || (step === 'SECURITY' && item <= 3) || step === 'COMPLETE' ? 'bg-[#E5B96F]' : 'bg-white/[0.08]'}`} />)}
        </div>
      </div>

      {error && <div role="alert" className="mb-5 rounded-xl border border-red-500/40 bg-red-950/30 px-4 py-3 text-xs leading-relaxed text-red-200">{error}</div>}
      {notice && <p role="status" className="mb-5 text-xs leading-relaxed text-emerald-300">{notice}</p>}

      {(step === 'LOADING' || step === 'UNAVAILABLE') && (
        <div className="space-y-4 text-sm text-[#94A3B8]">
          <p>{step === 'LOADING' ? 'Checking the Owner-issued invitation with Vyora…' : 'Registration cannot continue until the invitation and registration service are available.'}</p>
          {step === 'UNAVAILABLE' && <button type="button" className={buttonClass} disabled={busy || !invitationToken} onClick={() => void initialize(invitationToken)}>Retry Invitation Validation</button>}
        </div>
      )}

      {step === 'IDENTITY' && bootstrap && (
        <form className="space-y-5" onSubmit={(event) => { event.preventDefault(); void sendOtp(); }}>
          <div>
            <label htmlFor="manager-name" className="mb-2 block text-[11px] font-semibold uppercase tracking-[0.16em] text-[#CBD5E1]">Manager Full Name</label>
            <input id="manager-name" autoComplete="name" value={fullName} onChange={(event) => setFullName(event.target.value)} className={inputClass} placeholder="Enter your full name" />
          </div>
          <div className="rounded-xl border border-[#E5B96F]/30 bg-[#090A0F] p-4">
            <p className="text-[10px] font-semibold uppercase tracking-[0.18em] text-[#E5B96F]">Vyora-issued Manager ID</p>
            <p className="mt-2 font-mono text-lg font-semibold tracking-[0.12em] text-[#F8FAFC]">{bootstrap.managerId}</p>
            <p className="mt-2 text-[11px] text-[#64748B]">This ID is issued by the server and cannot be regenerated or edited here.</p>
          </div>
          <div>
            <label htmlFor="confirm-manager-id" className="mb-2 block text-[11px] font-semibold uppercase tracking-[0.16em] text-[#CBD5E1]">Confirm Manager ID</label>
            <input id="confirm-manager-id" value={confirmManagerId} onChange={(event) => setConfirmManagerId(event.target.value.toUpperCase())} autoCapitalize="characters" spellCheck={false} className={inputClass} placeholder="Re-enter your Manager ID" />
          </div>
          <div className="rounded-xl border border-white/[0.08] bg-[#090A0F] p-4">
            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#94A3B8]">Owner-authorized work email</p>
            <p className="mt-1 text-sm font-medium text-[#F8FAFC]">{bootstrap.authorizedEmailMasked}</p>
            <p className="mt-1 text-[11px] text-[#64748B]">The email is bound to this invitation and cannot be changed by the Manager.</p>
          </div>
          <button type="submit" className={buttonClass} disabled={busy}>{busy ? 'Requesting Verification…' : 'Send One-Time Verification Code'}</button>
        </form>
      )}

      {step === 'OTP' && bootstrap && (
        <div className="space-y-5">
          <div className="rounded-xl border border-white/[0.08] bg-[#090A0F] p-4">
            <p className="text-[10px] font-semibold uppercase tracking-[0.16em] text-[#94A3B8]">Verification destination</p>
            <p className="mt-1 text-sm text-[#F8FAFC]">{bootstrap.authorizedEmailMasked}</p>
            <p className="mt-1 font-mono text-xs text-[#E5B96F]">{bootstrap.managerId}</p>
          </div>
          <div>
            <label htmlFor="manager-otp" className="mb-2 block text-[11px] font-semibold uppercase tracking-[0.16em] text-[#CBD5E1]">6-Digit Verification Code</label>
            <input id="manager-otp" inputMode="numeric" autoComplete="one-time-code" maxLength={6} value={otp} onChange={(event) => setOtp(event.target.value.replace(/\D/g, '').slice(0, 6))} className={`${inputClass} text-center font-mono text-2xl tracking-[0.4em]`} placeholder="000000" />
          </div>
          <button type="button" className={buttonClass} disabled={busy} onClick={() => void verifyOtp()}>{busy ? 'Verifying…' : 'Verify Email & Continue'}</button>
          <button type="button" className="w-full text-xs text-[#E5B96F] disabled:text-[#64748B]" disabled={busy || cooldown > 0} onClick={() => void sendOtp()}>{cooldown > 0 ? `Resend available in ${cooldown}s` : 'Resend Verification Code'}</button>
          <button type="button" className="w-full text-xs text-[#94A3B8]" disabled={busy} onClick={() => { setError(null); setNotice(null); setOtp(''); setStep('IDENTITY'); }}>Back</button>
        </div>
      )}

      {step === 'SECURITY' && (
        <div className="space-y-5">
          <div className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 px-4 py-3 text-xs text-emerald-200">Email verification has been confirmed by the server. Complete PIN and passkey enrollment to request activation.</div>
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
            <div>
              <label htmlFor="manager-pin" className="mb-2 block text-[11px] font-semibold uppercase tracking-[0.16em] text-[#CBD5E1]">Create Vyora PIN</label>
              <input id="manager-pin" type="password" inputMode="numeric" autoComplete="new-password" maxLength={6} value={pin} onChange={(event) => setPin(event.target.value.replace(/\D/g, '').slice(0, 6))} className={`${inputClass} text-center font-mono tracking-[0.35em]`} placeholder="4–6 digits" />
            </div>
            <div>
              <label htmlFor="manager-pin-confirm" className="mb-2 block text-[11px] font-semibold uppercase tracking-[0.16em] text-[#CBD5E1]">Confirm Vyora PIN</label>
              <input id="manager-pin-confirm" type="password" inputMode="numeric" autoComplete="new-password" maxLength={6} value={confirmPin} onChange={(event) => setConfirmPin(event.target.value.replace(/\D/g, '').slice(0, 6))} className={`${inputClass} text-center font-mono tracking-[0.35em]`} placeholder="Confirm PIN" />
            </div>
          </div>
          <p className="text-xs leading-relaxed text-[#94A3B8]">Your PIN is submitted only over the same-origin HTTPS registration request. The server must hash it and must never store or log the plaintext value.</p>
          <div className="rounded-xl border border-white/[0.08] bg-[#090A0F] p-4">
            <p className="text-[11px] font-semibold uppercase tracking-[0.16em] text-[#F8FAFC]">Device passkey enrollment</p>
            <p className="mt-1 text-xs leading-relaxed text-[#94A3B8]">Your device may use an available screen lock, fingerprint, or face method. WebAuthn does not let this page guarantee which biometric modality the device uses.</p>
          </div>
          <button type="button" className={buttonClass} disabled={busy} onClick={() => void complete()}>{busy ? 'Verifying Credentials…' : 'Enroll Passkey & Activate Manager'}</button>
        </div>
      )}

      {step === 'COMPLETE' && bootstrap && (
        <div className="space-y-4 text-center">
          <div className="mx-auto flex h-14 w-14 items-center justify-center rounded-2xl border border-emerald-500/40 bg-emerald-950/30 text-emerald-300">
            <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" className="h-7 w-7"><path d="M5 13l4 4L19 7" /></svg>
          </div>
          <p className="text-[10px] font-semibold uppercase tracking-[0.22em] text-[#E5B96F]">Server-confirmed activation</p>
          <h2 className="font-serif text-2xl text-[#F8FAFC]">{fullName.trim()}</h2>
          <p className="font-mono text-sm tracking-[0.14em] text-[#CBD5E1]">{bootstrap.managerId}</p>
          <p className="text-xs leading-relaxed text-[#94A3B8]">Vyora confirmed activation. Your restaurant and outlet membership are determined by the Owner-issued invitation.</p>
        </div>
      )}
    </div>
  );
}
