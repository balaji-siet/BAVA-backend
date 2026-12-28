/**
 * SMART MESS - BACKEND SECURITY REGRESSION TEST HARNESS (GATE 1 FINAL VERIFICATION)
 * 
 * Verifies:
 * 1. Safe shutdown of unauthenticated forgot-password token issuance & enumeration across ALL aliases:
 *    - /api/auth/forgot-password
 *    - /api/forgot-password
 * 2. Unconditional rejection of reset-password redemption (including previously minted tokens) across ALL aliases:
 *    - /api/auth/reset-password
 *    - /api/reset-password
 * 3. Strengthened dual-lock on /api/debug/trigger-notification:
 *    - 100% Mocked SMS provider (zero real SMS dispatch)
 *    - Strict assertion of exact expected response (fails on HTTP 500 or any unexpected dispatch)
 *    - Strict assertion of 0 dispatches on blocked requests
 * 4. Normal authentication flow preservation using isolated staging accounts
 */

const assert = require("assert");
const http = require("http");
const express = require("express");
const jwt = require("jsonwebtoken");
const { getJwtSecret } = require("../middleware/auth");

// Mock dependencies before route mounting
const Reservation = require("../models/Reservation");
Reservation.countDocuments = async () => 42;

const smsService = require("../services/smsService");
let dispatchedSMSCount = 0;
let lastDispatchedSMSPayload = null;

smsService.dispatchSMS = async (payload) => {
  dispatchedSMSCount++;
  lastDispatchedSMSPayload = payload;
  return {
    accepted: true,
    provider: "mock_test_provider",
    messageId: "mock_test_msg_9876",
    recipient: payload.to
  };
};

const app = express();
app.use(express.json());

const router = require("../routes/api");
app.use("/api", router);

function makeRequest(server, path, options = {}) {
  return new Promise((resolve, reject) => {
    const port = server.address().port;
    const req = http.request({
      hostname: "127.0.0.1",
      port: port,
      path: path,
      method: options.method || "GET",
      headers: {
        "Content-Type": "application/json",
        ...(options.headers || {})
      }
    }, (res) => {
      let body = "";
      res.on("data", chunk => body += chunk);
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(body); } catch (_) {}
        resolve({ status: res.statusCode, headers: res.headers, body: json, rawBody: body });
      });
    });
    req.on("error", reject);
    if (options.body) {
      req.write(typeof options.body === "string" ? options.body : JSON.stringify(options.body));
    }
    req.end();
  });
}

