import { ApplicationError } from '../../shared-kernel/errors.ts';

export interface ManagerOtpEmail {
  readonly toEmail: string;
  readonly fullName: string;
  readonly managerId: string;
  readonly otpCode: string;
  readonly expiresInMinutes: number;
}

export interface ManagerOtpMailer {
  sendVerificationOtp(params: ManagerOtpEmail): Promise<void>;
}

export interface OutboundOtpEmailRecord extends ManagerOtpEmail {
  readonly sentAtMs: number;
}

export interface HttpEmailProviderConfig {
  /** HTTPS endpoint implementing the documented provider contract. */
  readonly endpointUrl: string;
  readonly apiKey: string;
  readonly fromAddress: string;
  readonly timeoutMs?: number;
  readonly fetchImpl?: typeof fetch;
}

function escapeHtml(raw: string): string {
  return raw
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function validateEmailAddress(value: string, field: string): string {
  const email = value.trim();
  if (
    email.length > 254 ||
    !/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(email)
  ) {
    throw new ApplicationError('VALIDATION_FAILED', `Invalid ${field}`);
  }
  return email;
}

function validateOtpEmail(params: ManagerOtpEmail): ManagerOtpEmail {
  const toEmail = validateEmailAddress(params.toEmail, 'recipient email address');
  const fullName = params.fullName.trim();
  const managerId = params.managerId.trim();

  if (fullName.length === 0 || fullName.length > 120) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid Manager name');
  }
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(managerId)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid Manager ID');
  }
  if (!/^\d{6,8}$/.test(params.otpCode)) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid one-time verification code');
  }
  if (
    !Number.isSafeInteger(params.expiresInMinutes) ||
    params.expiresInMinutes < 1 ||
    params.expiresInMinutes > 30
  ) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid OTP expiry duration');
  }

  return Object.freeze({ ...params, toEmail, fullName, managerId });
}

function buildOtpHtml(params: ManagerOtpEmail): string {
  return `<!DOCTYPE html>
<html lang="en">
<body style="margin:0;padding:32px 16px;background:#090A0F;color:#F8FAFC;font-family:Arial,sans-serif">
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:480px;margin:0 auto;background:#12141D;border:1px solid #262A38;border-radius:14px;padding:28px">
    <tr><td>
      <p style="margin:0;font-size:11px;letter-spacing:.18em;text-transform:uppercase;color:#E5B96F;font-weight:600">VYORA HOSPITALITY INTELLIGENCE</p>
      <h1 style="margin:12px 0 8px;font-size:22px;font-weight:600;color:#F8FAFC">Manager email verification</h1>
      <p style="margin:0 0 20px;font-size:14px;line-height:1.6;color:#94A3B8">Hello ${escapeHtml(params.fullName)}. Use this code to verify the email address associated with Manager ID <strong style="color:#E5B96F">${escapeHtml(params.managerId)}</strong>.</p>
      <div style="background:#090A0F;border:1px solid #33384A;border-radius:10px;padding:18px;text-align:center;margin-bottom:20px">
        <span style="font-family:monospace;font-size:30px;font-weight:700;letter-spacing:.35em;color:#F8FAFC">${escapeHtml(params.otpCode)}</span>
      </div>
      <p style="margin:0;font-size:12px;line-height:1.5;color:#94A3B8">This single-use code expires in ${params.expiresInMinutes} minutes. If you did not request this verification, ignore this email.</p>
    </td></tr>
  </table>
</body>
</html>`;
}

function validateProviderConfig(config: HttpEmailProviderConfig): void {
  let endpoint: URL;
  try {
    endpoint = new URL(config.endpointUrl);
  } catch {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid email provider endpoint URL');
  }

  if (endpoint.protocol !== 'https:') {
    throw new ApplicationError('VALIDATION_FAILED', 'Email provider endpoint must use HTTPS');
  }
  if (endpoint.username || endpoint.password || endpoint.hash) {
    throw new ApplicationError('VALIDATION_FAILED', 'Email provider endpoint contains unsupported URL components');
  }
  if (config.apiKey.trim().length < 1 || config.apiKey.length > 4_096) {
    throw new ApplicationError('VALIDATION_FAILED', 'Email provider API key is required');
  }
  validateEmailAddress(config.fromAddress.replace(/^.*<([^>]+)>.*$/, '$1'), 'sender email address');

  const timeoutMs = config.timeoutMs ?? 8_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 500 || timeoutMs > 30_000) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid email provider timeout');
  }
}

