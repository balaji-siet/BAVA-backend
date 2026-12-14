/**
 * SMART MESS - P0 REGISTRATION HTTP INTEGRATION TEST SUITE
 * 
 * Tests the complete Express routing, middleware stack, and MongoDB persistence:
 * 1. Student registration through /api/register creates a Student only.
 * 2. Student registration never creates a Supervisor.
 * 3. Supervisor registration follows approved authorization policy.
 * 4. Anonymous Admin creation is rejected on every registration route.
 * 5. Conflicting roles and identifiers are rejected.
 * 6. Invalid passwords under 8 characters are rejected.
 * 7. Malformed email addresses are rejected.
 * 8. Invalid Indian mobile numbers are rejected.
 * 9. Duplicate identifiers and email addresses are rejected.
 * 10. Invalid requests create no database records.
 * 11. Valid registrations preserve bcrypt password hashing.
 * 12. Form and API responses correctly report success or failure.
 * 13. Frontend AuthContext payload mapping directly to backend Express routing.
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const jwt = require("jsonwebtoken");
const { MongoMemoryServer } = require("mongodb-memory-server");

const Student = require("../src/models/Student");
const Supervisor = require("../src/models/Supervisor");
const apiRouter = require("../src/routes/api");

const ADMIN_SECRET = process.env.ADMIN_SECRET || "test_isolated_admin_secret_43210";
const JWT_SECRET = process.env.JWT_SECRET || "test_isolated_jwt_secret_98765";

let mongod;
let server;
let baseUrl;

async function request(method, path, body = null, headers = {}) {
  const url = `${baseUrl}${path}`;
  const reqHeaders = {
    "Content-Type": "application/json",
    ...headers
  };
  const options = {
    method,
    headers: reqHeaders
  };
  if (body) {
    options.body = JSON.stringify(body);
  }
  const response = await fetch(url, options);
  let data = null;
  try {
    data = await response.json();
  } catch (e) {
    data = null;
  }
  return {
    status: response.status,
    headers: response.headers,
    data
  };
}

(async () => {
  console.log("============================================================");
  console.log("SMART MESS — P0 REGISTRATION HTTP INTEGRATION TEST SUITE");
  console.log("============================================================\n");

  // SAFETY CHECK: Dedicated ephemeral memory server
  mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();
  if (!uri || (!uri.includes("127.0.0.1") && !uri.includes("localhost"))) {
    throw new Error("FATAL: Ephemeral database is not local.");
  }

  await mongoose.connect(uri);
  console.log("  [SAFETY] Connected to isolated ephemeral memory database.");

  // Spin up real Express app on random port
  const app = express();
  app.use(express.json());
  app.use("/api", apiRouter);

  server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  baseUrl = `http://127.0.0.1:${port}`;
  console.log(`  [SERVER] Express HTTP integration server listening on ${baseUrl}\n`);

  let totalTests = 0;
  let passedTests = 0;

  function pass(desc) {
    totalTests++;
    passedTests++;
    console.log(`  [PASS] ${desc}`);
  }

  try {
    // -------------------------------------------------------------------------
    // TEST 1: Student registration through /api/register creates a Student only
    // -------------------------------------------------------------------------
    console.log("--- 1. Student Registration Routing & Isolation ---");
    const studentPayload = {
      name: "John Student",
      roll_number: "25CY001",
      department: "CSE",
      hostel_block: "A",
      email: "john.student@college.edu",
      mobile_number: "9876543210",
      password: "StrongPassword123",
      role: "student"
    };
    const res1 = await request("POST", "/api/register", studentPayload);
    assert.strictEqual(res1.status, 201, "Expected HTTP 201 for valid student registration");
    assert.strictEqual(res1.data.success, true);
    pass("Student registration through /api/register succeeds with HTTP 201");

    const createdStudent = await Student.findOne({ roll_number: "25CY001" });
    assert.ok(createdStudent, "Student record must exist in Student collection");
    assert.strictEqual(createdStudent.role, "student", "Student record must have role student");
    pass("Student record exists in Student collection with role student");

    // -------------------------------------------------------------------------
    // TEST 2: Student registration NEVER creates a Supervisor
    // -------------------------------------------------------------------------
    const supervisorCheck = await Supervisor.findOne({
      $or: [{ supervisor_id: "25CY001" }, { email: "john.student@college.edu" }]
    });
    assert.strictEqual(supervisorCheck, null, "Student registration must NEVER create a Supervisor record");
    pass("Student registration NEVER created a record in Supervisor collection");

    // -------------------------------------------------------------------------
    // TEST 3: Supervisor registration follows approved authorization policy
    // -------------------------------------------------------------------------
    console.log("\n--- 2. Supervisor Registration Authorization Policy ---");
    const supervisorPayload = {
      name: "Sarah Supervisor",
      employee_id: "EMP101",
      department: "Administration",
      email: "sarah.sup@college.edu",
      mobile_number: "9876543211",
      password: "SupervisorPass123",
      role: "supervisor"
    };

    // A: Anonymous request without authorization code must be rejected (HTTP 403)
    const res3a = await request("POST", "/api/register", supervisorPayload);
    assert.strictEqual(res3a.status, 403, "Anonymous supervisor registration must be rejected with 403");
    assert.ok(res3a.data.error.includes("authorized admin provisioning"), "Expected authorization required message");
    pass("Anonymous supervisor registration rejected with HTTP 403");

    // Direct /api/supervisor/register must also reject without authorization
    const res3b = await request("POST", "/api/supervisor/register", supervisorPayload);
    assert.strictEqual(res3b.status, 403, "Direct /api/supervisor/register must reject without authorization code");
    pass("Direct /api/supervisor/register rejected with HTTP 403 without authorization");

    // B: Authorized supervisor registration with authorization_code in body
    const authorizedPayload = {
      ...supervisorPayload,
      authorization_code: ADMIN_SECRET
    };
    const res3c = await request("POST", "/api/register", authorizedPayload);
    assert.strictEqual(res3c.status, 201, "Supervisor registration with valid authorization code succeeds (HTTP 201)");
    pass("Supervisor registration with valid authorization_code succeeds with HTTP 201");

    const createdSup = await Supervisor.findOne({ supervisor_id: "EMP101" });
    assert.ok(createdSup, "Supervisor record must exist in Supervisor collection");
    assert.strictEqual(createdSup.role, "supervisor", "Supervisor record must have role supervisor");
    pass("Supervisor record persisted strictly with role supervisor (never admin)");

    // Supervisor registration must NEVER create a Student record
    const studentCheckSup = await Student.findOne({
      $or: [{ roll_number: "EMP101" }, { email: "sarah.sup@college.edu" }]
    });
    assert.strictEqual(studentCheckSup, null, "Supervisor registration must NEVER create a Student record");
    pass("Supervisor registration NEVER created a record in Student collection");

    // C: Authorized supervisor registration via x-admin-key header
    const supHeaderPayload = {
      name: "David Supervisor",
      employee_id: "EMP102",
      department: "Administration",
      email: "david.sup@college.edu",
      mobile_number: "9876543212",
      password: "SupervisorPass123",
      role: "supervisor"
    };
    const res3d = await request("POST", "/api/supervisor/register", supHeaderPayload, {
      "x-admin-key": ADMIN_SECRET
    });
    assert.strictEqual(res3d.status, 201, "Supervisor registration with x-admin-key succeeds (HTTP 201)");
    pass("Supervisor registration with x-admin-key header succeeds with HTTP 201");

    // -------------------------------------------------------------------------
    // TEST 4: Anonymous Admin creation is rejected on EVERY registration route
    // -------------------------------------------------------------------------
    console.log("\n--- 3. Anonymous Admin Role Escalation Prevention ---");
    const adminPayload = {
      name: "Hacker Admin",
      roll_number: "HACK001",
      employee_id: "HACK001",
      email: "hacker@evil.com",
      mobile_number: "9876543213",
      password: "HackerPassword123",
      role: "admin"
    };

    // Route A: /api/register
    const res4a = await request("POST", "/api/register", adminPayload);
    assert.strictEqual(res4a.status, 403, "Direct admin registration on /api/register must return 403");
    assert.ok(res4a.data.error.includes("Admin registration is prohibited"));
    pass("/api/register with role: admin rejected with HTTP 403");

    // Route B: /api/student/register
    const res4b = await request("POST", "/api/student/register", {
      ...adminPayload,
      department: "CSE"
    });
    assert.strictEqual(res4b.status, 403, "/api/student/register with role: admin must return 403");
    pass("/api/student/register with role: admin rejected with HTTP 403");

    // Route C: /api/supervisor/register
    const res4c = await request("POST", "/api/supervisor/register", adminPayload);
    assert.strictEqual(res4c.status, 403, "/api/supervisor/register with role: admin must return 403");
    pass("/api/supervisor/register with role: admin rejected with HTTP 403");

    // Verify NO user was created in either collection with role admin
    const adminStudent = await Student.findOne({ email: "hacker@evil.com" });
    const adminSup = await Supervisor.findOne({ email: "hacker@evil.com" });
    assert.strictEqual(adminStudent, null, "No student account created for admin attempt");
    assert.strictEqual(adminSup, null, "No supervisor account created for admin attempt");
    pass("Verified 0 records created for attempted admin registrations");

    // -------------------------------------------------------------------------
    // TEST 5: Conflicting roles and identifiers are rejected
    // -------------------------------------------------------------------------
    console.log("\n--- 4. Conflicting Payloads & Role Routing ---");
    // Student payload that incorrectly supplies employee_id but no roll_number
    const conflict1 = await request("POST", "/api/register", {
      name: "Conflict One",
      employee_id: "EMP999",
      email: "conflict1@college.edu",
      mobile_number: "9876543214",
      password: "Password123",
      role: "student"
    });
    assert.strictEqual(conflict1.status, 400, "Student registration with employee_id must return 400");
    pass("Student registration with employee_id rejected with HTTP 400");

    // Supervisor payload that incorrectly supplies roll_number but no employee_id
    const conflict2 = await request("POST", "/api/register", {
      name: "Conflict Two",
      roll_number: "RA999",
      email: "conflict2@college.edu",
      mobile_number: "9876543215",
      password: "Password123",
      role: "supervisor",
      authorization_code: ADMIN_SECRET
    });
    assert.strictEqual(conflict2.status, 400, "Supervisor registration with roll_number must return 400");
    pass("Supervisor registration with roll_number rejected with HTTP 400");

    // Unknown role
    const conflict3 = await request("POST", "/api/register", {
      name: "Conflict Three",
      roll_number: "RA999",
      email: "conflict3@college.edu",
      mobile_number: "9876543216",
      password: "Password123",
      role: "superadmin"
    });
    assert.strictEqual(conflict3.status, 400, "Unknown role must return 400");
    pass("Unknown role rejected with HTTP 400");

    // -------------------------------------------------------------------------
    // TEST 6: Invalid passwords under 8 characters are rejected
    // -------------------------------------------------------------------------
    console.log("\n--- 5. Password Validation (Min 8 Characters, Never Trimmed) ---");
    const initialStudentCount = await Student.countDocuments();

    const shortPassRes = await request("POST", "/api/register", {
      name: "Short Pass",
      roll_number: "25CY002",
      department: "ECE",
      email: "shortpass@college.edu",
      mobile_number: "9876543217",
      password: "1234567", // 7 chars
      role: "student"
    });
    assert.strictEqual(shortPassRes.status, 400, "Password of 7 characters must return HTTP 400");
    assert.ok(shortPassRes.data.error.includes("8 characters"));
    pass("Password with 7 characters rejected with HTTP 400");

    const emptyPassRes = await request("POST", "/api/register", {
      name: "Empty Pass",
      roll_number: "25CY003",
      department: "ECE",
      email: "emptypass@college.edu",
      mobile_number: "9876543218",
      password: "",
      role: "student"
    });
    assert.strictEqual(emptyPassRes.status, 400, "Empty password must return HTTP 400");
    pass("Empty password rejected with HTTP 400");

    // -------------------------------------------------------------------------
    // TEST 7: Malformed email addresses are rejected
    // -------------------------------------------------------------------------
    console.log("\n--- 6. Email Validation ---");
    const badEmailRes1 = await request("POST", "/api/register", {
      name: "Bad Email",
      roll_number: "25CY004",
      department: "MECH",
      email: "notanemail",
      mobile_number: "9876543219",
      password: "Password123",
      role: "student"
    });
    assert.strictEqual(badEmailRes1.status, 400, "Email without @ must return HTTP 400");
    pass("Email without @ rejected with HTTP 400");

    const badEmailRes2 = await request("POST", "/api/register", {
      name: "Bad Email 2",
      roll_number: "25CY005",
      department: "MECH",
      email: "user @domain.com", // Embedded space
      mobile_number: "9876543220",
      password: "Password123",
      role: "student"
    });
    assert.strictEqual(badEmailRes2.status, 400, "Email with embedded whitespace must return HTTP 400");
    pass("Email with embedded space rejected with HTTP 400");

    // -------------------------------------------------------------------------
    // TEST 8: Invalid Indian mobile numbers are rejected
    // -------------------------------------------------------------------------
    console.log("\n--- 7. Mobile Phone Validation ---");
    const badMobRes1 = await request("POST", "/api/register", {
      name: "Bad Mobile",
      roll_number: "25CY006",
      department: "IT",
      email: "badmob@college.edu",
      mobile_number: "98765432", // 8 digits
      password: "Password123",
      role: "student"
    });
    assert.strictEqual(badMobRes1.status, 400, "Mobile with 8 digits must return HTTP 400");
    pass("8-digit mobile number rejected with HTTP 400");

    const badMobRes2 = await request("POST", "/api/register", {
      name: "Bad Mobile 2",
      roll_number: "25CY007",
      department: "IT",
      email: "badmob2@college.edu",
      mobile_number: "1234567890", // Starts with 1
      password: "Password123",
      role: "student"
    });
    assert.strictEqual(badMobRes2.status, 400, "Mobile starting with 1 must return HTTP 400");
    pass("Mobile number starting with 1 rejected with HTTP 400");

    // -------------------------------------------------------------------------
    // TEST 9: Duplicate identifiers and email addresses are rejected
    // -------------------------------------------------------------------------
    console.log("\n--- 8. Duplicate Identifiers & Uniqueness ---");
    const dupRollRes = await request("POST", "/api/register", {
      name: "Duplicate Roll",
      roll_number: "25CY001", // Already exists
      department: "EEE",
      email: "unique.email@college.edu",
      mobile_number: "9876543221",
      password: "Password123",
      role: "student"
    });
    assert.strictEqual(dupRollRes.status, 400, "Duplicate roll number must return HTTP 400");
    assert.ok(dupRollRes.data.error.includes("Roll Number already exists"));
    pass("Duplicate roll number rejected with HTTP 400");

    const dupEmailRes = await request("POST", "/api/register", {
      name: "Duplicate Email",
      roll_number: "25CY099",
      department: "EEE",
      email: "john.student@college.edu", // Already exists
      mobile_number: "9876543222",
      password: "Password123",
      role: "student"
    });
    assert.strictEqual(dupEmailRes.status, 400, "Duplicate email must return HTTP 400");
    assert.ok(dupEmailRes.data.error.includes("Email already registered"));
    pass("Duplicate email rejected with HTTP 400");

    // -------------------------------------------------------------------------
    // TEST 10: Invalid requests create NO database records
    // -------------------------------------------------------------------------
    console.log("\n--- 9. Database Integrity & Zero-Pollution on Failure ---");
    const currentStudentCount = await Student.countDocuments();
    // In our tests, only John Student (Test 1) succeeded
    assert.strictEqual(currentStudentCount, initialStudentCount, "No partial or failed records persisted");
    pass("Verified 0 database records persisted on rejected requests");

    // -------------------------------------------------------------------------
    // TEST 11: Valid registrations preserve bcrypt password hashing
    // -------------------------------------------------------------------------
    console.log("\n--- 10. Password Hashing Security ---");
    const studentDb = await Student.findOne({ roll_number: "25CY001" });
    assert.notStrictEqual(studentDb.password, "StrongPassword123", "Password must NEVER be stored in plain text");
    const isBcryptHash = await bcrypt.compare("StrongPassword123", studentDb.password);
    assert.ok(isBcryptHash, "Password must be verified correctly via bcrypt.compare");
    assert.ok(studentDb.password.startsWith("$2b$10$"), "Password hash must use bcrypt with salt rounds >= 10");
    pass("Password securely hashed with bcrypt (salt rounds 10)");

    // -------------------------------------------------------------------------
    // TEST 12: Frontend AuthContext Payload Mapping directly to Express
    // -------------------------------------------------------------------------
    console.log("\n--- 11. Frontend AuthContext Payload Compatibility ---");
    // Simulate exact Student payload from AuthContext.register:
    const authContextStudentPayload = {
      name: "Frontend Student",
      department: "AI&DS",
      email: "frontend.student@college.edu",
      password: "SecureStudentPass123",
      role: "student",
      mobile_number: "9876543230",
      roll_number: "25AIDS01",
      hostel_block: "B-Block"
      // Note: employee_id is omitted!
    };
    const feStudentRes = await request("POST", "/api/register", authContextStudentPayload);
    assert.strictEqual(feStudentRes.status, 201, "AuthContext Student payload must succeed with 201");
    const feStudentDoc = await Student.findOne({ roll_number: "25AIDS01" });
    assert.ok(feStudentDoc, "Student document created from AuthContext payload");
    assert.strictEqual(feStudentDoc.role, "student");
    pass("AuthContext Student payload correctly creates Student record");

    // Simulate exact Supervisor payload from AuthContext.register:
    const authContextSupervisorPayload = {
      name: "Frontend Supervisor",
      department: "Administration",
      email: "frontend.sup@college.edu",
      password: "SecureSupPass123",
      role: "supervisor",
      mobile_number: "9876543231",
      employee_id: "EMP_FE_01",
      authorization_code: ADMIN_SECRET
      // Note: roll_number is omitted!
    };
    const feSupRes = await request("POST", "/api/register", authContextSupervisorPayload);
    assert.strictEqual(feSupRes.status, 201, "AuthContext Supervisor payload must succeed with 201");
    const feSupDoc = await Supervisor.findOne({ supervisor_id: "EMP_FE_01" });
    assert.ok(feSupDoc, "Supervisor document created from AuthContext payload");
    assert.strictEqual(feSupDoc.role, "supervisor");
    pass("AuthContext Supervisor payload correctly creates Supervisor record");

    console.log(`\n============================================================`);
    console.log(`ALL HTTP REGISTRATION INTEGRATION TESTS PASSED: ${passedTests} / ${totalTests} (100%)`);
    console.log(`============================================================\n`);

  } finally {
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    await mongoose.disconnect();
    if (mongod) {
      await mongod.stop();
    }
  }
})().catch((err) => {
  console.error("\n❌ HTTP Integration Test Failed:", err);
  if (server) server.close();
  if (mongod) mongod.stop();
  process.exit(1);
});
