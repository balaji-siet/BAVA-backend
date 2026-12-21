/**
 * Standalone, isolated 800-Student Concurrent Reservation Stress Test.
 * Uses an in-memory mocked Reservation store and mocked window check so it is
 * completely non-destructive and never touches production MongoDB.
 */
const assert = require('assert');
const Reservation = require('../models/Reservation');
const MealSettings = require('../models/MealSettings');
const reservationWindow = require('../utils/reservationWindow');
const reservationDeviceController = require('../controllers/reservationDeviceController');

const TOTAL_STUDENTS = 800;
const TEST_DATE = '2026-12-25';

function createMockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    }
  };
}

async function run() {
  console.log(`[STRESS TEST] Starting ${TOTAL_STUDENTS}-student concurrent reservation test (in-memory mock)...`);

  // In-memory store keyed by compound unique key: `${roll_number}::${reservation_date}`
  const store = new Map();
  let transientE11000Injected = 0;

  // Save originals
  const origFindOne = Reservation.findOne;
  const origFindOneAndUpdate = Reservation.findOneAndUpdate;
  const origCountDocuments = Reservation.countDocuments;
  const origSettingsFindOne = MealSettings.findOne;
  const origGetWindowStatus = reservationWindow.getReservationWindowStatus;
  const origValidateDevice = reservationDeviceController.validateStudentDeviceBinding;
  const origValidatePwd = reservationDeviceController.validateStudentMealPasswordIfProvided;

  try {
    // Mock window status to open for all 4 meals BEFORE requiring reservationController
    reservationWindow.getReservationWindowStatus = async () => ({
      allowed: true,
      code: 'OPEN',
      message: 'Window open',
      settings: {}
    });

    // Mock device/password binding checks BEFORE requiring reservationController
    reservationDeviceController.validateStudentDeviceBinding = async () => true;
    reservationDeviceController.validateStudentMealPasswordIfProvided = async () => true;

    const reservationController = require('../controllers/reservationController');

    // Mock MealSettings
    MealSettings.findOne = () => ({ lean: async () => null });

    // Mock Reservation.findOne
    Reservation.findOne = (query) => ({
      lean: async () => {
        const key = `${query.roll_number}::${query.reservation_date}`;
        const doc = store.get(key);
        return doc ? { ...doc } : null;
      }
    });

    // Mock Reservation.findOneAndUpdate with atomic upsert and simulated transient E11000 race
    Reservation.findOneAndUpdate = async (filter, update, options = {}) => {
      const key = `${filter.roll_number}::${filter.reservation_date}`;

      // Simulate transient E11000 on first 5 writes to prove retry logic works
      if (transientE11000Injected < 5 && !store.has(key)) {
        transientE11000Injected += 1;
        const err = new Error('Simulated E11000 duplicate key race');
        err.code = 11000;
        throw err;
      }

      const existing = store.get(key) || {
        roll_number: filter.roll_number,
        reservation_date: filter.reservation_date,
        breakfast: false,
        lunch: false,
        snacks: false,
        dinner: false
      };

      const nextDoc = { ...existing, ...(update.$set || {}) };
      if (options.upsert || store.has(key)) {
        store.set(key, nextDoc);
      }
      return { ...nextDoc };
    };

    // Mock Reservation.countDocuments
    Reservation.countDocuments = async (query) => {
      let count = 0;
      for (const doc of store.values()) {
        if (doc.reservation_date !== query.reservation_date) continue;
        if (query.breakfast === true && doc.breakfast !== true) continue;
        if (query.lunch === true && doc.lunch !== true) continue;
        if (query.snacks === true && doc.snacks !== true) continue;
        if (query.dinner === true && doc.dinner !== true) continue;
        count += 1;
      }
      return count;
    };

    const start = Date.now();

    // Launch all 800 unique student reservations simultaneously
    const tasks = Array.from({ length: TOTAL_STUDENTS }, (_, i) => {
      const rollNumber = `714024104${String(i + 1).padStart(3, '0')}`;
      const req = {
        userId: `mock-id-${i + 1}`,
        userRole: 'student',
        userRoll: rollNumber,
        headers: {},
        body: {
          date: TEST_DATE,
          roll_number: rollNumber,
          breakfast: true,
          lunch: true,
          snacks: true,
          dinner: true
        }
      };
      const res = createMockRes();
      return reservationController.saveReservations(req, res).then(() => ({ rollNumber, res }));
    });

    const results = await Promise.all(tasks);
    const elapsedMs = Date.now() - start;

    const succeeded = results.filter((r) => r.res.statusCode === 200).length;
    const failed = results.filter((r) => r.res.statusCode !== 200);

    const [breakfastCount, lunchCount, snacksCount, dinnerCount] = await Promise.all([
      Reservation.countDocuments({ reservation_date: TEST_DATE, breakfast: true }),
      Reservation.countDocuments({ reservation_date: TEST_DATE, lunch: true }),
      Reservation.countDocuments({ reservation_date: TEST_DATE, snacks: true }),
      Reservation.countDocuments({ reservation_date: TEST_DATE, dinner: true })
    ]);

    assert.strictEqual(succeeded, TOTAL_STUDENTS, `Expected ${TOTAL_STUDENTS} successes, got ${succeeded}`);
    assert.strictEqual(failed.length, 0, `Expected 0 failures, got ${failed.length}`);
    assert.strictEqual(store.size, TOTAL_STUDENTS, `Expected ${TOTAL_STUDENTS} unique records, got ${store.size}`);
    assert.strictEqual(breakfastCount, TOTAL_STUDENTS, `Expected Breakfast=${TOTAL_STUDENTS}, got ${breakfastCount}`);
    assert.strictEqual(lunchCount, TOTAL_STUDENTS, `Expected Lunch=${TOTAL_STUDENTS}, got ${lunchCount}`);
    assert.strictEqual(snacksCount, TOTAL_STUDENTS, `Expected Snacks=${TOTAL_STUDENTS}, got ${snacksCount}`);
    assert.strictEqual(dinnerCount, TOTAL_STUDENTS, `Expected Dinner=${TOTAL_STUDENTS}, got ${dinnerCount}`);

    console.log(`[PASS] ${succeeded}/${TOTAL_STUDENTS} succeeded in ${elapsedMs}ms (0 errors, ${transientE11000Injected} E11000 races safely retried)`);
    console.log(`[PASS] Unique records: ${store.size} (0 duplicates)`);
    console.log(`[PASS] Counts — Breakfast: ${breakfastCount}, Lunch: ${lunchCount}, Snacks: ${snacksCount}, Dinner: ${dinnerCount}`);
  } finally {
    // Restore originals
    Reservation.findOne = origFindOne;
    Reservation.findOneAndUpdate = origFindOneAndUpdate;
    Reservation.countDocuments = origCountDocuments;
    MealSettings.findOne = origSettingsFindOne;
    reservationWindow.getReservationWindowStatus = origGetWindowStatus;
    reservationDeviceController.validateStudentDeviceBinding = origValidateDevice;
    reservationDeviceController.validateStudentMealPasswordIfProvided = origValidatePwd;
  }
}

run().catch((err) => {
  console.error('[FAIL]', err);
  process.exit(1);
});
