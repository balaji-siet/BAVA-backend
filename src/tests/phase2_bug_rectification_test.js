/**
 * SMART MESS — PHASE 2 BUG RECTIFICATION & INTEGRATION TEST SUITE
 * 
 * Verifies:
 * BUG 1: Meal reservation & cancellation cutoff enforcement, timezone handling, midnight boundaries, invalid dates, authorization, concurrent requests
 * BUG 2: NFC attendance CSV export: supervisor authorization, formula injection protection, UTF-8 BOM, date filtering, empty reports
 * BUG 3: Sensitive backend operations: debug notification dual-lock, test supervisor demand barred, /debug/time protected, forgot/reset password security
 */

process.env.JWT_SECRET = process.env.JWT_SECRET || "test_isolated_jwt_secret_98765";
process.env.ADMIN_SECRET = process.env.ADMIN_SECRET || "test_isolated_admin_secret_43210";
const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const { getJwtSecret } = require("../middleware/auth");
const { sanitizeCsvCell } = require("../controllers/nfcController");
const { isValidDateString } = require("../controllers/reservationController");
const { getReservationWindowStatus } = require("../utils/reservationWindow");

// Isolated in-memory model stores for mock testing (Zero production DB access)
let mockReservations = [];
let mockAttendance = [];
let mockStudents = [
  { _id: "student_1", roll_number: "21IT001", name: "Alice", department: "IT", hostel_block: "A" },
  { _id: "student_2", roll_number: "21IT002", name: "Bob", department: "CSE", hostel_block: "B" }
];
let mockIdempotency = {};

// Mock Models
const Reservation = require("../models/Reservation");
Reservation.findOne = (query) => ({
  lean: async () => {
    return mockReservations.find(r => {
      if (query.roll_number && r.roll_number !== query.roll_number) return false;
      if (query.reservation_date && r.reservation_date !== query.reservation_date) return false;
      return true;
    }) || null;
  }
});

Reservation.findOneAndUpdate = async (filter, update, options) => {
  reservationMutationCount++;
  let doc = mockReservations.find(r => r.roll_number === filter.roll_number && r.reservation_date === filter.reservation_date);
  if (!doc) {
    doc = { roll_number: filter.roll_number, reservation_date: filter.reservation_date };
    mockReservations.push(doc);
  }
  if (update.$set) {
    Object.assign(doc, update.$set);
  }
  return JSON.parse(JSON.stringify(doc));
};

Reservation.countDocuments = async (query) => {
  return mockReservations.filter(r => {
    if (query.reservation_date && r.reservation_date !== query.reservation_date) return false;
    if (query.breakfast && !r.breakfast) return false;
    if (query.lunch && !r.lunch) return false;
    if (query.dinner && !r.dinner) return false;
    return true;
  }).length;
};

const Student = require("../models/Student");
Student.findById = (id) => ({
  select: () => ({
    lean: async () => mockStudents.find(s => s._id === id) || null
  })
});
Student.findOne = (query) => ({
  lean: async () => mockStudents.find(s => s.roll_number === query.roll_number) || null
});

const MealSettings = require("../models/MealSettings");
MealSettings.findOne = () => ({
  lean: async () => null // Uses DEFAULT_TIMINGS
});

let reservationMutationCount = 0;
const IdempotencyKey = require("../models/IdempotencyKey");
IdempotencyKey.findOne = (query) => ({
  lean: async () => {
    if (query.scopedKey) return mockIdempotency[query.scopedKey] ? JSON.parse(JSON.stringify(mockIdempotency[query.scopedKey])) : null;
    if (query.key) return Object.values(mockIdempotency).find(v => v.key === query.key) ? JSON.parse(JSON.stringify(Object.values(mockIdempotency).find(v => v.key === query.key))) : null;
    return null;
  }
});
IdempotencyKey.create = async (doc) => {
  if (mockIdempotency[doc.scopedKey]) {
    const err = new Error("E11000 duplicate key error collection");
    err.code = 11000;
    err.name = "MongoServerError";
    throw err;
  }
  mockIdempotency[doc.scopedKey] = JSON.parse(JSON.stringify(doc));
  return mockIdempotency[doc.scopedKey];
};
IdempotencyKey.updateOne = async (query, update) => {
  const item = mockIdempotency[query.scopedKey];
  if (item && update.$set) {
    Object.assign(item, update.$set);
  }
  return { modifiedCount: 1 };
};
IdempotencyKey.deleteOne = async (query) => {
  delete mockIdempotency[query.scopedKey];
  return { deletedCount: 1 };
};
IdempotencyKey.findOneAndUpdate = (query, update) => ({
  lean: async () => {
    const key = query.scopedKey || query.key;
    if (!mockIdempotency[key]) {
      mockIdempotency[key] = { ...(update.$set || update.$setOnInsert) };
    } else if (update.$set) {
      Object.assign(mockIdempotency[key], update.$set);
    }
    return JSON.parse(JSON.stringify(mockIdempotency[key]));
  }
});