function parseSender(fromAddress: string): { readonly email: string; readonly name: string } {
  const match = /^\s*(.*?)\s*<([^<>]+)>\s*$/.exec(fromAddress);
  if (!match) {
    return { email: validateEmailAddress(fromAddress, 'sender email address'), name: 'Vyora' };
  }
  const name = match[1].trim().replace(/^"(.*)"$/, '$1') || 'Vyora';
  if (name.length > 120) {
    throw new ApplicationError('VALIDATION_FAILED', 'Invalid sender display name');
  }
  return {
    email: validateEmailAddress(match[2], 'sender email address'),
    name,
  };
}

export function createLocalConsoleOtpMailer(options?: {
  readonly silent?: boolean;
  readonly nowMs?: () => number;
}): ManagerOtpMailer & { readonly sentMessages: OutboundOtpEmailRecord[] } {
  if (process.env.NODE_ENV === 'production') {
    throw new ApplicationError('FORBIDDEN', 'Local OTP mailer is disabled in production');
  }

  const sentMessages: OutboundOtpEmailRecord[] = [];
  const nowMs = options?.nowMs ?? (() => Date.now());

  return {
    sentMessages,
    async sendVerificationOtp(rawParams): Promise<void> {
      const params = validateOtpEmail(rawParams);
      const record: OutboundOtpEmailRecord = Object.freeze({
        ...params,
        sentAtMs: nowMs(),
      });
      sentMessages.push(record);

      // Never print the OTP or recipient address to application logs.
      if (!options?.silent) {
        console.info('[VYORA-LOCAL-MAILER] Development OTP message captured in memory.');
      }
    },
  };
}

/**
 * Brevo transactional email API adapter.
 * Uses Brevo's documented api-key header and /v3/smtp/email payload contract.
 */
export function createBrevoEmailOtpMailer(config: HttpEmailProviderConfig): ManagerOtpMailer {
  validateProviderConfig(config);

  const fetchFn = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? 8_000;
  const sender = parseSender(config.fromAddress);

  return {
    async sendVerificationOtp(rawParams): Promise<void> {
      const params = validateOtpEmail(rawParams);

      try {
        const response = await fetchFn(config.endpointUrl, {
          method: 'POST',
          headers: {
            accept: 'application/json',
            'api-key': config.apiKey,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            sender,
            to: [{ email: params.toEmail, name: params.fullName }],
            subject: `Vyora Manager verification (${params.managerId})`,
            htmlContent: buildOtpHtml(params),
            textContent: `Vyora Manager verification. Manager ID: ${params.managerId}. Your one-time code is ${params.otpCode}. It expires in ${params.expiresInMinutes} minutes.`,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!response.ok) {
          // Do not expose provider response bodies, which may contain secrets.
          throw new ApplicationError('INTERNAL', 'Email delivery provider rejected the request');
        }
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        throw new ApplicationError('INTERNAL', 'Email delivery provider request failed');
      }
    },
  };
}

/**
 * Resend-compatible HTTP mailer retained for existing integrations.
 * Other providers must use their documented payload/authentication contract.
 */
export function createHttpEmailOtpMailer(config: HttpEmailProviderConfig): ManagerOtpMailer {
  validateProviderConfig(config);

  const fetchFn = config.fetchImpl ?? fetch;
  const timeoutMs = config.timeoutMs ?? 8_000;

  return {
    async sendVerificationOtp(rawParams): Promise<void> {
      const params = validateOtpEmail(rawParams);

      try {
        const response = await fetchFn(config.endpointUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.apiKey}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: config.fromAddress,
            to: [params.toEmail],
            subject: `Vyora Manager verification (${params.managerId})`,
            html: buildOtpHtml(params),
            text: `Vyora Manager verification. Manager ID: ${params.managerId}. Your one-time code is ${params.otpCode}. It expires in ${params.expiresInMinutes} minutes.`,
          }),
          signal: AbortSignal.timeout(timeoutMs),
        });

        if (!response.ok) {
          // Do not expose provider response bodies, which may contain secrets.
          throw new ApplicationError('INTERNAL', 'Email delivery provider rejected the request');
        }
      } catch (error) {
        if (error instanceof ApplicationError) throw error;
        throw new ApplicationError('INTERNAL', 'Email delivery provider request failed');
      }
    },
  };
}
