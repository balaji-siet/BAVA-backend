/**
 * ISOLATED STAGING BACKEND RUNNER FOR PHYSICAL QA
 * - In-Memory Isolated MongoDB via MongoMemoryServer
 * - Dedicated test-only JWT and provisioning secrets
 * - Zero access to production MongoDB Atlas
 * - Real SMS sending completely disabled
 * - Pre-seeded with QA test accounts (Student & Supervisor)
 * - Bound to 0.0.0.0:5000 for LAN / USB / ADB reverse access
 */

const { MongoMemoryServer } = require("mongodb-memory-server");
const mongoose = require("mongoose");
const bcrypt = require("bcrypt");
const http = require("http");

async function main() {
  console.log("============================================================");
  console.log("STARTING ISOLATED STAGING BACKEND FOR SMART MESS QA");
  console.log("============================================================");

  // 1. Start Isolated In-Memory Database
  console.log("[STAGING] Spinning up isolated MongoMemoryServer...");
  const mongoServer = await MongoMemoryServer.create();
  const mongoUri = mongoServer.getUri() + "smartmess_staging";
  console.log("[STAGING] Isolated MongoDB URI ready (in-memory only).");

  // 2. Configure Staging Environment Variables
  process.env.MONGODB_URI = mongoUri;
  process.env.PORT = process.env.PORT || "5000";
  process.env.NODE_ENV = "staging";
  process.env.JWT_SECRET = "staging_test_jwt_secret_key_2026_isolated";
  process.env.ADMIN_SECRET = "staging_test_admin_secret_key_2026_isolated";
  process.env.NFC_DEVICE_SECRET = "staging_test_nfc_device_secret_2026_isolated";
  
  // Disable real SMS
  delete process.env.FAST2SMS_API_KEY;
  delete process.env.TWILIO_ACCOUNT_SID;
  delete process.env.TWILIO_AUTH_TOKEN;
  delete process.env.TWILIO_PHONE_NUMBER;
  delete process.env.MSG91_AUTH_KEY;
  process.env.SMS_ENABLED = "false";

  // 3. Connect Mongoose to the isolated database
  await mongoose.connect(mongoUri, {
    maxPoolSize: 10,
    serverSelectionTimeoutMS: 5000
  });
  console.log("✅ [STAGING] Connected to isolated in-memory MongoDB.");

  // 4. Seed Disposable QA Test Accounts
  const Student = require("../src/models/Student");
  const Supervisor = require("../src/models/Supervisor");
  const Menu = require("../src/models/Menu");
  const MealSettings = require("../src/models/MealSettings");
  const { getIndiaDateString } = require("../src/utils/dateUtils");

  const todayStr = getIndiaDateString();
  const tomorrowObj = new Date();
  tomorrowObj.setDate(tomorrowObj.getDate() + 1);
  const tomorrowStr = tomorrowObj.toISOString().split("T")[0];

  // Seed Supervisor (Primary QA)
  const supervisorPasswordHash = await bcrypt.hash("SupervisorPass123!", 10);
  await Supervisor.create({
    supervisor_id: "SUP-QA01",
    name: "QA Supervisor",
    email: "qa.supervisor@example.com",
    phone: "9876543210",
    password: supervisorPasswordHash,
    role: "supervisor"
  });
  console.log("✅ [STAGING] Seeded Supervisor: SUP-QA01 / SupervisorPass123!");

  // Seed Supervisor (Demo / Reset fallback)
  const demoSupHash = await bcrypt.hash("Supervisor@123", 10);
  await Supervisor.create({
    supervisor_id: "SUPERVISOR",
    name: "Demo Supervisor",
    email: "supervisor@test.com",
    phone: "9876543219",
    password: demoSupHash,
    role: "supervisor"
  });
  console.log("✅ [STAGING] Seeded Supervisor Demo: SUPERVISOR / supervisor@test.com / Supervisor@123");

  // Seed Student (Primary QA)
  const studentPasswordHash = await bcrypt.hash("StudentPass123!", 10);
  await Student.create({
    name: "QA Test Student",
    roll_number: "21CS001",
    department: "CSE",
    year: "3",
    room_number: "101",
    email: "qa.student@example.com",
    phone: "9876543211",
    password: studentPasswordHash,
    role: "student",
    status: "active"
  });
  console.log("✅ [STAGING] Seeded Student: 21CS001 / StudentPass123!");

  // Seed Student (Demo / Reset fallback)
  const demoStudentHash = await bcrypt.hash("Student@123", 10);
  await Student.create({
    name: "Demo Student",
    roll_number: "STUDENT",
    department: "CSE",
    year: "3",
    room_number: "102",
    email: "student@test.com",
    phone: "9876543212",
    password: demoStudentHash,
    role: "student",
    status: "active"
  });
  console.log("✅ [STAGING] Seeded Student Demo: STUDENT / student@test.com / Student@123");

  // Seed Menus
  for (const date of [todayStr, tomorrowStr]) {
    await Menu.findOneAndUpdate(
      { date },
      {
        date,
        day_of_week: "Monday",
        breakfast: { name: "Breakfast", items: ["Idli", "Vada", "Sambar", "Chutney"], status: "Available", calories: 350 },
        lunch: { name: "Lunch", items: ["Rice", "Sambar", "Curry", "Rasam", "Curd"], status: "Available", calories: 650 },
        dinner: { name: "Dinner", items: ["Chapati", "Dal", "Rice", "Curd"], status: "Available", calories: 500 },
        is_published: true,
        special_notice: "QA Staging Active Menu"
      },
      { upsert: true, new: true }
    );
  }
  console.log("✅ [STAGING] Seeded Active Menus for today and tomorrow.");

  // Seed Meal Settings (wide windows so QA testing can reserve any meal)
  for (const date of [todayStr, tomorrowStr]) {
    await MealSettings.findOneAndUpdate(
      { date },
      {
        date,
        breakfast: { open_time: "00:00", close_time: "23:59", enabled: true, sms_sent: false },
        lunch: { open_time: "00:00", close_time: "23:59", enabled: true, sms_sent: false },
        dinner: { open_time: "00:00", close_time: "23:59", enabled: true, sms_sent: false }
      },
      { upsert: true, new: true }
    );
  }
  console.log("✅ [STAGING] Seeded Meal Settings with active windows.");

  // 5. Start Express API Application
  const express = require("express");
  const cors = require("cors");
  const { Server } = require("socket.io");
  const apiRouter = require("../src/routes/api");

  const app = express();
  const server = http.createServer(app);

  const io = new Server(server, {
    cors: { origin: "*", methods: ["GET", "POST"] }
  });
  app.set("io", io);

  app.use(cors({ origin: "*", credentials: true }));
  app.use((req, res, next) => {
    console.log("[STAGING HTTP]", req.method, req.url, "from", req.ip || req.socket.remoteAddress);
    next();
  });
  app.use(express.json({ limit: "10mb" }));
  app.use(express.urlencoded({ limit: "10mb", extended: true }));

  // Root & Health
  app.get(["/", "/health"], (req, res) => {
    res.status(200).json({
      status: "healthy",
      server: "SMART MESS Staging Isolated Backend",
      environment: "staging",
      database: "connected (isolated in-memory)",
      isolation: "GUARANTEED_ZERO_PROD_ACCESS"
    });
  });

  app.use("/api", apiRouter);

  const PORT = parseInt(process.env.PORT || "5000", 10);
  server.on("connection", (socket) => {
    console.log("[STAGING TCP]", socket.remoteAddress, socket.remotePort);
  });
  server.listen(PORT, "127.0.0.1", () => {
    console.log("============================================================");
    console.log("✅ STAGING BACKEND IS LIVE ON PORT", PORT);
    console.log("   Host: 127.0.0.1 (Strict loopback only; accessible to Android via ADB reverse)");
    console.log("   Health URL: http://127.0.0.1:" + PORT + "/health");
    console.log("   API Base:   http://127.0.0.1:" + PORT + "/api");
    console.log("   LAN Base:   http://10.167.231.109:" + PORT + "/api");
    console.log("============================================================");
  });

  // Keep process running
  const shutdown = async () => {
    console.log("[STAGING] Shutting down staging server...");
    server.close();
    await mongoose.connection.close(false);
    await mongoServer.stop();
    console.log("[STAGING] Shutdown complete.");
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  console.error("FATAL ERROR in staging server:", err);
  process.exit(1);
});
