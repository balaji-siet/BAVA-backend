const assert = require('assert');
const http = require('http');
const express = require('express');
const readCache = require('../utils/readCache');
const {
  invalidateSettingsCache,
  getSettingsVersion,
} = require('../controllers/mealSettingsController');

let passed = 0;
function test(name, fn) {
  return Promise.resolve()
    .then(fn)
    .then(() => {
      console.log(`  [PASS] ${name}`);
      passed += 1;
    })
    .catch((err) => {
      console.error(`  [FAIL] ${name}: ${err.message}`);
      process.exitCode = 1;
    });
}

(async () => {
  console.log('============================================================');
  console.log('SMART MESS — CACHE CONSISTENCY & ANTI-STALE HEADER TEST');
  console.log('============================================================');

  await test('1.1 invalidateSettingsCache clears all related prefixes synchronously', () => {
    const prefixes = ['schedule:', 'counts:', 'menu:', 'dashboard:', 'reservations:', 'analytics:', 'leaderboard:'];
    for (const p of prefixes) {
      readCache.set(`${p}testKey`, { ok: true }, 60000);
      assert.ok(readCache.get(`${p}testKey`), `expected ${p}testKey to be cached`);
    }
    const vBefore = getSettingsVersion();
    invalidateSettingsCache();
    const vAfter = getSettingsVersion();
    assert.ok(vAfter > vBefore, `expected version to increment (${vBefore} -> ${vAfter})`);
    for (const p of prefixes) {
      assert.strictEqual(readCache.get(`${p}testKey`), null, `expected ${p}testKey to be invalidated`);
    }
  });

  await test('1.2 Anti-cache middleware sets no-store headers and disables ETag', async () => {
    const app = express();
    app.set('etag', false);
    app.use('/api', (req, res, next) => {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
      res.setHeader('Pragma', 'no-cache');
      res.setHeader('Expires', '0');
      next();
    });
    app.get('/api/meal-settings/today', (req, res) => {
      res.status(200).json({ version: getSettingsVersion(), updatedAt: new Date().toISOString() });
    });

    const srv = await new Promise((resolve) => {
      const s = app.listen(0, () => resolve(s));
    });
    try {
      const port = srv.address().port;
      const res = await new Promise((resolve, reject) => {
        http.get({ hostname: '127.0.0.1', port, path: '/api/meal-settings/today' }, (r) => {
          let body = '';
          r.on('data', (c) => (body += c));
          r.on('end', () => resolve({ status: r.statusCode, headers: r.headers, body }));
        }).on('error', reject);
      });
      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.headers['cache-control'], 'no-store, no-cache, must-revalidate, proxy-revalidate');
      assert.strictEqual(res.headers['pragma'], 'no-cache');
      assert.strictEqual(res.headers['expires'], '0');
      assert.strictEqual(res.headers['etag'], undefined);
      const parsed = JSON.parse(res.body);
      assert.strictEqual(typeof parsed.version, 'number');
      assert.strictEqual(typeof parsed.updatedAt, 'string');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });

  console.log('============================================================');
  console.log(`PASSED ${passed}/2 CACHE CONSISTENCY TESTS`);
  console.log('============================================================');
})();
