'use strict';
const {openSource, verifySourceStat} = require('./local-source.cjs');
const {call} = require('./sftp-channel.cjs');
const BLOCK = 32768, WINDOW = 8 * BLOCK;

function check(signal) {
  if (signal.aborted) throw Object.assign(new Error('CANCELLED'), {name: 'AbortError'});
}

// Drain all requests in the window before reusing its buffer or closing the handle.
async function settle(requests) {
  const results = await Promise.allSettled(requests);
  const failure = results.find(result => result.status === 'rejected');
  if (failure) throw failure.reason;
}

async function readBlock(sftp, handle, buffer, position, signal, progress) {
  let filled = 0;
  while (filled < buffer.length) {
    check(signal);
    const remaining = buffer.length - filled;
    const n = await call(sftp, 'read', handle, buffer, filled, remaining, position + filled);
    if (!Number.isSafeInteger(n) || n <= 0 || n > remaining) throw new Error('SOURCE_CHANGED');
    filled += n;
    progress(n);
  }
}

async function verifyRemoteHandle(sftp, handle, expected) {
  let stat;
  try { stat = await call(sftp, 'fstat', handle); }
  catch (error) {
    if (error.code === 8) return; // Older SFTP implementations can explicitly decline FSTAT.
    throw error;
  }
  // SFTP v3 allows the server to omit fields. The queue also checks LSTAT by path.
  if ((stat.mode !== undefined && !stat.isFile()) ||
      (stat.size !== undefined && stat.size !== expected.size) ||
      (stat.mtime !== undefined && stat.mtime !== expected.mtime)) throw new Error('SOURCE_CHANGED');
}

async function downloadData(sftp, remote, output, size, signal, progress, expected) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('COPY_LIMIT');
  let handle;
  try {
    check(signal);
    handle = await call(sftp, 'open', remote, 'r');
    if (expected) await verifyRemoteHandle(sftp, handle, expected);
    const buffer = Buffer.allocUnsafe(Math.min(size, WINDOW));
    for (let position = 0; position < size; position += WINDOW) {
      check(signal);
      const length = Math.min(buffer.length, size - position), reads = [];
      for (let offset = 0; offset < length; offset += BLOCK) {
        reads.push(readBlock(sftp, handle, buffer.subarray(offset, Math.min(offset + BLOCK, length)), position + offset, signal, progress));
      }
      await settle(reads);
      let written = 0;
      while (written < length) {
        check(signal);
        const remaining = length - written;
        const {bytesWritten} = await output.write(buffer, written, remaining, position + written);
        if (!Number.isSafeInteger(bytesWritten) || bytesWritten <= 0 || bytesWritten > remaining) throw new Error('WRITE_FAILED');
        written += bytesWritten;
      }
    }
  } finally {
    if (handle) await call(sftp, 'close', handle);
  }
}

async function uploadData(sftp, local, remote, size, signal, progress, onOpen, contentHash, expected) {
  let input, handle;
  try {
    check(signal);
    const source = await openSource(local, expected);
    input = source.handle;
    if (source.snapshot.size !== size) throw new Error('SOURCE_CHANGED');
    check(signal);
    handle = await call(sftp, 'open', remote, 'wx', 0o600);
    onOpen?.();
    const buffer = Buffer.allocUnsafe(Math.min(size, WINDOW));
    for (let position = 0; position < size; position += WINDOW) {
      const length = Math.min(buffer.length, size - position);
      let filled = 0;
      while (filled < length) {
        check(signal);
        const remaining = length - filled;
        const {bytesRead} = await input.read(buffer, filled, remaining, position + filled);
        if (!Number.isSafeInteger(bytesRead) || bytesRead <= 0 || bytesRead > remaining) throw new Error('SOURCE_CHANGED');
        filled += bytesRead;
      }
      contentHash?.update(buffer.subarray(0, length));
      check(signal);
      const writes = [];
      for (let offset = 0; offset < length; offset += BLOCK) {
        const count = Math.min(BLOCK, length - offset);
        writes.push(call(sftp, 'write', handle, buffer, offset, count, position + offset).then(() => progress(count)));
      }
      await settle(writes);
    }
    check(signal);
    verifySourceStat(await input.stat({bigint: true}), source.snapshot);
  } finally {
    try { if (handle) await call(sftp, 'close', handle); }
    finally { await input?.close(); }
  }
}

module.exports = {downloadData, uploadData};