const Attendance = require("../models/Attendance");
Attendance.find = (query) => ({
  sort: () => ({
    populate: () => ({
      lean: async () => {
        let results = [...mockAttendance];
        if (query.attendance_date) {
          if (typeof query.attendance_date === "string") {
            results = results.filter(a => a.attendance_date === query.attendance_date);
          } else if (query.attendance_date.$gte && query.attendance_date.$lte) {
            results = results.filter(a => a.attendance_date >= query.attendance_date.$gte && a.attendance_date <= query.attendance_date.$lte);
          } else if (query.attendance_date.$gte) {
            results = results.filter(a => a.attendance_date >= query.attendance_date.$gte);
          }
        }
        return results;
      }
    })
  })
});

const app = express();
app.use(express.json());
const router = require("../routes/api");
app.use("/api", router);

function makeRequest(port, method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: "127.0.0.1",
      port,
      path,
      method,
      headers: {
        ...headers,
        ...(body ? { "Content-Type": "application/json" } : {})
      }
    };

    const req = http.request(options, (res) => {
      let data = "";
      res.on("data", chunk => data += chunk);
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch (_) {}
        resolve({
          status: res.statusCode,
          headers: res.headers,
          data,
          json
        });
      });
    });

    req.on("error", reject);
    if (body) req.write(typeof body === "string" ? body : JSON.stringify(body));
    req.end();
  });
}

function mintToken(payload) {
  return jwt.sign(payload, getJwtSecret(), { algorithm: "HS256", expiresIn: "1h" });
}

// Tokens for testing
const studentToken = mintToken({ studentId: "student_1", rollNumber: "21IT001", role: "student" });
const student2Token = mintToken({ studentId: "student_2", rollNumber: "21IT002", role: "student" });
const supervisorToken = mintToken({ studentId: "sup_1", rollNumber: "SUP01", role: "supervisor" });

