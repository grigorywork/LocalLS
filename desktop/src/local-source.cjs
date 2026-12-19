'use strict';
const fs = require('node:fs');

const noFollow = fs.constants.O_NOFOLLOW || 0;
const openFlags = fs.constants.O_RDONLY | noFollow | (fs.constants.O_NONBLOCK || 0);

function describeSource(stat) {
  if (!stat.isFile()) throw new Error('COPY_LINK');
  if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('COPY_LIMIT');
  return {
    dev: String(stat.dev), ino: String(stat.ino), size: Number(stat.size),
    mtime: String(stat.mtimeNs), ctime: String(stat.ctimeNs),
  };
}

function verifySourceStat(stat, expected) {
  if (!stat.isFile() || String(stat.dev) !== expected.dev || String(stat.ino) !== expected.ino ||
      Number(stat.size) !== expected.size || String(stat.mtimeNs) !== expected.mtime ||
      (expected.ctime !== undefined && String(stat.ctimeNs) !== expected.ctime)) {
    throw new Error('SOURCE_CHANGED');
  }
}

async function openSource(file, expected) {
  if (!expected || !noFollow) {
    const pathStat = await fs.promises.lstat(file, {bigint: true});
    if (expected) verifySourceStat(pathStat, expected);
    else expected = describeSource(pathStat);
  }
  let handle;
  try {
    handle = await fs.promises.open(file, openFlags);
    const stat = await handle.stat({bigint: true});
    verifySourceStat(stat, expected);
    return {handle, stat, snapshot: describeSource(stat)};
  } catch (error) {
    await handle?.close().catch(() => {});
    if (['ELOOP', 'ENOENT'].includes(error.code)) throw new Error('SOURCE_CHANGED', {cause: error});
    throw error;
  }
}

module.exports = {describeSource, verifySourceStat, openSource};
