// Regression test: atomic file writes must survive transient Windows locks.
//
// Bug: saveCache / saveDb / saveTargets wrote a fixed-name `<file>.tmp` and then
// renameSync'd it over the target. On Windows, when Defender / the indexer / an
// editor briefly holds a handle on the target, MoveFileEx fails with a sharing
// violation that libuv reports as EPERM. The error propagated up and failed the
// whole bytedance report (record #313 on 2026-08-05, #533 on 2026-12-05).
//
// Runs offline: fs.renameSync is monkeypatched to simulate the lock.

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { atomicWriteSync } = require('../atomic-write');

const DIR = path.join(__dirname, '..', 'tmp', 'atomic-write-test');
fs.mkdirSync(DIR, { recursive: true });
const TARGET = path.join(DIR, 'target.json');

const realRename = fs.renameSync;
const tests = [];
const test = (name, fn) => tests.push({ name, fn });

function failRename(times, code) {
  let calls = 0;
  fs.renameSync = (from, to) => {
    calls++;
    if (calls <= times) {
      const err = new Error(`${code}: simulated, rename '${from}' -> '${to}'`);
      err.code = code;
      throw err;
    }
    return realRename(from, to);
  };
  return () => calls;
}

const leftoverTmp = () => fs.readdirSync(DIR).filter(f => f.endsWith('.tmp'));

test('writes content when rename succeeds first time', () => {
  atomicWriteSync(TARGET, 'hello');
  assert.strictEqual(fs.readFileSync(TARGET, 'utf-8'), 'hello');
  assert.deepStrictEqual(leftoverTmp(), []);
});

test('retries through transient EPERM and succeeds', () => {
  const calls = failRename(2, 'EPERM');
  atomicWriteSync(TARGET, 'after-eperm');
  assert.strictEqual(calls(), 3, 'expected 2 failed attempts + 1 success');
  assert.strictEqual(fs.readFileSync(TARGET, 'utf-8'), 'after-eperm');
  assert.deepStrictEqual(leftoverTmp(), []);
});

test('EBUSY and EACCES are retried too', () => {
  failRename(1, 'EBUSY');
  atomicWriteSync(TARGET, 'busy');
  failRename(1, 'EACCES');
  atomicWriteSync(TARGET, 'acces');
  assert.strictEqual(fs.readFileSync(TARGET, 'utf-8'), 'acces');
});

test('persistent EPERM throws after bounded retries and cleans tmp', () => {
  fs.writeFileSync(TARGET, 'original');
  const calls = failRename(Infinity, 'EPERM');
  const t0 = Date.now();
  assert.throws(() => atomicWriteSync(TARGET, 'never'), e => e.code === 'EPERM');
  const elapsed = Date.now() - t0;
  assert.ok(calls() > 1 && calls() <= 10, `retry count must be bounded, got ${calls()}`);
  assert.ok(elapsed < 2000, `retry total time must be bounded, took ${elapsed}ms`);
  assert.strictEqual(fs.readFileSync(TARGET, 'utf-8'), 'original', 'target must be untouched');
  assert.deepStrictEqual(leftoverTmp(), [], 'tmp file must be cleaned up on failure');
});

test('non-retryable error throws immediately', () => {
  const calls = failRename(Infinity, 'ENOSPC');
  assert.throws(() => atomicWriteSync(TARGET, 'x'), e => e.code === 'ENOSPC');
  assert.strictEqual(calls(), 1);
  assert.deepStrictEqual(leftoverTmp(), []);
});

test('tmp names are unique per call (no fixed .tmp collision)', () => {
  const seen = [];
  fs.renameSync = (from, to) => { seen.push(from); return realRename(from, to); };
  atomicWriteSync(TARGET, 'a');
  atomicWriteSync(TARGET, 'b');
  assert.notStrictEqual(seen[0], seen[1]);
  assert.ok(seen.every(p => p !== TARGET + '.tmp'), 'must not use the fixed <file>.tmp name');
});

test('accepts Buffer content (used by db.js)', () => {
  atomicWriteSync(TARGET, Buffer.from([1, 2, 3]));
  assert.deepStrictEqual([...fs.readFileSync(TARGET)], [1, 2, 3]);
});

(async () => {
  let failed = 0;
  for (const { name, fn } of tests) {
    try {
      await fn();
      console.log(`  ok  ${name}`);
    } catch (err) {
      failed++;
      console.log(`FAIL  ${name}\n      ${err.message}`);
    } finally {
      fs.renameSync = realRename;
    }
  }
  fs.rmSync(DIR, { recursive: true, force: true });
  console.log(`\n${tests.length - failed}/${tests.length} passed`);
  process.exit(failed ? 1 : 0);
})();
