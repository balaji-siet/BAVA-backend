/**
 * SMART MESS — Security, Invite Code & Dynamic Cutoff Regression Test
 * Run: node src/tests/security_and_invite_code_test.js
 */
const assert = require('assert');
const express = require('express');
const http = require('http');

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-jwt-secret-smart-mess-2026';
process.env.NODE_ENV = 'test';

const apiRouter = require('../routes/api');
const Student = require('../models/Student');
const MealSettings = require('../models/MealSettings');
const { sanitizeValue } = require('../middleware/sanitize');
const { getReservationWindowStatus } = require('../utils/reservationWindow');

let passed = 0;
function check(name, cond, detail = '') {
  if (!cond) {
    console.error(`  [FAIL] ${name}${detail ? ` (${detail})` : ''}`);
    process.exit(1);
  }
  passed++;
  console.log(`  [PASS] ${name}`);
}

async function request(baseUrl, method, path, body = null, headers = {}) {
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...headers
    },
    body: body ? JSON.stringify(body) : undefined
  });
  let data = null;
  try {
    data = await res.json();
  } catch (_) {}
  return { status: res.status, data };
}

(async () => {
  console.log('============================================================');
  console.log('SMART MESS — SECURITY & INVITE CODE REGRESSION TEST');
  console.log('============================================================');

  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);

  const server = http.createServer(app);
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    // 1. SUPERVISOR_INVITE_CODE fail-closed (503 when unset)
    delete process.env.SUPERVISOR_INVITE_CODE;
    const res503 = await request(baseUrl, 'POST', '/api/auth/verify-supervisor-code', { passcode: 'ANY' });
    check('1.1 /api/auth/verify-supervisor-code returns 503 when SUPERVISOR_INVITE_CODE is unset', res503.status === 503, `got ${res503.status}`);

    // 2. SUPERVISOR_INVITE_CODE mismatch (403) & exact match (200)
    process.env.SUPERVISOR_INVITE_CODE = 'MESS-SUP-2026-SECRET';
    const res403 = await request(baseUrl, 'POST', '/api/auth/verify-supervisor-code', { passcode: 'WRONG-CODE' });
    check('2.1 /api/auth/verify-supervisor-code returns 403 on mismatch', res403.status === 403, `got ${res403.status}`);

    const res200 = await request(baseUrl, 'POST', '/api/auth/verify-supervisor-code', { passcode: 'MESS-SUP-2026-SECRET' });
    check('2.2 /api/auth/verify-supervisor-code returns 200 on exact timingSafeEqual match', res200.status === 200 && res200.data?.valid === true);

    // 3. Strict rate limiting (max 5 failed attempts per 15 min per IP -> 429 on 6th)
    for (let i = 0; i < 5; i++) {
      const r = await request(baseUrl, 'POST', '/api/auth/verify-supervisor-code', { passcode: `BAD-${i}` });
      assert.strictEqual(r.status, 403);
    }
    const res429 = await request(baseUrl, 'POST', '/api/auth/verify-supervisor-code', { passcode: 'BAD-6' });
    check('3.1 Strict IP rate limiter blocks 6th attempt with 429', res429.status === 429, `got ${res429.status}`);

    // 4. Public student registration ALWAYS forces role: 'student'
    const origFindOne = Student.findOne;
    const origCreate = Student.create;
    let createdPayload = null;
    Student.findOne = async () => null;
    Student.create = async (doc) => {
      createdPayload = doc;
      return { _id: 'mock-student-id', ...doc };
    };

    const stuRes = await request(baseUrl, 'POST', '/api/student/register', {
      name: 'Test Student',
      roll_number: '21CS001',
      department: 'CSE',
      email: 'student@example.com',
      mobile_number: '9876543210',
      password: 'Password123',
      role: 'supervisor'
    });
    Student.findOne = origFindOne;
    Student.create = origCreate;
    check('4.1 Public student registration ignores client role and forces role: "student"', stuRes.status === 201 && createdPayload?.role === 'student', `role=${createdPayload?.role}`);

    // 5. NoSQL injection sanitization
    const dirty = {
      roll_number: { $ne: null },
      $where: 'this.password.length > 0',
      nested: { 'a.b': 1, $gt: '', safe: 'ok' },
      arr: [{ $in: ['admin'] }, { name: 'valid' }]
    };
    const cleaned = sanitizeValue(dirty);
    check(
      '5.1 NoSQL sanitizer strips $ operators and dotted keys recursively',
      cleaned.$where === undefined &&
        cleaned.roll_number.$ne === undefined &&
        cleaned.nested['a.b'] === undefined &&
        cleaned.nested.$gt === undefined &&
        cleaned.nested.safe === 'ok' &&
        cleaned.arr[0].$in === undefined &&
        cleaned.arr[1].name === 'valid'
    );

    // 6. Dynamic cutoff enforcement
    const mockSettings = {
      breakfast: { open_time: '06:00', close_time: '07:00', enabled: true },
      lunch: { open_time: '09:00', close_time: '10:00', enabled: true },
      snacks: { open_time: '14:00', close_time: '15:00', enabled: true },
      dinner: { open_time: '18:00', close_time: '19:00', enabled: true }
    };
    const origMealFindOne = MealSettings.findOne;
    MealSettings.findOne = () => ({ lean: async () => mockSettings });
    // 10:30 IST is after lunch close_time (10:00)
    const lateEval = await getReservationWindowStatus('lunch', '2026-12-24', new Date('2026-12-24T10:30:00+05:30'), mockSettings);
    check('6.1 Dynamic cutoff rejects late reservation with RESERVATION_CLOSED', lateEval.allowed === false && lateEval.code === 'RESERVATION_CLOSED', lateEval.code);

    const openEval = await getReservationWindowStatus('lunch', '2026-12-24', new Date('2026-12-24T09:30:00+05:30'), mockSettings);
    MealSettings.findOne = origMealFindOne;
    check('6.2 Dynamic cutoff allows reservation within active window', openEval.allowed === true && openEval.code === 'OPEN', openEval.code);

    console.log('============================================================');
    console.log(`ALL ${passed} SECURITY & INVITE CODE TESTS PASSED!`);
    console.log('============================================================');
  } finally {
    server.close();
  }
})();
