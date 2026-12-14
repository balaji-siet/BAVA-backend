const assert = require('assert');
const path = require('path');

console.log('============================================================');
console.log('SMART MESS — LOCAL MOCKED SMS SERVICE TEST SUITE');
console.log('============================================================');

// Ensure production DB is never connected
process.env.NODE_ENV = 'test';

// Save original environment
const originalEnv = { ...process.env };
const originalFetch = global.fetch;

// Track all outbound HTTP requests made during test
let outboundCalls = [];
let mockFetchHandler = null;

// Replace global.fetch with a strict mock that prevents real network access
global.fetch = async (url, options) => {
  outboundCalls.push({ url, options });
  if (mockFetchHandler) {
    return mockFetchHandler(url, options);
  }
  throw new Error(`[SAFETY GUARD] Real outbound network request blocked in test: ${url}`);
};

const smsService = require('../services/smsService');
const {
  getConfiguredSMSProvider,
  dispatchSMS,
  sendCutoffSMS,
  normalizeIndianPhoneNumber
} = smsService;

let passedTests = 0;
let totalTests = 0;

async function runTest(name, fn) {
  totalTests++;
  outboundCalls = [];
  mockFetchHandler = null;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  [FAIL] ${name}: ${err.message}`);
    process.exitCode = 1;
  }
}

(async () => {
  // ---------------------------------------------------------------------------
  // Test 1: Provider Unconfigured Behavior
  // ---------------------------------------------------------------------------
  await runTest('1.1: Provider Unconfigured fails closed with clear error', async () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_PHONE_NUMBER;
    delete process.env.FAST2SMS_API_KEY;
    delete process.env.MSG91_AUTH_KEY;

    assert.strictEqual(getConfiguredSMSProvider(), null, 'Should detect provider as null');

    const result = await dispatchSMS({
      to: '9876543210',
      messageBody: 'Cutoff reached for Dinner'
    });

    assert.strictEqual(result.accepted, false, 'accepted must be false');
    assert.strictEqual(result.status, 'failed', 'status must be failed');
    assert.strictEqual(result.provider, 'none');
    assert.strictEqual(result.recipient, '+919876543210');
    assert(result.error.includes('SMS provider not configured on server'), 'Error must advise missing credentials');
    assert.strictEqual(outboundCalls.length, 0, 'Zero network calls must be made when unconfigured');
  });

  // ---------------------------------------------------------------------------
  // Test 2: Invalid Recipient Validation
  // ---------------------------------------------------------------------------
  await runTest('2.1: Invalid recipient phone numbers fail validation before provider dispatch', async () => {
    process.env.FAST2SMS_API_KEY = 'mock_f2s_key_123';

    // Test too short
    const resShort = await dispatchSMS({ to: '12345', messageBody: 'Test' });
    assert.strictEqual(resShort.accepted, false);
    assert.strictEqual(resShort.status, 'failed');
    assert.strictEqual(resShort.provider, 'none');
    assert(resShort.error.includes('10 digits'), 'Should report invalid length');

    // Test alphabetic / malformed
    const resAlpha = await dispatchSMS({ to: 'invalid_number', messageBody: 'Test' });
    assert.strictEqual(resAlpha.accepted, false);
    assert.strictEqual(resAlpha.provider, 'none');

    // Test invalid leading digit (Indian mobile numbers start with 6, 7, 8, or 9)
    const resLeading = await dispatchSMS({ to: '1234567890', messageBody: 'Test' });
    assert.strictEqual(resLeading.accepted, false);
    assert(resLeading.error.includes('start with 6, 7, 8, or 9'));

    assert.strictEqual(outboundCalls.length, 0, 'Zero network calls must be made for invalid recipients');
  });

  // ---------------------------------------------------------------------------
  // Test 3: Provider Configured & Accepted (Fast2SMS Mock)
  // ---------------------------------------------------------------------------
  await runTest('3.1: Configured Fast2SMS provider succeeds when provider accepts request', async () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.MSG91_AUTH_KEY;
    process.env.FAST2SMS_API_KEY = 'mock_f2s_test_api_key';

    assert.strictEqual(getConfiguredSMSProvider(), 'fast2sms');

    mockFetchHandler = async (url, options) => {
      assert(url.includes('fast2sms.com'), 'Must target Fast2SMS endpoint');
      const body = JSON.parse(options.body);
      assert.strictEqual(body.numbers, '9876543210');
      assert.strictEqual(body.route, 'v3');
      return {
        ok: true,
        json: async () => ({
          return: true,
          request_id: 'REQ_F2S_998877',
          message: ['SMS sent successfully.']
        })
      };
    };

    const result = await dispatchSMS({
      to: '9876543210',
      messageBody: 'SMART MESS Cutoff Alert: Lunch 45 students',
      metadata: { meal: 'lunch', count: 45 }
    });

    assert.strictEqual(result.accepted, true, 'accepted must be true');
    assert.strictEqual(result.status, 'sent', 'status must be sent');
    assert.strictEqual(result.provider, 'fast2sms');
    assert.strictEqual(result.messageId, 'REQ_F2S_998877');
    assert.strictEqual(result.recipient, '+919876543210');
    assert.strictEqual(outboundCalls.length, 1, 'Exactly one API call dispatched to mock');
  });

  // ---------------------------------------------------------------------------
  // Test 4: Provider Configured & Accepted (Twilio Mock)
  // ---------------------------------------------------------------------------
  await runTest('4.1: Configured Twilio provider succeeds when API returns SID', async () => {
    delete process.env.FAST2SMS_API_KEY;
    delete process.env.MSG91_AUTH_KEY;
    process.env.TWILIO_ACCOUNT_SID = 'AC_MOCK_TEST_SID';
    process.env.TWILIO_AUTH_TOKEN = 'AUTH_MOCK_TEST_TOKEN';
    process.env.TWILIO_PHONE_NUMBER = '+15005550006';

    assert.strictEqual(getConfiguredSMSProvider(), 'twilio');

    mockFetchHandler = async (url, options) => {
      assert(url.includes('api.twilio.com'), 'Must target Twilio endpoint');
      assert(options.headers.Authorization.startsWith('Basic '), 'Must provide basic auth header');
      return {
        ok: true,
        json: async () => ({
          sid: 'SM_TWILIO_MOCK_MSG_112233',
          status: 'queued'
        })
      };
    };

    const result = await dispatchSMS({
      to: '+919876543210',
      messageBody: 'SMART MESS Cutoff Alert: Breakfast 32 students',
      metadata: { meal: 'breakfast', count: 32 }
    });

    assert.strictEqual(result.accepted, true);
    assert.strictEqual(result.status, 'sent');
    assert.strictEqual(result.provider, 'twilio');
    assert.strictEqual(result.messageId, 'SM_TWILIO_MOCK_MSG_112233');
    assert.strictEqual(result.recipient, '+919876543210');
    assert.strictEqual(outboundCalls.length, 1);
  });

  // ---------------------------------------------------------------------------
  // Test 5: Provider Rejection Handling
  // ---------------------------------------------------------------------------
  await runTest('5.1: Provider rejection response is cleanly captured with error details', async () => {
    delete process.env.TWILIO_ACCOUNT_SID;
    process.env.FAST2SMS_API_KEY = 'mock_f2s_test_api_key';

    mockFetchHandler = async () => ({
      ok: false,
      status: 400,
      json: async () => ({
        return: false,
        message: 'Insufficient account wallet balance.'
      })
    });

    const result = await dispatchSMS({
      to: '9876543210',
      messageBody: 'Test'
    });

    assert.strictEqual(result.accepted, false);
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.provider, 'fast2sms');
    assert.strictEqual(result.messageId, null);
    assert(result.error.includes('Insufficient account wallet balance'));
  });

  // ---------------------------------------------------------------------------
  // Test 6: Network Timeout / Exception Handling
  // ---------------------------------------------------------------------------
  await runTest('6.1: Network timeout or communication exception fails gracefully', async () => {
    process.env.FAST2SMS_API_KEY = 'mock_f2s_test_api_key';

    mockFetchHandler = async () => {
      throw new Error('ETIMEDOUT: Connection to SMS gateway timed out after 5000ms');
    };

    const result = await dispatchSMS({
      to: '9876543210',
      messageBody: 'Test'
    });

    assert.strictEqual(result.accepted, false);
    assert.strictEqual(result.status, 'failed');
    assert.strictEqual(result.provider, 'fast2sms');
    assert(result.error.includes('ETIMEDOUT'));
  });

  // ---------------------------------------------------------------------------
  // Test 7: sendCutoffSMS High-Level Method
  // ---------------------------------------------------------------------------
  await runTest('7.1: sendCutoffSMS dispatches formatted cutoff notice to supervisor', async () => {
    process.env.FAST2SMS_API_KEY = 'mock_f2s_test_api_key';

    mockFetchHandler = async (url, options) => {
      const body = JSON.parse(options.body);
      assert(body.message.includes('SMART MESS'));
      assert(body.message.includes('Dinner'));
      assert(body.message.includes('58'));
      return {
        ok: true,
        json: async () => ({
          return: true,
          request_id: 'REQ_F2S_CUTOFF_58'
        })
      };
    };

    const results = await sendCutoffSMS({
      meal: 'dinner',
      date: '2026-10-23',
      cutoff_time: '20:00',
      count: 58,
      customPhoneNumber: '9876543210'
    });

    assert(Array.isArray(results), 'Must return an array of results');
    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].accepted, true);
    assert.strictEqual(results[0].messageId, 'REQ_F2S_CUTOFF_58');
  });

  // Restore environment & global.fetch
  process.env = originalEnv;
  global.fetch = originalFetch;

  console.log('============================================================');
  console.log(`ALL ${passedTests}/${totalTests} LOCAL MOCKED SMS TESTS PASSED!`);
  console.log('============================================================');
})();
