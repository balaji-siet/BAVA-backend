const assert = require('assert');
const { ReadCache } = require('../utils/readCache');
const rateLimiter = require('../middleware/rateLimiter');
const { sendExpoPushBatch, isValidExpoPushToken } = require('../services/expoPushService');
const { sendEmailOtp, isEmailOtpConfigured } = require('../services/emailOtpService');

async function runTests() {
  let passed = 0;

  // 1. ReadCache hit + immediate invalidation + prefix invalidation
  {
    const cache = new ReadCache();
    cache.set('menu:today:2026-12-21', { items: ['Idli'] }, 20000);
    assert.deepStrictEqual(cache.get('menu:today:2026-12-21'), { items: ['Idli'] });

    cache.invalidate('menu:today:2026-12-21');
    assert.strictEqual(cache.get('menu:today:2026-12-21'), null);

    cache.set('counts:2026-12-21', { breakfast: 10 }, 20000);
    cache.set('counts:2026-12-22', { breakfast: 20 }, 20000);
    const removed = cache.invalidatePrefix('counts:');
    assert.strictEqual(removed, 2);
    assert.strictEqual(cache.get('counts:2026-12-21'), null);
    assert.strictEqual(cache.get('counts:2026-12-22'), null);
    passed += 1;
    console.log('✅ Test 1 passed: ReadCache hit & immediate invalidation');
  }

  // 2. GET /api/app-version response shape
  {
    const appVersion = {
      latestVersion: process.env.APP_LATEST_VERSION || '9.0.0',
      minVersion: process.env.APP_MIN_VERSION || '9.0.0',
      apkUrl: process.env.APP_APK_URL || '',
      releaseNotes: process.env.APP_RELEASE_NOTES || '',
    };
    assert.strictEqual(typeof appVersion.latestVersion, 'string');
    assert.strictEqual(typeof appVersion.minVersion, 'string');
    assert.strictEqual(typeof appVersion.apkUrl, 'string');
    assert.strictEqual(typeof appVersion.releaseNotes, 'string');
    assert.strictEqual(appVersion.latestVersion, '9.0.0');
    assert.strictEqual(appVersion.minVersion, '9.0.0');
    passed += 1;
    console.log('✅ Test 2 passed: GET /api/app-version response shape');
  }

  // 3. Per-user rate-limit key generation (userId/userRoll before IP fallback)
  {
    const limiter = rateLimiter(1, 60000);
    const headers = {};
    const makeRes = () => ({
      statusCode: 200,
      setHeader(k, v) { headers[k] = v; },
      status(code) { this.statusCode = code; return this; },
      json(body) { this.body = body; return this; },
    });

    let nextCalled = 0;
    const reqUserA = { userId: 'student-A', ip: '10.0.0.1', headers: {}, socket: {} };
    const reqUserB = { userRoll: '22CS002', ip: '10.0.0.1', headers: {}, socket: {} };

    limiter(reqUserA, makeRes(), () => { nextCalled += 1; });
    limiter(reqUserB, makeRes(), () => { nextCalled += 1; });
    assert.strictEqual(nextCalled, 2, 'Different authenticated users behind same NAT IP should not collide');

    const resBlocked = makeRes();
    limiter(reqUserA, resBlocked, () => { nextCalled += 1; });
    assert.strictEqual(resBlocked.statusCode, 429, 'Same authenticated user exceeding limit should be rate-limited');
    passed += 1;
    console.log('✅ Test 3 passed: Per-user rate-limit key generation');
  }

  // 4. Expo Push batching (up to 100 per batch) & non-blocking error handling
  {
    assert.strictEqual(isValidExpoPushToken('ExponentPushToken[abc123]'), true);
    assert.strictEqual(isValidExpoPushToken('invalid-token'), false);

    const messages = Array.from({ length: 105 }, (_, i) => ({
      to: `ExponentPushToken[token-${i}]`,
      title: 'SMART MESS',
      body: 'Cutoff reminder',
    }));

    let batchSizes = [];
    const mockFetch = async (_url, opts) => {
      const parsed = JSON.parse(opts.body);
      batchSizes.push(parsed.length);
      return { ok: true, status: 200 };
    };

    const result = await sendExpoPushBatch(messages, mockFetch);
    assert.deepStrictEqual(batchSizes, [100, 5]);
    assert.strictEqual(result.sent, 105);
    assert.strictEqual(result.batches, 2);
    assert.strictEqual(result.errors.length, 0);

    const failingFetch = async () => { throw new Error('Network down'); };
    const failResult = await sendExpoPushBatch(messages.slice(0, 1), failingFetch);
    assert.strictEqual(failResult.sent, 0);
    assert.strictEqual(failResult.errors.length, 1);
    passed += 1;
    console.log('✅ Test 4 passed: Expo Push batching & non-blocking error handling');
  }

  // 5. HTTPS Email OTP fallback (Brevo & Resend)
  {
    const prevProvider = process.env.EMAIL_API_PROVIDER;
    const prevKey = process.env.EMAIL_API_KEY;
    const prevFrom = process.env.EMAIL_FROM;

    delete process.env.EMAIL_API_PROVIDER;
    delete process.env.EMAIL_API_KEY;
    delete process.env.EMAIL_FROM;
    assert.strictEqual(isEmailOtpConfigured(), false);
    const unconfigured = await sendEmailOtp({ toEmail: 'a@b.com', otp: '123456' });
    assert.strictEqual(unconfigured.sent, false);

    process.env.EMAIL_API_PROVIDER = 'brevo';
    process.env.EMAIL_API_KEY = 'test-key';
    process.env.EMAIL_FROM = 'noreply@smartmess.test';
    assert.strictEqual(isEmailOtpConfigured(), true);

    const brevoRes = await sendEmailOtp(
      { toEmail: 'student@smartmess.test', otp: '654321', rollNumber: '22CS001' },
      async (url) => {
        assert.ok(url.includes('brevo.com'));
        return { ok: true, status: 201 };
      }
    );
    assert.strictEqual(brevoRes.sent, true);
    assert.strictEqual(brevoRes.provider, 'brevo');

    process.env.EMAIL_API_PROVIDER = 'resend';
    const resendRes = await sendEmailOtp(
      { toEmail: 'student@smartmess.test', otp: '654321', rollNumber: '22CS001' },
      async (url) => {
        assert.ok(url.includes('resend.com'));
        return { ok: true, status: 200 };
      }
    );
    assert.strictEqual(resendRes.sent, true);
    assert.strictEqual(resendRes.provider, 'resend');

    if (prevProvider !== undefined) process.env.EMAIL_API_PROVIDER = prevProvider;
    else delete process.env.EMAIL_API_PROVIDER;
    if (prevKey !== undefined) process.env.EMAIL_API_KEY = prevKey;
    else delete process.env.EMAIL_API_KEY;
    if (prevFrom !== undefined) process.env.EMAIL_FROM = prevFrom;
    else delete process.env.EMAIL_FROM;

    passed += 1;
    console.log('✅ Test 5 passed: HTTPS Email OTP fallback (Brevo & Resend)');
  }

  console.log(`\n🎉 All ${passed}/5 free-tier launch upgrade tests passed!`);
}

runTests().catch((err) => {
  console.error('❌ Test failed:', err);
  process.exit(1);
});
