// Restore only into a newly-created directory. Does not replace any live source.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
const within=(b,p)=>{const r=path.relative(b,p);return r!== '..'&&!r.startsWith('..'+path.sep)&&!path.isAbsolute(r);};
async function safe(p){let cur=path.resolve(p);while(true){try{if((await fsp.lstat(cur)).isSymbolicLink())throw Error('reparse path refused');}catch(e){if(e.code!=='ENOENT')throw e;}const up=path.dirname(cur);if(up===cur)break;cur=up;}}
try{
 const a=process.argv.slice(2);if(a.length!==4||a[0]!=='--manifest'||a[2]!=='--dest')throw Error('usage: node restore.mjs --manifest <retained-data/latest-success.json> --dest <NEW-empty-path>');
 const mp=path.resolve(a[1]),dest=path.resolve(a[3]);await safe(mp);await safe(dest);
 const m=JSON.parse((await fsp.readFile(mp,'utf8')).replace(/^\uFEFF/,''));if(m.owner!=='local-metadata-v1'||m.status!=='success')throw Error('only successful owned manifests can restore');
 let store=path.dirname(mp);while(!fs.existsSync(path.join(store,'.collector-owner.json'))){const up=path.dirname(store);if(up===store)throw Error('store ownership marker missing');store=up;}
 const own=JSON.parse(await fsp.readFile(path.join(store,'.collector-owner.json'),'utf8'));if(own.owner!==m.owner)throw Error('store ownership mismatch');
 await fsp.mkdir(dest,{recursive:false});let restored=0,bytes=0;
 for(const f of m.files){
  const out=path.resolve(dest,f.logicalTarget);if(!within(dest,out))throw Error('unsafe logical target');await safe(out);await fsp.mkdir(path.dirname(out),{recursive:true});
  const temp=out+'.restore-'+crypto.randomUUID(),h=crypto.createHash('sha256'),handle=await fsp.open(temp,'wx');let length=0;
  try{for(const part of f.chunks||[{object:f.object,sha256:f.sha256,bytes:f.bytes}]){
   const object=path.resolve(store,part.object);if(!within(store,object))throw Error('unsafe object path');await safe(object);const ph=crypto.createHash('sha256');let ps=0;
   for await(const b of fs.createReadStream(object)){h.update(b);ph.update(b);ps+=b.length;await handle.writeFile(b);length+=b.length;}
   if(ps!==part.bytes||ph.digest('hex')!==part.sha256)throw Error('chunk/object integrity failure');
  }await handle.sync();}finally{await handle.close();}
  if(length!==f.bytes||h.digest('hex')!==f.sha256)throw Error('whole-file integrity failure');
  await fsp.rename(temp,out);await fsp.utimes(out,new Date(f.modified),new Date(f.modified));restored++;bytes+=length;
 }
 await fsp.writeFile(path.join(dest,'RESTORE-SOURCE-MAP.json'),JSON.stringify({fromManifest:mp,runId:m.runId,roots:m.roots,files:m.files.map(f=>({source:f.source,restored:f.logicalTarget,sha256:f.sha256,nature:f.nature,layer:f.layer}))},null,2));
 console.log(JSON.stringify({ok:true,restored,bytes,destination:dest}));
}catch(e){console.log(JSON.stringify({ok:false,error:e.message}));process.exitCode=1;}
