const assert = require('assert');
const {
  BREVO_API_URL,
  RESEND_API_URL,
  isEmailOtpConfigured,
  getEmailProviderStatus,
  sendEmailOtp,
} = require('../services/emailOtpService');

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passed += 1;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

(async () => {
  console.log('============================================================');
  console.log('SMART MESS — EMAIL OTP HTTPS SERVICE UNIT TEST SUITE');
  console.log('============================================================');

  const saved = {
    EMAIL_API_PROVIDER: process.env.EMAIL_API_PROVIDER,
    EMAIL_API_KEY: process.env.EMAIL_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    EMAIL_FROM_NAME: process.env.EMAIL_FROM_NAME,
  };

  try {
    // 1. Fails closed when unconfigured
    delete process.env.EMAIL_API_PROVIDER;
    delete process.env.EMAIL_API_KEY;
    delete process.env.EMAIL_FROM;
    await test('1.1 Fails closed when env vars are missing', async () => {
      assert.strictEqual(isEmailOtpConfigured(), false);
      assert.deepStrictEqual(getEmailProviderStatus(), { emailProviderConfigured: false, emailProvider: 'none' });
      const res = await sendEmailOtp({ toEmail: 'student@test.edu', otp: '123456' });
      assert.strictEqual(res.sent, false);
      assert.strictEqual(res.provider, 'none');
    });

    // 2. Brevo payload, headers, email normalization, htmlContent + textContent
    process.env.EMAIL_API_PROVIDER = 'brevo';
    process.env.EMAIL_API_KEY = 'dummy-brevo-key';
    process.env.EMAIL_FROM = ' NoReply@SmartMess.Test ';
    process.env.EMAIL_FROM_NAME = 'SMART MESS';

    await test('2.1 Brevo sends normalized HTTPS payload with api-key header', async () => {
      assert.strictEqual(isEmailOtpConfigured(), true);
      assert.deepStrictEqual(getEmailProviderStatus(), { emailProviderConfigured: true, emailProvider: 'brevo' });
      let seen;
      const res = await sendEmailOtp(
        { toEmail: '  Student@College.EDU ', otp: '654321', rollNumber: '25CY001' },
        async (url, opts) => {
          seen = { url, opts };
          return { ok: true, status: 201 };
        }
      );
      assert.strictEqual(res.sent, true);
      assert.strictEqual(seen.url, BREVO_API_URL);
      assert.strictEqual(seen.opts.headers['api-key'], 'dummy-brevo-key');
      const body = JSON.parse(seen.opts.body);
      assert.strictEqual(body.sender.email, 'noreply@smartmess.test');
      assert.strictEqual(body.to[0].email, 'student@college.edu');
      assert.ok(body.htmlContent.includes('654321'));
      assert.ok(body.textContent.includes('654321'));
    });

    await test('2.2 Brevo non-2xx fails closed without leaking OTP or API key', async () => {
      const res = await sendEmailOtp(
        { toEmail: 'student@college.edu', otp: '998877' },
        async () => ({ ok: false, status: 401 })
      );
      assert.strictEqual(res.sent, false);
      assert.strictEqual(res.error, 'HTTP 401');
      assert.ok(!JSON.stringify(res).includes('998877'));
      assert.ok(!JSON.stringify(res).includes('dummy-brevo-key'));
    });

    // 3. Resend payload, Bearer header & timeout handling
    process.env.EMAIL_API_PROVIDER = 'resend';
    process.env.EMAIL_API_KEY = 'dummy-resend-key';

    await test('3.1 Resend sends Bearer header and html + text', async () => {
      let seen;
      const res = await sendEmailOtp(
        { toEmail: 'user@college.edu', otp: '112233' },
        async (url, opts) => {
          seen = { url, opts };
          return { ok: true, status: 200 };
        }
      );
      assert.strictEqual(res.sent, true);
      assert.strictEqual(seen.url, RESEND_API_URL);
      assert.strictEqual(seen.opts.headers.Authorization, 'Bearer dummy-resend-key');
      const body = JSON.parse(seen.opts.body);
      assert.ok(body.html.includes('112233'));
      assert.ok(body.text.includes('112233'));
    });

    await test('3.2 Timeout aborts and returns safe error message', async () => {
      const res = await sendEmailOtp(
        { toEmail: 'user@college.edu', otp: '445566' },
        (_url, opts) =>
          new Promise((_resolve, reject) => {
            opts.signal.addEventListener('abort', () => {
              const e = new Error('aborted');
              e.name = 'AbortError';
              reject(e);
            });
          }),
        25
      );
      assert.strictEqual(res.sent, false);
      assert.strictEqual(res.error, 'Email provider timeout');
      assert.ok(!JSON.stringify(res).includes('445566'));
    });
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  console.log('============================================================');
  console.log(`EMAIL OTP SERVICE TESTS: ${passed} PASSED`);
  console.log('============================================================');
})();
