'use strict';
const {t}=require('./i18n.cjs');
const crypto = require('node:crypto');
const { isIP } = require('node:net');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const {downloadData,uploadData}=require('./data-transfer.cjs');
const {describeSource} = require('./local-source.cjs');
const {TrafficHistory} = require('./traffic-history.cjs');
const {QueueRate,queueEstimate}=require('./queue-estimate.cjs');
const {call,protect:protectSftp}=require('./sftp-channel.cjs');

function profile(input) {
  if (!input || typeof input !== 'object') throw new Error(t('Некорректный профиль'));
  const host = String(input.host || '').trim();
  const user = String(input.user || '').trim();
  const port = Number(input.port);
  const folder = String(input.folder || '.');
  const validHost = /^[a-zA-Z0-9][a-zA-Z0-9.:-]{0,252}$/.test(host) || (/^[0-9a-fA-F:.]+$/.test(host) && isIP(host) === 6);
  if (!validHost || !Number.isInteger(port) || port < 1 || port > 65535 || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}$/.test(user) || folder.includes('\0') || folder.length > 4096) throw new Error(t('Проверьте адрес, порт и пользователя'));
  const fingerprint = String(input.fingerprint || '');
  if (fingerprint && !/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw new Error(t('Некорректный отпечаток SSH'));
  return { format: 'localls-server-v1', host, port, user, folder, fingerprint };
}
function formatBytes(n){if(n<1024)return n+t(' Б');if(n<1048576)return (n/1024).toFixed(1)+t(' КБ');if(n<1073741824)return (n/1048576).toFixed(1)+t(' МБ');return (n/1073741824).toFixed(1)+t(' ГБ');}
function endpoint(p) { return `${p.host.toLowerCase()}:${p.port}`; }
function fingerprint(key) { return 'SHA256:' + crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/, ''); }
function name(value) {
  if (typeof value !== 'string' || !value || value === '.' || value === '..' || /[\\/\x00-\x1f]/.test(value) || value.length > 255) throw new Error(t('Недопустимое имя файла'));
  return value;
}
function remotePath(value) {
  if (typeof value !== 'string' || value.includes('\0') || value.length > 4096) throw new Error(t('Недопустимый путь'));
  return value;
}
function safeDownloadName(value,platform=process.platform) {
  name(value);
  if (platform==='win32'&&(/[<>:"|?*]/.test(value) || /[. ]$/.test(value) || /^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)/i.test(value))) throw new Error(t('Имя файла несовместимо с Windows'));
  return value;
}
function publicError(err) {
  const known={PREVIEW_FORMAT:t('Просмотр доступен для фото, видео, аудио и PDF.'),PREVIEW_LARGE:t('Для просмотра файла больше 128 МБ сначала скачай его на компьютер.'),PREVIEW_CHANGED:t('Файл изменился. Открой просмотр ещё раз.'),PREVIEW_CANCELLED:t('Просмотр закрыт.'),PREVIEW_TIMEOUT:t('Сервер не ответил при подготовке просмотра.'),PREVIEW_FAILED:t('Не удалось подготовить просмотр файла.'),PASSWORD_LONG:t('Пароль: максимум 4096 символов.'),CONNECTION_CHANGED:t('Параметры подключения изменились. Подключитесь заново.'),QUEUE_STORE:t('Не удалось сохранить очередь. Освободи место в папке приложения и повтори.'),COPY_LINK:t('Передача ссылок и специальных файлов не поддерживается. Выбери обычные файлы или папки без ссылок.'),COPY_LIMIT:t('Слишком большая папка или истекло время подготовки. За один раз можно выбрать до 1000 элементов и 48 уровней.'),COPY_FOLDER_CHANGED:t('Выбранная папка изменилась. Выбери её заново; прежние файлы сохранены.'),SCAN_TIMEOUT:t('Сервер не ответил при подготовке папки. Проверь соединение и повтори.'),RETRY_PROFILE:t('Подключись к прежнему серверу для повтора. Старые задания без привязки к ключу выбери заново.'),CLIENT_VAULT_UNREADABLE:t('Сохранённое хранилище доступа не удалось открыть. Ключи не заменены; восстанови доступ к системной связке ключей Fedora.'),SERVER_VAULT_REQUIRED:t('Системная связка ключей Fedora недоступна. Ключ сервера не создан.'),SERVER_VAULT_UNREADABLE:t('Не удалось открыть прежний ключ сервера. Он сохранён без замены; восстанови доступ к системной связке ключей Fedora.'),SERVER_VAULT_WRITE:t('Не удалось сохранить ключ сервера. Проверь доступ к папке приложения.'),SERVER_CONFIG_UNREADABLE:t('Не удалось прочитать настройки сервера. Прежние устройства и данные не сброшены.'),SERVER_STOP_FIRST:t('Сначала останови сервер для изменения его параметров.'),SERVER_NO_NETWORK:t('Подключи компьютер к локальной сети, чтобы показать QR-код.'),DEVICE_LIMIT:t('Уже разрешено десять устройств. Сначала отзови доступ одного из них.'),PORT_BUSY:t('Этот порт уже занят. Выбери другой в настройках сервера.'),SOURCE_CHANGED:t('Исходный файл изменился. Повторите передачу.'),QR_VAULT_UNREADABLE:t('Сохранённое хранилище ключей не удалось открыть. Прежние ключи не заменены; восстанови доступ к системному хранилищу.'),QR_INVALID:t('Это не QR подключения к серверу LocalLS.'),QR_EXPIRED:t('QR истёк. Обнови его на телефоне-сервере.'),QR_IMAGE_INVALID:t('На изображении не найден читаемый QR LocalLS. Выбери чёткое фото или скриншот.'),QR_VAULT_REQUIRED:t('Системное защищённое хранилище недоступно. Включи его, чтобы сохранить привязку без повторного QR.'),KEY_INVALID:t('Ключ не распознан или неверна парольная фраза.'),KEY_WEAK:t('Используйте RSA не менее 3072 бит или Ed25519/ECDSA.'),KEY_UNSUPPORTED:t('Тип SSH-ключа не поддерживается.'),KEY_GENERATION_FAILED:t('Не удалось создать SSH-ключ.'),KEY_REMOTE_UNSAFE:t('Папка .ssh или authorized_keys имеет небезопасный тип или размер.'),KEY_MISSING:t('Создайте или импортируйте SSH-ключ в разделе безопасности.'),KEY_BOOTSTRAP_REQUIRED:t('Для установки публичного ключа введите действующий пароль сервера.'),NOT_CONNECTED:t('Сначала подключитесь к SSH-серверу.'),FILES_ONLY:t('Для передачи выберите файлы внутри папки.'),DEST_EXISTS:t('Файл с таким именем уже существует.'),DEST_CHANGED:t('Файл на сервере изменился. Выберите его заново перед заменой.'),EXISTS:t('Это имя уже занято.'),NO_KEY:t('Не удалось получить ключ SSH-сервера.')};
  if(known[err?.message])return known[err.message];
  if (err?.code === 'HOST_KEY_CHANGED') return t('Ключ сервера изменился. Подключение заблокировано.');
  if (err?.code === 'ABORT_ERR' || err?.name === 'AbortError') return t('Передача отменена');
  if (err?.level === 'client-authentication') return t('Сервер отклонил вход. Проверьте профиль и разрешение доступа на сервере.');
  if (err?.code === 'ENOTFOUND') return t('Адрес сервера не найден');
  if (err?.code === 'ECONNREFUSED') return t('SSH-порт недоступен');
  if (err?.code === 'ETIMEDOUT') return t('Сервер не ответил вовремя');
  if (err?.code === 'ENOENT' || err?.code === 2) return t('Файл или папка не найдены');
  if (err?.code === 'EACCES' || err?.code === 3) return t('Нет доступа к файлу или папке');
  return t('Операция не выполнена. Проверьте соединение и права доступа.');
}
class Server extends EventEmitter {
  constructor(Client) { super(); this.Client = Client || require('ssh2').Client; this.client = null; this.sftp = null; this.location = '.'; }
  probe(p) {
    p = profile(p);
    return new Promise((resolve, reject) => {
      const c = new this.Client(); let found = false;
      c.on('error', err => { if (!found) reject(err); });
      c.on('close', () => { if (!found) reject(new Error('NO_KEY')); });
      c.connect({ host: p.host, port: p.port, username: p.user, readyTimeout: 12000,
        authHandler: ['none'], hostVerifier: key => { found = true; resolve(fingerprint(key)); return false; } });
      c.setNoDelay?.(true);
    });
  }
  async connect(p, credential, trusted) {
    p = profile(p); this.disconnect();
    const auth=typeof credential==='string'?{method:'password',password:credential}:credential;
    if(!auth||!['password','key'].includes(auth.method))throw new Error('AUTH_INVALID');
    if(auth.method==='key')require('./security.cjs').inspectIdentity(auth.privateKey,auth.passphrase||'');
    if (!trusted || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(trusted)) throw Object.assign(new Error('UNTRUSTED'), { code: 'HOST_KEY_CHANGED' });
    const c = new this.Client(); this.client = c;
    let setupTimer, onSetupClosed;
    const requireCurrent = () => { if (this.client !== c) throw new Error('NOT_CONNECTED'); };
    try {
      await new Promise((resolve, reject) => {
        let mismatch = false;
        c.on('error', err => reject(mismatch ? Object.assign(new Error('CHANGED'), { code: 'HOST_KEY_CHANGED' }) : err));
        c.on('close', () => { if (this.client === c) { this.sftp = null; this.client = null; this.emit('closed'); } reject(new Error('CLOSED')); });
        c.once('ready', resolve);
        c.connect({ host: p.host, port: p.port, username: p.user, ...(auth.method==='key'?{privateKey:auth.privateKey,passphrase:auth.passphrase||'',authHandler:['publickey']}:{password:auth.password||'',authHandler:['password']}),
          readyTimeout: 15000, keepaliveInterval: 15000, keepaliveCountMax: 3,
          hostVerifier: key => { mismatch = fingerprint(key) !== trusted; return !mismatch; } });
        c.setNoDelay?.(true);
      });
      requireCurrent();
      const setupStopped = new Promise((_, reject) => {
        onSetupClosed = () => reject(new Error('NOT_CONNECTED'));
        c.once('close', onSetupClosed);
        setupTimer = setTimeout(() => reject(Object.assign(new Error('TIMEOUT'), {code:'ETIMEDOUT'})), 15000);
        setupTimer.unref?.();
      });
      const channelReady = new Promise((resolve, reject) => c.sftp((error, channel) => error ? reject(error) : resolve(channel)));
      const s = await Promise.race([channelReady, setupStopped]);
      requireCurrent();
      protectSftp(s);
      this.sftp = s;
      const channelClosed=()=>{if(this.client===c&&this.sftp===s){this.disconnect();this.emit('closed');}};
      s.once?.('end',channelClosed);s.once?.('close',channelClosed);s.once?.('error',channelClosed);
      const location = await Promise.race([call(s, 'realpath', p.folder), setupStopped]);
      requireCurrent();
      const result = await Promise.race([this.list(location), setupStopped]);
      requireCurrent();
      this.location = location;
      return result;
    } catch (error) {
      // A superseded setup owns only its original client, never the new session.
      if (this.client === c) { this.client = null; this.sftp = null; }
      c.end();
      throw error;
    } finally {
      clearTimeout(setupTimer);
      if (onSetupClosed) c.removeListener('close', onSetupClosed);
    }
  }
  disconnect() { if (this.client) this.client.end(); this.client = null; this.sftp = null; this.statsOpening = null; }
  requireSftp() { if (!this.sftp) throw new Error('NOT_CONNECTED'); return this.sftp; }
  supportsBatchUploads() {
    const client = this.client;
    if (!client || !this.sftp) return Promise.resolve(false);
    if (this.batchCapability?.client === client) return this.batchCapability.result;
    const result = new Promise(resolve => {
      const finish = supported => {
        clearTimeout(timer);
        client.removeListener('close', closed);
        resolve(supported && this.client === client);
      };
      const closed = () => finish(false);
      const timer = setTimeout(closed, 1500);
      client.once('close', closed);
      try {
        client.subsys('localls-file-batch-v1', (error, channel) => {
          if (channel) {
            channel.on('error', () => {});
            channel.resume();
            channel.stderr?.resume();
            channel.close();
          }
          finish(!error && Boolean(channel));
        });
      } catch {
        finish(false);
      }
    });
    this.batchCapability = {client, result};
    return result;
  }
  async list(folder) {
    const s = this.requireSftp(); const resolved = await call(s, 'realpath', remotePath(folder));
    const entries = await call(s, 'readdir', resolved);
    return { path: resolved, entries: entries.filter(e => !['.', '..'].includes(e.filename)).map(e => ({ name: e.filename, path: path.posix.join(resolved, e.filename), directory: e.attrs.isDirectory(), link: e.attrs.isSymbolicLink(), size: e.attrs.size, modified: e.attrs.mtime * 1000 })).sort((a,b) => Number(b.directory)-Number(a.directory) || a.name.localeCompare(b.name)) };
  }
  async stats() {
    if (!this.client) throw new Error('NOT_CONNECTED');
    const current = this.client, deadline = performance.now() + 3500;
    const timeout = () => Object.assign(new Error('TIMEOUT'), {code: 'ETIMEDOUT'});
    if (this.statsOpening?.client === current) throw timeout();
    // ssh2 exposes the channel only after the server accepts the request. If that
    // reply times out, keep one marker until it arrives instead of leaking another
    // pending channel on each refresh. Working SFTP remains connected.
    const beginOpen = () => {
      if (this.statsOpening?.client === current) throw timeout();
      const token = {client: current}; this.statsOpening = token;
      return () => { if (this.statsOpening === token) this.statsOpening = null; };
    };
    const requireCurrent = () => { if (this.client !== current) throw new Error('NOT_CONNECTED'); };
    const readTelemetry = protocol => new Promise(resolve => {
      const remaining = deadline - performance.now();
      if (remaining <= 0 || this.statsOpening?.client === current) return resolve(null);
      const releaseOpening = beginOpen();
      let stream, done = false, data = '';
      const closed = () => { releaseOpening(); finish(null); };
      const finish = value => {
        if (done) return; done = true; clearTimeout(timer);
        current.removeListener('close', closed); current.removeListener('end', closed);
        stream?.close(); resolve(value);
      };
      const timer = setTimeout(() => finish(null), remaining);
      current.once('close', closed); current.once('end', closed);
      try { current.subsys(protocol, (error, channel) => {
        releaseOpening();
        if (error) return finish(null);
        stream = channel; stream.on('error', () => finish(null));
        if (done) { stream.resume(); stream.stderr?.resume(); stream.close(); return; }
        stream.on('data', chunk => { data += chunk.toString('ascii'); if (data.length > 256) finish(null); });
        stream.on('close', () => {
          try {
            const fields = data.split('\n'), version3 = protocol === 'localls-status-v3', version2 = protocol !== 'localls-status-v1';
            const numeric = fields.slice(1, version3 ? -2 : -1), deviceKind = version3 ? fields.at(-2) : 'unknown';
            if (fields.length !== (version3 ? 8 : version2 ? 7 : 6) || fields[0] !== protocol || fields.at(-1) !== '' || !['pc','phone','tablet','unknown'].includes(deviceKind) || numeric.some(v => !/^(-1|0|[1-9][0-9]{0,18})$/.test(v))) return finish(null);
            const values = numeric.map(Number), [battery, free, total, uptime] = values, charging = version2 ? values[4] : -1;
            if (values.some(v => !Number.isSafeInteger(v) || v < -1) || battery > 100 || charging > 1 || free >= 0 && total >= 0 && free > total) return finish(null);
            finish({deviceKind, battery: battery < 0 ? '—' : battery + '%', freeBytes: free, totalBytes: total, charging,
              uptime: uptime < 0 ? '—' : Math.floor(uptime / 3600) + t(' ч ') + Math.floor(uptime % 3600 / 60) + t(' мин'), disk: free < 0 ? '—' : formatBytes(free)});
          } catch { finish(null); }
        });
      }); } catch { releaseOpening(); finish(null); }
    });
    for (const protocol of ['localls-status-v3', 'localls-status-v2', 'localls-status-v1']) {
      const telemetry = await readTelemetry(protocol); requireCurrent();
      if (telemetry) return telemetry;
    }
    const releaseOpening = beginOpen();
    return new Promise((resolve, reject) => {
      let stream, done = false, data = '';
      const closed = () => { releaseOpening(); finish(new Error('NOT_CONNECTED')); };
      const finish = (error, value) => {
        if (done) return; done = true; clearTimeout(timer);
        current.removeListener('close', closed); current.removeListener('end', closed);
        stream?.close();
        if (this.client !== current) error = new Error('NOT_CONNECTED');
        error ? reject(error) : resolve(value);
      };
      // Include SSH channel opening and exec acceptance in the existing timeout.
      const timer = setTimeout(() => finish(timeout()), 10000);
      current.once('close', closed); current.once('end', closed);
      try { current.exec('LC_ALL=C uptime; LC_ALL=C df -Pk .', {pty: false}, (error, channel) => {
        releaseOpening();
        if (error) return finish(error);
        stream = channel; stream.on('error', error => finish(error));
        if (done) { stream.resume(); stream.stderr?.resume(); stream.close(); return; }
        if (this.client !== current) return finish(new Error('NOT_CONNECTED'));
        stream.on('data', chunk => { if (data.length < 8000) data += chunk.toString().slice(0, 8000 - data.length); });
        stream.on('close', () => {
          const lines = data.trim().split('\n'), disk = lines.find(line => /\d+%/.test(line)), fields = disk?.trim().split(/\s+/);
          const byteCount = index => fields && /^\d+$/.test(fields[index] || '') && Number.isSafeInteger(Number(fields[index]) * 1024) ? Number(fields[index]) * 1024 : -1;
          let total = byteCount(1), free = byteCount(3); if (free >= 0 && total >= 0 && free > total) free = total = -1;
          finish(null, {uptime: lines[0]?.slice(0, 160) || '—', disk: free >= 0 ? formatBytes(free) : '—', battery: '—', freeBytes: free, totalBytes: total, charging: -1});
        });
      }); } catch (error) { releaseOpening(); finish(error); }
    });
  }
}
const MAX_PENDING_JOBS = 1000;
const MAX_JOURNAL_JOBS = 1200;
const JOB_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
function pendingJob(job) {
  return job.state === 'queued' || job.state === 'running';
}
function retryableJob(job) {
  return job.state === 'failed' || job.state === 'cancelled';
}
function recoveredJob(job) {
  return job.state === 'failed' && job.recovered;
}
function retainJobs(entries) {
  if (entries.length <= MAX_JOURNAL_JOBS) return entries;
  const unfinished = entries.filter(pendingJob).slice(-MAX_PENDING_JOBS);
  const remaining = MAX_PENDING_JOBS - unfinished.length;
  const recovered = remaining ? entries.filter(recoveredJob).slice(-remaining) : [];
  const priority = new Set([...unfinished, ...recovered]);
  const history = new Set(entries.filter(job => !pendingJob(job) && !priority.has(job))
    .slice(-(MAX_JOURNAL_JOBS - priority.size)));
  return entries.filter(job => priority.has(job) || history.has(job));
}
async function remoteFileStat(channel, remote) {
  let stat;
  try {
    stat = await call(channel, 'lstat', remote);
  } catch (error) {
    if (error.code === 2) return null;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('DEST_EXISTS');
  return stat;
}
async function verifyOverwriteTarget(channel, job) {
  const target = await remoteFileStat(channel, job.remote);
  const expected = job.overwriteSnapshot;
  if (expected && (!target || target.size !== expected.size || target.mtime !== expected.mtime)) {
    throw new Error('DEST_CHANGED');
  }
  return target;
}
async function matchesPublishedUpload(channel, remote, target, expected, signal) {
  if (target.size !== expected.size || !Number.isSafeInteger(expected.size) || expected.size < 0 ||
      !/^[0-9a-f]{64}$/.test(expected.sha256)) return false;
  const hash = crypto.createHash('sha256');
  const output = {
    write(buffer, start, length) {
      hash.update(buffer.subarray(start, start + length));
      return {bytesWritten: length};
    }
  };
  await downloadData(channel, remote, output, expected.size, signal, () => {}, target);
  if (hash.digest('hex') !== expected.sha256) return false;
  const after = await remoteFileStat(channel, remote);
  return after?.size === target.size && after.mtime === target.mtime;
}
async function reconcileUploadPublication(channel, job, signal) {
  if (await remoteFileStat(channel, stagingPath(job))) return false;
  const target = await remoteFileStat(channel, job.remote);
  if (!target) return false;
  if (!await matchesPublishedUpload(channel, job.remote, target, job.uploadPublication, signal)) throw new Error('DEST_CHANGED');
  signal.throwIfAborted();
  return true;
}
function clearLegacyReplacement(job) {
  delete job.backupRemote;
  delete job.legacyReplacement;
}
async function reconcilePreviousUpload(channel, job, signal, expected) {
  const backup = job.backupRemote;
  if (!/^\.localls-[0-9a-f-]{36}\.previous$/.test(path.posix.basename(backup)) ||
      path.posix.dirname(backup) !== path.posix.dirname(job.remote)) throw new Error('DEST_EXISTS');
  const previous = await remoteFileStat(channel, backup);
  const target = (previous || expected) ? await remoteFileStat(channel, job.remote) : null;
  if (target && expected && await matchesPublishedUpload(channel, job.remote, target, expected, signal)) {
    // A lost rename reply can leave the published file and the original copy.
    // Compare the contents before accepting the publication or discarding the original.
    signal.throwIfAborted();
    await discardInterruptedPart(channel, job, stagingPath(job));
    if (previous) await call(channel, 'unlink', backup);
    clearLegacyReplacement(job);
    return true;
  }
  if (previous) {
    if (target) throw new Error('DEST_EXISTS');
    signal?.throwIfAborted();
    await call(channel, 'rename', backup, job.remote);
  }
  clearLegacyReplacement(job);
  return false;
}
function stagingPath(job) {
  const part = '.localls-' + job.stagingId + '.part';
  return job.direction === 'download'
    ? path.join(path.dirname(job.local), part)
    : path.posix.join(path.posix.dirname(remotePath(job.remote)), part);
}
async function discardInterruptedPart(channel, job, staged) {
  if (!job.retryOf) return;
  if (job.direction === 'upload') {
    if (await remoteFileStat(channel, staged)) await call(channel, 'unlink', staged);
    return;
  }
  try {
    const stat = await fs.promises.lstat(staged);
    if (!stat.isFile() || stat.isSymbolicLink()) throw new Error('DEST_EXISTS');
    await fs.promises.unlink(staged);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
class Transfers extends EventEmitter {
  #channels = new WeakMap();
  constructor(server) { super(); this.server = server; this.items = []; this.running = false; this.current = null; this.traffic = new TrafficHistory();this.queueRate=new QueueRate(); }
  add(specs) {
    if (this.clearing) throw new Error('BUSY');
    if (!Array.isArray(specs) || this.pendingCount + specs.length > MAX_PENDING_JOBS) throw new Error('BAD_QUEUE');
    const jobs = specs.map(spec => {
      const id = crypto.randomUUID();
      const stagingId = JOB_ID.test(spec.stagingId) ? spec.stagingId : id;
      return {...spec, id, stagingId, state:'queued', bytes:0, speed:0, created:Date.now()};
    });
    const channel = this.server.sftp;
    const updated = retainJobs([...this.items, ...jobs]);
    this.beforeEnqueue?.(updated);
    for (const job of jobs) this.#channels.set(job, channel);
    this.items = updated;
    this.publish(); this.drain(); return jobs.map(j => j.id);
  }
  get pendingCount() {
    return this.items.filter(pendingJob).length;
  }
  retry(id, binding) {
    const job = this.items.find(candidate => candidate.id === id);
    if (!job || !retryableJob(job) || !job.binding || job.binding !== binding) throw new Error('RETRY_PROFILE');
    const stagingId = job.stagingId || job.id;
    const existing = this.items.find(candidate => pendingJob(candidate) &&
      (candidate.retryOf === id || candidate.stagingId === stagingId));
    if (existing) return [existing.id];
    const {controller, id: oldId, stagingId: oldStagingId, state, bytes, speed, error, finished, started, recovered, ...spec} = job;
    return this.add([{...spec, stagingId, retryOf: id}]);
  }
  restore(journal) {
    const entries = Array.isArray(journal) ? journal.filter(job => job && ['completed','failed','cancelled','running','queued'].includes(job.state)) : [];
    this.items = retainJobs(entries).map(job => pendingJob(job)
      ? {...job, state:'failed', speed:0, error:t('Не завершено. Подключись к тому же серверу и нажми «Повторить».'), recovered:true}
      : job);
  }
  snapshot() {
    const active = this.items.filter(pendingJob).slice(0,100);
    const recovered = this.items.filter(recoveredJob);
    const finished = this.items.filter(j => !pendingJob(j) && !recoveredJob(j)).slice(-100);
    return [...active, ...recovered, ...finished].map(({controller, ...j}) => ({...j}));
  }
  summary(){return queueEstimate(this.items,this.queueRate.snapshot(),this.clearing);}
  publish() { this.emit('update', this.snapshot()); this.emit('traffic', {...this.traffic.snapshot(), pending: this.pendingCount,queue:this.summary()}); }
  checkpoint() {
    this.emit('checkpoint', this.items);
  }
  cancelQueued(job) {
    this.#channels.delete(job);
    job.state = 'cancelled';
    job.speed = 0;
    job.finished = Date.now();
  }
  cancel(id) {
    const job = this.items.find(candidate => candidate.id === id);
    if (!job) return;
    if (job.state === 'queued') {
      this.cancelQueued(job);
      this.checkpoint();
    } else {
      job.controller?.abort();
    }
    this.publish();
  }
  cancelAll() {
    const waiting = this.items.filter(job => job.state === 'queued');
    // Mark waiting jobs before aborting the active transfer.
    for (const job of waiting) this.cancelQueued(job);
    if (waiting.length) this.checkpoint();
    let count = waiting.length;
    for (const job of this.items) if (job.controller) { job.controller.abort(); count++; }
    this.publish();
    return count;
  }
  async clearAll() {
    if(this.clearing)throw new Error('BUSY');this.clearing=true;
    try {
      this.cancelAll();
      if(this.running)await new Promise((resolve,reject)=>{
        const finished=active=>{if(!active){clearTimeout(timer);this.removeListener('active',finished);resolve();}};
        const timer=setTimeout(()=>{this.removeListener('active',finished);reject(Object.assign(new Error('TIMEOUT'),{code:'ETIMEDOUT'}));},10000);
        this.on('active',finished);
      });
      const count=this.items.length;
      // Persist an empty journal before forgetting recoverable jobs in memory.
      this.beforeEnqueue?.([]);this.items=[];this.publish();return count;
    } finally {this.clearing=false;}
  }
  async drain() {
    if (this.running) return; this.running = true;this.queueRate.begin(); this.emit('active', true);
    try { for (;;) { const job = this.items.find(j => j.state === 'queued'); if (!job) break; await this.run(job); } }
    finally { this.running = false; this.current = null; this.emit('active', false); this.publish(); }
  }
  async publishUpload(channel, job, temporary, method, expected, signal) {
    signal.throwIfAborted();
    // Keep evidence across a disconnect or process exit before the rename reply.
    job.uploadPublication = expected;
    try { this.beforeEnqueue?.(this.items); }
    catch (error) { delete job.uploadPublication; throw error; }
    try { await call(channel, method, temporary, job.remote); }
    catch (error) {
      if (Number.isInteger(error.code) || error.message === 'Server does not support this extended request') delete job.uploadPublication;
      throw error;
    }
    delete job.uploadPublication;
  }
  async run(j) {
    let temp,localHandle,s,clientOwner,cancelTimer;
    const queuedChannel = this.#channels.get(j);
    this.#channels.delete(j);
    j.controller = new AbortController();const signal=j.controller.signal;
    // A silent peer can keep SSH open while never answering the stream's CLOSE.
    // Give an explicit cancellation a bounded cleanup window, then tear down only
    // the client captured by this job, never a subsequently connected session.
    const cancelCleanup=()=>{cancelTimer=setTimeout(()=>clientOwner?.destroy?.(),5000);cancelTimer.unref?.();};
    signal.addEventListener('abort',cancelCleanup,{once:true});
    this.current = j; j.state = 'running'; j.started = Date.now(); this.publish();
    let lastBytes = 0, lastAt = Date.now();
    const tick = setInterval(() => { const now = Date.now(); j.speed = (j.bytes-lastBytes)*1000/Math.max(1,now-lastAt); lastBytes=j.bytes; lastAt=now; this.publish(); }, 500);
    try {
      const currentChannel = this.server.requireSftp();
      if (queuedChannel !== currentChannel) throw new Error('CONNECTION_CHANGED');
      s = currentChannel;
      clientOwner=this.server.client;
      const guards = require('./transfer-plan.cjs');
      if (j.direction === 'upload' && !j.directory && (j.backupRemote || j.uploadPublication)) {
        const expected = j.backupRemote ? j.legacyReplacement : j.uploadPublication;
        const recovered = j.backupRemote
          ? await reconcilePreviousUpload(s, j, signal, expected)
          : await reconcileUploadPublication(s, j, signal);
        delete j.uploadPublication;
        if (recovered) {
          j.total = j.bytes = expected.size;
          j.state = 'completed';
          j.finished = Date.now();
          return;
        }
        this.checkpoint();
      }
      if (j.direction === 'download') guards.verifyDestination(j); else guards.verifySource(j);
      if (j.directory) {
        if (j.direction === 'upload') { const st = await call(s,'lstat',j.remote); if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('COPY_FOLDER_CHANGED'); }
        j.total=0;j.state='completed';j.finished=Date.now();return;
      }
      const progress=n=>{
        if(j.bytes+n>j.total)throw new Error('SOURCE_CHANGED');
        j.bytes+=n;this.traffic.record(n);this.queueRate.record(n);
      };
      if (j.direction === 'download') {
        safeDownloadName(path.posix.basename(j.remote));
        const stat = await call(s,'lstat',remotePath(j.remote)); if (!stat.isFile()) throw new Error('COPY_LINK');
        if (!Number.isSafeInteger(stat.size) || stat.size < 0) throw new Error('COPY_LIMIT');
        j.total = stat.size;
        if (j.remoteSnapshot && (stat.size !== j.remoteSnapshot.size || stat.mtime !== j.remoteSnapshot.mtime)) throw new Error('SOURCE_CHANGED');
        const staged = stagingPath(j);
        await discardInterruptedPart(s, j, staged);
        signal.throwIfAborted();
        localHandle = await fs.promises.open(staged, 'wx', 0o600);
        temp = staged;
        await downloadData(s,j.remote,localHandle,j.total,signal,progress,stat);
        await localHandle.close();localHandle = null;
        if (j.bytes !== j.total) throw new Error('SOURCE_CHANGED');
        const current=await call(s,'lstat',j.remote);if(!current.isFile()||current.isSymbolicLink()||current.size!==stat.size||current.mtime!==stat.mtime)throw new Error('SOURCE_CHANGED');
        guards.verifyDestination(j);
        if (signal.aborted) throw Object.assign(new Error('CANCELLED'),{name:'AbortError'});
        // Hard-link gives an atomic commit which never overwrites an existing destination.
        try { await fs.promises.link(temp, j.local); }
        catch (error) {
          if (!['EPERM','ENOTSUP','EOPNOTSUPP'].includes(error.code)) throw error;
          guards.verifyDestination(j);
          if (signal.aborted) throw Object.assign(new Error('CANCELLED'),{name:'AbortError'});
          await fs.promises.copyFile(temp,j.local,fs.constants.COPYFILE_EXCL);
        }
        // Publication succeeded. Keep any staging cleanup in the finally block if it needs retrying.
        try { await fs.promises.unlink(temp); temp = null; } catch {}
      } else if (j.direction === 'upload') {
        const source = j.sourceSnapshot ?? describeSource(await fs.promises.lstat(j.local, {bigint: true}));
        j.total = source.size;
        const staged = stagingPath(j);
        const contentHash = crypto.createHash('sha256');
        await discardInterruptedPart(s, j, staged);
        await uploadData(s,j.local,staged,j.total,signal,progress,()=>{temp=staged;},contentHash,source);
        if (j.controller.signal.aborted) throw Object.assign(new Error('CANCELLED'),{name:'AbortError'});
        if (j.bytes !== j.total) throw new Error('SOURCE_CHANGED');
        guards.verifySource(j);
        const expected = {size: j.total, sha256: contentHash.digest('hex')};
        // Cancellation can still stop publication before a rename is dispatched.
        // Once the server commits that RPC, a late cancel must not claim rollback.
        // The final path is selected and confirmed in main before enqueueing.
        if (j.overwrite) {
          if (j.overwriteSnapshot) await verifyOverwriteTarget(s, j);
          try { await this.publishUpload(s, j, temp, 'ext_openssh_rename', expected, signal); }
          catch (error) {
            // Fall back only when the server or ssh2 explicitly rejects the extension.
            if (error.code !== 8 && error.message !== 'Server does not support this extended request') throw error;
            if (!await verifyOverwriteTarget(s, j)) throw new Error('DEST_EXISTS');
            signal.throwIfAborted();
            const backup = path.posix.join(path.posix.dirname(j.remote), '.localls-' + crypto.randomUUID() + '.previous');
            j.backupRemote = backup;
            j.legacyReplacement = expected;
            try {
              // Remember the old copy before the first rename can move it.
              this.beforeEnqueue?.(this.items);
            } catch (error) {
              clearLegacyReplacement(j);
              throw error;
            }
            try {
              await call(s, 'rename', j.remote, backup);
              signal.throwIfAborted();
              await call(s, 'rename', temp, j.remote);
            } catch (error) {
              try { await reconcilePreviousUpload(s, j); } catch {}
              throw error;
            }
            try { await call(s, 'unlink', backup); clearLegacyReplacement(j); } catch { /* Keep the old copy if cleanup is unavailable. */ }
          }
        }
        else {
          try { await call(s, 'lstat', j.remote); throw new Error('DEST_EXISTS'); }
          catch (error) { if (error.code !== 2) throw error; }
          await this.publishUpload(s, j, temp, 'rename', expected, signal);
        }
        temp=null;
      } else throw new Error('BAD_DIRECTION');
      j.state='completed'; j.finished=Date.now();
    } catch(err) { j.state=j.controller.signal.aborted?'cancelled':'failed'; j.error=publicError(err); j.finished=Date.now(); }
    finally { clearInterval(tick); j.speed=0; await localHandle?.close().catch(()=>{}); if(temp) { if(j.direction==='download') await fs.promises.unlink(temp).catch(()=>{}); else if(s) await call(s,'unlink',temp).catch(()=>{}); } if(j.batch && j.state==='completed') await fs.promises.unlink(j.local).catch(()=>{}); clearTimeout(cancelTimer);signal.removeEventListener('abort',cancelCleanup);delete j.controller; this.checkpoint(); this.publish(); }
  }
}
module.exports={profile,endpoint,fingerprint,name,remotePath,safeDownloadName,call,publicError,Server,Transfers};