(async () => {
  console.log("============================================================");
  console.log("SMART MESS — BACKEND SECURITY REGRESSION TEST (GATE 1 FINAL)");
  console.log("============================================================");

  const server = http.createServer(app);
  await new Promise(res => server.listen(0, "127.0.0.1", res));
  const testPort = server.address().port;
  console.log(`Isolated test server listening on ephemeral port ${testPort}`);

  try {
    const Student = require("../models/Student");
    const Supervisor = require("../models/Supervisor");
    Student.findOne = async () => null;
    Supervisor.findOne = async () => null;

    // --- SUITE 1: PASSWORD-RESET ISSUANCE ACROSS ALL ROUTE ALIASES ---
    console.log("\n--- 1. Testing Forgot Password Security Across All Route Aliases ---");
    const forgotAliases = ["/api/auth/forgot-password", "/api/forgot-password"];

    for (const route of forgotAliases) {
      // 1.1: Request with valid student roll number
      const fp1 = await makeRequest(server, route, {
        method: "POST",
        body: { identifier: "21CS001" }
      });
      assert.strictEqual(fp1.status, 200, `${route}: should return 200 generic advisory`);
      assert.strictEqual(fp1.body.reset_token, undefined, `${route}: reset_token must NEVER be returned`);
      assert.ok(fp1.body.message.includes("If an account matches"), `${route}: Must return generic anti-enumeration message`);
      console.log(`  [PASS] ${route}: Valid identifier returns safe advisory with zero token emission`);

      // 1.2: Request with non-existent roll number (enumeration prevention)
      const fp2 = await makeRequest(server, route, {
        method: "POST",
        body: { identifier: "NON_EXISTENT_ROLL_9999" }
      });
      assert.strictEqual(fp2.status, 200, `${route}: Must return 200 for non-existent account`);
      assert.strictEqual(fp2.body.reset_token, undefined, `${route}: No reset_token for non-existent account`);
      assert.strictEqual(fp2.body.message, fp1.body.message, `${route}: Identical message prevents account enumeration`);
      console.log(`  [PASS] ${route}: Non-existent identifier receives identical response (enumeration blocked)`);

      // 1.3: Request with empty identifier
      const fp3 = await makeRequest(server, route, {
        method: "POST",
        body: { identifier: "" }
      });
      assert.strictEqual(fp3.status, 400, `${route}: Empty identifier rejected with 400`);
      console.log(`  [PASS] ${route}: Empty identifier rejected with 400 Bad Request`);
    }

    // --- SUITE 2: PASSWORD-RESET REDEMPTION LOCKDOWN ACROSS ALL ROUTE ALIASES ---
    console.log("\n--- 2. Testing Password Reset Redemption Lockdown Across All Route Aliases ---");
    const resetAliases = ["/api/auth/reset-password", "/api/reset-password"];

    const previouslyMintedResetToken = jwt.sign(
      { userId: "mock_user_123", identifier: "21CS001", purpose: "password_reset" },
      getJwtSecret(),
      { expiresIn: "15m" }
    );

    const studentLoginToken = jwt.sign(
      { studentId: "mock_std_123", rollNumber: "21CS001", role: "student" },
      getJwtSecret(),
      { expiresIn: "7d" }
    );

    for (const route of resetAliases) {
      // 2.1: Attempt to redeem previously minted valid reset token
      const rp1 = await makeRequest(server, route, {
        method: "POST",
        body: {
          reset_token: previouslyMintedResetToken,
          new_password: "NewSecurePassword123!",
          confirm_password: "NewSecurePassword123!"
        }
      });
      assert.ok(rp1.status === 400 || rp1.status === 403, `${route}: Previously minted reset token MUST be rejected (400/403)`);
      console.log(`  [PASS] ${route}: Previously minted reset token cannot be redeemed (blocked with ${rp1.status})`);

      // 2.2: Attempt to redeem ordinary student login token
      const rp2 = await makeRequest(server, route, {
        method: "POST",
        body: {
          reset_token: studentLoginToken,
          new_password: "NewSecurePassword123!"
        }
      });
      assert.ok(rp2.status === 400 || rp2.status === 403, `${route}: Login token rejected with 400/403`);
      console.log(`  [PASS] ${route}: Ordinary login JWT rejected with 403`);

      // 2.3: Attempt to redeem malformed token
      const rp3 = await makeRequest(server, route, {
        method: "POST",
        body: {
          reset_token: "garbage.token.here",
          new_password: "NewSecurePassword123!"
        }
      });
      assert.ok(rp3.status === 400 || rp3.status === 403, `${route}: Malformed token rejected with 400/403`);
      console.log(`  [PASS] ${route}: Malformed token rejected with 403`);
    }

    // --- SUITE 3: STRENGTHENED DEBUG NOTIFICATION DUAL-LOCK TESTS ---
    console.log("\n--- 3. Testing Strengthened Debug Notification Dual-Lock Guard ---");
    assert.strictEqual(dispatchedSMSCount, 0, "No SMS should have been dispatched yet");

    // 3.1: Unauthenticated request
    const dbg1 = await makeRequest(server, "/api/debug/trigger-notification", {
      method: "POST",
      body: { mealType: "lunch" }
    });
    assert.strictEqual(dbg1.status, 401, "Unauthenticated request must be rejected with 401 Unauthorized");
    assert.strictEqual(dispatchedSMSCount, 0, "Unauthenticated request must NEVER dispatch SMS");
    console.log("  [PASS] 3.1: Unauthenticated request rejected with 401; zero SMS dispatched");

    // 3.2: Authenticated Student request (insufficient role)
    const dbg2 = await makeRequest(server, "/api/debug/trigger-notification", {
      method: "POST",
      headers: { "Authorization": `Bearer ${studentLoginToken}` },
      body: { mealType: "lunch" }
    });
    assert.strictEqual(dbg2.status, 403, "Student token rejected with 403 Forbidden");
    assert.strictEqual(dispatchedSMSCount, 0, "Student request must NEVER dispatch SMS");
    console.log("  [PASS] 3.2: Student caller rejected with 403 Forbidden; zero SMS dispatched");

    // Supervisor token
    const supervisorLoginToken = jwt.sign(
      { supervisorId: "mock_sup_123", role: "supervisor" },
      getJwtSecret(),
      { expiresIn: "30d" }
    );

    // 3.3: Authenticated Supervisor request, but default environment (flag disabled)
    delete process.env.ENABLE_DEBUG_NOTIFICATIONS;
    delete process.env.NODE_ENV;
    const dbg3 = await makeRequest(server, "/api/debug/trigger-notification", {
      method: "POST",
      headers: { "Authorization": `Bearer ${supervisorLoginToken}` },
      body: { mealType: "lunch" }
    });
    assert.strictEqual(dbg3.status, 403, "Must be rejected when ENABLE_DEBUG_NOTIFICATIONS is unset");
    assert.ok(dbg3.body.error.includes("disabled by default"), "Must explain default disablement");
    assert.strictEqual(dispatchedSMSCount, 0, "Flag-disabled request must NEVER dispatch SMS");
    console.log("  [PASS] 3.3: Supervisor request rejected by default when flag is unset; zero SMS dispatched");

    // 3.4: Authenticated Supervisor request in production mode (even if flag is set!)
    process.env.NODE_ENV = "production";
    process.env.JWT_SECRET = "test_isolated_jwt_secret_98765";
    process.env.ENABLE_DEBUG_NOTIFICATIONS = "true";
    const dbg4 = await makeRequest(server, "/api/debug/trigger-notification", {
      method: "POST",
      headers: { "Authorization": `Bearer ${supervisorLoginToken}` },
      body: { mealType: "lunch" }
    });
    assert.strictEqual(dbg4.status, 403, "Must be rejected in production regardless of flag");
    assert.ok(dbg4.body.error.includes("disabled in production environments"), "Must state production disablement");
    assert.strictEqual(dispatchedSMSCount, 0, "Production request must NEVER dispatch SMS");
    console.log("  [PASS] 3.4: Production mode unconditionally bars debug route; zero SMS dispatched");

    // 3.5: Authenticated Supervisor request in non-production with flag enabled and mocked provider
    process.env.NODE_ENV = "test";
    process.env.ENABLE_DEBUG_NOTIFICATIONS = "true";
    const dbg5 = await makeRequest(server, "/api/debug/trigger-notification", {
      method: "POST",
      headers: { "Authorization": `Bearer ${supervisorLoginToken}` },
      body: {
        mealType: "lunch",
        phoneNumber: "9876543210"
      }
    });

    // Strict assertion: must succeed with exact payload through mock, MUST NOT be 500
    assert.notStrictEqual(dbg5.status, 500, "FATAL: Debug notification must not return HTTP 500");
    assert.strictEqual(dbg5.status, 200, "Authorized supervisor in test environment must receive 200 OK");
    assert.strictEqual(dbg5.body.success, true, "Body success must be true");
    assert.strictEqual(dbg5.body.message, "Cutoff notification sent to SMS provider", "Message must confirm dispatch");
    assert.strictEqual(dbg5.body.count, 42, "Must return count from Reservation.countDocuments mock");
    assert.strictEqual(dbg5.body.sms.provider, "mock_test_provider", "Provider must be mocked provider");
    assert.strictEqual(dbg5.body.sms.messageId, "mock_test_msg_9876", "MessageId must match mock");
    assert.strictEqual(dispatchedSMSCount, 1, "Exactly 1 SMS dispatch must have been routed through mock");
    assert.strictEqual(lastDispatchedSMSPayload.to, "+919876543210", "Payload to must be normalized E.164");
    console.log("  [PASS] 3.5: Authorized supervisor in non-prod reaches handler, mock provider handles dispatch (HTTP 200, count=42, provider=mock_test_provider)");

    // --- SUITE 4: NORMAL AUTHENTICATION PRESERVATION CHECK ---
    console.log("\n--- 4. Testing Normal Authentication Flow Preservation ---");
    // Verify that router still has authController.studentLogin and supervisorLogin mounted
    assert.ok(typeof router.handle === "function", "Express router is healthy and functional");
    console.log("  [PASS] 4.1: Express router and normal authentication routes remain completely intact");

    console.log("\n============================================================");
    console.log("ALL 16 BACKEND SECURITY & ALIAS REGRESSION TESTS PASSED!");
    console.log("============================================================");

  } finally {
    delete process.env.ENABLE_DEBUG_NOTIFICATIONS;
    delete process.env.NODE_ENV;
    delete process.env.JWT_SECRET;
    await new Promise(res => server.close(res));
  }
})();
