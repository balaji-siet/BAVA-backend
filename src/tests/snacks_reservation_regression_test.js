/**
 * SMART MESS - Snacks Reservation End-to-End Regression Test Suite
 * 
 * Tests:
 * 1. Database Schema & Backward Compatibility: legacy docs without `snacks` evaluate to false
 * 2. Snacks Reservation Creation & Persistence
 * 3. Snacks Reservation Cancellation
 * 4. Cutoff Timing Enforcement (13:00 - 15:00 window)
 * 5. Idempotency Key Scoping & Deduplication for Snacks
 * 6. Cross-Student Modification Authorization Protection
 * 7. Live Supervisor Counts Verification for Snacks
 * 8. Attendance & Meal Settings Integration with Snacks
 */

const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const Reservation = require('../models/Reservation');
const Student = require('../models/Student');
const MealSettings = require('../models/MealSettings');
const Attendance = require('../models/Attendance');
const IdempotencyKey = require('../models/IdempotencyKey');
const {
  saveReservations,
  cancelReservation,
  getReservationsByDate
} = require('../controllers/reservationController');
const {
  getReservationWindowStatus,
  resolveWindowBounds,
  DEFAULT_TIMINGS,
  MEALS
} = require('../utils/reservationWindow');
const { getTodayDateString } = require('../utils/dateUtils');

let mongoServer;
let passedCount = 0;
let failedCount = 0;

function assert(condition, testName) {
  if (condition) {
    console.log(`  [PASS] ${testName}`);
    passedCount++;
  } else {
    console.error(`  [FAIL] ${testName}`);
    failedCount++;
  }
}

function mockResponse() {
  const res = {};
  res.statusCode = 200;
  res.jsonData = null;
  res.status = function(code) {
    this.statusCode = code;
    return this;
  };
  res.json = function(data) {
    this.jsonData = data;
    return this;
  };
  return res;
}

