import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBrevoEmailOtpMailer } from './email-otp-provider.ts';

const validMessage = {
  toEmail: 'manager@example.com',
  fullName: '<Manager & Owner>',
  managerId: 'MGR_123',
  otpCode: '123456',
  expiresInMinutes: 10,
} as const;

test('Brevo mailer sends the documented authentication header and transactional payload', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;

  const mailer = createBrevoEmailOtpMailer({
    endpointUrl: 'https://api.brevo.com/v3/smtp/email',
    apiKey: 'test-brevo-key',
    fromAddress: 'Vyora <verified@example.com>',
    fetchImpl: (async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return new Response(JSON.stringify({ messageId: 'test-message-id' }), { status: 201 });
    }) as typeof fetch,
  });

  await mailer.sendVerificationOtp(validMessage);

  assert.equal(requestUrl, 'https://api.brevo.com/v3/smtp/email');
  assert.equal(requestInit?.method, 'POST');
  const headers = new Headers(requestInit?.headers);
  assert.equal(headers.get('api-key'), 'test-brevo-key');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('accept'), 'application/json');

  const body = JSON.parse(String(requestInit?.body)) as {
    sender: { email: string; name: string };
    to: Array<{ email: string; name: string }>;
    subject: string;
    htmlContent: string;
    textContent: string;
  };
  assert.deepEqual(body.sender, { email: 'verified@example.com', name: 'Vyora' });
  assert.deepEqual(body.to, [{ email: 'manager@example.com', name: '<Manager & Owner>' }]);
  assert.match(body.subject, /MGR_123/);
  assert.match(body.htmlContent, /&lt;Manager &amp; Owner&gt;/);
  assert.match(body.textContent, /123456/);
});

test('Brevo mailer rejects provider errors without exposing response details', async () => {
  const mailer = createBrevoEmailOtpMailer({
    endpointUrl: 'https://api.brevo.com/v3/smtp/email',
    apiKey: 'test-brevo-key',
    fromAddress: 'verified@example.com',
    fetchImpl: (async () => new Response('private-provider-detail', { status: 401 })) as typeof fetch,
  });

  await assert.rejects(
    mailer.sendVerificationOtp(validMessage),
    (error: unknown) => {
      assert.equal((error as Error).message, 'Email delivery provider rejected the request');
      assert.doesNotMatch((error as Error).message, /private-provider-detail/);
      return true;
    },
  );
});

test('Brevo mailer rejects invalid endpoint and invalid OTP before sending', async () => {
  assert.throws(() => createBrevoEmailOtpMailer({
    endpointUrl: 'http://api.brevo.com/v3/smtp/email',
    apiKey: 'test-brevo-key',
    fromAddress: 'verified@example.com',
  }));

  let called = false;
  const mailer = createBrevoEmailOtpMailer({
    endpointUrl: 'https://api.brevo.com/v3/smtp/email',
    apiKey: 'test-brevo-key',
    fromAddress: 'verified@example.com',
    fetchImpl: (async () => {
      called = true;
      return new Response(null, { status: 201 });
    }) as typeof fetch,
  });

  await assert.rejects(mailer.sendVerificationOtp({ ...validMessage, otpCode: 'not-an-otp' }));
  assert.equal(called, false);
});
