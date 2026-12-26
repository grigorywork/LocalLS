'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const [platform, asarFile, round] = process.argv.slice(2);
const largeMiB = Number(process.env.LOCALLS_AUDIT_LARGE_MIB || 64);
assert.ok(Number.isInteger(largeMiB) && largeMiB >= 64 && largeMiB <= 1024);
const project = path.resolve(__dirname, '../..', platform);
const asar = require(path.join(project, 'node_modules', '@electron', 'asar'));
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'localls-desktop-audit-'));
const extracted = path.join(work, 'application');
const share = path.join(work, 'share');
const source = path.join(work, 'source');
const output = path.join(work, 'output');

function drained(queue, submit) {
  return new Promise((resolve, reject) => {
    let ids;
    const finish = active => {
      if (active) return;
      clearTimeout(timer);
      queue.off('active', finish);
      resolve(ids.map(id => queue.items.find(job => job.id === id)));
    };
    const timer = setTimeout(() => {
      queue.off('active', finish);
      reject(new Error('Transfer queue did not drain'));
    }, largeMiB > 64 ? 240000 : 75000);
    queue.on('active', finish);
    try {
      ids = submit();
    } catch (error) {
      clearTimeout(timer);
      queue.off('active', finish);
      reject(error);
    }
  });
}

function completed(jobs) {
  for (const job of jobs) assert.equal(job?.state, 'completed', job?.error);
}

function key() {
  return crypto.generateKeyPairSync('rsa', {
    modulusLength: 3072,
    privateKeyEncoding: {type: 'pkcs1', format: 'pem'},
    publicKeyEncoding: {type: 'spki', format: 'pem'},
  }).privateKey;
}

async function contents(filename) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filename)) hash.update(chunk);
  return hash.digest('hex');
}

function writeFixture(filename, size) {
  const fd = fs.openSync(filename, 'wx');
  const buffer = Buffer.alloc(Math.min(size, 1024 * 1024));
  try {
    let written = 0;
    while (written < size) {
      const length = Math.min(buffer.length, size - written);
      crypto.randomFillSync(buffer, 0, length);
      let offset = 0;
      while (offset < length) offset += fs.writeSync(fd, buffer, offset, length - offset);
      written += length;
    }
  } finally {
    fs.closeSync(fd);
  }
}

async function audit() {
  asar.extractAll(asarFile, extracted);
  for (const dir of [share, source, output]) fs.mkdirSync(dir);
  const {EmbeddedServer} = require(path.join(extracted, 'src', 'embedded-server.cjs'));
  const {utils} = require(path.join(extracted, 'node_modules', 'ssh2'));
  const {Server, Transfers} = require(path.join(extracted, 'src', 'core.cjs'));
  const {planDownload} = require(path.join(extracted, 'src', 'transfer-plan.cjs'));
  const service = new EmbeddedServer();
  const client = new Server();
  const privateKey = key();
  const parsed = utils.parseKey(privateKey);
  const publicKey = parsed.type + ' ' + parsed.getPublicSSH().toString('base64');
  const sizes = [0, 1, 32767, 32768, 32769, 262143, 262144, 262145, 8*1048576+37, largeMiB*1048576+37];

  try {
    await service.start({
      host: '127.0.0.1', port: 0, root: share, user: 'localls', privateKey: key(),
      devices: [{publicKey, label: 'Temporary audit client'}],
    });
    const binding = service.pin;
    await client.connect({host: '127.0.0.1', port: service.port, user: 'localls', folder: '/'},
      {method: 'key', privateKey}, binding);
    const files = sizes.map((size, index) => {
      const name = `Файл ${index}.bin`;
      const local = path.join(source, name);
      writeFixture(local, size);
      return {local, remote: '/' + name, name, binding, direction: 'upload'};
    });

    const queue = new Transfers(client);
    completed(await drained(queue, () => queue.add(files)));
    for (const file of files) assert.equal(await contents(file.local), await contents(path.join(share, file.name)));
    const downloads = await planDownload({files: files.map(file => file.remote), folder: output, sftp: client.sftp, binding});
    completed(await drained(queue, () => queue.add(downloads)));
    for (const file of files) assert.equal(await contents(file.local), await contents(path.join(output, file.name)));

    const realWrite = client.sftp.write;
    let cancelled = false;
    client.sftp.write = function (...args) {
      const callback = args.pop();
      return realWrite.call(this, ...args, (error, result) => {
        if (!error && !cancelled) {
          cancelled = true;
          queue.cancel(queue.current.id);
        }
        callback(error, result);
      });
    };
    const local = files.at(-1).local;
    const [stopped] = await drained(queue, () => queue.add([
      {local, remote: '/cancel.bin', binding, direction: 'upload'},
    ]));
    client.sftp.write = realWrite;
    assert.equal(stopped.state, 'cancelled', stopped.error);
    assert.ok(cancelled && !fs.existsSync(path.join(share, 'cancel.bin')));

    const restored = new Transfers(client);
    restored.restore(JSON.parse(JSON.stringify(queue.snapshot())));
    completed(await drained(restored, () => restored.retry(stopped.id, binding)));
    assert.equal(await contents(local), await contents(path.join(share, 'cancel.bin')));
    for (const dir of [share, output]) {
      assert.ok(!fs.readdirSync(dir).some(name => name.startsWith('.localls-') || name.endsWith('.part')));
    }
    console.log(JSON.stringify({round: Number(round), platform: process.platform, asarFile,
      roundTrips: files.length, cancelled, restored: true,
      verifiedBytes: sizes.reduce((a, b) => a + b, 0) * 2 + sizes.at(-1)}));
  } finally {
    client.disconnect();
    await service.stop();
  }
}

audit().catch(error => {
  console.error(error);
  process.exitCode = 1;
}).finally(() => fs.rmSync(work, {recursive: true, force: true, maxRetries: 3}));
