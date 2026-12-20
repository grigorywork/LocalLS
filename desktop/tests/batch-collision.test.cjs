'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),os=require('node:os'),path=require('node:path'),crypto=require('node:crypto');
const {Server,Transfers}=require('../src/core.cjs'),{EmbeddedServer,publicIdentity}=require('../src/embedded-server.cjs'),{planUpload,planDownload}=require('../src/transfer-plan.cjs'),{identity}=require('./ed25519-fixture.cjs');
async function setup(){
 const folder=fs.mkdtempSync(path.join(os.tmpdir(),'localls-batch-')),root=path.join(folder,'share');fs.mkdirSync(root);const key=identity(),pub=publicIdentity(key.publicKey),host=crypto.generateKeyPairSync('rsa',{modulusLength:3072,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}}).privateKey,service=new EmbeddedServer(),client=new Server();
 await service.start({host:'127.0.0.1',port:0,user:'localls',root,privateKey:host,devices:[{...pub,key:undefined}]});const code=service.invite('127.0.0.1');await client.connect({...code,folder:'/'},{method:'key',privateKey:key.privateKey},code.pin);
 return {folder,root,client,source(parent,name,content){const base=path.join(folder,parent);fs.mkdirSync(base,{recursive:true});const file=path.join(base,name);fs.writeFileSync(file,content);return file;},async close(){client.disconnect();await service.stop();fs.rmSync(folder,{recursive:true,force:true});}};
}
async function run(h,jobs){const q=new Transfers(h.client);q.add(jobs);let timer;try{await Promise.race([(async()=>{while(q.running)await new Promise(r=>setTimeout(r,5));})(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Queue failed to drain')),7000);})]);}finally{clearTimeout(timer);}assert.ok(q.items.every(j=>j.state==='completed'),JSON.stringify(q.items.map(j=>({label:j.label,state:j.state,error:j.error}))));return q;}
function upload(h,files,confirmOverwrite=async()=>false){return planUpload({files,folder:'/',sftp:h.client.sftp,allowed:p=>p,confirmOverwrite});}
test('one upload batch preserves both same-named files selected from different folders',async()=>{
 const h=await setup();try{const a=h.source('a','фото.jpg','first photo'),b=h.source('b','фото.jpg','second photo');const jobs=await upload(h,[a,b]);await run(h,jobs);
  if(jobs.length===1&&jobs[0].batch){assert.equal(jobs[0].batch.count,2);assert.deepEqual(jobs[0].batch.sources.slice().sort(),['фото (1).jpg','фото.jpg']);const end=Date.now()+5000;while(!fs.existsSync(path.join(h.root,'фото (1).jpg'))&&Date.now()<end)await new Promise(r=>setTimeout(r,20));}
  else assert.equal(jobs[1].label,'фото (1).jpg');
  assert.equal(fs.readFileSync(path.join(h.root,'фото.jpg'),'utf8'),'first photo');assert.equal(fs.readFileSync(path.join(h.root,'фото (1).jpg'),'utf8'),'second photo');assert.equal(fs.readFileSync(a,'utf8'),'first photo');assert.equal(fs.readFileSync(b,'utf8'),'second photo');}finally{await h.close();}
});
for(const fileFirst of [true,false])test('one batch preserves a file and folder with the same basename, file first '+fileFirst,async()=>{
 const h=await setup();try{const file=h.source('file-parent','album','file bytes'),child=h.source('dir-parent/album','child.txt','folder child'),directory=path.dirname(child);const jobs=await upload(h,fileFirst?[file,directory]:[directory,file]);await run(h,jobs);const fileName=fileFirst?'album':'album (1)',dirName=fileFirst?'album (1)':'album';assert.equal(fs.readFileSync(path.join(h.root,fileName),'utf8'),'file bytes');assert.equal(fs.readFileSync(path.join(h.root,dirName,'child.txt'),'utf8'),'folder child');}finally{await h.close();}
});
test('a confirmed overwrite applies once while a duplicate source keeps its own unique target',async()=>{
 const h=await setup();try{fs.writeFileSync(path.join(h.root,'same.bin'),'previous destination');fs.writeFileSync(path.join(h.root,'same (1).bin'),'unselected destination');const a=h.source('a','same.bin','first'),b=h.source('b','same.bin','second');const prompts=[];const jobs=await upload(h,[a,b],async label=>{prompts.push(label);return true;});assert.deepEqual(prompts,['same.bin']);await run(h,jobs);assert.equal(fs.readFileSync(path.join(h.root,'same.bin'),'utf8'),'first');assert.equal(fs.readFileSync(path.join(h.root,'same (1).bin'),'utf8'),'unselected destination');assert.equal(fs.readFileSync(path.join(h.root,'same (2).bin'),'utf8'),'second');assert.equal(jobs[0].overwrite,true);assert.equal(jobs[1].overwrite,false);}finally{await h.close();}
});
test('declining existing-file replacements preserves data and queues no writes',async()=>{
 const h=await setup();try{fs.writeFileSync(path.join(h.root,'same.bin'),'existing');const a=h.source('a','same.bin','first'),b=h.source('b','same.bin','second');let prompts=0;const jobs=await upload(h,[a,b],async()=>{prompts++;return false;});assert.deepEqual(jobs,[]);assert.equal(prompts,2);assert.deepEqual(fs.readdirSync(h.root),['same.bin']);assert.equal(fs.readFileSync(path.join(h.root,'same.bin'),'utf8'),'existing');}finally{await h.close();}
});
test('cross-folder downloads preserve both same-named files without replacing a local file',async()=>{
 const h=await setup();try{for(const [folder,value]of [['a','first'],['b','second']]){fs.mkdirSync(path.join(h.root,folder));fs.writeFileSync(path.join(h.root,folder,'same.bin'),value);}const dest=path.join(h.folder,'downloads');fs.mkdirSync(dest);fs.writeFileSync(path.join(dest,'same.bin'),'existing');const jobs=await planDownload({files:['/a/same.bin','/b/same.bin'],folder:dest,sftp:h.client.sftp});await run(h,jobs);assert.equal(fs.readFileSync(path.join(dest,'same.bin'),'utf8'),'existing');assert.equal(fs.readFileSync(path.join(dest,'same (1).bin'),'utf8'),'first');assert.equal(fs.readFileSync(path.join(dest,'same (2).bin'),'utf8'),'second');}finally{await h.close();}
});

test('an overwrite confirmation does not cover a destination modified before upload', async () => {
  const h = await setup();
  try {
    const target = path.join(h.root, 'replace.txt');
    fs.writeFileSync(target, 'existing');
    const file = h.source('a', 'replace.txt', 'planned upload');
    const jobs = await upload(h, [file], async () => true);
    fs.writeFileSync(target, 'newer version created after approval');
    const queue = new Transfers(h.client);
    const finished = new Promise(resolve => queue.on('active', active => { if (!active) resolve(); }));
    queue.add(jobs);
    await finished;
    assert.equal(queue.items[0].state, 'failed');
    assert.equal(fs.readFileSync(target, 'utf8'), 'newer version created after approval');
    assert.deepEqual(fs.readdirSync(h.root), ['replace.txt']);
  } finally {
    await h.close();
  }
});

test('failure to persist an upload queue rolls back newly planned directories', async () => {
  const h=await setup();
  try {
    const file=h.source('local/album/subfolder','photo.bin','sample');
    const folder=path.dirname(path.dirname(file));
    await assert.rejects(planUpload({
      files:[folder],folder:'/',sftp:h.client.sftp,allowed:value=>value,
      confirmOverwrite:async()=>false,submit:()=>{throw new Error('QUEUE_STORE');},
    }),/QUEUE_STORE/);
    assert.deepEqual(fs.readdirSync(h.root),[]);
  } finally {
    await h.close();
  }
});

test('failure to persist a download queue rolls back newly planned directories', async () => {
  const h=await setup();
  try {
    fs.mkdirSync(path.join(h.root,'album','subfolder'),{recursive:true});
    fs.writeFileSync(path.join(h.root,'album','subfolder','photo.bin'),'sample');
    const folder=path.join(h.folder,'download');
    fs.mkdirSync(folder);
    await assert.rejects(planDownload({
      files:['/album'],folder,sftp:h.client.sftp,submit:()=>{throw new Error('QUEUE_STORE');},
    }),/QUEUE_STORE/);
    assert.deepEqual(fs.readdirSync(folder),[]);
  } finally {
    await h.close();
  }
});

test('Windows download planning separates case-only collisions in files and nested folders', async () => {
 const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'localls-case-download-'));
 const directories = new Map([
  ['/tree', ['Parts', 'parts', 'Index.txt', 'index.txt']],
  ['/tree/Parts', ['same.txt']],
  ['/tree/parts', ['same.txt']],
 ]);
 const attrs = remote => ({isSymbolicLink: () => false, isDirectory: () => directories.has(remote), isFile: () => !directories.has(remote), size: 7, mtime: 123});
 const sftp = {
  lstat: (remote, callback) => callback(null, attrs(remote)),
  readdir: (remote, callback) => callback(null, directories.get(remote).map(filename => ({filename}))),
 };
 try {
  const longName = 'z'.repeat(251) + '.txt';
  const jobs = await planDownload({files:['/Top.txt','/top.txt','/tree','/'+longName,'/'+longName.toUpperCase()], folder, sftp});
  const relative = jobs.map(job => path.relative(folder,job.local));
  assert.equal(jobs.length,8);
  assert.equal(new Set(relative.map(file => file.toUpperCase())).size,jobs.length);
  assert.ok(relative.every(file => path.basename(file).length <= 255));
  assert.ok(relative.includes('top (1).txt'));
  assert.ok(relative.includes(path.join('tree','parts (1)','same.txt')));
  assert.ok(relative.includes(path.join('tree','index (1).txt')));
 } finally { fs.rmSync(folder,{recursive:true,force:true}); }
});
