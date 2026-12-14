/**
 * SMART MESS - SECURITY & AUTHORIZATION HTTP INTEGRATION TEST SUITE
 * 
 * Verifies:
 * 1. Strict identity binding & cross-account prevention for Attendance
 * 2. Strict identity binding & cross-account prevention for Ratings/Feedback
 * 3. Supervisor & Admin endpoint protection against unauthenticated/student access
 * 4. Anonymous Admin creation blocking & authorized Supervisor provisioning
 * 5. Password change authentication and cross-account protection
 * 6. Zero persistence for all rejected writes
 * 7. Complete database isolation via MongoMemoryServer
 * 8. Zero credential logging
 */

const express = require('express');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');

const Student = require('../src/models/Student');
const Supervisor = require('../src/models/Supervisor');
const Attendance = require('../src/models/Attendance');
const Feedback = require('../src/models/Feedback');
const apiRouter = require('../src/routes/api');
const { getJwtSecret, getAdminSecret } = require('../src/middleware/auth');
const { getIndiaDateString } = require('../src/utils/dateUtils');

const TEST_ADMIN_SECRET = 'test_isolated_admin_secret_43210';
const TEST_JWT_SECRET = 'test_isolated_jwt_secret_98765';

let mongod;
let server;
let baseUrl;

let studentA;
let studentB;
let supervisorA;
let studentAToken;
let studentBToken;
let supervisorToken;
let expiredStudentToken;
let invalidToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.invalidpayload.invalidsignature';

async function request(method, path, body = null, headers = {}) {
  const url = `${baseUrl}${path}`;
  const reqHeaders = { 'Content-Type': 'application/json', ...headers };
  const init = { method, headers: reqHeaders };
  if (body) {
    init.body = JSON.stringify(body);
  }
  const res = await fetch(url, init);
  let data = null;
  const text = await res.text();
  try {
    data = JSON.parse(text);
  } catch (e) {
    data = text;
  }
  return { status: res.status, data };
}

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(description, condition, details = '') {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  [PASS] ${description}`);
  } else {
    failedTests++;
    console.error(`  [FAIL] ${description} - ${details}`);
  }
}

async function setup() {
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  process.env.ADMIN_SECRET = TEST_ADMIN_SECRET;
  process.env.NODE_ENV = 'development';

  console.log('1. Starting isolated in-memory MongoDB...');
  mongod = await MongoMemoryServer.create({
    instance: { ip: '127.0.0.1', dbName: 'smartmess_sec_test' }
  });
  const uri = mongod.getUri();

  // Fail-closed verification of local memory database
  const host = new URL(uri).hostname;
  if (host !== '127.0.0.1' && host !== 'localhost') {
    throw new Error(`FATAL: Test database is not isolated: ${host}`);
  }

  await mongoose.connect(uri);
  console.log('  Database connected securely to local in-memory instance.');

  const app = express();
  app.use(express.json());
  app.use('/api', apiRouter);

  await new Promise((resolve) => {
    server = app.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      baseUrl = `http://127.0.0.1:${port}`;
      console.log(`  Express test server listening at ${baseUrl}`);
      resolve();
    });
  });

  const today = getIndiaDateString();

  // Seed baseline accounts
  const hash = await bcrypt.hash('SecurePassword@123', 10);
  studentA = await Student.create({
    name: 'Student Alice',
    roll_number: 'SEC_STU_A',
    department: 'CSE',
    hostel_block: 'A',
    room_number: '101',
    mobile_number: '9876543210',
    email: 'alice@test.com',
    password: hash,
    role: 'student'
  });

  studentB = await Student.create({
    name: 'Student Bob',
    roll_number: 'SEC_STU_B',
    department: 'ECE',
    hostel_block: 'B',
    room_number: '202',
    mobile_number: '9876543211',
    email: 'bob@test.com',
    password: hash,
    role: 'student'
  });

  supervisorA = await Supervisor.create({
    name: 'Supervisor Carol',
    supervisor_id: 'SEC_SUP_A',
    department: 'Administration',
    phone: '9876543212',
    email: 'carol@test.com',
    password: hash,
    role: 'supervisor'
  });

  studentAToken = jwt.sign(
    { studentId: studentA._id.toString(), rollNumber: studentA.roll_number, role: 'student', name: studentA.name },
    TEST_JWT_SECRET,
    { expiresIn: '1h' }
  );

  studentBToken = jwt.sign(
    { studentId: studentB._id.toString(), rollNumber: studentB.roll_number, role: 'student', name: studentB.name },
    TEST_JWT_SECRET,
    { expiresIn: '1h' }
  );

  supervisorToken = jwt.sign(
    { studentId: supervisorA._id.toString(), rollNumber: supervisorA.supervisor_id, role: 'supervisor', name: supervisorA.name },
    TEST_JWT_SECRET,
    { expiresIn: '1h' }
  );

  expiredStudentToken = jwt.sign(
    { studentId: studentA._id.toString(), rollNumber: studentA.roll_number, role: 'student', name: studentA.name },
    TEST_JWT_SECRET,
    { expiresIn: '-1s' }
  );

  // Seed attendance and ratings for Student A and Student B for today
  await Attendance.create({
    student_id: studentA._id,
    roll_number: studentA.roll_number,
    meal_type: 'breakfast',
    attendance_date: today,
    attendance_status: 'present',
    verification_method: 'nfc'
  });

  await Attendance.create({
    student_id: studentB._id,
    roll_number: studentB.roll_number,
    meal_type: 'breakfast',
    attendance_date: today,
    attendance_status: 'present',
    verification_method: 'nfc'
  });

  await Feedback.create({
    student_id: studentA._id,
    roll_number: studentA.roll_number,
    student_name: studentA.name,
    meal_type: 'breakfast',
    rating: 5,
    comments: 'Great breakfast',
    date: today
  });

  await Feedback.create({
    student_id: studentB._id,
    roll_number: studentB.roll_number,
    student_name: studentB.name,
    meal_type: 'breakfast',
    rating: 2,
    comments: 'Cold food',
    date: today
  });
}

