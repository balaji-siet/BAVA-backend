/**
 * SMART MESS - AUDIT PHASE REGRESSION TEST
 */

const assert = require("assert");
const mongoose = require("mongoose");
const { MongoMemoryServer } = require("mongodb-memory-server");
const Student = require("../src/models/Student");
const Supervisor = require("../src/models/Supervisor");
const Reservation = require("../src/models/Reservation");
const Attendance = require("../src/models/Attendance");
const Feedback = require("../src/models/Feedback");
const { getIndiaDateString } = require("../src/utils/dateUtils");
const authController = require("../src/controllers/authController");
const attendanceController = require("../src/controllers/attendanceController");
const nfcController = require("../src/controllers/nfcController");
const ratingsController = require("../src/controllers/ratingsController");
const feedbackController = require("../src/controllers/feedbackController");

let mongod;

function mockRes() {
  const res = {
    statusCode: 200,
    headers: {},
    data: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.data = payload;
      return this;
    },
    setHeader(k, v) {
      this.headers[k] = v;
      return this;
    },
    end() {
      return this;
    }
  };
  return res;
}

async function run() {
  console.log("============================================================");
  console.log("SMART MESS - AUDIT PHASE COMPREHENSIVE REGRESSION TEST");
  console.log("============================================================");

  mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  await mongoose.connect(uri);
  console.log("Connected to test database:", uri);

  let passed = 0;
  function pass(msg) {
    passed++;
    console.log("  [PASS] " + msg);
  }

  // 1. Setup test student
  const student = await Student.create({
    name: "Audit Student",
    roll_number: "25CY089",
    email: "audit.student@college.edu",
    phone: "9876543210",
    department: "CSE",
    password: "$2b$10$abcdefghijklmnopqrstuuABCDEFGHIJKLMNOPQRSTUVWXYZ12",
    status: "active"
  });

  // --- PART 1: Change Password Validation ---
  console.log("\n--- 1. Password Management Validation ---");
  {
    // A: Reject password with 7 chars
    const res = mockRes();
    await authController.changePassword(
      {
        userId: student._id,
        body: { current_password: "oldPassword", new_password: "1234567", confirm_password: "1234567" }
      },
      res
    );
    assert.strictEqual(res.statusCode, 400);
    assert.ok(res.data.error.includes("8 characters"));
    pass("changePassword rejects 7 character password");
  }

  {
    // B: Reject password with 0 chars / empty
    const res = mockRes();
    await authController.changePassword(
      {
        userId: student._id,
        body: { current_password: "oldPassword", new_password: "", confirm_password: "" }
      },
      res
    );
    assert.strictEqual(res.statusCode, 400);
    pass("changePassword rejects empty new password");
  }

  {
    // C: resetPassword rejects 7 chars
    const res = mockRes();
    await authController.resetPassword(
      {
        body: { reset_token: "dummy_token", new_password: "short", confirm_password: "short" }
      },
      res
    );
    assert.strictEqual(res.statusCode, 403);
    assert.ok(res.data.error.includes("disabled for security") || res.data.error.includes("Supervisor"));
    pass("resetPassword enforces security lockdown (HTTP 403)");
  }

  // --- PART 2: Attendance Controller CastError & Date Guard ---
  console.log("\n--- 2. Attendance Controller Resilience ---");
  {
    // A: Non-ObjectId student_id is rejected with 400 (not 500 CastError)
    const badRes = mockRes();
    await attendanceController.markAttendance(
      {
        userId: "sup_123",
        userRole: "supervisor",
        body: {
          student_id: "NON_OBJECT_ID_STRING",
          roll_number: "25CY089",
          meal_type: "breakfast"
        }
      },
      badRes
    );
    assert.strictEqual(badRes.statusCode, 400);

    // Legitimate supervisor marking saves attendance with IST date
    const res = mockRes();
    await attendanceController.markAttendance(
      {
        userId: "sup_123",
        userRole: "supervisor",
        body: {
          roll_number: "25CY089",
          meal_type: "breakfast"
        }
      },
      res
    );
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.record.roll_number, "25CY089");
    assert.strictEqual(res.data.record.attendance_date, getIndiaDateString());
    pass("markAttendance handles non-ObjectId gracefully without CastError and saves with IST date");
  }

  {
    // B: getStudentAttendance with non-ObjectId studentId must NOT throw 500 CastError
    const res = mockRes();
    await attendanceController.getStudentAttendance(
      {
        userId: "NON_OBJECT_ID_STRING",
        userRole: "student",
        userRoll: "25CY089",
        query: { roll_number: "25CY089" }
      },
      res
    );
    assert.strictEqual(res.statusCode, 200);
    assert.ok(Array.isArray(res.data));
    assert.strictEqual(res.data.length, 1);
    pass("getStudentAttendance handles non-ObjectId safely without CastError");
  }

  // --- PART 3: Waste Analytics Accuracy ---
  console.log("\n--- 3. Waste Analytics Calculations ---");
  {
    const today = getIndiaDateString();

    // Create a reservation where breakfast is false, lunch is true, dinner is true
    await Reservation.create({
      roll_number: "25CY089",
      reservation_date: today,
      breakfast: false,
      lunch: true,
      dinner: true
    });

    const res = mockRes();
    await nfcController.getWasteAnalytics({}, res);
    assert.strictEqual(res.statusCode, 200);
    // reserved_count must be 2 (lunch + dinner), NOT 1
    assert.strictEqual(res.data.reserved_count, 2);
    // actual_attendance is 1 (marked in Part 2)
    assert.strictEqual(res.data.actual_attendance, 1);
    assert.strictEqual(res.data.missed_meals, 1);
    assert.strictEqual(res.data.food_waste_percentage, 50);
    pass("getWasteAnalytics counts active meals accurately (2 meals) and calculates 50% waste");
  }

  // --- PART 4: Ratings & Feedback Resilience ---
  console.log("\n--- 4. Ratings & Feedback Controller ---");
  {
    const unauthRes = mockRes();
    await ratingsController.saveRating({
      userId: "NON_OBJECT_ID_STRING",
      userRole: "student",
      body: { meal_type: "breakfast", rating: 5, comment: "Excellent hot breakfast" }
    }, unauthRes);
    assert.strictEqual(unauthRes.statusCode, 404);
    pass("saveRating rejects unresolved identity with 404 (never creates UNKNOWN)");

    const res = mockRes();
    await ratingsController.saveRating({
      userId: student._id,
      userRole: "student",
      body: { meal_type: "breakfast", rating: 5, comment: "Excellent hot breakfast" }
    }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.data.rating.rating, 5);
    assert.strictEqual(res.data.rating.date, getIndiaDateString());
    pass("saveRating saves valid student rating and uses IST date");
  }

  {
    const res = mockRes();
    await ratingsController.getTodayRatings({
      userId: student._id,
      userRole: "student"
    }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.ok(Array.isArray(res.data));
    pass("getTodayRatings executes smoothly with IST date filter");
  }
  console.log("ALL AUDIT REGRESSION TESTS PASSED: " + passed + " / " + passed);
  console.log("============================================================");

  await mongoose.disconnect();
  await mongod.stop();
  process.exit(0);
}

run().catch(err => {
  console.error("Test execution failed:", err);
  if (mongod) mongod.stop();
  process.exit(1);
});
