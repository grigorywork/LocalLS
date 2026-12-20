'use strict';
const fs = require('node:fs'), path = require('node:path');
const {call, name, safeDownloadName, remotePath} = require('./core.cjs');
const batch = require('./file-batch.cjs');
const {describeSource, verifySourceStat} = require('./local-source.cjs');
const LIMIT = 1000;
function identity(file) {
  const st = fs.lstatSync(file, {bigint: true}); if (st.isSymbolicLink()) throw new Error('COPY_LINK');
  return {path: fs.realpathSync(file), dev: String(st.dev), ino: String(st.ino)};
}
function checkIdentity(record, directory = false) {
  const st = fs.lstatSync(record.path, {bigint: true});
  if (st.isSymbolicLink() || directory && !st.isDirectory() || String(st.dev) !== record.dev || String(st.ino) !== record.ino) throw new Error('COPY_FOLDER_CHANGED');
  return st;
}
function sourceSnapshot(file, st = fs.lstatSync(file, {bigint: true})) {
  return {...describeSource(st), path: fs.realpathSync(file)};
}
function verifySource(job) {
  if (!job.sourceSnapshot) return;
  const st = checkIdentity(job.sourceSnapshot);
  verifySourceStat(st, job.sourceSnapshot);
  if (job.sourceRoot) {
    checkIdentity(job.sourceRoot, true);
    const relative = path.relative(job.sourceRoot.path, fs.realpathSync(job.local));
    if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) throw new Error('COPY_FOLDER_CHANGED');
  }
}
function verifyDestination(job) {
  if (!job.destinationParent) return;
  checkIdentity(job.destinationParent, true); checkIdentity(job.destinationRoot, true);
  if (job.directory) { if (job.local !== job.destinationRoot.path || path.dirname(job.local) !== job.destinationParent.path) throw new Error('COPY_FOLDER_CHANGED'); return; }
  const relative = path.relative(job.destinationRoot.path, fs.realpathSync(job.destinationParent.path));
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative) || path.dirname(job.local) !== job.destinationParent.path) throw new Error('COPY_FOLDER_CHANGED');
}
async function timed(sftp, method, ...args) {
  let timer;
  try { return await Promise.race([call(sftp, method, ...args), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('SCAN_TIMEOUT')), 10000); })]); }
  finally { clearTimeout(timer); }
}
function budget() {
  let count = 0; const until = performance.now() + 30000;
  return depth => { if (depth > 48 || ++count > LIMIT || performance.now() > until) throw new Error('COPY_LIMIT'); };
}
function duplicate(base, n) { const ext = path.extname(base); return base.slice(0, base.length - ext.length) + ' (' + n + ')' + ext; }
function localDuplicate(base, n) {
  const suffix = ' (' + n + ')', limit = 255 - suffix.length;
  const extension = path.extname(base);
  const ext = extension.length < limit ? extension : '';
  const stem = base.slice(0, base.length - ext.length);
  const prefix = stem.slice(0, limit - ext.length).replace(/[\uD800-\uDBFF]$/, '');
  return prefix + suffix + ext;
}
async function remoteUnique(sftp, folder, base, reserved) {
  for (let n = 0; n < 10000; n++) {
    const value = path.posix.join(folder, n ? duplicate(base, n) : base); if (reserved.has(value)) continue;
    try { await timed(sftp, 'lstat', value); } catch (error) { if (error.code === 2) { reserved.add(value); return value; } throw error; }
  }
  throw new Error('COPY_LIMIT');
}
function localUnique(folder, base, reserved) {
  for (let n = 0; n < 10000; n++) {
    const value = path.join(folder, n ? localDuplicate(base, n) : base);
    const key = value.toUpperCase();
    if (!reserved.has(key) && !fs.existsSync(value)) { reserved.add(key); return value; }
  }
  throw new Error('COPY_LIMIT');
}
async function planBatch({trees, sftp, canonical, binding, archiveDirectory}) {
  if (trees.length < 2 || trees.some(tree => tree.source.directory || tree.files.length !== 1)) return null;
  const candidates = [];
  for (const tree of trees) {
    const base = name(path.basename(tree.source.path)), remote = path.posix.join(canonical, base);
    try { await timed(sftp, 'lstat', remote); return null; } catch (error) { if (error.code !== 2) return null; }
    candidates.push({path: tree.source.path, base, snapshot: tree.files[0].snapshot});
  }
  if (!batch.canBatch(candidates.map(item => ({path: item.path, size: item.snapshot.size})))) return null;
  const taken = new Set(), entries = [];
  for (const item of candidates) {
    let entry = item.base;
    for (let n = 1; taken.has(entry) && n < 10000; n++) entry = duplicate(item.base, n);
    if (taken.has(entry)) return null;
    taken.add(entry); entries.push({path: item.path, name: entry, snapshot: item.snapshot});
  }
  let archive;
  try {
    // Freeze the same inputs the per-file plan would have uploaded: a source
    // that moved between scan and packing falls back to the normal path.
    archive = await batch.createArchive(entries, {directory: archiveDirectory});
    for (const item of candidates) verifySource({sourceSnapshot: item.snapshot});
    const remote = path.posix.join(canonical, batch.archiveName());
    return [{direction: 'upload', local: archive.file, remote, label: path.posix.basename(remote), overwrite: false, binding, sourceSnapshot: sourceSnapshot(archive.file), batch: {count: archive.count, total: archive.total, sources: entries.map(item => item.name)}}];
  } catch {
    if (archive) await fs.promises.unlink(archive.file).catch(() => {});
    return null;
  }
}
async function planUpload({files, folder, sftp, binding, allowed, confirmOverwrite, batchSmall = false, archiveDirectory, submit = jobs => jobs}) {
  const step = budget(), trees = [], selected = [...new Map([...new Set(files)].map(p => { if (typeof p !== 'string' || p.length > 4096 || p.includes('\0')) throw new Error('BAD_FILES'); const st = fs.lstatSync(p); if (st.isSymbolicLink()) throw new Error('COPY_LINK'); const item = {path: allowed(p), directory: st.isDirectory()}; return [item.path, item]; })).values()];
  const roots = selected.filter(a => !selected.some(b => b !== a && b.directory && path.relative(b.path, a.path) !== '..' && !path.relative(b.path, a.path).startsWith('..' + path.sep) && !path.isAbsolute(path.relative(b.path, a.path))));
  async function scan(file, relative, depth, tree) {
    step(depth); const st = await fs.promises.lstat(file, {bigint: true}); if (st.isSymbolicLink()) throw new Error('COPY_LINK');
    if (st.isDirectory()) {
      tree.dirs.push({file, relative}); const children = await fs.promises.readdir(file, {withFileTypes: true});
      for (const child of children) { name(child.name); await scan(path.join(file, child.name), path.posix.join(relative, child.name), depth + 1, tree); }
    } else if (st.isFile()) tree.files.push({file, relative, snapshot: sourceSnapshot(file, st)});
    else throw new Error('COPY_LINK');
  }
  for (const source of roots) { const tree = {source, dirs: [], files: []}; await scan(source.path, '', 0, tree); trees.push(tree); }
  const canonical = await timed(sftp, 'realpath', remotePath(folder)), reserved = new Set(), jobs = [], created = [];
  const parent = await timed(sftp, 'lstat', canonical); if (!parent.isDirectory() || parent.isSymbolicLink()) throw new Error('COPY_FOLDER_CHANGED');
  // Many small files become one archive and one upload. Any doubt (existing
  // destination, unusual size, packing failure) falls back to the per-file plan.
  let packed;
  try {
    if (batchSmall) {
      packed = await planBatch({trees, sftp, canonical, binding, archiveDirectory});
      if (packed) return await submit(packed);
    }
    for (const tree of trees) {
      const base = name(path.basename(tree.source.path));
      if (!tree.source.directory) {
        let remote = path.posix.join(canonical, base);
        // Earlier files are still only planned: reserve their paths as well as
        // directories so later selections cannot replace a sibling in this batch.
        if (reserved.has(remote)) remote = await remoteUnique(sftp, canonical, base, reserved);
        let overwriteSnapshot;
        try {
          const existing = await timed(sftp, 'lstat', remote);
          if (!existing.isFile() || existing.isSymbolicLink()) throw new Error('DEST_EXISTS');
          overwriteSnapshot = {size: existing.size, mtime: existing.mtime};
        } catch (error) {
          if (error.code !== 2) throw error;
        }
        const label = path.posix.basename(remote);
        if (overwriteSnapshot && !await confirmOverwrite(label)) continue;
        reserved.add(remote);
        jobs.push({direction:'upload', local:tree.source.path, remote, label, overwrite: Boolean(overwriteSnapshot), overwriteSnapshot, binding, sourceSnapshot:tree.files[0].snapshot, sourceRoot:identity(path.dirname(tree.source.path))});
        continue;
      }
      const destination = await remoteUnique(sftp, canonical, base, reserved), sourceRoot = identity(tree.source.path);
      for (const directory of tree.dirs) { const remote = path.posix.join(destination, directory.relative); await timed(sftp, 'mkdir', remote); created.push(remote); }
      for (const entry of tree.files) jobs.push({direction:'upload', local:entry.file, remote:path.posix.join(destination, entry.relative), label:path.posix.join(path.posix.basename(destination),entry.relative), overwrite:false, binding, sourceSnapshot:entry.snapshot, sourceRoot});
      if (!tree.files.length) jobs.push({direction:'upload', remote:destination, label:path.posix.basename(destination), directory:true, binding});
    }
    return await submit(jobs);
  } catch (error) {
    if (packed) await fs.promises.unlink(packed[0].local).catch(() => {});
    for (const dir of created.reverse()) try { await timed(sftp, 'rmdir', dir); } catch {}
    throw error;
  }
}
async function planDownload({files, folder, sftp, binding, submit = jobs => jobs}) {
  const step = budget(), selected = [...new Set(files)].map(p => path.posix.resolve('/', remotePath(p))), roots = selected.filter(a => !selected.some(b => a !== b && a.startsWith(b.replace(/\/$/,'') + '/'))), trees = [];
  async function scan(remote, relative, depth, tree) {
    step(depth); const st = await timed(sftp, 'lstat', remote); if (st.isSymbolicLink()) throw new Error('COPY_LINK');
    if (st.isDirectory()) {
      tree.dirs.push(relative); const entries = await timed(sftp, 'readdir', remote);
      if (entries.length > LIMIT) throw new Error('COPY_LIMIT');
      for (const entry of entries) { if (entry.filename === '.' || entry.filename === '..') continue; safeDownloadName(entry.filename); await scan(path.posix.join(remote, entry.filename), path.posix.join(relative, entry.filename), depth + 1, tree); }
    } else if (st.isFile()) {
      if (!Number.isSafeInteger(st.size) || st.size < 0) throw new Error('COPY_LIMIT');
      tree.files.push({remote, relative, snapshot:{size:st.size, mtime:st.mtime}});
    } else throw new Error('COPY_LINK');
  }
  for (const remote of roots) { const st = await timed(sftp, 'lstat', remote), tree = {remote, directory:st.isDirectory(), dirs:[], files:[]}; safeDownloadName(path.posix.basename(remote)); await scan(remote, '', 0, tree); trees.push(tree); }
  const jobs = [], created = [], reserved = new Set(), baseRoot = identity(folder);
  try {
    for (const tree of trees) {
      const base = safeDownloadName(path.posix.basename(tree.remote)), destination = localUnique(baseRoot.path, base, reserved);
      if (!tree.directory) { jobs.push({direction:'download',remote:tree.remote,local:destination,label:path.basename(destination),binding,remoteSnapshot:tree.files[0].snapshot,destinationRoot:baseRoot,destinationParent:baseRoot}); continue; }
      const folders = new Map([['.', destination]]);
      for (const relative of tree.dirs) {
        const target = relative ? localUnique(folders.get(path.posix.dirname(relative)), path.posix.basename(relative), reserved) : destination;
        await fs.promises.mkdir(target);
        created.push(target);
        if (relative) folders.set(relative, target);
      }
      const destinationRoot = identity(destination);
      for (const entry of tree.files) {
        const parent = folders.get(path.posix.dirname(entry.relative));
        const local = localUnique(parent, path.posix.basename(entry.relative), reserved);
        jobs.push({direction:'download',remote:entry.remote,local,label:path.relative(baseRoot.path,local),binding,remoteSnapshot:entry.snapshot,destinationRoot,destinationParent:identity(parent)});
      }
      if (!tree.files.length) jobs.push({direction:'download',local:destination,label:path.basename(destination),directory:true,binding,destinationRoot,destinationParent:identity(path.dirname(destination))});
    }
    return await submit(jobs);
  } catch (error) { for (const dir of created.reverse()) try { await fs.promises.rmdir(dir); } catch {} throw error; }
}
module.exports = {planUpload, planDownload, verifySource, verifyDestination};
