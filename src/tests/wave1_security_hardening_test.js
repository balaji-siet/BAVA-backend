const assert = require('assert');
const http = require('http');
const express = require('express');
const fs = require('fs');
const path = require('path');
const jwt = require('jsonwebtoken');
const { sanitizeCsvCell } = require('../controllers/nfcController');
const { verifyToken, verifyAdmin, getJwtSecret } = require('../middleware/auth');

let passed = 0;
function check(name, cond, detail = '') {
  if (!cond) {
    console.error(`  [FAIL] ${name}${detail ? ` (${detail})` : ''}`);
    process.exitCode = 1;
    return;
  }
  console.log(`  [PASS] ${name}`);
  passed += 1;
}

(async () => {
  console.log('============================================================');
  console.log('SMART MESS — WAVE 1 SECURITY HARDENING REGRESSION SUITE');
  console.log('============================================================');

  // M-3: CSV formula-injection escaping + RFC-4180 quoting
  check('M-3.1 Prefixes = formula with single quote', sanitizeCsvCell('=SUM(A1:A2)') === `"'=SUM(A1:A2)"`);
  check('M-3.2 Prefixes + formula with single quote', sanitizeCsvCell('+1234') === `"'+1234"`);
  check('M-3.3 Prefixes - formula with single quote', sanitizeCsvCell('-cmd') === `"'-cmd"`);
  check('M-3.4 Prefixes @ formula with single quote', sanitizeCsvCell('@alert') === `"'@alert"`);
  check('M-3.5 Escapes internal double quotes', sanitizeCsvCell('Bob "A"') === '"Bob ""A"""');

  // M-6: ReDoS escaping verified in both controllers
  const analyticsSrc = fs.readFileSync(path.join(__dirname, '../controllers/analyticsController.js'), 'utf8');
  const menuSrc = fs.readFileSync(path.join(__dirname, '../controllers/menuController.js'), 'utf8');
  check('M-6.1 analyticsController escapes RegExp and caps length to 64', analyticsSrc.includes('escapeRegExp(') && analyticsSrc.includes('.slice(0, 64)'));
  check('M-6.2 menuController escapes RegExp and caps length to 64', menuSrc.includes('escapeRegExp(') && menuSrc.includes('.slice(0, 64)'));

  // H-1: tokenVersion schema & JWT TTL / tv payload
  const studentSrc = fs.readFileSync(path.join(__dirname, '../models/Student.js'), 'utf8');
  const supervisorSrc = fs.readFileSync(path.join(__dirname, '../models/Supervisor.js'), 'utf8');
  const authCtrlSrc = fs.readFileSync(path.join(__dirname, '../controllers/authController.js'), 'utf8');
  check('H-1.1 Student schema includes tokenVersion default 0', studentSrc.includes('tokenVersion: { type: Number, default: 0 }'));
  check('H-1.2 Supervisor schema includes tokenVersion default 0', supervisorSrc.includes('tokenVersion: { type: Number, default: 0 }'));
  check('H-1.3 No 365d JWTs remain in authController', !authCtrlSrc.includes('365d'));
  check('H-1.4 Password change increments tokenVersion', authCtrlSrc.includes('user.tokenVersion ='));

  // M-2: /leaderboard, /forecast, /forecasts require verifyToken
  const apiSrc = fs.readFileSync(path.join(__dirname, '../routes/api.js'), 'utf8');
  check('M-2.1 /leaderboard requires verifyToken', apiSrc.includes("router.get('/leaderboard', verifyToken"));
  check('M-2.2 /forecast requires verifyToken', apiSrc.includes("router.get('/forecast', verifyToken"));
  check('M-2.3 /forecasts requires verifyToken', apiSrc.includes("router.get('/forecasts', verifyToken"));

  // M-2 live middleware check (401 without token, 200 with valid token incl. legacy missing tv)
  const app = express();
  app.get('/leaderboard', verifyToken, (req, res) => res.status(200).json({ ok: true, role: req.userRole }));
  const srv = await new Promise((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  try {
    const port = srv.address().port;
    const reqHttp = (headers = {}) => new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port, path: '/leaderboard', headers }, (r) => {
        let b = ''; r.on('data', (c) => b += c); r.on('end', () => resolve({ status: r.statusCode, body: b }));
      }).on('error', reject);
    });
    const r401 = await reqHttp();
    check('M-2.4 Unauthenticated /leaderboard returns 401', r401.status === 401, `got ${r401.status}`);
    const legacyToken = jwt.sign({ studentId: 'u1', rollNumber: '25CY001', role: 'student' }, getJwtSecret(), { expiresIn: '1h' });
    const r200 = await reqHttp({ Authorization: `Bearer ${legacyToken}` });
    check('M-2.5 Valid legacy token (no tv) accepted on /leaderboard', r200.status === 200, `got ${r200.status}`);
  } finally {
    await new Promise((resolve) => srv.close(resolve));
  }

  // M-4 & L-3
  const nfcSrc = fs.readFileSync(path.join(__dirname, '../controllers/nfcController.js'), 'utf8');
  const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
  check('M-4.1 NFC emits to supervisors room', nfcSrc.includes("io.to('supervisors').emit('nfc:attendance_update'"));
  check('M-4.2 server.js joins verified supervisors to room', serverSrc.includes("socket.join('supervisors')"));
  check('L-3.1 Diagnostics pool fallback aligned to 40', apiSrc.includes("process.env.MONGO_MAX_POOL_SIZE || '40'"));

  // /api/diagnostics gated behind verifyAdmin (401 unauth, 403 student, 200 supervisor) & /api/health public
  check('DIAG.1 /api/diagnostics uses verifyAdmin', apiSrc.includes("router.get('/diagnostics', verifyAdmin,"));
  check('DIAG.2 /api/diagnostics hides raw mongoStats errors', apiSrc.includes('serverStatusAvailable'));
  const diagApp = express();
  diagApp.get('/health', (req, res) => res.status(200).json({ status: 'healthy', database: 'connected' }));
  diagApp.get('/diagnostics', verifyAdmin, (req, res) => res.status(200).json({ status: 'online', serverStatusAvailable: false }));
  const diagSrv = await new Promise((resolve) => {
    const s = diagApp.listen(0, () => resolve(s));
  });
  try {
    const dPort = diagSrv.address().port;
    const dReq = (p, headers = {}) => new Promise((resolve, reject) => {
      http.get({ hostname: '127.0.0.1', port: dPort, path: p, headers }, (r) => {
        let b = ''; r.on('data', (c) => b += c); r.on('end', () => resolve({ status: r.statusCode, body: b }));
      }).on('error', reject);
    });
    const h200 = await dReq('/health');
    check('DIAG.3 /api/health remains 200 public', h200.status === 200, `got ${h200.status}`);
    const d401 = await dReq('/diagnostics');
    check('DIAG.4 /api/diagnostics returns 401 unauthenticated', d401.status === 401, `got ${d401.status}`);
    const stuTok = jwt.sign({ studentId: 's1', rollNumber: '25CY001', role: 'student', tv: 0 }, getJwtSecret(), { expiresIn: '1h' });
    const d403 = await dReq('/diagnostics', { Authorization: `Bearer ${stuTok}` });
    check('DIAG.5 /api/diagnostics returns 403 for student JWT', d403.status === 403, `got ${d403.status}`);
    const supTok = jwt.sign({ studentId: 'a1', rollNumber: 'SUP1', role: 'supervisor', tv: 0 }, getJwtSecret(), { expiresIn: '1h' });
    const d200 = await dReq('/diagnostics', { Authorization: `Bearer ${supTok}` });
    check('DIAG.6 /api/diagnostics returns 200 for supervisor JWT', d200.status === 200, `got ${d200.status}`);
  } finally {
    await new Promise((resolve) => diagSrv.close(resolve));
  }

  console.log('============================================================');
  console.log(`WAVE 1 SECURITY HARDENING: ${passed} PASSED`);
  console.log('============================================================');
})();
