'use strict';
const test=require('node:test'),assert=require('node:assert/strict'),{EventEmitter}=require('node:events'),fs=require('node:fs'),path=require('node:path'),os=require('node:os'),net=require('node:net'),crypto=require('node:crypto');
const {Server,Transfers,call}=require('../src/core.cjs'),{EmbeddedServer,publicIdentity}=require('../src/embedded-server.cjs'),{identity}=require('./ed25519-fixture.cjs');
async function bounded(p,ms=1200){let timer;try{return await Promise.race([p,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('SFTP operation stayed pending after channel ended')),ms);})]);}finally{clearTimeout(timer);}}
function channel(){const s=new EventEmitter();s.readable=true;s.outgoing={state:'open'};return s;}
test('pending RPC rejects when SFTP ends without invoking its callback',async()=>{const s=channel();s.stat=()=>{};const outcome=call(s,'stat','/file').then(()=>false,()=>true);s.readable=false;s.emit('end');assert.equal(await bounded(outcome),true);});
test('already closed SFTP rejects without submitting an unsendable RPC',async()=>{for(const condition of ['readable','outgoing']){const s=channel();let sent=0;s.stat=()=>{sent++;};if(condition==='readable')s.readable=false;else s.outgoing.state='closed';await assert.rejects(bounded(call(s,'stat','/file')));assert.equal(sent,0);}});
test('late RPC callback cannot report success after the channel closed',async()=>{const s=channel();let reply;s.realpath=(_path,cb)=>{reply=cb;};const outcome=call(s,'realpath','/').then(()=>false,()=>true);s.emit('close');reply(null,'/');assert.equal(await bounded(outcome),true);});
test('live RPC preserves success, server errors and synchronous errors',async()=>{const s=channel();s.stat=(_path,cb)=>cb(null,{size:42});assert.deepEqual(await call(s,'stat','/'),{size:42});s.stat=(_path,cb)=>cb(Object.assign(new Error('denied'),{code:3}));await assert.rejects(call(s,'stat','/'),e=>e.code===3);s.stat=()=>{throw new Error('sync');};await assert.rejects(call(s,'stat','/'),/sync/);});
async function setup(){const folder=fs.mkdtempSync(path.join(os.tmpdir(),'localls-channel-')),root=path.join(folder,'share');fs.mkdirSync(root);const key=identity(),pub=publicIdentity(key.publicKey),host=crypto.generateKeyPairSync('rsa',{modulusLength:3072,privateKeyEncoding:{type:'pkcs1',format:'pem'},publicKeyEncoding:{type:'spki',format:'pem'}}).privateKey;const server=new EmbeddedServer({saveDevices:()=>{}});let port=0;const start=async()=>{await server.start({host:'127.0.0.1',port,user:'localls',root,privateKey:host,devices:[{...pub,key:undefined}]});port=server.port;};await start();const code=server.invite('127.0.0.1'),client=new Server(),connect=()=>client.connect({...code,folder:'/'},{method:'key',privateKey:key.privateKey},code.pin);return {folder,root,server,client,connect,start,pin:code.pin,close:async()=>{client.disconnect();await server.stop();fs.rmSync(folder,{recursive:true,force:true});}};}
async function drained(q){while(q.running)await new Promise(r=>setTimeout(r,5));}
test('real SFTP transfer enables TCP_NODELAY on both sockets and preserves every byte',async()=>{const calls=[],original=net.Socket.prototype.setNoDelay;net.Socket.prototype.setNoDelay=function(value){calls.push({socket:this,value});return original.call(this,value);};let h;try{h=await setup();let accepted;h.server.instance.on('connection',c=>{accepted=c._sock;});await h.connect();assert.ok(calls.some(x=>x.socket===h.client.client._sock&&x.value===true),'Client socket must disable Nagle');assert.ok(calls.some(x=>x.socket===accepted&&x.value===true),'Server socket must disable Nagle');const data=crypto.randomBytes(2*1024*1024),source=path.join(h.folder,'source'),copy=path.join(h.folder,'copy');fs.writeFileSync(source,data);const q=new Transfers(h.client);q.add([{direction:'upload',local:source,remote:'/bytes.bin',label:'upload',overwrite:false},{direction:'download',local:copy,remote:'/bytes.bin',label:'download'}]);await bounded(drained(q),7000);assert.ok(q.items.every(j=>j.state==='completed'));assert.deepEqual(fs.readFileSync(copy),data);}finally{net.Socket.prototype.setNoDelay=original;await h?.close();}});
test('server disconnect drains an in-flight queue and the same trusted key reconnects',async()=>{const h=await setup();let q,s;try{await h.connect();s=h.client.sftp;const source=path.join(h.folder,'source');fs.writeFileSync(source,crypto.randomBytes(4*1024*1024));q=new Transfers(h.client);let cut,cutDone;const reached=new Promise(r=>cutDone=r);h.server.on('traffic',event=>{if(!cut&&event.direction==='received'&&h.server.received>=128*1024){cut=h.server.stop();cutDone();}});q.add([{direction:'upload',local:source,remote:'/interrupted.bin',label:'interrupted',overwrite:false}]);await bounded(reached,7000);await bounded(drained(q),1500);await bounded(cut);assert.equal(q.items[0].state,'failed');assert.equal(fs.existsSync(path.join(h.root,'interrupted.bin')),false);await h.start();assert.equal(h.server.snapshot().fingerprint,h.pin);await h.connect();const data=Buffer.from('retry on same trusted server');fs.writeFileSync(source,data);q.add([{direction:'upload',local:source,remote:'/retry.bin',label:'retry',overwrite:false}]);await bounded(drained(q),5000);assert.equal(q.items[1].state,'completed');assert.deepEqual(fs.readFileSync(path.join(h.root,'retry.bin')),data);}finally{h.client.disconnect();await h.server.stop();/* Tear down an unfixed ssh2 channel after a failed RED assertion; never affects the assertion above. */for(let i=0;q?.running&&i<8;i++){s?.push(null);await new Promise(r=>setTimeout(r,10));}await h.close();}});
test('ending only the SFTP channel clears connected state even while SSH stays open',async()=>{let raw,ended=0;class Client extends EventEmitter{connect(){this.emit('ready');}end(){ended++;}sftp(callback){raw=channel();raw.close=(_handle,cb)=>cb();raw.realpath=(_folder,cb)=>cb(null,'/');raw.readdir=(_folder,cb)=>cb(null,[]);callback(null,raw);}}const server=new Server(Client);let closed=0;server.on('closed',()=>closed++);await server.connect({host:'127.0.0.1',port:8022,user:'localls',folder:'/'},{method:'password',password:'fixture'},'SHA256:'+Buffer.alloc(32).toString('base64').replace(/=+$/,''));raw.emit('end');assert.equal(server.sftp,null);assert.equal(server.client,null);assert.equal(ended,1);assert.equal(closed,1);});
test('explicit cancellation finishes when the peer stays connected but stops reading',async()=>{const h=await setup();let q,peer,timer,paused=false;try{h.server.instance.on('connection',c=>{peer=c._sock;});await h.connect();const source=path.join(h.folder,'source');fs.writeFileSync(source,crypto.randomBytes(8*1024*1024));q=new Transfers(h.client);let reached;const barrier=new Promise(r=>reached=r);h.server.on('traffic',event=>{if(!paused&&event.direction==='received'&&h.server.received>=128*1024){paused=true;peer.pause();reached();}});const [id]=q.add([{direction:'upload',local:source,remote:'/cancel-unresponsive.bin',label:'cancel-unresponsive',overwrite:false}]);await bounded(barrier,5000);q.cancel(id);await bounded(drained(q),8000);assert.equal(q.items[0].state,'cancelled');assert.equal(fs.existsSync(path.join(h.root,'cancel-unresponsive.bin')),false);assert.equal(h.client.sftp,null);}finally{clearTimeout(timer);peer?.resume();const until=Date.now()+3000;while(q?.running&&Date.now()<until)await new Promise(r=>setTimeout(r,10));await h.close();}});

