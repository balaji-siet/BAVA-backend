const assert = require('assert');
const { getEffectiveCutoffDate, evaluateMealCutoff } = require('../utils/cutoffUtils');

console.log('============================================================');
console.log('SMART MESS — BREAKFAST D-1 CUTOFF ENFORCEMENT TEST SUITE');
console.log('============================================================');

const D = '2026-12-31';

// 1. Date shift helper
assert.strictEqual(getEffectiveCutoffDate('breakfast', D), '2026-12-30');
assert.strictEqual(getEffectiveCutoffDate('lunch', D), '2026-12-31');
assert.strictEqual(getEffectiveCutoffDate('snacks', D), '2026-12-31');
assert.strictEqual(getEffectiveCutoffDate('dinner', D), '2026-12-31');
console.log('  [PASS] 1. Breakfast locks on D-1 (2026-12-30); others on D (2026-12-31)');

// 2. At 2026-12-30 21:59 IST -> Breakfast OPEN
const t1 = new Date('2026-12-30T21:59:00.000+05:30');
assert.strictEqual(evaluateMealCutoff('breakfast', D, '22:00', t1).status, 'OPEN');
console.log('  [PASS] 2. 2026-12-30 21:59 IST -> Breakfast OPEN');

// 3. At 2026-12-30 22:00 IST -> Breakfast CLOSED, Lunch/Snacks/Dinner OPEN
const t2 = new Date('2026-12-30T22:00:00.000+05:30');
assert.strictEqual(evaluateMealCutoff('breakfast', D, '22:00', t2).status, 'CLOSED');
assert.strictEqual(evaluateMealCutoff('lunch', D, '09:00', t2).status, 'OPEN');
assert.strictEqual(evaluateMealCutoff('snacks', D, '15:00', t2).status, 'OPEN');
assert.strictEqual(evaluateMealCutoff('dinner', D, '18:00', t2).status, 'OPEN');
console.log('  [PASS] 3. 2026-12-30 22:00 IST -> Breakfast CLOSED, others OPEN');

// 4. At 2026-12-31 08:59 IST -> Lunch OPEN; 09:00 IST -> Lunch CLOSED
assert.strictEqual(evaluateMealCutoff('lunch', D, '09:00', new Date('2026-12-31T08:59:00.000+05:30')).status, 'OPEN');
assert.strictEqual(evaluateMealCutoff('lunch', D, '09:00', new Date('2026-12-31T09:00:00.000+05:30')).status, 'CLOSED');
console.log('  [PASS] 4. Lunch boundary 08:59 OPEN / 09:00 CLOSED');

// 5. Shifting date picker shifts Breakfast to new D-1
assert.strictEqual(getEffectiveCutoffDate('breakfast', '2027-01-01'), '2026-12-31');
assert.strictEqual(getEffectiveCutoffDate('lunch', '2027-01-01'), '2027-01-01');
console.log('  [PASS] 5. Year rollover 2027-01-01 -> Breakfast locks on 2026-12-31');

console.log('============================================================');
console.log('BREAKFAST D-1 CUTOFF TESTS: 5 PASSED');
console.log('============================================================');
