const assert = require('assert');
const crypto = require('crypto');
const Reservation = require('../models/Reservation');
const Supervisor = require('../models/Supervisor');
const NotificationDispatchLog = require('../models/NotificationDispatchLog');
const emailOtpService = require('../services/emailOtpService');
const notificationService = require('../services/notificationService');
const smsService = require('../services/smsService');
const authController = require('../controllers/authController');
const Student = require('../models/Student');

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
  console.log('SMART MESS — CUTOFF SUMMARY & EMAIL OTP SECURITY TEST SUITE');
  console.log('============================================================');

  const origCount = Reservation.countDocuments;
  const origSupFind = Supervisor.find;
  const origLogFindOne = NotificationDispatchLog.findOne;
  const origLogCreate = NotificationDispatchLog.create;
  const origSendSMS = smsService.sendCutoffSMS;

  const savedEnv = {
    EMAIL_API_PROVIDER: process.env.EMAIL_API_PROVIDER,
    EMAIL_API_KEY: process.env.EMAIL_API_KEY,
    EMAIL_FROM: process.env.EMAIL_FROM,
    SUPERVISOR_ALERT_EMAILS: process.env.SUPERVISOR_ALERT_EMAILS,
    MAX_CUTOFF_EMAIL_RECIPIENTS: process.env.MAX_CUTOFF_EMAIL_RECIPIENTS,
  };

  try {
    let smsCalled = false;
    smsService.sendCutoffSMS = async () => {
      smsCalled = true;
      return [];
    };

    const seenLogs = new Set();
    NotificationDispatchLog.findOne = ({ eventKey }) => ({
      lean: async () => (seenLogs.has(eventKey) ? { eventKey } : null),
    });
    NotificationDispatchLog.create = async ({ eventKey }) => {
      seenLogs.add(eventKey);
      return { eventKey };
    };

    Supervisor.find = () => ({
      select: () => ({
        lean: async () => [],
      }),
    });

    process.env.EMAIL_API_PROVIDER = 'brevo';
    process.env.EMAIL_API_KEY = 'dummy-brevo-key';
    process.env.EMAIL_FROM = 'noreply@smartmess.test';
    process.env.MAX_CUTOFF_EMAIL_RECIPIENTS = '2';
    process.env.SUPERVISOR_ALERT_EMAILS = 'a@test.edu,b@test.edu,c@test.edu';

    await test('1.1 All 4 meals + genuine 0 headcount + recipient cap + zero SMS', async () => {
      for (const meal of ['breakfast', 'lunch', 'snacks', 'dinner']) {
        Reservation.countDocuments = async () => 0;
        const res = await notificationService.dispatchCutoffSummaryAlerts(meal, '2026-12-28', '15:00');
        assert.strictEqual(res.aborted, false);
        assert.strictEqual(res.count, 0);
        assert.strictEqual(smsCalled, false);
      }
      // Recipient cap = 2, so c@test.edu was not logged
      assert.strictEqual(seenLogs.has('2026-12-28:breakfast:cutoff_summary:email:a@test.edu'), true);
      assert.strictEqual(seenLogs.has('2026-12-28:breakfast:cutoff_summary:email:b@test.edu'), true);
      assert.strictEqual(seenLogs.has('2026-12-28:breakfast:cutoff_summary:email:c@test.edu'), false);
    });

    await test('1.2 Idempotency prevents duplicate cutoff summary dispatch', async () => {
      Reservation.countDocuments = async () => 42;
      const res = await notificationService.dispatchCutoffSummaryAlerts('lunch', '2026-12-28', '09:00');
      assert.strictEqual(res.emailSent, 0);
      assert.strictEqual(res.pushSent, 0);
    });

    await test('1.3 DB error aborts cutoff summary without sending fake 0', async () => {
      Reservation.countDocuments = async () => {
        throw new Error('MongoNetworkError');
      };
      const res = await notificationService.dispatchCutoffSummaryAlerts('dinner', '2026-12-29', '18:00');
      assert.strictEqual(res.aborted, true);
      assert.strictEqual(res.error, 'DB_ERROR');
    });

    await test('2.1 resetPassword enforces 5-attempt lockout, tokenVersion bump & disconnectUserSockets', async () => {
      const origStudentFindOne = Student.findOne;
      const origSupFindOne = Supervisor.findOne;
      let savedCount = 0;
      let disconnectedId = null;

      const secret = process.env.JWT_SECRET || 'smart-mess-otp-fallback';
      const validOtp = '654321';
      const validHash = crypto.createHmac('sha256', secret).update(validOtp).digest('hex');

      const mockStudent = {
        _id: 'stu_123',
        email: 'stu@test.edu',
        status: 'active',
        tokenVersion: 2,
        resetOtpHash: validHash,
        resetOtpExpiresAt: new Date(Date.now() + 60000),
        resetOtpAttempts: 4,
        resetOtpUsed: false,
        save: async () => { savedCount += 1; },
      };

      Student.findOne = async () => mockStudent;
      Supervisor.findOne = async () => null;

      const mockIo = {
        to: () => ({ disconnectSockets: () => { disconnectedId = mockStudent._id; } }),
        in: () => ({ disconnectSockets: () => { disconnectedId = mockStudent._id; } }),
      };
      const makeRes = () => {
        const out = { statusCode: 200, body: null };
        return {
          status(code) { out.statusCode = code; return this; },
          json(b) { out.body = b; return out; },
          out,
        };
      };

      // 5th wrong attempt locks/clears OTP
      const rFail = makeRes();
      await authController.resetPassword(
        { body: { identifier: 'stu@test.edu', otp: '000000', newPassword: 'NewPassword1' }, app: { get: () => mockIo } },
        rFail
      );
      assert.strictEqual(rFail.out.statusCode, 400);
      assert.strictEqual(mockStudent.resetOtpAttempts, 5);
      assert.strictEqual(mockStudent.resetOtpUsed, true);
      assert.strictEqual(mockStudent.resetOtpHash, null);

      // Reset mock for valid OTP redemption
      mockStudent.resetOtpHash = validHash;
      mockStudent.resetOtpExpiresAt = new Date(Date.now() + 60000);
      mockStudent.resetOtpAttempts = 0;
      mockStudent.resetOtpUsed = false;

      const rOk = makeRes();
      await authController.resetPassword(
        { body: { identifier: 'stu@test.edu', otp: validOtp, newPassword: 'NewPassword1' }, app: { get: () => mockIo } },
        rOk
      );
      assert.strictEqual(rOk.out.statusCode, 200);
      assert.strictEqual(mockStudent.tokenVersion, 3);
      assert.strictEqual(mockStudent.resetOtpUsed, true);
      assert.strictEqual(disconnectedId, 'stu_123');
      assert.ok(savedCount >= 2);

      Student.findOne = origStudentFindOne;
      Supervisor.findOne = origSupFindOne;
    });
  } finally {
    Reservation.countDocuments = origCount;
    Supervisor.find = origSupFind;
    NotificationDispatchLog.findOne = origLogFindOne;
    NotificationDispatchLog.create = origLogCreate;
    smsService.sendCutoffSMS = origSendSMS;
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }

  console.log('============================================================');
  console.log(`CUTOFF & EMAIL OTP SECURITY TESTS: ${passed} PASSED`);
  console.log('============================================================');
})();