test('queued uploads stay on the original SFTP session when a connection is replaced', async () => {
  const first = await setup(), second = await setup();
  const client = first.client;
  let release, originalChannel, originalClient;
  try {
    await first.connect();
    await second.connect();
    originalChannel = client.sftp;
    originalClient = client.client;
    const stat = originalChannel.lstat.bind(originalChannel);
    let reached;
    const atCommit = new Promise(resolve => reached = resolve);
    originalChannel.lstat = (remote, callback) => stat(remote, (...args) => {
      if (remote === '/first.bin') {
        release = () => callback(...args);
        reached();
      } else {
        callback(...args);
      }
    });
    const source = path.join(first.folder, 'source');
    fs.writeFileSync(source, 'belongs on the first server');
    const queue = new Transfers(client);
    const [, waiting] = queue.add([
      {direction:'upload',local:source,remote:'/first.bin',binding:first.pin},
      {direction:'upload',local:source,remote:'/waiting.bin',binding:first.pin},
    ]);
    await bounded(atCommit, 5000);
    client.sftp = second.client.sftp;
    client.client = second.client.client;
    release();
    release = null;
    await bounded(drained(queue), 5000);
    assert.equal(queue.items[0].state, 'completed');
    assert.equal(queue.items[1].state, 'failed');
    assert.equal(fs.existsSync(path.join(second.root, 'waiting.bin')), false);
    assert.throws(() => queue.retry(waiting, second.pin), /RETRY_PROFILE/);
    client.sftp = originalChannel;
    client.client = originalClient;
    queue.retry(waiting, first.pin);
    await bounded(drained(queue), 5000);
    assert.equal(queue.items[2].state, 'completed');
    assert.equal(fs.readFileSync(path.join(first.root, 'waiting.bin'),'utf8'), 'belongs on the first server');
  } finally {
    release?.();
    if (originalChannel) {
      client.sftp = originalChannel;
      client.client = originalClient;
    }
    await first.close();
    await second.close();
  }
});
