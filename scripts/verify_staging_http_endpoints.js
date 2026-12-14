/**
 * REAL HTTP ENDPOINT VERIFICATION AGAINST ISOLATED STAGING BACKEND
 * Verifies:
 * 1. Health check & isolation status
 * 2. Student registration (validation + successful creation)
 * 3. Student login (token generation)
 * 4. Supervisor registration (validation + successful creation)
 * 5. Supervisor login (token generation)
 * 6. Student reservation creation & validation
 * 7. Student direct self-attendance blocked (HTTP 403)
 * 8. Supervisor verified attendance marking (HTTP 200)
 * 9. Student attendance query (HTTP 200)
 * 10. Student reservation cancellation (HTTP 200)
 */

const http = require("http");

const BASE_URL = process.env.STAGING_URL || "http://127.0.0.1:5000";

function makeRequest(path, options = {}) {
  return new Promise((resolve, reject) => {
    const url = new URL(path, BASE_URL);
    const reqOptions = {
      method: options.method || "GET",
      headers: options.headers || {},
      timeout: 10000
    };

    const req = http.request(url, reqOptions, (res) => {
      let data = "";
      res.on("data", (chunk) => { data += chunk; });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(data); } catch (e) { json = data; }
        resolve({ status: res.statusCode, headers: res.headers, body: json });
      });
    });

    req.on("error", reject);
    req.on("timeout", () => { req.destroy(); reject(new Error("Request timeout")); });

    if (options.body) {
      req.write(typeof options.body === "string" ? options.body : JSON.stringify(options.body));
    }
    req.end();
  });
}