async function runTests() {
  console.log('============================================================');
  console.log('SMART MESS — SNACKS RESERVATION REGRESSION SUITE');
  console.log('============================================================\n');

  mongoServer = await MongoMemoryServer.create();
  const uri = mongoServer.getUri();
  await mongoose.connect(uri);

  const unitDate = '2026-11-04';
  const testDate = getTodayDateString();

  try {
    // -------------------------------------------------------------
    // SUITE 1: Schema & Backward Compatibility
    // -------------------------------------------------------------
    console.log('--- SUITE 1: Schema & Backward Compatibility ---');

    assert(MEALS.includes('snacks'), "MEALS array includes 'snacks'");
    assert(DEFAULT_TIMINGS.snacks !== undefined, "DEFAULT_TIMINGS has 'snacks' configuration");
    assert(DEFAULT_TIMINGS.snacks.open_time === '13:00', "Default snacks open_time is 13:00");
    assert(DEFAULT_TIMINGS.snacks.close_time === '15:00', "Default snacks close_time is 15:00");

    // Insert legacy document directly using MongoDB driver (bypassing Mongoose defaults)
    const rawCollection = mongoose.connection.collection('reservations');
    await rawCollection.insertOne({
      roll_number: 'LEGACY_STUDENT_001',
      reservation_date: testDate,
      breakfast: true,
      lunch: true,
      dinner: false
      // snacks field intentionally omitted
    });

    const legacyDoc = await Reservation.findOne({ roll_number: 'LEGACY_STUDENT_001' }).lean();
    assert(legacyDoc !== null, 'Legacy document fetched successfully');
    assert(legacyDoc.breakfast === true, 'Legacy document breakfast is true');
    assert(Boolean(legacyDoc.snacks) === false, 'Legacy document snacks evaluates safely to false when field was omitted');

    // -------------------------------------------------------------
    // SUITE 2: Snacks Window Resolution & Cutoff Enforcement
    // -------------------------------------------------------------
    console.log('\n--- SUITE 2: Snacks Window Resolution & Cutoff Enforcement ---');

    const openTimeIST = new Date(Date.UTC(2026, 10, 4, 8, 30, 0, 0)); // 14:00 IST (within 13:00-15:00)
    const statusOpen = await getReservationWindowStatus('snacks', unitDate, openTimeIST);
    assert(statusOpen.allowed === true, 'Snacks window is OPEN at 14:00 IST');

    const closedEarlyIST = new Date(Date.UTC(2026, 10, 4, 6, 30, 0, 0)); // 12:00 IST (before 13:00)
    const statusEarly = await getReservationWindowStatus('snacks', unitDate, closedEarlyIST);
    assert(statusEarly.allowed === false, 'Snacks window is NOT OPEN at 12:00 IST (before 13:00)');
    assert(statusEarly.code === 'RESERVATION_NOT_OPEN', 'Early window error code is RESERVATION_NOT_OPEN');

    const closedLateIST = new Date(Date.UTC(2026, 10, 4, 10, 0, 0, 0)); // 15:30 IST (after 15:00)
    const statusLate = await getReservationWindowStatus('snacks', unitDate, closedLateIST);
    assert(statusLate.allowed === false, 'Snacks window is CLOSED at 15:30 IST (after 15:00 cutoff)');
    assert(statusLate.code === 'RESERVATION_CLOSED', 'Cutoff error code is RESERVATION_CLOSED');

    // -------------------------------------------------------------
    // SUITE 3: Snacks Reservation Creation & Cancellation via Controller
    // -------------------------------------------------------------
    console.log('\n--- SUITE 3: Snacks Reservation & Cancellation Lifecycle ---');

    // Create a student in DB
    const studentA = await Student.create({
      name: 'Alice Student',
      roll_number: '2026CS101',
      email: 'alice.snacks@test.com',
      password: 'HashedPassword123!',
      phone: '9876543210',
      department: 'Computer Science',
      hostel_block: 'Block A',
      status: 'active'
    });

    // Ensure window is open for testDate
    await MealSettings.findOneAndUpdate(
      { date: testDate },
      {
        date: testDate,
        breakfast: { open_time: '00:00', close_time: '23:59', enabled: true },
        lunch: { open_time: '00:00', close_time: '23:59', enabled: true },
        snacks: { open_time: '00:00', close_time: '23:59', enabled: true },
        dinner: { open_time: '00:00', close_time: '23:59', enabled: true }
      },
      { upsert: true }
    );

    // Save snacks reservation
    const reqSave = {
      userId: studentA._id,
      userRoll: studentA.roll_number,
      userRole: 'student',
      headers: { 'x-operation-id': 'op-snacks-save-01' },
      body: {
        date: testDate,
        snacks: true,
        roll_number: studentA.roll_number
      }
    };
    const resSave = mockResponse();
    await saveReservations(reqSave, resSave);

    assert(resSave.statusCode === 200, 'Snacks reservation HTTP status is 200');
    assert(resSave.jsonData?.reservation?.snacks === true, 'Snacks reservation returned snacks=true');

    // Verify persisted in DB
    const persisted = await Reservation.findOne({ roll_number: studentA.roll_number, reservation_date: testDate });
    assert(persisted !== null, 'Reservation document exists in MongoDB');
    assert(persisted.snacks === true, 'MongoDB document has snacks=true');

    // Read reservations via getReservationsByDate
    const reqGet = {
      userId: studentA._id,
      userRoll: studentA.roll_number,
      userRole: 'student',
      query: { date: testDate }
    };
    const resGet = mockResponse();
    await getReservationsByDate(reqGet, resGet);

    assert(resGet.statusCode === 200, 'getReservationsByDate status 200');
    assert(resGet.jsonData.reservations.snacks === true, 'getReservationsByDate returns snacks=true');
    assert(resGet.jsonData.windows.snacks !== undefined, 'getReservationsByDate returns snacks window status');

    // Cancel snacks reservation specifically
    const reqCancel = {
      userId: studentA._id,
      userRoll: studentA.roll_number,
      userRole: 'student',
      headers: { 'x-operation-id': 'op-snacks-cancel-01' },
      body: {
        date: testDate,
        meal_type: 'snacks',
        roll_number: studentA.roll_number
      }
    };
    const resCancel = mockResponse();
    await cancelReservation(reqCancel, resCancel);

    assert(resCancel.statusCode === 200, 'Snacks cancellation HTTP status is 200');
    assert(resCancel.jsonData?.reservation?.snacks === false, 'Snacks reservation returned snacks=false');

    const afterCancel = await Reservation.findOne({ roll_number: studentA.roll_number, reservation_date: testDate });
    assert(afterCancel.snacks === false, 'MongoDB document updated to snacks=false after cancellation');

    // -------------------------------------------------------------
    // SUITE 4: Idempotency Key Scoping for Snacks
    // -------------------------------------------------------------
    console.log('\n--- SUITE 4: Idempotency Key Scoping for Snacks ---');

    // Re-reserve snacks with an operation ID
    const opKey = 'idem-snacks-key-999';
    const reqIdem1 = {
      userId: studentA._id,
      userRoll: studentA.roll_number,
      userRole: 'student',
      headers: { 'x-operation-id': opKey },
      body: {
        date: testDate,
        snacks: true,
        roll_number: studentA.roll_number
      }
    };
    const resIdem1 = mockResponse();
    await saveReservations(reqIdem1, resIdem1);
    assert(resIdem1.statusCode === 200, 'Initial request with idempotency key succeeded with 200');

    // Replay identical request with same operation ID
    const resIdem2 = mockResponse();
    await saveReservations(reqIdem1, resIdem2);
    assert(resIdem2.statusCode === 200, 'Replayed request returns cached 200');
    assert(resIdem2.jsonData?.reservation?.snacks === true, 'Replayed response returns identical cached reservation');

    // Replay with mismatched payload on same key -> should fail with 409
    const reqIdemMismatch = {
      userId: studentA._id,
      userRoll: studentA.roll_number,
      userRole: 'student',
      headers: { 'x-operation-id': opKey },
      body: {
        date: testDate,
        snacks: false, // Different payload!
        roll_number: studentA.roll_number
      }
    };
    const resIdemMismatch = mockResponse();
    await saveReservations(reqIdemMismatch, resIdemMismatch);
    assert(resIdemMismatch.statusCode === 409, 'Replay with mismatched payload rejected with 409 Conflict');

    // -------------------------------------------------------------
    // SUITE 5: Cross-Student Authorization Security
    // -------------------------------------------------------------
    console.log('\n--- SUITE 5: Cross-Student Authorization Security ---');

    const reqCrossStudent = {
      userId: studentA._id,
      userRoll: studentA.roll_number,
      userRole: 'student',
      headers: {},
      body: {
        date: testDate,
        snacks: true,
        roll_number: 'VICTIM_STUDENT_999' // Attempting to modify another student!
      }
    };
    const resCrossStudent = mockResponse();
    await saveReservations(reqCrossStudent, resCrossStudent);
    assert(resCrossStudent.statusCode === 403, 'Cross-student Snacks modification rejected with 403 Forbidden');

    // -------------------------------------------------------------
    // SUITE 6: Supervisor Counts & Attendance Integration
    // -------------------------------------------------------------
    console.log('\n--- SUITE 6: Supervisor Counts & Attendance Integration ---');

    // Register second student and book snacks
    const studentB = await Student.create({
      name: 'Bob Student',
      roll_number: '2026CS102',
      email: 'bob.snacks@test.com',
      password: 'HashedPassword123!',
      phone: '9876543211',
      department: 'Mechanical',
      hostel_block: 'Block B',
      status: 'active'
    });

    await Reservation.create({
      roll_number: studentB.roll_number,
      reservation_date: testDate,
      breakfast: false,
      lunch: false,
      snacks: true,
      dinner: false
    });

    const snacksCount = await Reservation.countDocuments({ reservation_date: testDate, snacks: true });
    assert(snacksCount === 2, `Accurate snacks reservation count: expected 2, got ${snacksCount}`);

    // Mark Snacks attendance in Attendance collection
    const attRecord = await Attendance.create({
      student_id: studentA._id,
      roll_number: studentA.roll_number,
      meal_type: 'snacks',
      attendance_date: testDate,
      attendance_status: 'present',
      verification_method: 'nfc'
    });

    assert(attRecord.meal_type === 'snacks', 'Attendance record created with meal_type=snacks');

    const snacksAttCount = await Attendance.countDocuments({
      attendance_date: testDate,
      meal_type: 'snacks',
      attendance_status: 'present'
    });
    assert(snacksAttCount === 1, `Accurate snacks attendance count: expected 1, got ${snacksAttCount}`);

  } catch (err) {
    console.error('Unhandled test error:', err);
    failedCount++;
  } finally {
    await mongoose.disconnect();
    await mongoServer.stop();
  }

  console.log('\n============================================================');
  console.log(`SNACKS REGRESSION RESULTS: ${passedCount} PASSED | ${failedCount} FAILED`);
  console.log('============================================================');

  if (failedCount > 0) {
    process.exit(1);
  }
}

runTests();
