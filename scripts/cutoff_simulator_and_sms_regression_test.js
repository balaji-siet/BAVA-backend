const assert = require('assert');
const http = require('http');
const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');

const { getIndiaDateString, getIndiaTomorrowDateString, getIndiaTimeString } = require('../src/utils/dateUtils');
const { normalizeIndianPhoneNumber } = require('../src/utils/phoneUtils');
const { dispatchSMS, getConfiguredSMSProvider, formatDateDisplay } = require('../src/services/smsService');
const Reservation = require('../src/models/Reservation');

let passedTests = 0;
let totalTests = 0;

function it(name, fn) {
  totalTests++;
  try {
    fn();
    console.log(`  [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  [FAIL] ${name}:`, err.message);
    throw err;
  }
}

async function itAsync(name, fn) {
  totalTests++;
  try {
    await fn();
    console.log(`  [PASS] ${name}`);
    passedTests++;
  } catch (err) {
    console.error(`  [FAIL] ${name}:`, err.message);
    throw err;
  }
}

async function runTests() {
  console.log('============================================================');
  console.log('SMART MESS — CUTOFF SIMULATOR & SMS REGRESSION SUITE');
  console.log('============================================================\n');

  // ------------------------------------------------------------------------
  // PART 18: DATE & TIME TESTS
  // ------------------------------------------------------------------------
  console.log('--- SUITE 1: India Date & Time Operations ---');

  it('Current India date matches YYYY-MM-DD canonical format', () => {
    const today = getIndiaDateString();
    assert.match(today, /^\d{4}-\d{2}-\d{2}$/, 'Date must match YYYY-MM-DD');
  });

  it('Current India time matches HH:mm 24-hour canonical format', () => {
    const time = getIndiaTimeString();
    assert.match(time, /^([01]\d|2[0-3]):[0-5]\d$/, 'Time must match HH:mm 24-hour');
  });

  it('Midnight rollover: 23:59 IST on Oct 10 vs 00:01 IST on Oct 11', () => {
    // 2026-10-10 18:29:00 UTC = 2026-10-10 23:59:00 IST
    const beforeMidnight = new Date('2026-10-10T18:29:00Z');
    assert.strictEqual(getIndiaDateString(beforeMidnight), '2026-10-10');
    assert.strictEqual(getIndiaTimeString(beforeMidnight), '23:59');

    // 2026-10-10 18:31:00 UTC = 2026-10-11 00:01:00 IST
    const afterMidnight = new Date('2026-10-10T18:31:00Z');
    assert.strictEqual(getIndiaDateString(afterMidnight), '2026-10-11');
    assert.strictEqual(getIndiaTimeString(afterMidnight), '00:01');
  });

  it('getIndiaTomorrowDateString returns day after target date', () => {
    const base = new Date('2026-10-10T12:00:00Z');
    const tomorrow = getIndiaTomorrowDateString(base);
    assert.strictEqual(tomorrow, '2026-10-11');
  });

  it('formatDateDisplay formats YYYY-MM-DD to DD/MM/YYYY', () => {
    const disp = formatDateDisplay('2026-10-10');
    assert.ok(disp.includes('10') && disp.includes('2026'));
  });

  // ------------------------------------------------------------------------
  // PART 19: PHONE NUMBER NORMALIZATION TESTS
  // ------------------------------------------------------------------------
  console.log('\n--- SUITE 2: Indian Phone Normalization ---');

  it('Normalizes standard 10-digit mobile: 8015667502 -> +918015667502', () => {
    const res = normalizeIndianPhoneNumber('8015667502');
    assert.strictEqual(res.isValid, true);
    assert.strictEqual(res.e164, '+918015667502');
    assert.strictEqual(res.national, '8015667502');
  });

  it('Preserves already-prefixed +91: +918015667502 -> +918015667502 without duplicate country code', () => {
    const res = normalizeIndianPhoneNumber('+918015667502');
    assert.strictEqual(res.isValid, true);
    assert.strictEqual(res.e164, '+918015667502');
  });

  it('Normalizes 91 prefix without plus: 918015667502 -> +918015667502', () => {
    const res = normalizeIndianPhoneNumber('918015667502');
    assert.strictEqual(res.isValid, true);
    assert.strictEqual(res.e164, '+918015667502');
  });

  it('Normalizes leading trunk zero: 08015667502 -> +918015667502', () => {
    const res = normalizeIndianPhoneNumber('08015667502');
    assert.strictEqual(res.isValid, true);
    assert.strictEqual(res.e164, '+918015667502');
  });

  it('Handles formatted strings with spaces and hyphens: "+91 80156-67502"', () => {
    const res = normalizeIndianPhoneNumber('+91 80156-67502');
    assert.strictEqual(res.isValid, true);
    assert.strictEqual(res.e164, '+918015667502');
  });

  it('Rejects invalid short numbers', () => {
    const res = normalizeIndianPhoneNumber('12345');
    assert.strictEqual(res.isValid, false);
    assert.ok(res.error.includes('10 digits'));
  });

  it('Rejects letters and alphanumeric strings', () => {
    const res = normalizeIndianPhoneNumber('801566ABCD');
    assert.strictEqual(res.isValid, false);
    assert.ok(res.error.includes('invalid characters'));
  });

  it('Rejects empty or null inputs', () => {
    assert.strictEqual(normalizeIndianPhoneNumber('').isValid, false);
    assert.strictEqual(normalizeIndianPhoneNumber(null).isValid, false);
    assert.strictEqual(normalizeIndianPhoneNumber('   ').isValid, false);
  });

  it('Rejects numbers not starting with 6, 7, 8, or 9', () => {
    const res = normalizeIndianPhoneNumber('1234567890');
    assert.strictEqual(res.isValid, false);
    assert.ok(res.error.includes('Must start with 6, 7, 8, or 9'));
  });

  // ------------------------------------------------------------------------
  // PART 20: SMS SERVICE PROVIDER UNIT TESTS
  // ------------------------------------------------------------------------
  console.log('\n--- SUITE 3: Real SMS Service & Provider Guardrails ---');

  await itAsync('When unconfigured, dispatchSMS returns accepted=false with clear error', async () => {
    // Clear any SMS env
    const origEnv = { ...process.env };
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_PHONE_NUMBER;
    delete process.env.FAST2SMS_API_KEY;
    delete process.env.MSG91_AUTH_KEY;

    const result = await dispatchSMS({
      to: '8015667502',
      messageBody: 'Test Cutoff Alert'
    });

    assert.strictEqual(result.accepted, false);
    assert.strictEqual(result.provider, 'none');
    assert.ok(result.error.includes('SMS provider not configured'));

    // Restore env
    Object.assign(process.env, origEnv);
  });

  await itAsync('When given invalid phone number, dispatchSMS rejects before provider call', async () => {
    const result = await dispatchSMS({
      to: 'invalid-num',
      messageBody: 'Test'
    });
    assert.strictEqual(result.accepted, false);
    assert.ok(result.error);
  });

  await itAsync('Twilio: Provider accepted=true when provider returns sid', async () => {
    const origFetch = global.fetch;
    process.env.TWILIO_ACCOUNT_SID = 'AC_TEST_SID';
    process.env.TWILIO_AUTH_TOKEN = 'AUTH_TOKEN_TEST';
    process.env.TWILIO_PHONE_NUMBER = '+15005550006';

    global.fetch = async (url, opts) => {
      assert.ok(url.includes('api.twilio.com'));
      return {
        ok: true,
        status: 200,
        json: async () => ({ sid: 'SM_MOCK_SID_12345' })
      };
    };

    try {
      const result = await dispatchSMS({
        to: '8015667502',
        messageBody: 'Test Twilio Message'
      });
      assert.strictEqual(result.accepted, true);
      assert.strictEqual(result.provider, 'twilio');
      assert.strictEqual(result.messageId, 'SM_MOCK_SID_12345');
      assert.strictEqual(result.recipient, '+918015667502');
    } finally {
      global.fetch = origFetch;
      delete process.env.TWILIO_ACCOUNT_SID;
      delete process.env.TWILIO_AUTH_TOKEN;
      delete process.env.TWILIO_PHONE_NUMBER;
    }
  });

  await itAsync('Twilio: Provider accepted=false on authentication failure (HTTP 401)', async () => {
    const origFetch = global.fetch;
    process.env.TWILIO_ACCOUNT_SID = 'AC_INVALID_SID';
    process.env.TWILIO_AUTH_TOKEN = 'BAD_TOKEN';
    process.env.TWILIO_PHONE_NUMBER = '+15005550006';

    global.fetch = async (url, opts) => {
      return {
        ok: false,
        status: 401,
        json: async () => ({ message: 'Authenticate' })
      };
    };

    try {
      const result = await dispatchSMS({
        to: '8015667502',
        messageBody: 'Test Twilio Fail'
      });
      assert.strictEqual(result.accepted, false);
      assert.strictEqual(result.provider, 'twilio');
      assert.ok(result.error.includes('Authenticate') || result.error.includes('401'));
    } finally {
      global.fetch = origFetch;
      delete process.env.TWILIO_ACCOUNT_SID;
      delete process.env.TWILIO_AUTH_TOKEN;
      delete process.env.TWILIO_PHONE_NUMBER;
    }
  });

  await itAsync('Twilio: Provider accepted=false on network transport failure', async () => {
    const origFetch = global.fetch;
    process.env.TWILIO_ACCOUNT_SID = 'AC_TEST_SID';
    process.env.TWILIO_AUTH_TOKEN = 'AUTH_TOKEN';
    process.env.TWILIO_PHONE_NUMBER = '+15005550006';

    global.fetch = async () => {
      throw new Error('ENOTFOUND api.twilio.com');
    };

    try {
      const result = await dispatchSMS({
        to: '8015667502',
        messageBody: 'Test Twilio Network Error'
      });
      assert.strictEqual(result.accepted, false);
      assert.ok(result.error.includes('ENOTFOUND'));
    } finally {
      global.fetch = origFetch;
      delete process.env.TWILIO_ACCOUNT_SID;
      delete process.env.TWILIO_AUTH_TOKEN;
      delete process.env.TWILIO_PHONE_NUMBER;
    }
  });

  await itAsync('Fast2SMS: Provider accepted=true when return=true', async () => {
    const origFetch = global.fetch;
    process.env.FAST2SMS_API_KEY = 'FAST2SMS_TEST_KEY';

    global.fetch = async (url, opts) => {
      assert.ok(url.includes('fast2sms.com'));
      return {
        ok: true,
        status: 200,
        json: async () => ({ return: true, request_id: 'REQ_F2S_999' })
      };
    };

    try {
      const result = await dispatchSMS({
        to: '8015667502',
        messageBody: 'Test Fast2SMS'
      });
      assert.strictEqual(result.accepted, true);
      assert.strictEqual(result.provider, 'fast2sms');
      assert.strictEqual(result.messageId, 'REQ_F2S_999');
    } finally {
      global.fetch = origFetch;
      delete process.env.FAST2SMS_API_KEY;
    }
  });

  await itAsync('MSG91: Provider accepted=true when type="success"', async () => {
    const origFetch = global.fetch;
    process.env.MSG91_AUTH_KEY = 'MSG91_TEST_KEY';

    global.fetch = async (url, opts) => {
      assert.ok(url.includes('msg91.com'));
      return {
        ok: true,
        status: 200,
        json: async () => ({ type: 'success', message: 'MSG91_REQ_123' })
      };
    };

    try {
      const result = await dispatchSMS({
        to: '8015667502',
        messageBody: 'Test MSG91'
      });
      assert.strictEqual(result.accepted, true);
      assert.strictEqual(result.provider, 'msg91');
    } finally {
      global.fetch = origFetch;
      delete process.env.MSG91_AUTH_KEY;
    }
  });

  // ------------------------------------------------------------------------
  // PART 21 & END-TO-END HTTP TESTS
  // ------------------------------------------------------------------------
  console.log('\n--- SUITE 4: Backend /debug/trigger-notification Integration ---');

  const mongod = await MongoMemoryServer.create({ instance: { port: 27019 } });
  await mongoose.connect(mongod.getUri());

  const app = express();
  app.use(express.json());
  const apiRouter = require('../src/routes/api');
  app.use('/api', apiRouter);

  const server = http.createServer(app);
  await new Promise(res => server.listen(0, res));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}/api`;

  const jwt = require("jsonwebtoken");
  process.env.ENABLE_DEBUG_NOTIFICATIONS = "true";
  const supToken = jwt.sign({ id: new mongoose.Types.ObjectId(), role: "supervisor" }, require("../src/middleware/auth").getJwtSecret());

  async function postTrigger(body) {
    const res = await fetch(`${baseUrl}/debug/trigger-notification`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${supToken}` },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    return { status: res.status, data };
  }

  // Seed sample reservation for demand count check
  await Reservation.create({
    student_id: new mongoose.Types.ObjectId(),
    roll_number: "21CS001",
    reservation_date: "2026-10-10",
    lunch: true,
    breakfast: false,
    dinner: false
  });
  await Reservation.create({
    student_id: new mongoose.Types.ObjectId(),
    roll_number: "21CS002",
    reservation_date: "2026-10-10",
    lunch: true,
    breakfast: false,
    dinner: false
  });

  await itAsync('Reject invalid phone numbers with HTTP 400', async () => {
    const { status, data } = await postTrigger({
      mealType: 'lunch',
      date: '2026-10-10',
      time: '12:30 PM',
      phoneNumber: '12345'
    });
    assert.strictEqual(status, 400);
    assert.strictEqual(data.success, false);
    assert.strictEqual(data.sms.accepted, false);
  });

  await itAsync('Returns authoritative count and fails truthfully when SMS unconfigured', async () => {
    // Ensure no SMS env
    delete process.env.TWILIO_ACCOUNT_SID;
    delete process.env.TWILIO_AUTH_TOKEN;
    delete process.env.TWILIO_PHONE_NUMBER;
    delete process.env.FAST2SMS_API_KEY;
    delete process.env.MSG91_AUTH_KEY;

    const { status, data } = await postTrigger({
      mealType: 'lunch',
      date: '2026-10-10',
      time: '12:30 PM',
      phoneNumber: '8015667502'
    });

    assert.strictEqual(status, 200);
    assert.strictEqual(data.success, false);
    assert.strictEqual(data.count, 2, 'Authoritative count must reflect seeded reservations');
    assert.strictEqual(data.sms.accepted, false);
    assert.ok(data.sms.error.includes('SMS provider not configured'));
  });

  await itAsync('Returns accepted=true with authoritative count when provider accepts', async () => {
    const origFetch = global.fetch;
    process.env.TWILIO_ACCOUNT_SID = 'AC_TEST_SID';
    process.env.TWILIO_AUTH_TOKEN = 'AUTH_TOKEN';
    process.env.TWILIO_PHONE_NUMBER = '+15005550006';

    global.fetch = async (url, opts) => {
      if (url.includes('api.twilio.com')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ sid: 'SM_AUTHORITATIVE_TEST' })
        };
      }
      return origFetch(url, opts);
    };

    try {
      const { status, data } = await postTrigger({
        mealType: 'lunch',
        date: '2026-10-10',
        time: '12:30 PM',
        phoneNumber: '8015667502'
      });

      assert.strictEqual(status, 200);
      assert.strictEqual(data.success, true);
      assert.strictEqual(data.count, 2);
      assert.strictEqual(data.sms.accepted, true);
      assert.strictEqual(data.sms.provider, 'twilio');
      assert.strictEqual(data.sms.messageId, 'SM_AUTHORITATIVE_TEST');
      assert.strictEqual(data.sms.recipient, '+918015667502');
    } finally {
      global.fetch = origFetch;
      delete process.env.TWILIO_ACCOUNT_SID;
      delete process.env.TWILIO_AUTH_TOKEN;
      delete process.env.TWILIO_PHONE_NUMBER;
    }
  });

  // Cleanup
  await new Promise(res => server.close(res));
  await mongoose.disconnect();
  await mongod.stop();

  console.log('\n============================================================');
  console.log(`CUTOFF SIMULATOR & SMS TESTS: ${passedTests} PASSED | 0 FAILED (Total: ${totalTests})`);
  console.log('============================================================\n');
}

runTests().catch(err => {
  console.error('\nTests crashed:', err);
  process.exit(1);
});