async function runVerification() {
  console.log("============================================================");
  console.log("RUNNING STAGING HTTP ENDPOINT VERIFICATION SUITE");
  console.log("Target:", BASE_URL);
  console.log("============================================================\n");

  let passed = 0;
  let total = 0;

  function assert(condition, message) {
    total++;
    if (condition) {
      console.log(`✅ PASS [${total}]: ${message}`);
      passed++;
    } else {
      console.error(`❌ FAIL [${total}]: ${message}`);
      throw new Error(`Assertion failed: ${message}`);
    }
  }

  // 1. Health Check
  const healthRes = await makeRequest("/health");
  assert(healthRes.status === 200, "Staging /health returns HTTP 200");
  assert(healthRes.body.status === "healthy", "Server status is healthy");
  assert(healthRes.body.environment === "staging", "Environment is staging");
  assert(healthRes.body.isolation === "GUARANTEED_ZERO_PROD_ACCESS", "Database isolation confirmed");

  // 2. Student Registration Validation: Reject password < 8 chars
  const shortPassRes = await makeRequest("/api/student/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      name: "Short Pass",
      roll_number: "21CS099",
      department: "CSE",
      email: "shortpass@example.com",
      phone: "9876543210",
      password: "short"
    }
  });
  assert(shortPassRes.status === 400, "Registration rejects short password (< 8 chars)");

  // 3. Student Registration Validation: Reject invalid email
  const badEmailRes = await makeRequest("/api/student/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      name: "Bad Email",
      roll_number: "21CS098",
      department: "CSE",
      email: "invalid-email-no-domain",
      phone: "9876543210",
      password: "ValidPassword123!"
    }
  });
  assert(badEmailRes.status === 400, "Registration rejects invalid email format");

  // 4. Student Registration Validation: Reject invalid phone
  const badPhoneRes = await makeRequest("/api/student/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      name: "Bad Phone",
      roll_number: "21CS097",
      department: "CSE",
      email: "badphone@example.com",
      phone: "12345",
      password: "ValidPassword123!"
    }
  });
  assert(badPhoneRes.status === 400, "Registration rejects invalid phone format");

  // 5. Valid Student Registration
  const testStudentRoll = "21CS" + Math.floor(100 + Math.random() * 900);
  const testStudentEmail = "student" + Date.now() + "@example.com";
  const validStudentRes = await makeRequest("/api/student/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      name: "Verified QA Student",
      roll_number: testStudentRoll,
      department: "CSE",
      email: testStudentEmail,
      phone: "9876543210",
      password: "StudentPassword123!"
    }
  });
  assert(validStudentRes.status === 201, "Valid student registration returns HTTP 201");
  assert(validStudentRes.body.success === true, "Student registration confirmed successful");

  // 6. Student Login
  const studentLoginRes = await makeRequest("/api/student/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      roll_number: testStudentRoll,
      password: "StudentPassword123!"
    }
  });
  assert(studentLoginRes.status === 200, "Student login returns HTTP 200");
  assert(studentLoginRes.body.token, "Login response contains JWT token");
  const studentToken = studentLoginRes.body.token;

  // 7. Supervisor Registration Validation
  const badSupPassRes = await makeRequest("/api/supervisor/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      name: "Bad Sup",
      employee_id: "SUP-BAD",
      email: "bad@example.com",
      password: "short",
      phone: "9876543210",
      admin_secret: "staging_test_admin_secret_key_2026_isolated"
    }
  });
  assert(badSupPassRes.status === 400, "Supervisor registration rejects short password");

  // 8. Valid Supervisor Registration
  const testSupId = "SUP-QA" + Math.floor(100 + Math.random() * 900);
  const testSupEmail = "sup" + Date.now() + "@example.com";
  const validSupRes = await makeRequest("/api/supervisor/register", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      name: "Verified QA Supervisor",
      employee_id: testSupId,
      email: testSupEmail,
      phone: "9876543210",
      password: "SupervisorPassword123!",
      admin_secret: "staging_test_admin_secret_key_2026_isolated"
    }
  });
  assert(validSupRes.status === 201, "Valid supervisor registration returns HTTP 201");
  assert(validSupRes.body.success === true, "Supervisor registration confirmed successful");

  // 9. Supervisor Login
  const supLoginRes = await makeRequest("/api/supervisor/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: {
      supervisor_id: testSupId,
      password: "SupervisorPassword123!"
    }
  });
  assert(supLoginRes.status === 200, "Supervisor login returns HTTP 200");
  assert(supLoginRes.body.token, "Supervisor login returns JWT token");
  const supervisorToken = supLoginRes.body.token;

  // 10. Student Reservation Creation
  const todayStr = new Date().toISOString().split("T")[0];
  const reserveRes = await makeRequest("/api/reservations", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + studentToken
    },
    body: {
      date: todayStr,
      lunch: true,
      meal_type: "lunch"
    }
  });
  assert(reserveRes.status === 200 || reserveRes.status === 201, "Student reservation returns HTTP 200/201");

  // 11. Security Check: Student Self-Attendance BLOCKED (HTTP 403)
  const studentSelfAttendanceRes = await makeRequest("/api/attendance/mark", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + studentToken
    },
    body: {
      roll_number: testStudentRoll,
      meal_type: "lunch",
      status: "present",
      attendance_date: todayStr
    }
  });
  assert(studentSelfAttendanceRes.status === 403, "Student self-attendance is BLOCKED with HTTP 403 Forbidden");

  // 12. Supervisor Verified Attendance Marking (HTTP 200)
  const supervisorMarkAttendanceRes = await makeRequest("/api/attendance/mark", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + supervisorToken
    },
    body: {
      roll_number: testStudentRoll,
      meal_type: "lunch",
      status: "present",
      attendance_date: todayStr
    }
  });
  assert(supervisorMarkAttendanceRes.status === 200, "Supervisor verified attendance marking returns HTTP 200 OK");
  assert(supervisorMarkAttendanceRes.body.message === "Attendance marked successfully", "Attendance marking confirmed successful");

  // 13. Student Views Attendance
  const studentViewAttendanceRes = await makeRequest("/api/attendance/student", {
    method: "GET",
    headers: {
      "Authorization": "Bearer " + studentToken
    }
  });
  assert(studentViewAttendanceRes.status === 200, "Student attendance view returns HTTP 200 OK");
  assert(Array.isArray(studentViewAttendanceRes.body), "Attendance records array returned");

  // 14. Student Reservation Cancellation
  const cancelRes = await makeRequest("/api/cancel-reservation", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + studentToken
    },
    body: {
      meal_type: "lunch",
      date: todayStr
    }
  });
  assert(cancelRes.status === 200, "Student reservation cancellation returns HTTP 200 OK");
  assert(cancelRes.body.message === "Reservations cancelled successfully", "Reservation cancellation confirmed successful");

  console.log("\n============================================================");
  console.log(`ALL ${passed}/${total} STAGING HTTP ASSERTIONS PASSED (100%)`);
  console.log("============================================================\n");
}

runVerification().catch((err) => {
  console.error("Verification failed:", err);
  process.exit(1);
});
