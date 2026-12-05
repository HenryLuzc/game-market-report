const fs = require('fs');
const crypto = require('crypto');

// On Windows, MoveFileEx fails with a sharing violation while another process
// (Defender, the search indexer, an editor preview) briefly holds a handle on
// the target. libuv reports that as EPERM / EACCES / EBUSY. These clear within
// milliseconds, so a short bounded retry is enough.
const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RETRY_DELAYS_MS = [20, 40, 80, 160, 320]; // 6 attempts, ~620ms worst case

const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) {
  // Blocks the thread without spinning the CPU. The lock holder is another
  // process, so blocking here cannot deadlock against ourselves.
  Atomics.wait(sleepBuf, 0, 0, ms);
}

// Write to a unique temp file next to `target`, then rename it over `target`.
// The temp file is removed on any failure, so a lock never leaves debris behind.
function atomicWriteSync(target, data, encoding) {
  const tmp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, data, encoding);
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(tmp, target);
        return;
      } catch (err) {
        if (!RETRYABLE.has(err.code) || attempt >= RETRY_DELAYS_MS.length) throw err;
        sleepSync(RETRY_DELAYS_MS[attempt]);
      }
    }
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

module.exports = { atomicWriteSync };
