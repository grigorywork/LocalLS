'use strict';
const crypto=require('node:crypto'),path=require('node:path');
const {utils}=require('ssh2');
const {call}=require('./sftp-channel.cjs');
function fail(code){throw new Error(code);}
function inspectIdentity(privateKey,passphrase=''){
 if(typeof privateKey!=='string'||Buffer.byteLength(privateKey)>128*1024||typeof passphrase!=='string'||passphrase.length>4096)fail('KEY_INVALID');
 let parsed;try{parsed=utils.parseKey(privateKey,passphrase);}catch{fail('KEY_INVALID');}
 if(Array.isArray(parsed)){if(parsed.length!==1)fail('KEY_INVALID');parsed=parsed[0];}
 if(!parsed||parsed instanceof Error||!parsed.isPrivateKey())fail('KEY_INVALID');
 if(!['ssh-rsa','ssh-ed25519','ecdsa-sha2-nistp256','ecdsa-sha2-nistp384','ecdsa-sha2-nistp521'].includes(parsed.type))fail('KEY_UNSUPPORTED');
 const raw=parsed.getPublicSSH();
 if(parsed.type==='ssh-rsa'){let offset=0;const fields=[];while(offset<raw.length){const n=raw.readUInt32BE(offset);fields.push(raw.subarray(offset+4,offset+4+n));offset+=4+n;}const n=fields[2];let i=0;while(i<n.length&&n[i]===0)i++;const bits=(n.length-i-1)*8+(i<n.length?32-Math.clz32(n[i]):0);if(bits<3072)fail('KEY_WEAK');}
 return {publicKey:parsed.type+' '+raw.toString('base64')+' LocalLS',fingerprint:'SHA256:'+crypto.createHash('sha256').update(raw).digest('base64').replace(/=+$/,'')};
}
function generateIdentity(){return new Promise((resolve,reject)=>utils.generateKeyPair('rsa',{bits:3072,comment:'LocalLS'},(e,key)=>{if(e)return reject(new Error('KEY_GENERATION_FAILED'));resolve({privateKey:key.private,passphrase:'',...inspectIdentity(key.private)});}));}
async function installPublicKey(sftp,publicKey){
 if(typeof publicKey!=='string'||!/^ssh-(?:rsa|ed25519) [A-Za-z0-9+/=]+ LocalLS$|^ecdsa-sha2-nistp(?:256|384|521) [A-Za-z0-9+/=]+ LocalLS$/.test(publicKey))fail('KEY_INVALID');
 const home=await call(sftp,'realpath','.'),dir=path.posix.join(home,'.ssh'),file=path.posix.join(dir,'authorized_keys');
 let st;try{st=await call(sftp,'lstat',dir);if(!st.isDirectory()||st.isSymbolicLink())fail('KEY_REMOTE_UNSAFE');}catch(e){if(e.code!==2)throw e;await call(sftp,'mkdir',dir,{mode:0o700});}
 await call(sftp,'chmod',dir,0o700);
 try{st=await call(sftp,'lstat',file);if(!st.isFile()||st.isSymbolicLink()||st.size>512*1024)fail('KEY_REMOTE_UNSAFE');}catch(e){if(e.code!==2)throw e;st=null;}
 const old=st?await call(sftp,'readFile',file):Buffer.alloc(0);const fields=publicKey.split(' ');const match=old.toString('utf8').split(/\r?\n/).some(line=>{const p=line.trim().split(/\s+/);return !line.trim().startsWith('#')&&p.some((v,i)=>v===fields[0]&&p[i+1]===fields[1]);});
 if(!match)await call(sftp,'appendFile',file,Buffer.from((old.length&&!old.toString('utf8').endsWith('\n')?'\n':'')+publicKey+'\n'),{mode:0o600});
 await call(sftp,'chmod',file,0o600);return true;
}
module.exports={inspectIdentity,generateIdentity,installPublicKey};