async function runTests() {
  console.log('\n============================================================');
  console.log('PHASE 1: STUDENT ATTENDANCE PRIVACY & IDENTITY BINDING');
  console.log('============================================================');

  {
    const res = await request('GET', '/api/attendance/student');
    assert('1.1 Unauthenticated attendance query rejected with 401', res.status === 401);
  }

  {
    const res = await request('GET', '/api/attendance/student', null, { Authorization: `Bearer ${invalidToken}` });
    assert('1.2 Invalid token attendance query rejected with 401', res.status === 401);
  }

  {
    const res = await request('GET', '/api/attendance/student', null, { Authorization: `Bearer ${expiredStudentToken}` });
    assert('1.3 Expired token attendance query rejected with 401', res.status === 401);
  }

  {
    const res = await request('GET', '/api/attendance/student', null, { Authorization: `Bearer ${studentAToken}` });
    assert('1.4 Authenticated student receives only their own records', res.status === 200 && Array.isArray(res.data) && res.data.length === 1 && res.data[0].roll_number === studentA.roll_number);
  }

  {
    const res = await request('GET', `/api/attendance/student?roll_number=${studentB.roll_number}`, null, { Authorization: `Bearer ${studentAToken}` });
    assert('1.5 Student A accessing Student B attendance via query rejected with 403', res.status === 403);
  }

  {
    const fakeToken = jwt.sign({ studentId: new mongoose.Types.ObjectId().toString(), rollNumber: 'GHOST_ROLL_NONEXISTENT', role: 'student' }, TEST_JWT_SECRET);
    const res = await request('GET', '/api/attendance/student', null, { Authorization: `Bearer ${fakeToken}` });
    assert('1.6 Unresolved student identity does NOT return all records (returns empty array or 404)', (res.status === 200 && Array.isArray(res.data) && res.data.length === 0) || res.status === 404);
  }

  {
    const res = await request('POST', '/api/attendance/mark', { meal_type: 'lunch', roll_number: studentB.roll_number }, { Authorization: `Bearer ${studentAToken}` });
    assert('1.7 Student A marking attendance for Student B rejected with 403', res.status === 403);
    const count = await Attendance.countDocuments({ roll_number: studentB.roll_number, meal_type: 'lunch' });
    assert('1.8 Rejected cross-student attendance write created 0 records', count === 0);
  }

  {
    const res = await request('GET', '/api/attendance/all', null, { Authorization: `Bearer ${studentAToken}` });
    assert('1.9 Student token accessing /api/attendance/all rejected with 403', res.status === 403);
  }

  {
    const res = await request('GET', '/api/attendance/today', null, { Authorization: `Bearer ${studentAToken}` });
    assert('1.10 Student token accessing /api/attendance/today rejected with 403', res.status === 403);
  }

  {
    const res = await request('GET', '/api/attendance/history', null, { Authorization: `Bearer ${studentAToken}` });
    assert('1.11 Student token accessing /api/attendance/history rejected with 403', res.status === 403);
  }

  {
    const res = await request('POST', '/api/attendance/mark', { meal_type: 'lunch', roll_number: 'UNKNOWN_999' }, { Authorization: `Bearer ${supervisorToken}` });
    assert('1.12 Supervisor marking attendance with unknown student rejected with 404', res.status === 404);
    const count = await Attendance.countDocuments({ roll_number: 'UNKNOWN_999' });
    assert('1.13 Unknown identity attendance write created 0 records', count === 0);
  }

  {
    const res = await request('POST', '/api/attendance/mark', { meal_type: 'lunch', roll_number: studentA.roll_number }, { Authorization: `Bearer ${supervisorToken}` });
    assert('1.14 Authorized supervisor marking attendance for valid student succeeds', res.status === 200);
    const rec = await Attendance.findOne({ roll_number: studentA.roll_number, meal_type: 'lunch' });
    assert('1.15 Attendance record saved with verified student_id', rec !== null && String(rec.student_id) === String(studentA._id));
  }

  // 1.16: Token for nonexistent student with NO roll-number claim cannot access another student attendance
  {
    const ghostTokenNoRoll = jwt.sign({ studentId: new mongoose.Types.ObjectId().toString(), role: 'student' }, TEST_JWT_SECRET);
    const res = await request('GET', `/api/attendance/student?roll_number=${studentB.roll_number}`, null, { Authorization: `Bearer ${ghostTokenNoRoll}` });
    assert('1.16 Unresolved student token without roll-number claim cannot access another student attendance (404/403)', res.status === 404 || res.status === 403);
    assert('1.17 Unresolved student token receives 0 data records of another student', !Array.isArray(res.data) || res.data.length === 0);
  }

  // 1.18: Token for nonexistent student with NO roll-number claim cannot mark another student attendance
  {
    const ghostTokenNoRoll = jwt.sign({ studentId: new mongoose.Types.ObjectId().toString(), role: 'student' }, TEST_JWT_SECRET);
    const res = await request('POST', '/api/attendance/mark', { meal_type: 'dinner', roll_number: studentB.roll_number }, { Authorization: `Bearer ${ghostTokenNoRoll}` });
    assert('1.18 Unresolved student token without roll-number claim cannot mark another student attendance (404/403)', res.status === 404 || res.status === 403);
    const count = await Attendance.countDocuments({ roll_number: studentB.roll_number, meal_type: 'dinner' });
    assert('1.19 Rejected write created 0 records for another student', count === 0);
  }

  // 1.20: Missing role claim rejected on attendance marking
  {
    const noRoleToken = jwt.sign({ studentId: studentA._id.toString(), rollNumber: studentA.roll_number }, TEST_JWT_SECRET);
    const res = await request('POST', '/api/attendance/mark', { meal_type: 'dinner', roll_number: studentA.roll_number }, { Authorization: `Bearer ${noRoleToken}` });
    assert('1.20 Missing role claim rejected with 401 on attendance mark', res.status === 401);
  }

  // 1.21: Mismatched token identity rejected
  {
    const mismatchedToken = jwt.sign({ studentId: studentA._id.toString(), rollNumber: 'MISMATCH_ROLL_99', role: 'student' }, TEST_JWT_SECRET);
    const resMark = await request('POST', '/api/attendance/mark', { meal_type: 'dinner', roll_number: studentA.roll_number }, { Authorization: `Bearer ${mismatchedToken}` });
    assert('1.21 Mismatched token claims rejected with 403 on attendance mark', resMark.status === 403);
    const resGet = await request('GET', '/api/attendance/student', null, { Authorization: `Bearer ${mismatchedToken}` });
    assert('1.22 Mismatched token claims rejected with 403 on attendance get', resGet.status === 403);
  }

  // 1.23: Student token direct self-attendance marking blocked by mess policy
  {
    const resSelf = await request('POST', '/api/attendance/mark', { meal_type: 'dinner', roll_number: studentA.roll_number }, { Authorization: `Bearer ${studentAToken}` });
    assert('1.23 Unauthorized Student direct self-attendance marking blocked with 403', resSelf.status === 403);
    const count = await Attendance.countDocuments({ roll_number: studentA.roll_number, meal_type: 'dinner' });
    assert('1.24 Blocked student self-marking created 0 records', count === 0);
  }

  // 1.25: Invalid attendance status rejected
  {
    const res = await request('POST', '/api/attendance/mark', { meal_type: 'dinner', roll_number: studentA.roll_number, attendance_status: 'invalid_status_xyz' }, { Authorization: `Bearer ${supervisorToken}` });
    assert('1.25 Invalid attendance status rejected with 400', res.status === 400);
  }

  // 1.26: Future attendance date rejected
  {
    const resFuture = await request('POST', '/api/attendance/mark', { meal_type: 'dinner', roll_number: studentA.roll_number, attendance_date: '2099-01-01' }, { Authorization: `Bearer ${supervisorToken}` });
    assert('1.26 Future attendance date rejected with 400', resFuture.status === 400);
  }

  // 1.27: Conflicting student ID and roll number in supervisor mark rejected
  {
    const res = await request('POST', '/api/attendance/mark', { meal_type: 'dinner', student_id: studentA._id.toString(), roll_number: studentB.roll_number }, { Authorization: `Bearer ${supervisorToken}` });
    assert('1.27 Conflicting student ID and roll number in supervisor mark rejected with 400', res.status === 400);
  }

  // 1.28: Legitimate supervisor marking for student succeeds
  {
    const res = await request('POST', '/api/attendance/mark', { meal_type: 'dinner', roll_number: studentA.roll_number }, { Authorization: `Bearer ${supervisorToken}` });
    assert('1.28 Authorized supervisor attendance marking succeeds with 200', res.status === 200);
    const count = await Attendance.countDocuments({ roll_number: studentA.roll_number, meal_type: 'dinner' });
    assert('1.29 Exactly 1 attendance record created for student dinner', count === 1);
  }

  // 1.30: Real concurrent duplicate handling with Promise.all
  {
    const concurrentRequests = Array.from({ length: 8 }, () =>
      request('POST', '/api/attendance/mark', { meal_type: 'dinner', roll_number: studentA.roll_number }, { Authorization: `Bearer ${supervisorToken}` })
    );
    const responses = await Promise.all(concurrentRequests);
    const allSuccessful = responses.every((r) => r.status === 200);
    assert('1.30 All 8 simultaneous concurrent attendance requests resolve with 200', allSuccessful);
    const totalCount = await Attendance.countDocuments({ roll_number: studentA.roll_number, meal_type: 'dinner' });
    assert('1.31 Total records in database remain strictly 1 after concurrency rush', totalCount === 1);
  }

  // 1.32: Trusted hardware NFC scanner gateway attendance
  {
    const studentC = await Student.create({
      name: 'NFC Student C',
      roll_number: '25IT999',
      email: 'nfc_c@test.com',
      phone: '9811223344',
      department: 'IT',
      nfc_card_id: 'CARD_UID_TEST_99',
      password: '$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ12'
    });

    const expectedNfcSecret = process.env.NFC_DEVICE_SECRET || 'shakthi_nfc_hardware_device_secret_key_12345';
    // Unauthorized device key rejected
    const unauthScan = await request('POST', '/api/nfc/scan', { roll_number: studentC.roll_number }, { 'x-nfc-device-key': 'fake_device_key' });
    assert('1.32 Unauthorized NFC device key rejected with 403', unauthScan.status === 403);

    // Authorized device key succeeds
    const authScan = await request('POST', '/api/nfc/scan', { roll_number: studentC.roll_number }, { 'x-nfc-device-key': expectedNfcSecret });
    assert('1.33 Trusted hardware NFC scan succeeds with 200', authScan.status === 200);
    const nfcRecord = await Attendance.findOne({ roll_number: studentC.roll_number, verification_method: 'nfc' });
    assert('1.34 Attendance persisted with verification_method nfc', nfcRecord !== null);
  }

  console.log('\n============================================================');
  console.log('PHASE 2: FOOD RATINGS & FEEDBACK PRIVACY');
  console.log('============================================================');

  {
    const res = await request('GET', '/api/ratings/today');
    assert('2.1 Unauthenticated ratings query rejected with 401', res.status === 401);
  }

  {
    const res = await request('GET', '/api/ratings/today', null, { Authorization: `Bearer ${studentAToken}` });
    assert('2.2 Student A receives only their own today rating', res.status === 200 && Array.isArray(res.data) && res.data.length === 1 && res.data[0].rating === 5);
  }

  {
    const res = await request('GET', `/api/ratings/today?roll_number=${studentB.roll_number}`, null, { Authorization: `Bearer ${studentAToken}` });
    assert('2.3 Student A accessing Student B rating rejected with 403', res.status === 403);
  }

  {
    const fakeToken = jwt.sign({ studentId: new mongoose.Types.ObjectId().toString(), rollNumber: 'GHOST_ROLL_NONEXISTENT', role: 'student' }, TEST_JWT_SECRET);
    const res = await request('GET', '/api/ratings/today', null, { Authorization: `Bearer ${fakeToken}` });
    assert('2.4 Unresolved student identity does NOT return all ratings for date (returns empty array or 404)', (res.status === 200 && Array.isArray(res.data) && res.data.length === 0) || res.status === 404);
  }

  {
    const res = await request('POST', '/api/ratings', { meal_type: 'dinner', rating: 4, roll_number: studentB.roll_number }, { Authorization: `Bearer ${studentAToken}` });
    assert('2.5 Student A submitting rating for Student B rejected with 403', res.status === 403);
    const count = await Feedback.countDocuments({ roll_number: studentB.roll_number, meal_type: 'dinner' });
    assert('2.6 Rejected cross-student rating write created 0 records', count === 0);
  }

  {
    const fakeToken = jwt.sign({ studentId: new mongoose.Types.ObjectId().toString(), rollNumber: 'GHOST_NONEXISTENT', role: 'student' }, TEST_JWT_SECRET);
    const res = await request('POST', '/api/ratings', { meal_type: 'dinner', rating: 4 }, { Authorization: `Bearer ${fakeToken}` });
    assert('2.7 Unresolved student identity submitting rating rejected with 404 (NEVER creates UNKNOWN)', res.status === 404);
    const count = await Feedback.countDocuments({ roll_number: 'UNKNOWN' });
    assert('2.8 UNKNOWN ownership records in Feedback collection is 0', count === 0);
  }

  {
    const res = await request('POST', '/api/ratings', { meal_type: 'dinner', rating: 7 }, { Authorization: `Bearer ${studentAToken}` });
    assert('2.9 Rating out of range (> 5) rejected with 400', res.status === 400);
  }

  {
    const res = await request('POST', '/api/ratings', { meal_type: 'dinner', rating: 0 }, { Authorization: `Bearer ${studentAToken}` });
    assert('2.10 Rating out of range (< 1) rejected with 400', res.status === 400);
  }

  {
    const res = await request('POST', '/api/ratings', { meal_type: 'midnight_snack', rating: 4 }, { Authorization: `Bearer ${studentAToken}` });
    assert('2.11 Invalid meal_type rejected with 400', res.status === 400);
  }

  {
    const res = await request('GET', '/api/feedback', null, { Authorization: `Bearer ${studentAToken}` });
    assert('2.12 Student token accessing /api/feedback (all feedback) rejected with 403', res.status === 403);
  }

  {
    const res = await request('GET', '/api/feedback', null, { Authorization: `Bearer ${supervisorToken}` });
    assert('2.13 Supervisor accessing /api/feedback succeeds with 200', res.status === 200 && Array.isArray(res.data));
  }

  {
    const res = await request('POST', '/api/ratings', { meal_type: 'dinner', rating: 4, comment: 'Nice dinner' }, { Authorization: `Bearer ${studentAToken}` });
    assert('2.14 Student A submitting valid dinner rating succeeds with 200', res.status === 200);
    const doc = await Feedback.findOne({ roll_number: studentA.roll_number, meal_type: 'dinner' });
    assert('2.15 Rating strictly bound to Student A identity and student_id', doc !== null && String(doc.student_id) === String(studentA._id));
  }

  console.log('\n============================================================');
  console.log('PHASE 3: REPORT MODULE AUTHORIZATION');
  console.log('============================================================');

  {
    const res = await request('GET', '/api/reports/daily');
    assert('3.1 Unauthenticated /reports/daily rejected with 401', res.status === 401);
  }

  {
    const res = await request('GET', '/api/reports/daily', null, { Authorization: `Bearer ${studentAToken}` });
    assert('3.2 Student token accessing /reports/daily rejected with 403', res.status === 403);
  }

  {
    const res = await request('GET', '/api/reports/weekly', null, { Authorization: `Bearer ${studentAToken}` });
    assert('3.3 Student token accessing /reports/weekly rejected with 403', res.status === 403);
  }

  {
    const res = await request('GET', '/api/reports/monthly', null, { Authorization: `Bearer ${studentAToken}` });
    assert('3.4 Student token accessing /reports/monthly rejected with 403', res.status === 403);
  }

  {
    const res = await request('GET', '/api/reports/daily', null, { Authorization: `Bearer ${supervisorToken}` });
    assert('3.5 Supervisor token accessing /reports/daily succeeds with 200', res.status === 200);
  }

  console.log('\n============================================================');
  console.log('PHASE 4: REGISTRATION & PROVISIONING AUTHORIZATION');
  console.log('============================================================');

  {
    const res = await request('POST', '/api/register', {
      name: 'Hacker Admin',
      roll_number: 'HACK_01',
      department: 'Hacking',
      mobile_number: '9876543299',
      email: 'hacker@test.com',
      password: 'HackerPassword@123',
      role: 'admin'
    });
    assert('4.1 Direct /api/register with role admin rejected with 403', res.status === 403);
  }

  {
    const res = await request('POST', '/api/student/register', {
      name: 'Hacker Student Admin',
      roll_number: 'HACK_02',
      department: 'Hacking',
      mobile_number: '9876543299',
      email: 'hacker2@test.com',
      password: 'HackerPassword@123',
      role: 'admin'
    });
    assert('4.2 Direct /api/student/register with role admin rejected with 403', res.status === 403);
  }

  {
    const res = await request('POST', '/api/supervisor/register', {
      name: 'Hacker Sup Admin',
      employee_id: 'HACK_03',
      mobile_number: '9876543299',
      email: 'hacker3@test.com',
      password: 'HackerPassword@123',
      role: 'admin'
    });
    assert('4.3 Direct /api/supervisor/register with role admin rejected with 403', res.status === 403);
  }

  {
    const res = await request('POST', '/api/supervisor/register', {
      name: 'Unauth Supervisor',
      employee_id: 'SUP_UNAUTH_1',
      mobile_number: '9876543299',
      email: 'unauth@test.com',
      password: 'SecurePassword@123'
    });
    assert('4.4 Anonymous supervisor registration without authorization rejected with 403', res.status === 403);
  }

  {
    const res = await request('POST', '/api/supervisor/register', {
      name: 'Invalid Secret Sup',
      employee_id: 'SUP_INVALID_1',
      mobile_number: '9876543299',
      email: 'invalidsec@test.com',
      password: 'SecurePassword@123',
      authorization_code: 'WRONG_SECRET_CODE'
    });
    assert('4.5 Supervisor registration with wrong authorization code rejected with 403', res.status === 403);
  }

  {
    const res = await request('POST', '/api/supervisor/register', {
      name: 'Valid Provisioned Sup',
      employee_id: 'SUP_VALID_1',
      mobile_number: '9876543299',
      email: 'valid_sup@test.com',
      password: 'SecurePassword@123',
      authorization_code: TEST_ADMIN_SECRET
    });
    assert('4.6 Supervisor registration with verified authorization code succeeds with 201', res.status === 201);
    const sup = await Supervisor.findOne({ supervisor_id: 'SUP_VALID_1' });
    assert('4.7 Persisted supervisor record has role supervisor (never admin)', sup !== null && sup.role === 'supervisor');
  }

  console.log('\n============================================================');
  console.log('PHASE 5: PASSWORD MANAGEMENT AUTHORIZATION');
  console.log('============================================================');

  {
    const res = await request('POST', '/api/auth/change-password', {
      current_password: 'SecurePassword@123',
      new_password: 'NewSecurePassword@123'
    }, { Authorization: `Bearer ${expiredStudentToken}` });
    assert('5.1 Password change with expired token rejected with 401', res.status === 401);
  }

  {
    const res = await request('POST', '/api/auth/change-password', {
      current_password: 'SecurePassword@123',
      new_password: 'NewSecurePassword@123'
    }, { Authorization: `Bearer ${invalidToken}` });
    assert('5.2 Password change with invalid token rejected with 401', res.status === 401);
  }

  {
    const res = await request('POST', '/api/auth/change-password', {
      identifier: studentB.roll_number,
      current_password: 'SecurePassword@123',
      new_password: 'NewSecurePassword@123'
    }, { Authorization: `Bearer ${studentAToken}` });
    assert('5.3 Student A token attempting to change Student B password rejected with 403', res.status === 403);
  }

  {
    const res = await request('POST', '/api/auth/change-password', {
      identifier: studentA.roll_number,
      current_password: 'WrongCurrentPassword',
      new_password: 'NewSecurePassword@123'
    });
    assert('5.4 Password change with wrong current password rejected with 400', res.status === 400);
  }

  {
    const res = await request('POST', '/api/auth/change-password', {
      identifier: studentA.roll_number,
      current_password: 'SecurePassword@123',
      new_password: 'short'
    });
    assert('5.5 Password change with new password < 8 characters rejected with 400', res.status === 400);
  }

  {
    const res = await request('POST', '/api/auth/change-password', {
      current_password: 'SecurePassword@123',
      new_password: 'NewPassword@999',
      confirm_password: 'NewPassword@999'
    }, { Authorization: `Bearer ${studentAToken}` });
    assert('5.6 Valid password change for authenticated student succeeds with 200', res.status === 200);

    const updated = await Student.findById(studentA._id);
    const match = await bcrypt.compare('NewPassword@999', updated.password);
    assert('5.7 Updated password verified with bcrypt comparison', match === true);
  }

  console.log('\n============================================================');
  console.log('PHASE 6: PRODUCTION JWT / PROVISIONING FAIL-CLOSED AUDIT');
  console.log('============================================================');

  {
    const originalEnv = process.env.NODE_ENV;
    const originalJwt = process.env.JWT_SECRET;
    process.env.NODE_ENV = 'production';
    delete process.env.JWT_SECRET;

    let threw = false;
    try {
      getJwtSecret();
    } catch (e) {
      threw = true;
    }
    assert('6.1 Missing JWT_SECRET in production fails closed (throws fatal error)', threw === true);

    delete process.env.ADMIN_SECRET;
    const adminSec = getAdminSecret();
    assert('6.2 Missing ADMIN_SECRET in production fails closed (returns null, blocks provisioning)', adminSec === null);

    process.env.NODE_ENV = originalEnv;
    process.env.JWT_SECRET = originalJwt;
    process.env.ADMIN_SECRET = TEST_ADMIN_SECRET;
  }
}

async function teardown() {
  console.log('\nTearing down test server and in-memory database...');
  if (server) {
    server.close();
  }
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  if (mongod) {
    await mongod.stop();
  }
  console.log('Teardown complete.');
}

(async () => {
  try {
    await setup();
    await runTests();
    console.log('\n============================================================');
    console.log(`SECURITY TEST RESULTS: ${passedTests} / ${totalTests} PASSED (${failedTests} FAILED)`);
    console.log('============================================================');
    if (failedTests > 0) {
      process.exitCode = 1;
    }
  } catch (err) {
    console.error('Fatal Test Suite Error:', err);
    process.exitCode = 1;
  } finally {
    await teardown();
    process.exit(process.exitCode || 0);
  }
})();
