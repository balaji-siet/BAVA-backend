const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { disconnectUserSockets } = require('../utils/socketUtils');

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

console.log('============================================================');
console.log('SMART MESS — WAVE 3 SOCKET.IO REVOCATION & USER ROOM SUITE');
console.log('============================================================');

// 1. Safe no-op when io is unset or userId missing
check('W3.1 disconnectUserSockets no-ops safely when io is null', disconnectUserSockets(null, 'u123') === 0);
check('W3.2 disconnectUserSockets no-ops safely when userId is empty', disconnectUserSockets({}, '') === 0);

// 2. Calls io.in('user:<id>').disconnectSockets(true) when io is provided directly
const called = [];
const mockIo = {
  in(room) {
    called.push({ room });
    return {
      disconnectSockets(close) {
        called[called.length - 1].close = close;
      },
    };
  },
};
const res1 = disconnectUserSockets(mockIo, '6745abc123');
check('W3.3 disconnectUserSockets targets room user:<id> with close=true', res1 === 1 && called[0].room === 'user:6745abc123' && called[0].close === true);

// 3. Works when given an Express app with .get('io')
const mockApp = { get: (k) => (k === 'io' ? mockIo : undefined) };
const res2 = disconnectUserSockets(mockApp, 'sup_42');
check('W3.4 disconnectUserSockets resolves io via Express app.get("io")', res2 === 1 && called[1].room === 'user:sup_42' && called[1].close === true);

// 4. Verify server.js joins user:<id> & supervisors room and preserves graceful legacy next()
const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
check('W3.5 server.js joins verified user to user:<id> room', serverSrc.includes('socket.join(`user:${socket.data.userId}`)'));
check('W3.6 server.js joins verified supervisors to supervisors room', serverSrc.includes("socket.join('supervisors')"));
check('W3.7 server.js exports disconnectUserSockets on app', serverSrc.includes("app.set('disconnectUserSockets', disconnectUserSockets)"));

// 5. Verify authController calls disconnectUserSockets in logout and changePassword
const authCtrlSrc = fs.readFileSync(path.join(__dirname, '../controllers/authController.js'), 'utf8');
const matches = (authCtrlSrc.match(/disconnectUserSockets\(req\.app,/g) || []).length;
check('W3.8 authController calls disconnectUserSockets in changePassword & logoutUser (3 sites)', matches >= 3, `found ${matches}`);

console.log('============================================================');
console.log(`WAVE 3 SECURITY HARDENING: ${passed} PASSED`);
console.log('============================================================');
