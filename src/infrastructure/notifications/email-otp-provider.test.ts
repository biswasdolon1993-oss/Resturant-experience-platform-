import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createHttpEmailOtpMailer } from './email-otp-provider.ts';

const validMessage = {
  toEmail: 'manager@example.com',
  fullName: '<Manager & Owner>',
  managerId: 'MGR_123',
  otpCode: '123456',
  expiresInMinutes: 10,
} as const;

test('Resend mailer sends the documented authentication header and transactional payload', async () => {
  let requestUrl = '';
  let requestInit: RequestInit | undefined;

  const mailer = createHttpEmailOtpMailer({
    endpointUrl: 'https://api.resend.com/emails',
    apiKey: 'test-resend-key',
    fromAddress: 'Vyora <verified@example.com>',
    fetchImpl: (async (input, init) => {
      requestUrl = String(input);
      requestInit = init;
      return new Response(JSON.stringify({ messageId: 'test-message-id' }), { status: 201 });
    }) as typeof fetch,
  });

  await mailer.sendVerificationOtp(validMessage);

  assert.equal(requestUrl, 'https://api.resend.com/emails');
  assert.equal(requestInit?.method, 'POST');
  const headers = new Headers(requestInit?.headers);
  assert.equal(headers.get('authorization'), 'Bearer test-resend-key');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(headers.get('authorization'), 'Bearer test-resend-key');

  const body = JSON.parse(String(requestInit?.body)) as {
    from: string;
    to: Array<{ email: string; name: string }>;
    subject: string;
    html: string;
    text: string;
  };
  assert.deepEqual(body.from, 'Vyora <verified@example.com>');
  assert.deepEqual(body.to, [{ email: 'manager@example.com', name: '<Manager & Owner>' }]);
  assert.match(body.subject, /MGR_123/);
  assert.match(body.html, /&lt;Manager &amp; Owner&gt;/);
  assert.match(body.text, /123456/);
});

test('Resend mailer rejects provider errors without exposing response details', async () => {
  const mailer = createHttpEmailOtpMailer({
    endpointUrl: 'https://api.resend.com/emails',
    apiKey: 'test-resend-key',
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

test('Resend mailer rejects invalid endpoint and invalid OTP before sending', async () => {
  assert.throws(() => createHttpEmailOtpMailer({
    endpointUrl: 'http://api.brevo.com/v3/smtp/email',
    apiKey: 'test-resend-key',
    fromAddress: 'verified@example.com',
  }));

  let called = false;
  const mailer = createHttpEmailOtpMailer({
    endpointUrl: 'https://api.resend.com/emails',
    apiKey: 'test-resend-key',
    fromAddress: 'verified@example.com',
    fetchImpl: (async () => {
      called = true;
      return new Response(null, { status: 201 });
    }) as typeof fetch,
  });

  await assert.rejects(mailer.sendVerificationOtp({ ...validMessage, otpCode: 'not-an-otp' }));
  assert.equal(called, false);
});
