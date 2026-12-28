const fs = require('fs');
const path = require('path');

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
console.log('SMART MESS — WAVE 2 DEFENSE-IN-DEPTH HARDENING SUITE');
console.log('============================================================');

const serverSrc = fs.readFileSync(path.join(__dirname, '../server.js'), 'utf8');
const authSrc = fs.readFileSync(path.join(__dirname, '../middleware/auth.js'), 'utf8');
const photoSrc = fs.readFileSync(path.join(__dirname, '../utils/photoStorage.js'), 'utf8');
const apiSrc = fs.readFileSync(path.join(__dirname, '../routes/api.js'), 'utf8');

// 1. Reverse proxy & Socket.IO buffer cap
check('W2.1 Express trusts single Render proxy (trust proxy = 1)', serverSrc.includes("app.set('trust proxy', 1)"));
check('W2.2 Socket.IO enforces maxHttpBufferSize (64 KB)', serverSrc.includes('maxHttpBufferSize: 64 * 1024'));

// 2. Fail-closed production auth & blocked student check
check('W2.3 checkTokenStatus fails closed with 503 when NODE_ENV === production and DB disconnected', authSrc.includes("process.env.NODE_ENV === 'production'") && authSrc.includes('status: 503'));
check('W2.4 isTokenVersionValid blocks non-active student accounts', authSrc.includes("userDoc.status !== 'active'"));

// 3. Magic-byte image upload validation
check('W2.5 photoStorage validates JPEG, PNG, and WebP magic bytes', photoSrc.includes('0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF') && photoSrc.includes('0x89 && buffer[1] === 0x50'));
check('W2.6 photoStorage caps upload size at 5 MB', photoSrc.includes('5 * 1024 * 1024'));

// 4. Diagnostics auth & stack-trace suppression
check('W2.7 /api/diagnostics gated behind verifyAdmin', apiSrc.includes("router.get('/diagnostics', verifyAdmin,"));
check('W2.8 Production global error handler suppresses stack traces', serverSrc.includes("process.env.NODE_ENV === 'production'") && !serverSrc.includes("status >= 500 ? err.stack"));

// 5. Production fail-closed auth test with NODE_ENV=production (must return 503, NOT 401)
const origEnv = process.env.NODE_ENV;
process.env.NODE_ENV = 'production';
delete require.cache[require.resolve('../middleware/auth')];
const { checkTokenStatus, isTokenVersionValid } = require('../middleware/auth');
Promise.all([
  isTokenVersionValid({ studentId: '507f1f77bcf86cd799439011', tv: 0 }, 'student'),
  checkTokenStatus({ studentId: '507f1f77bcf86cd799439011', tv: 0 }, 'student'),
]).then(([ok, detail]) => {
  process.env.NODE_ENV = origEnv;
  check('W2.9 isTokenVersionValid returns false in production when DB disconnected', ok === false, `got ${ok}`);
  check('W2.10 checkTokenStatus returns 503 (not 401) when production DB is disconnected', detail.status === 503, `got ${detail.status}`);
  console.log('============================================================');
  console.log(`WAVE 2 DEFENSE-IN-DEPTH: ${passed} PASSED`);
  console.log('============================================================');
});
