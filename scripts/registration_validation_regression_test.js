/**
 * SMART MESS - COMPREHENSIVE REGISTRATION VALIDATION REGRESSION SUITE
 * Covers:
 * - Pure unit validation for Password, Email, Mobile
 * - Controller integration tests for Student and Supervisor registration
 * - Target Validation Matrix compliance
 * - Database non-persistence for invalid submissions
 * - Bcrypt hashing and canonical field normalization for valid submissions
 * - Duplicate registration rejection
 */

const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const { MongoMemoryServer } = require("mongodb-memory-server");
const authController = require("../src/controllers/authController");
const Student = require("../src/models/Student");
const Supervisor = require("../src/models/Supervisor");
const {
  isValidEmail,
  isValidPassword,
  validateIndianMobile,
  normalizeIndianPhoneNumber
} = require("../src/utils/validationUtils");

function invokeController(handler, body, headers = {}) {
  return new Promise((resolve) => {
    const req = { body, headers };
    const res = {
      statusCode: 200,
      status(code) {
        this.statusCode = code;
        return this;
      },
      json(payload) {
        resolve({ status: this.statusCode, data: payload });
      }
    };
    Promise.resolve(handler(req, res)).catch((err) => {
      resolve({ status: 500, data: { error: err.message } });
    });
  });
}