(async () => {
  console.log("============================================================");
  console.log("SMART MESS — PHASE 2 BUG RECTIFICATION REGRESSION SUITE");
  console.log("============================================================");

  const server = http.createServer(app);
  await new Promise(res => server.listen(0, "127.0.0.1", res));
  const port = server.address().port;
  console.log(`Isolated test server running on port ${port}\n`);

  let totalTests = 0;
  let passedTests = 0;

  function runTest(name, passed, detail = "") {
    totalTests++;
    if (passed) {
      console.log(`  [PASS] ${name}`);
      passedTests++;
    } else {
      console.error(`  [FAIL] ${name} ${detail}`);
      process.exit(1);
    }
  }

  try {
    // =========================================================================
    // BUG 1: MEAL RESERVATION & CANCELLATION CUTOFF ENFORCEMENT
    // =========================================================================
    console.log("--- BUG 1: Meal Reservation and Cancellation Cutoff ---");

    // Default timings:
    // Breakfast: 06:00 to 09:30
    // Lunch: 10:30 to 13:00
    // Dinner: 17:00 to 20:00

    // 1. Before cutoff: 11:30 AM (Lunch open)
    process.env.DEBUG_NOW_IST = "2026-10-16 11:30";
    let res = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-10-16",
      lunch: true
    });
    runTest("1.1 Before Cutoff: Reserving lunch at 11:30 allowed (HTTP 200)", res.status === 200 && res.json.message.includes("saved"));

    // 1.2 Exactly at cutoff: 13:00:00 (Inclusive cutoff boundary)
    process.env.DEBUG_NOW_IST = "2026-10-16 13:00";
    res = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-10-16",
      lunch: true
    });
    runTest("1.2 Exactly at Cutoff: Reserving lunch at 13:00:00 allowed (inclusive boundary, HTTP 200)", res.status === 200);

    // 1.3 After cutoff: 13:01:00 (Lunch closed)
    mockReservations = []; // Reset so lunch is not previously reserved
    process.env.DEBUG_NOW_IST = "2026-10-16 13:01";
    res = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-10-16",
      lunch: true
    });
    runTest("1.3 After Cutoff: Reserving lunch at 13:01 rejected with 403 RESERVATION_CLOSED", res.status === 403 && res.json.code === "RESERVATION_CLOSED");

    // 1.4 Bypass Attempt: Trying ?bypass=true after cutoff
    res = await makeRequest(port, "POST", "/api/reservations?bypass=true", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-10-16",
      lunch: true
    });
    runTest("1.4 Bypass Protection: Query parameter ?bypass=true does NOT bypass cutoff (HTTP 403)", res.status === 403 && res.json.code === "RESERVATION_CLOSED");

    // 1.5 Cancellation Before Cutoff: Dinner is 17:00-20:00. At 18:00, reserve dinner then cancel dinner
    process.env.DEBUG_NOW_IST = "2026-10-16 18:00";
    await makeRequest(port, "POST", "/api/reservations", { Authorization: `Bearer ${studentToken}` }, { date: "2026-10-16", dinner: true });
    res = await makeRequest(port, "POST", "/api/cancel-reservation", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-10-16",
      meal_type: "dinner"
    });
    runTest("1.5 Cancellation Before Cutoff: Cancelling dinner at 18:00 allowed (HTTP 200)", res.status === 200 && res.json.message.includes("cancelled"));

    // 1.6 Cancellation After Cutoff: At 20:05 (Dinner closed at 20:00)
    process.env.DEBUG_NOW_IST = "2026-10-16 20:05";
    // Student already had dinner reserved on an earlier setup; attempt to cancel at 20:05
    mockReservations = [{ roll_number: "21IT001", reservation_date: "2026-10-16", dinner: true }];
    res = await makeRequest(port, "POST", "/api/cancel-reservation", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-10-16",
      meal_type: "dinner"
    });
    runTest("1.6 Cancellation After Cutoff: Cancelling dinner after 20:00 rejected with 403", res.status === 403 && res.json.code === "RESERVATION_CLOSED");

    // 1.7 Cancellation via saveReservations (setting dinner: false after cutoff)
    res = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-10-16",
      dinner: false
    });
    runTest("1.7 Cancellation via saveReservations: Setting meal: false after cutoff rejected with 403", res.status === 403 && res.json.code === "RESERVATION_CLOSED");

    // 1.8 Partial updates to existing reservation:
    // Existing: { breakfast: true, lunch: false, dinner: true }
    // At 11:00 AM (breakfast closed at 09:30, lunch open 10:30-13:00):
    process.env.DEBUG_NOW_IST = "2026-10-16 11:00";
    mockReservations = [{ roll_number: "21IT001", reservation_date: "2026-10-16", breakfast: true, lunch: false, dinner: false }];
    // Updating lunch to true (open) while keeping breakfast true (already confirmed, unchanged)
    res = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-10-16",
      breakfast: true,
      lunch: true
    });
    runTest("1.8 Partial Update: Reserving open meal while retaining closed confirmed meal allowed (HTTP 200)", res.status === 200);

    // 1.9 Midnight boundary transition:
    // At 23:59:00 on 2026-10-16, Day 1 dinner is closed, but Day 2 breakfast opens at 06:00
    process.env.DEBUG_NOW_IST = "2026-10-16 23:59";
    res = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-10-16",
      dinner: true
    });
    runTest("1.9 Midnight Boundary: Previous day dinner closed at 23:59 (HTTP 403)", res.status === 403 && res.json.code === "RESERVATION_CLOSED");

    // 1.10 Invalid Dates rejected with 400 Bad Request
    assert.strictEqual(isValidDateString("2026-02-31"), false);
    assert.strictEqual(isValidDateString("invalid"), false);
    assert.strictEqual(isValidDateString("2026-13-01"), false);
    res = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`
    }, {
      date: "2026-02-31",
      lunch: true
    });
    runTest("1.10 Invalid Date: 2026-02-31 rejected with 400 Bad Request", res.status === 400 && res.json.code === "INVALID_DATE");

    // 1.11 Student Authorization: Student 1 cannot mutate Student 2's reservation
    res = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}` // Token is for 21IT001
    }, {
      date: "2026-10-16",
      roll_number: "21IT002", // Target is 21IT002
      lunch: true
    });
    runTest("1.11 Authorization: Student cannot modify reservations for another student (HTTP 403)", res.status === 403 && res.json.error.includes("Cannot modify"));

    // 1.12 Scoped Idempotency: Cross-Student Operation ID Isolation
    mockIdempotency = {};
    process.env.DEBUG_NOW_IST = "2026-10-16 11:00";
    const sharedOpId = "shared_op_id_unique_123";

    // Student 1 reserves with sharedOpId
    res = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": sharedOpId
    }, { date: "2026-10-16", lunch: true });
    runTest("1.12 Scoped Idempotency: Student 1 saves reservation with operation ID (HTTP 200)", res.status === 200 && res.json.reservation.roll_number === "21IT001");

    // Student 2 uses the exact same operation ID -> MUST be scoped to Student 2, NOT return Student 1 data
    const resStudent2 = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${student2Token}`,
      "x-operation-id": sharedOpId
    }, { date: "2026-10-16", lunch: true });
    runTest("1.12 Cross-Student Isolation: Student 2 using same op ID receives own record, NOT Student 1 (HTTP 200)",
      resStudent2.status === 200 && resStudent2.json.reservation.roll_number === "21IT002"
    );

    // 1.13 Payload Binding: Reject reuse of operation ID with mismatched payload
    const mismatchRes = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": sharedOpId
    }, { date: "2026-10-16", breakfast: true, lunch: false });
    runTest("1.13 Payload Binding: Reusing op ID with different payload rejected (HTTP 409 IDEMPOTENCY_PAYLOAD_MISMATCH)",
      mismatchRes.status === 409 && mismatchRes.json.code === "IDEMPOTENCY_PAYLOAD_MISMATCH"
    );

    // Reusing with identical payload returns cached result safely
    const identicalRes = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": sharedOpId
    }, { date: "2026-10-16", lunch: true });
    runTest("1.13 Replay Identity: Identical payload returns cached 200 response",
      identicalRes.status === 200 && identicalRes.json.reservation.roll_number === "21IT001"
    );

    // 1.14 Mutation Count Verification under Concurrent Duplicate Requests
    mockIdempotency = {};
    reservationMutationCount = 0;
    const concurrentOpId = "concurrent_op_race_999";
    const req1 = makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": concurrentOpId
    }, { date: "2026-10-16", lunch: true });
    const req2 = makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": concurrentOpId
    }, { date: "2026-10-16", lunch: true });

    const [cRes1, cRes2] = await Promise.all([req1, req2]);
    const validStatusCodes = (cRes1.status === 200 || cRes1.status === 409) && (cRes2.status === 200 || cRes2.status === 409);
    runTest("1.14 Mutation Count: Concurrent duplicate requests cause exactly 1 mutation (mutations = " + reservationMutationCount + ")",
      validStatusCodes && reservationMutationCount === 1
    );

    // 1.15 Cutoff Bypass Removal & Production Time Override Lockout
    process.env.NODE_ENV = "production";
    process.env.DEBUG_NOW_IST = "2026-10-16 11:00";
    const { getBusinessNow: prodGetBusinessNow } = require("../utils/reservationWindow");
    const prodNow = prodGetBusinessNow();
    const realNow = new Date();
    const timestampDiffMs = Math.abs(prodNow.getTime() - realNow.getTime());
    runTest("1.15 Production Time Integrity: Real timestamp returned (<5s diff), DEBUG_NOW_IST rejected in production",
      timestampDiffMs < 5000
    );
    process.env.NODE_ENV = "development";
    process.env.DEBUG_NOW_IST = "2026-10-16 11:00";

    // 1.16 SAVE vs CANCEL Collision Protection: Same operation ID across different op types
    const opIdSharedType = "type_cross_collision_test_999";
    const saveRes = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": opIdSharedType
    }, { date: "2026-10-16", lunch: true });
    runTest("1.16 SAVE/CANCEL Isolation: SAVE operation succeeds with opId (HTTP 200)",
      saveRes.status === 200 && saveRes.json.message.includes("saved")
    );

    // Same student reuses opIdSharedType for CANCEL
    const cancelRes = await makeRequest(port, "POST", "/api/cancel-reservation", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": opIdSharedType
    }, { date: "2026-10-16", meal_type: "lunch" });
    runTest("1.16 SAVE/CANCEL Isolation: CANCEL with same opId succeeds independently without returning SAVE cached response (HTTP 200)",
      cancelRes.status === 200 && cancelRes.json.message.includes("cancelled")
    );

    // Verify replay of SAVE still returns SAVE response
    const replaySave = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": opIdSharedType
    }, { date: "2026-10-16", lunch: true });
    runTest("1.16 Scoped Replay: SAVE replay returns cached SAVE response",
      replaySave.status === 200 && replaySave.json.message.includes("saved")
    );

    // 1.17 Fail-Closed Idempotency on Database Outage
    const originalFindOne = IdempotencyKey.findOne;
    const originalCreate = IdempotencyKey.create;
    const mutationsBeforeOutage = reservationMutationCount;

    // Simulate DB failure on idempotency lookup
    IdempotencyKey.findOne = () => { throw new Error("MongoNetworkError: connection timed out"); };
    const outageRes = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": "db_fail_test_1"
    }, { date: "2026-10-16", lunch: true });
    runTest("1.17 Fail-Closed: Lookup DB error returns HTTP 503 and halts mutation (mutations = " + (reservationMutationCount - mutationsBeforeOutage) + ")",
      outageRes.status === 503 && outageRes.json.code === "IDEMPOTENCY_UNAVAILABLE" && reservationMutationCount === mutationsBeforeOutage
    );

    // Simulate DB failure on idempotency lock creation
    IdempotencyKey.findOne = originalFindOne;
    IdempotencyKey.create = async () => { throw new Error("Disk full: cannot write journal"); };
    const lockFailRes = await makeRequest(port, "POST", "/api/reservations", {
      Authorization: `Bearer ${studentToken}`,
      "x-operation-id": "db_fail_test_2"
    }, { date: "2026-10-16", lunch: true });
    runTest("1.17 Fail-Closed: Lock creation error returns HTTP 503 and halts mutation (mutations = " + (reservationMutationCount - mutationsBeforeOutage) + ")",
      lockFailRes.status === 503 && lockFailRes.json.code === "IDEMPOTENCY_LOCK_FAILED" && reservationMutationCount === mutationsBeforeOutage
    );
    IdempotencyKey.create = originalCreate;

    // =========================================================================
    // BUG 2: NFC ATTENDANCE CSV EXPORT
    // =========================================================================
    console.log("\n--- BUG 2: NFC Attendance CSV Export ---");

    mockAttendance = [
      {
        attendance_date: "2026-10-16",
        roll_number: "21IT001",
        meal_type: "lunch",
        createdAt: "2026-10-16T12:30:00.000Z",
        student_id: {
          name: "=cmd|' /C calc'!A0",
          roll_number: "21IT001",
          department: "+IT-Dept",
          hostel_block: "@Admin"
        }
      },
      {
        attendance_date: "2026-10-16",
        roll_number: "21IT002",
        meal_type: "lunch",
        createdAt: "2026-10-16T12:35:00.000Z",
        student_id: {
          name: 'Bob "The Builder" Smith',
          roll_number: "-21IT002",
          department: "CSE",
          hostel_block: "B"
        }
      }
    ];

    // 2.1 Unauthenticated export rejected
    res = await makeRequest(port, "GET", "/api/nfc/reports/export");
    runTest("2.1 Authentication Gate: Unauthenticated export rejected with 401", res.status === 401);

    // 2.2 Student caller rejected
    res = await makeRequest(port, "GET", "/api/nfc/reports/export", {
      Authorization: `Bearer ${studentToken}`
    });
    runTest("2.2 Role Gate: Student caller rejected with 403 Forbidden", res.status === 403);

    // 2.3 Supervisor caller authorized via Bearer header
    res = await makeRequest(port, "GET", "/api/nfc/reports/export", {
      Authorization: `Bearer ${supervisorToken}`
    });
    runTest("2.3 Authorization: Supervisor authorized via Authorization: Bearer header (HTTP 200)", res.status === 200);

    // 2.4 Query-String JWT Rejection
    res = await makeRequest(port, "GET", `/api/nfc/reports/export?token=${supervisorToken}`);
    runTest("2.4 Query-String Rejection: JWT passed only in URL query string rejected (HTTP 401)", res.status === 401);

    // 2.5 Response Headers & UTF-8 BOM
    res = await makeRequest(port, "GET", "/api/nfc/reports/export", {
      Authorization: `Bearer ${supervisorToken}`
    });
    runTest("2.5 Content-Type Header: Sets text/csv; charset=utf-8", res.headers["content-type"].includes("text/csv"));
    runTest("2.5 Content-Disposition: Attachment header with .csv extension", res.headers["content-disposition"].includes("attachment") && res.headers["content-disposition"].includes(".csv"));
    runTest("2.5 UTF-8 BOM: CSV content starts with \uFEFF BOM for Excel compatibility", res.data.startsWith("\uFEFF"));

    // 2.6 Formula Injection Sanitization
    assert.strictEqual(sanitizeCsvCell("=cmd|' /C calc'!A0"), `"'=cmd|' /C calc'!A0"`);
    assert.strictEqual(sanitizeCsvCell("+919999999999"), `"'+919999999999"`);
    assert.strictEqual(sanitizeCsvCell("-50"), `"'-50"`);
    assert.strictEqual(sanitizeCsvCell("@admin"), `"'@admin"`);
    assert.strictEqual(sanitizeCsvCell('Bob "Chef"'), `"Bob ""Chef"""`);

    runTest("2.6 Formula Sanitization: Cells starting with =,+,-,@ prefixed with single quote in export",
      res.data.includes(`"'=cmd|`) && res.data.includes(`"'+IT-Dept`) && res.data.includes(`"'@Admin`)
    );

    // 2.7 Date & Mode Filter Validation
    res = await makeRequest(port, "GET", `/api/nfc/reports/export?date=2026-10-16`, {
      Authorization: `Bearer ${supervisorToken}`
    });
    runTest("2.7 Date Filter: Valid YYYY-MM-DD accepted (HTTP 200)", res.status === 200 && res.data.includes("2026-10-16"));

    res = await makeRequest(port, "GET", `/api/nfc/reports/export?date=2026-02-31`, {
      Authorization: `Bearer ${supervisorToken}`
    });
    runTest("2.7 Date Filter: Invalid calendar day (2026-02-31) rejected with 400 Bad Request", res.status === 400);

    res = await makeRequest(port, "GET", `/api/nfc/reports/export?date=2026-13-01`, {
      Authorization: `Bearer ${supervisorToken}`
    });
    runTest("2.7 Date Filter: Invalid calendar month (2026-13-01) rejected with 400 Bad Request", res.status === 400);

    res = await makeRequest(port, "GET", `/api/nfc/reports/export?startDate=2026-10-20&endDate=2026-10-10`, {
      Authorization: `Bearer ${supervisorToken}`
    });
    runTest("2.7 Date Filter: startDate > endDate rejected with 400 Bad Request", res.status === 400);

    res = await makeRequest(port, "GET", `/api/nfc/reports/export?mode=invalid_mode`, {
      Authorization: `Bearer ${supervisorToken}`
    });
    runTest("2.7 Mode Filter: Unsupported mode rejected with 400 Bad Request", res.status === 400);

    // 2.8 Header Injection Sanitization: Injected CR/LF in mode rejected with 400 Bad Request
    res = await makeRequest(port, "GET", `/api/nfc/reports/export?mode=daily%0D%0AX-Injected:bad`, {
      Authorization: `Bearer ${supervisorToken}`
    });
    runTest("2.8 Filename Sanitization: Injected CR/LF in mode rejected with 400 Bad Request", res.status === 400);

    // 2.9 Empty Report Handling
    mockAttendance = [];
    res = await makeRequest(port, "GET", `/api/nfc/reports/export?date=2026-10-01`, {
      Authorization: `Bearer ${supervisorToken}`
    });
    runTest("2.9 Empty Report: Returns 200 OK with valid CSV header row on zero records",
      res.status === 200 && res.data.includes("Date,Student Name,Roll Number")
    );

    // =========================================================================
    // BUG 3: SENSITIVE BACKEND OPERATIONS & ZERO LEAKAGE
    // =========================================================================
    console.log("\n--- BUG 3: Sensitive Backend Operations ---");

    // 3.1 /debug/trigger-notification: Barred in production
    process.env.NODE_ENV = "production";
    res = await makeRequest(port, "POST", "/api/debug/trigger-notification", {
      Authorization: `Bearer ${supervisorToken}`
    }, { mealType: "lunch" });
    runTest("3.1 Dual-Lock: /debug/trigger-notification barred in production (HTTP 403)", res.status === 403);

    // 3.2 /debug/trigger-notification: Barred in non-prod when flag is unset
    process.env.NODE_ENV = "development";
    process.env.ENABLE_DEBUG_NOTIFICATIONS = "false";
    res = await makeRequest(port, "POST", "/api/debug/trigger-notification", {
      Authorization: `Bearer ${supervisorToken}`
    }, { mealType: "lunch" });
    runTest("3.2 Dual-Lock: /debug/trigger-notification barred without ENABLE_DEBUG_NOTIFICATIONS=true (HTTP 403)", res.status === 403);

    // 3.3 /notifications/test-supervisor-demand: Barred in production
    process.env.NODE_ENV = "production";
    res = await makeRequest(port, "POST", "/api/notifications/test-supervisor-demand", {
      Authorization: `Bearer ${supervisorToken}`
    }, { mealType: "lunch" });
    runTest("3.3 Production Bar: /notifications/test-supervisor-demand barred in production (HTTP 403)", res.status === 403);

    // 3.4 /debug/time: Protected with verifyToken
    process.env.NODE_ENV = "development";
    res = await makeRequest(port, "GET", "/api/debug/time");
    runTest("3.4 Protection: /debug/time requires authentication (HTTP 401 without token)", res.status === 401);

    res = await makeRequest(port, "GET", "/api/debug/time", {
      Authorization: `Bearer ${studentToken}`
    });
    runTest("3.4 Authenticated /debug/time: Accessible to authenticated user in non-prod (HTTP 200)", res.status === 200 && res.json.currentTime);

    process.env.NODE_ENV = "production";
    res = await makeRequest(port, "GET", "/api/debug/time", {
      Authorization: `Bearer ${studentToken}`
    });
    runTest("3.4 Production Protection: /debug/time barred in production (HTTP 403)", res.status === 403);

    // 3.5 Forgot Password & Reset Password: Zero Token Leakage & Unverified Redemption Barred
    process.env.NODE_ENV = "development";
    res = await makeRequest(port, "POST", "/api/auth/forgot-password", {}, { identifier: "21IT001" });
    runTest("3.5 Forgot Password: Never returns reset token or secret (HTTP 200 with generic advisory)", res.status === 200 && !res.json.token && !res.json.resetToken);

    res = await makeRequest(port, "POST", "/api/auth/reset-password", {}, { token: "fake_token", newPassword: "NewPassword123!" });
    runTest("3.5 Reset Password: Unverified reset redemption strictly blocked (HTTP 400/403)", res.status === 400 || res.status === 403);

    console.log("\n============================================================");
    console.log(`ALL ${passedTests}/${totalTests} PHASE 2 INTEGRATION TESTS PASSED!`);
    console.log("============================================================\n");

  } finally {
    server.close();
  }
})();
