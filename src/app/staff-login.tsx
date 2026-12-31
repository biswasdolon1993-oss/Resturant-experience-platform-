'use client';

import { useEffect, useState } from 'react';
import { API_BASE_URL } from '../lib/api-client';

type DevicePlatform = 'android' | 'ios' | 'other';
type RegistrationMode = 'staff' | 'owner';

interface Props { error: string; notice: string }

export default function StaffLogin({ error, notice }: Props) {
  const [platform, setPlatform] = useState<DevicePlatform>('other');
  const [mode, setMode] = useState<RegistrationMode>('staff');
  const [staffName, setStaffName] = useState('');
  const [staffId, setStaffId] = useState('');
  const [activationCode, setActivationCode] = useState('');
  const [ownerActivationId, setOwnerActivationId] = useState('');
  const [accepted, setAccepted] = useState(false);
  const [localNotice, setLocalNotice] = useState('');

  useEffect(() => {
    const agent = navigator.userAgent || '';
    if (/Android/i.test(agent)) setPlatform('android');
    else if (/iPhone|iPad|iPod/i.test(agent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) setPlatform('ios');
    else setPlatform('other');
  }, []);

  const googleAvailable = platform !== 'ios';
  const appleAvailable = platform !== 'android';

  return (
    <main className="staff-shell staff-identity-shell">
      <header className="staff-header">
        <div className="staff-brand-copy">
          <p className="eyebrow gold">VYORA · SECURE IDENTITY</p>
          <h1>Welcome to <em>Vyora</em></h1>
          <p className="staff-identity-intro">Your restaurant. Your identity. One secure way into every service.</p>
        </div>
        <p className="staff-brand-tagline">Intelligence behind every service. Excellence in every experience.</p>
      </header>

      <section className="staff-identity-panel" aria-labelledby="identity-heading">
        <div className="staff-identity-heading">
          <p className="eyebrow gold">IDENTITY VERIFICATION</p>
          <h2 id="identity-heading">Choose your account</h2>
          <p>Continue with the identity provider available for your device.</p>
        </div>
        <div className="staff-provider-grid">
          <article className={googleAvailable ? 'staff-provider-card' : 'staff-provider-card staff-provider-unavailable'}>
            <div className="staff-provider-title">
              <span className="staff-provider-logo staff-google-logo" aria-hidden="true">
                <svg viewBox="0 0 48 48" role="img" aria-label="Google">
                  <path fill="#4285F4" d="M43.6 24.5c0-1.4-.1-2.8-.4-4.1H24v7.8h11a9.4 9.4 0 0 1-4.1 6.2v5.1h6.7c3.9-3.6 6-8.8 6-15Z"/>
                  <path fill="#34A853" d="M24 44c5.5 0 10.1-1.8 13.5-4.9l-6.7-5.1c-1.8 1.2-4 1.9-6.8 1.9-5.2 0-9.6-3.5-11.2-8.2H5.9v5.2A20 20 0 0 0 24 44Z"/>
                  <path fill="#FBBC05" d="M12.8 27.7a12 12 0 0 1 0-7.4v-5.2H5.9a20 20 0 0 0 0 17.8l6.9-5.2Z"/>
                  <path fill="#EA4335" d="M24 12.1c3 0 5.7 1 7.8 3.1l5.8-5.8C34.1 6.1 29.5 4 24 4A20 20 0 0 0 5.9 15.1l6.9 5.2C14.4 15.6 18.8 12.1 24 12.1Z"/>
                </svg>
              </span>
              <div><strong>Google account</strong><small>For Android</small></div>
            </div>
            {googleAvailable ? (
              <a className="staff-provider-action" href={API_BASE_URL + '/api/v1/staff/oauth/google/start'}>Continue with Google <span aria-hidden="true">↗</span></a>
            ) : <div className="staff-provider-status">NOT AVAILABLE</div>}
            <p className="staff-provider-description">{googleAvailable ? 'Choose the Google account you want to use. Vyora will verify it before continuing.' : 'Google sign-in is not available on this iOS experience. Use Apple instead.'}</p>
          </article>

          <article className={appleAvailable ? 'staff-provider-card' : 'staff-provider-card staff-provider-unavailable'}>
            <div className="staff-provider-title">
              <span className="staff-provider-logo staff-apple-logo" aria-hidden="true">
                <svg viewBox="0 0 24 24" role="img" aria-label="Apple">
                  <path fill="currentColor" d="M16.37 12.26c.02 2.1 1.84 2.8 1.86 2.81-.02.05-.29 1-.96 1.98-.58.85-1.18 1.7-2.13 1.72-.93.02-1.23-.55-2.3-.55-1.06 0-1.4.53-2.28.57-.91.03-1.6-.92-2.18-1.77-1.19-1.73-2.1-4.9-.88-7.04.6-1.06 1.67-1.73 2.82-1.75.88-.02 1.7.6 2.3.6.59 0 1.7-.74 2.87-.63.49.02 1.86.2 2.74 1.5-.07.04-1.64.96-1.62 2.56ZM14.48 6.7c.48-.58.8-1.4.72-2.2-.7.03-1.55.47-2.05 1.05-.45.52-.84 1.35-.74 2.14.78.06 1.58-.4 2.07-.99Z"/>
                </svg>
              </span>
              <div><strong>Apple account</strong><small>For iOS</small></div>
            </div>
            {appleAvailable ? (
              <a className="staff-provider-action staff-provider-action-apple" href={API_BASE_URL + '/api/v1/staff/oauth/apple/start'}>Continue with Apple <span aria-hidden="true">↗</span></a>
            ) : <div className="staff-provider-status">NOT AVAILABLE</div>}
            <p className="staff-provider-description">{appleAvailable ? 'Choose the Apple account you want to use. Vyora will verify it before continuing.' : 'Apple sign-in is not available on this Android experience. Use Google instead.'}</p>
          </article>
        </div>

        <div className="staff-account-confirmation">
          <p className="eyebrow">ACCOUNT CONFIRMATION</p>
          <strong>Your verified account will appear here</strong>
          <p>After Google or Apple verifies your identity, Vyora will show the account details for your confirmation.</p>
          <div className="staff-confirm-actions">
            <button type="button" disabled>Yes</button>
            <button type="button" className="staff-secondary-button" disabled>No</button>
            <button type="button" className="staff-text-button" disabled>Use a different account</button>
          </div>
          <small>These confirmation controls will be activated when the provider callback supplies the verified account details.</small>
        </div>
      </section>

      <section className="staff-registration-panel" aria-labelledby="registration-heading">
        <div className="staff-identity-heading">
          <p className="eyebrow gold">STAFF ID APPROVAL</p>
          <h2 id="registration-heading">Restaurant access</h2>
          <p>Vyora-issued activation credentials are required. Random or self-created IDs are never accepted.</p>
        </div>
        <div className="staff-registration-tabs" role="group" aria-label="Registration type">
          <button type="button" className={mode === 'staff' ? 'is-active' : ''} onClick={() => { setMode('staff'); setAccepted(false); }}>Staff registration</button>
          <button type="button" className={mode === 'owner' ? 'is-active' : ''} onClick={() => { setMode('owner'); setAccepted(false); }}>Restaurant owner</button>
        </div>
        {mode === 'staff' ? (
          <form className="staff-registration-form" onSubmit={event => { event.preventDefault(); setLocalNotice('Staff registration is a design preview. Vyora ID verification and account activation will be connected in the next integration stage. No information was submitted.'); }}>
            <label>STAFF NAME<input required autoComplete="name" value={staffName} onChange={event => setStaffName(event.target.value)} placeholder="Enter your name"/></label>
            <label>VYORA STAFF ID<input required value={staffId} onChange={event => setStaffId(event.target.value.toUpperCase())} placeholder="Example: RAHUL-27"/></label>
            <label>PRIVATE ACTIVATION CODE<input required type="password" autoComplete="one-time-code" value={activationCode} onChange={event => setActivationCode(event.target.value)} placeholder="Enter the code issued by Vyora"/></label>
            <label className="staff-policy-check"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)}/><span>I confirm that I am a staff member of the restaurant associated with this Staff ID, and I agree to follow the applicable rules of Vyora Pvt Ltd.</span></label>
            <button type="submit" disabled={!accepted || !staffName.trim() || !staffId.trim() || !activationCode.trim()}>Continue with staff verification</button>
          </form>
        ) : (
          <form className="staff-registration-form" onSubmit={event => { event.preventDefault(); setLocalNotice('Owner activation is a design preview. Vyora owner verification and restaurant setup will be connected in the next integration stage. No information was submitted.'); }}>
            <label>VYORA OWNER ACTIVATION ID<input required value={ownerActivationId} onChange={event => setOwnerActivationId(event.target.value)} placeholder="Enter the activation ID issued by Vyora"/></label>
            <label className="staff-policy-check"><input type="checkbox" checked={accepted} onChange={event => setAccepted(event.target.checked)}/><span>I confirm that I am the authorized owner or representative of the restaurant assigned to this activation ID and agree to follow the applicable rules of Vyora Pvt Ltd.</span></label>
            <button type="submit" disabled={!accepted || !ownerActivationId.trim()}>Continue with owner verification</button>
          </form>
        )}
        <p className="staff-registry-note">Staff IDs are generated by Vyora, assigned to a restaurant and role, and validated against the central Staff ID Registry. Authorized Owners and Managers distribute issued IDs; they cannot invent IDs or grant themselves roles.</p>
      </section>

      {error && <p className="staff-error" role="alert">{error}</p>}
      {(notice || localNotice) && <p className="staff-notice" role="status">{localNotice || notice}</p>}
      <p className="staff-social-note">Authentication and restaurant membership are verified separately. Your Google or Apple identity alone does not grant restaurant access.</p>
      <span className="vyora-brand-mark" aria-label="Vyora">V</span>
    </main>
  );
}