(async () => {
  console.log("============================================================");
  console.log("SMART MESS — REGISTRATION VALIDATION REGRESSION SUITE");
  console.log("============================================================\n");

  let totalTests = 0;
  let passedTests = 0;

  function assert(condition, description) {
    totalTests++;
    if (condition) {
      passedTests++;
      console.log(`  [PASS] ${description}`);
    } else {
      console.error(`  [FAIL] ${description}`);
      throw new Error(`Assertion failed: ${description}`);
    }
  }

  // =========================================================================
  // 1. UNIT TESTS: VALIDATION UTILITIES
  // =========================================================================
  console.log("--- 1. Validation Utilities Unit Tests ---");

  // Password rules
  assert(!isValidPassword("abc123"), "Password: Reject 6 chars (abc123)");
  assert(!isValidPassword("1234567"), "Password: Reject 7 chars (1234567)");
  assert(!isValidPassword(""), "Password: Reject empty string");
  assert(!isValidPassword(null), "Password: Reject null");
  assert(isValidPassword("12345678"), "Password: Accept exact 8 chars");
  assert(isValidPassword("Smart@123"), "Password: Accept 9 chars (Smart@123)");
  assert(isValidPassword("P@ssw0rd!Longer"), "Password: Accept long complex password");

  // Email rules
  assert(!isValidEmail("studentgmail.com"), "Email: Reject missing @ (studentgmail.com)");
  assert(!isValidEmail("student@gmail"), "Email: Reject missing TLD (student@gmail)");
  assert(!isValidEmail("student@gmail.c"), "Email: Reject TLD under 2 chars (student@gmail.c)");
  assert(!isValidEmail("student @gmail.com"), "Email: Reject internal space");
  assert(!isValidEmail(""), "Email: Reject empty string");
  assert(!isValidEmail(null), "Email: Reject null");
  assert(isValidEmail("student@gmail.com"), "Email: Accept standard valid (student@gmail.com)");
  assert(isValidEmail("student@college.edu.in"), "Email: Accept institutional subdomains (student@college.edu.in)");
  assert(isValidEmail("alice.smith-99@sub.institution.edu"), "Email: Accept valid characters in local/domain");

  // Mobile rules
  assert(!validateIndianMobile("98765432").isValid, "Mobile: Reject 8 digits (98765432)");
  assert(!validateIndianMobile("987654321").isValid, "Mobile: Reject 9 digits (987654321)");
  assert(!validateIndianMobile("1234567890").isValid, "Mobile: Reject start with 1 (1234567890)");
  assert(!validateIndianMobile("5234567890").isValid, "Mobile: Reject start with 5 (5234567890)");
  assert(!validateIndianMobile("98765432101").isValid, "Mobile: Reject 11 digits without prefix (98765432101)");
  assert(!validateIndianMobile("").isValid, "Mobile: Reject empty string");
  assert(!validateIndianMobile(null).isValid, "Mobile: Reject null");

  const validMob1 = validateIndianMobile("9876543210");
  assert(validMob1.isValid && validMob1.national === "9876543210", "Mobile: Accept 10 digits starting with 9");

  const validMob2 = validateIndianMobile("6123456789");
  assert(validMob2.isValid && validMob2.national === "6123456789", "Mobile: Accept 10 digits starting with 6");

  const validMob3 = validateIndianMobile("+919876543210");
  assert(validMob3.isValid && validMob3.national === "9876543210", "Mobile: Accept +91 prefix and normalize to 10 digits");

  const validMob4 = validateIndianMobile("919876543210");
  assert(validMob4.isValid && validMob4.national === "9876543210", "Mobile: Accept 91 prefix and normalize to 10 digits");

  const validMob5 = validateIndianMobile("+91 98765-43210");
  assert(validMob5.isValid && validMob5.national === "9876543210", "Mobile: Accept formatted +91 with spaces/hyphens");

  // =========================================================================
  // 2. ISOLATED MONGO MEMORY SERVER & CONTROLLER INTEGRATION (P0 SAFE)
  // =========================================================================
  console.log("\n--- 2. Database & Controller Integration Tests (Isolated Ephemeral In-Memory Database) ---");

  // SAFETY ENFORCEMENT: Never connect to production, shared, or existing MongoDB
  const mongod = await MongoMemoryServer.create();
  const uri = mongod.getUri();

  // Fail closed if isolation cannot be guaranteed
  if (!uri || (!uri.includes("127.0.0.1") && !uri.includes("localhost"))) {
    throw new Error("FATAL: Database isolation guarantee failed. Ephemeral memory URI is non-local.");
  }

  // Connect strictly to the freshly created ephemeral memory instance
  await mongoose.connect(uri);
  console.log("  [SAFETY] Verified 100% isolated local ephemeral database instance.");

  const createdStudentIds = [];
  const createdSupervisorIds = [];

  try {

    // -----------------------------------------------------------------------
    // Matrix Row 1: Password abc123 (Reject)
    // -----------------------------------------------------------------------
    let res = await invokeController(authController.studentRegister, {
      name: "Short Pass User",
      roll_number: "TEST001",
      department: "CSE",
      email: "shortpass@college.edu",
      mobile_number: "9876543210",
      password: "abc123"
    });
    assert(res.status === 400, "Student Reg: Reject password abc123 (HTTP 400)");
    assert(res.data.error === "Password must contain at least 8 characters.", "Student Reg: Correct password error message");
    let count = await Student.countDocuments({ roll_number: "TEST001" });
    assert(count === 0, "Student Reg: No record persisted in DB on invalid password");

    // -----------------------------------------------------------------------
    // Matrix Row 2: Password 1234567 (Reject)
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "Seven Digit Pass User",
      roll_number: "TEST002",
      department: "ECE",
      email: "sevenpass@college.edu",
      mobile_number: "9876543210",
      password: "1234567"
    });
    assert(res.status === 400, "Student Reg: Reject password 1234567 (HTTP 400)");
    assert(res.data.error === "Password must contain at least 8 characters.", "Student Reg: Correct password error message");
    count = await Student.countDocuments({ roll_number: "TEST002" });
    assert(count === 0, "Student Reg: No record persisted in DB on 7-char password");

    // -----------------------------------------------------------------------
    // Matrix Row 3: Email studentgmail.com (Reject)
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "Bad Email User",
      roll_number: "TEST003",
      department: "MECH",
      email: "studentgmail.com",
      mobile_number: "9876543210",
      password: "ValidPass123"
    });
    assert(res.status === 400, "Student Reg: Reject email studentgmail.com (HTTP 400)");
    assert(res.data.error === "Enter a valid email address.", "Student Reg: Correct email error message");
    count = await Student.countDocuments({ roll_number: "TEST003" });
    assert(count === 0, "Student Reg: No record persisted in DB on bad email");

    // -----------------------------------------------------------------------
    // Matrix Row 4: Email student@gmail (Reject)
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "No TLD User",
      roll_number: "TEST004",
      department: "IT",
      email: "student@gmail",
      mobile_number: "9876543210",
      password: "ValidPass123"
    });
    assert(res.status === 400, "Student Reg: Reject email student@gmail without TLD (HTTP 400)");
    assert(res.data.error === "Enter a valid email address.", "Student Reg: Correct email error message");
    count = await Student.countDocuments({ roll_number: "TEST004" });
    assert(count === 0, "Student Reg: No record persisted in DB on no-TLD email");

    // -----------------------------------------------------------------------
    // Matrix Row 5: Mobile 98765432 (Reject, 8 digits)
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "Eight Digit Mobile",
      roll_number: "TEST005",
      department: "AIDS",
      email: "eightmob@college.edu",
      mobile_number: "98765432",
      password: "ValidPass123"
    });
    assert(res.status === 400, "Student Reg: Reject mobile 98765432 (HTTP 400)");
    assert(res.data.error === "Enter a valid 10-digit mobile number.", "Student Reg: Correct mobile error message");
    count = await Student.countDocuments({ roll_number: "TEST005" });
    assert(count === 0, "Student Reg: No record persisted in DB on 8-digit mobile");

    // -----------------------------------------------------------------------
    // Matrix Row 6: Mobile 987654321 (Reject, 9 digits)
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "Nine Digit Mobile",
      roll_number: "TEST006",
      department: "CIVIL",
      email: "ninemob@college.edu",
      mobile_number: "987654321",
      password: "ValidPass123"
    });
    assert(res.status === 400, "Student Reg: Reject mobile 987654321 (HTTP 400)");
    assert(res.data.error === "Enter a valid 10-digit mobile number.", "Student Reg: Correct mobile error message");
    count = await Student.countDocuments({ roll_number: "TEST006" });
    assert(count === 0, "Student Reg: No record persisted in DB on 9-digit mobile");

    // -----------------------------------------------------------------------
    // Matrix Row 7: Mobile 1234567890 (Reject, invalid starting digit)
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "Invalid Prefix Mobile",
      roll_number: "TEST007",
      department: "EEE",
      email: "prefixmob@college.edu",
      mobile_number: "1234567890",
      password: "ValidPass123"
    });
    assert(res.status === 400, "Student Reg: Reject mobile starting with 1 (HTTP 400)");
    assert(res.data.error === "Enter a valid 10-digit mobile number.", "Student Reg: Correct mobile error message");
    count = await Student.countDocuments({ roll_number: "TEST007" });
    assert(count === 0, "Student Reg: No record persisted in DB on invalid prefix mobile");

    // -----------------------------------------------------------------------
    // Matrix Row 8: Mobile 98765432101 (Reject, 11 digits)
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "Eleven Digit Mobile",
      roll_number: "TEST008",
      department: "BT",
      email: "elevenmob@college.edu",
      mobile_number: "98765432101",
      password: "ValidPass123"
    });
    assert(res.status === 400, "Student Reg: Reject mobile 98765432101 (HTTP 400)");
    assert(res.data.error === "Enter a valid 10-digit mobile number.", "Student Reg: Correct mobile error message");
    count = await Student.countDocuments({ roll_number: "TEST008" });
    assert(count === 0, "Student Reg: No record persisted in DB on 11-digit mobile");

    // -----------------------------------------------------------------------
    // Matrix Row 9: Blank required fields (Reject)
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "",
      roll_number: "TEST009",
      department: "CSE",
      email: "blankname@college.edu",
      mobile_number: "9876543210",
      password: "ValidPass123"
    });
    assert(res.status === 400 && res.data.field === "name", "Student Reg: Reject blank name");

    res = await invokeController(authController.studentRegister, {
      name: "No Roll",
      roll_number: "   ",
      department: "CSE",
      email: "blankroll@college.edu",
      mobile_number: "9876543210",
      password: "ValidPass123"
    });
    assert(res.status === 400 && res.data.field === "roll_number", "Student Reg: Reject blank roll number");

    res = await invokeController(authController.studentRegister, {
      name: "No Dept",
      roll_number: "TEST009B",
      department: "",
      email: "blankdept@college.edu",
      mobile_number: "9876543210",
      password: "ValidPass123"
    });
    assert(res.status === 400 && res.data.field === "department", "Student Reg: Reject blank department");

    // -----------------------------------------------------------------------
    // Matrix Row 10: Valid Student Registration (Smart@123, student@gmail.com, 9876543210)
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "Alice Smith",
      roll_number: "RA1001",
      department: "CSE",
      hostel_block: "A",
      room_number: "101",
      email: "student@gmail.com",
      mobile_number: "9876543210",
      password: "Smart@123"
    });
    assert(res.status === 201, "Student Reg: Accept valid registration (HTTP 201)");
    assert(res.data.success === true, "Student Reg: Success response body");

    const createdStudent = await Student.findOne({ roll_number: "RA1001" });
    assert(!!createdStudent, "Student Reg: Successfully persisted to DB");
    if (createdStudent) createdStudentIds.push(createdStudent._id);
    assert(createdStudent.email === "student@gmail.com", "Student Reg: Stored lowercase email");
    assert(createdStudent.phone === "9876543210", "Student Reg: Stored canonical 10-digit phone");
    const isPassMatch = await bcrypt.compare("Smart@123", createdStudent.password);
    assert(isPassMatch, "Student Reg: Password securely hashed with bcrypt");

    // -----------------------------------------------------------------------
    // Matrix Row 11: Duplicate Student Roll Number / Email
    // -----------------------------------------------------------------------
    res = await invokeController(authController.studentRegister, {
      name: "Alice Clone",
      roll_number: "RA1001",
      department: "CSE",
      email: "other@gmail.com",
      mobile_number: "9876543211",
      password: "Smart@123"
    });
    assert(res.status === 400, "Student Reg: Reject duplicate roll number (HTTP 400)");
    assert(res.data.error.includes("Roll Number already exists"), "Student Reg: Friendly duplicate roll error message");

    res = await invokeController(authController.studentRegister, {
      name: "Alice Clone 2",
      roll_number: "RA1002",
      department: "CSE",
      email: "student@gmail.com",
      mobile_number: "9876543211",
      password: "Smart@123"
    });
    assert(res.status === 400, "Student Reg: Reject duplicate email (HTTP 400)");
    assert(res.data.error.includes("Email already registered"), "Student Reg: Friendly duplicate email error message");

    // -----------------------------------------------------------------------
    // Matrix Row 12: Valid Supervisor Registration (+91 formatted mobile, institutional email)
    // -----------------------------------------------------------------------
    // Supervisor registration without authorization code must be rejected (P0-3)
    let unauthorizedRes = await invokeController(authController.supervisorRegister, {
      name: "Bob Supervisor",
      employee_id: "EMP501",
      department: "Administration",
      email: "student@college.edu.in",
      mobile_number: "+919876543210",
      password: "Smart@123",
      role: "supervisor"
    });
    assert(unauthorizedRes.status === 403, "Supervisor Reg: Reject anonymous supervisor creation without authorization code (HTTP 403)");

    // Supervisor registration attempting role admin must be rejected (P0-3)
    let adminEscalationRes = await invokeController(authController.supervisorRegister, {
      name: "Bob Supervisor",
      employee_id: "EMP501",
      department: "Administration",
      email: "student@college.edu.in",
      mobile_number: "+919876543210",
      password: "Smart@123",
      authorization_code: "test_isolated_admin_secret_43210",
      role: "admin"
    });
    assert(adminEscalationRes.status === 403, "Supervisor Reg: Reject client-supplied admin role escalation (HTTP 403)");

    // Authorized Supervisor Registration with valid invitation code
    res = await invokeController(authController.supervisorRegister, {
      name: "Bob Supervisor",
      employee_id: "EMP501",
      department: "Administration",
      email: "student@college.edu.in",
      mobile_number: "+919876543210",
      password: "Smart@123",
      authorization_code: "test_isolated_admin_secret_43210",
      role: "supervisor"
    });
    assert(res.status === 201, "Supervisor Reg: Accept valid registration with +91 (HTTP 201)");
    assert(res.data.success === true, "Supervisor Reg: Success response body");

    const createdSupervisor = await Supervisor.findOne({ supervisor_id: "EMP501" });
    assert(!!createdSupervisor, "Supervisor Reg: Successfully persisted to DB");
    assert(createdSupervisor.role === "supervisor", "Supervisor Reg: Role persisted strictly as supervisor (never admin)");
    if (createdSupervisor) createdSupervisorIds.push(createdSupervisor._id);
    assert(createdSupervisor.email === "student@college.edu.in", "Supervisor Reg: Stored lowercase institutional email");
    assert(createdSupervisor.phone === "9876543210", "Supervisor Reg: +91 normalized to 10-digit national string");
    const isSupPassMatch = await bcrypt.compare("Smart@123", createdSupervisor.password);
    assert(isSupPassMatch, "Supervisor Reg: Password securely hashed with bcrypt");

    // -----------------------------------------------------------------------
    // Matrix Row 13: Supervisor Validation Rejections
    // -----------------------------------------------------------------------
    // Short password
    res = await invokeController(authController.supervisorRegister, {
      name: "Invalid Sup",
      employee_id: "EMP999",
      email: "sup@college.edu",
      mobile_number: "9876543210",
      password: "short",
      authorization_code: "test_isolated_admin_secret_43210"
    });
    assert(res.status === 400, "Supervisor Reg: Reject short password (HTTP 400)");
    assert(res.data.error === "Password must contain at least 8 characters.", "Supervisor Reg: Password error message");
    let supCount = await Supervisor.countDocuments({ supervisor_id: "EMP999" });
    assert(supCount === 0, "Supervisor Reg: No record persisted in DB on invalid password");

    // Bad mobile
    res = await invokeController(authController.supervisorRegister, {
      name: "Invalid Sup 2",
      employee_id: "EMP999",
      email: "sup@college.edu",
      mobile_number: "1234567890",
      password: "ValidPass123",
      authorization_code: "test_isolated_admin_secret_43210"
    });
    assert(res.status === 400, "Supervisor Reg: Reject bad mobile (HTTP 400)");
    assert(res.data.error === "Enter a valid 10-digit mobile number.", "Supervisor Reg: Mobile error message");

    // Duplicate Supervisor
    res = await invokeController(authController.supervisorRegister, {
      name: "Bob Clone",
      employee_id: "EMP501",
      email: "newemail@college.edu",
      mobile_number: "9876543219",
      password: "ValidPass123",
      authorization_code: "test_isolated_admin_secret_43210"
    });
    assert(res.status === 400, "Supervisor Reg: Reject duplicate employee ID (HTTP 400)");
    assert(res.data.error.includes("Employee ID already exists"), "Supervisor Reg: Friendly duplicate employee ID error");

    console.log(`\n============================================================`);
    console.log(`REGISTRATION VALIDATION REGRESSION SUITE COMPLETE`);
    console.log(`Passed: ${passedTests} / ${totalTests} tests (${Math.round((passedTests / totalTests) * 100)}%)`);
    console.log(`============================================================\n`);

    // Targeted cleanup of only created test records
    if (createdStudentIds.length > 0) {
      await Student.deleteMany({ _id: { $in: createdStudentIds } });
    }
    if (createdSupervisorIds.length > 0) {
      await Supervisor.deleteMany({ _id: { $in: createdSupervisorIds } });
    }
  } finally {
    await mongoose.disconnect();
    if (mongod) {
      await mongod.stop();
    }
  }
})();
