import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
const HERE=path.dirname(fileURLToPath(import.meta.url));
const OWNER='local-metadata-v1';
const textExt=/\.(md|txt|json|jsonl|csv|tsv|canvas|xml|yml|yaml|toml)$/i;
const codeExt=/\.(py|js|mjs|cjs|jsx|ps1|cmd|bat|ts|tsx|sh|ahk)$/i;
const imageExt=/\.(png|jpg|jpeg|webp|gif)$/i;
const slash=p=>p.replaceAll('\\','/');
const key=p=>path.resolve(p).toLowerCase();
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const inside=(base,p)=>{const r=path.relative(base,p);return !r.startsWith('..'+path.sep)&&r!=='..'&&!path.isAbsolute(r);};
const signature=s=>({bytes:s.size,mtimeMs:s.mtimeMs,ctimeMs:s.ctimeMs,ino:s.ino,dev:s.dev});
const same=(a,b)=>JSON.stringify(a)===JSON.stringify(b);
async function stat(p){try{return await fsp.lstat(p);}catch(e){if(e.code==='ENOENT')return null;throw e;}}
async function realSafe(p){
 const abs=path.resolve(p),parsed=path.parse(abs);let current=parsed.root;
 for(const part of abs.slice(parsed.root.length).split(path.sep).filter(Boolean)){
  current=path.join(current,part);const s=await stat(current);
  if(!s) return;
  if(s.isSymbolicLink())throw Object.assign(Error('reparse-point'),{code:'REPARSE',source:current});
 }
 const real=await fsp.realpath(abs).catch(e=>{if(e.code==='ENOENT')return abs;throw e;});
 if(key(real)!==key(abs))throw Object.assign(Error('redirected-path'),{code:'REPARSE',source:abs});
}
async function json(p){return JSON.parse((await fsp.readFile(p,'utf8')).replace(/^\uFEFF/,''));}
async function atomicJson(p,data){await realSafe(path.dirname(p));const temp=p+'.tmp-'+crypto.randomUUID();await fsp.writeFile(temp,JSON.stringify(data,null,2)+'\n',{flag:'wx'});await fsp.rename(temp,p);}
async function fileHash(p){const h=crypto.createHash('sha256');for await(const b of fs.createReadStream(p))h.update(b);return h.digest('hex');}
async function verifyEntry(dest,entry){
 const h=crypto.createHash('sha256');let size=0;
 for(const part of entry.chunks||[{object:entry.object,sha256:entry.sha256,bytes:entry.bytes}]){
  const p=path.resolve(dest,part.object);if(!inside(dest,p))throw Error('unsafe object path');await realSafe(p);
  const s=await stat(p);if(!s?.isFile()||s.size!==part.bytes)return false;
  const ph=crypto.createHash('sha256');for await(const b of fs.createReadStream(p)){h.update(b);ph.update(b);size+=b.length;}
  if(ph.digest('hex')!==part.sha256)return false;
 }
 return size===entry.bytes&&h.digest('hex')===entry.sha256;
}
function matches(rel,patterns){return patterns.some(p=>p.endsWith('/**')?rel===p.slice(0,-3)||rel.startsWith(p.slice(0,-2)):rel===p);}

export async function collect(options={}){
 if(!options.config)throw Error('pass --config with an explicit private configuration');
 const configPath=path.resolve(options.config||path.join(HERE,'config.json'));
 const cfg=await json(configPath),dest=path.resolve(options.dest||cfg.destination);
 if(!cfg.projectDiscovery?.root || cfg.projectDiscovery.hubName!=='_hub' || !cfg.projectRules?.length || !cfg.destination)
   throw Error('expected a metadata-only project configuration');
 const sourceRoot = path.resolve(cfg.projectDiscovery.root);
 if(inside(sourceRoot,dest)||inside(dest,sourceRoot)) throw Error('use a separate destination');
 const environment=options.dest&&key(options.dest)!==key(cfg.destination)?'test':cfg.environment||'production';
 const dry=!!options.dryRun,runId=new Date().toISOString().replace(/[:.]/g,'-')+'-'+crypto.randomBytes(4).toString('hex');
 const mode=dry?'dry-run':environment,started=new Date().toISOString();
 const exclusions=[],failures=[],entries=[],roots=[],candidates=[],rootStates=[];
 const summary={ok:false,mode,environment,runId,counts:{selected:0,copied:0,reused:0,excluded:0,sourceMissing:0,activeSnapshots:0},bytes:{selected:0,copied:0,reused:0},failures:0,manifest:null,lastRun:dry?null:path.join(dest,'last-run.json')};
 const fail=(source,reason,code)=>failures.push({source,reason,code});
 const omit=(source,reason,bytes=null,extra={})=>exclusions.push({source,reason,bytes,...extra});
 let locked=false,initialized=false;
 const lock=path.join(dest,'.collector.lock');
 try{
  await realSafe(dest);
  if(!dry){
   await fsp.mkdir(dest,{recursive:true});
   const marker=path.join(dest,'.collector-owner.json'),existing=await stat(marker);
   if(existing){await realSafe(marker);const own=await json(marker);if(own.owner!==OWNER||own.environment!==environment)throw Error('destination ownership/environment mismatch');}
   else{
    const names=await fsp.readdir(dest);
    if(names.length)throw Error('destination is not empty and has no collector ownership marker');
    await fsp.writeFile(marker,JSON.stringify({owner:OWNER,environment,created:started},null,2),{flag:'wx'});
    await fsp.writeFile(path.join(dest,'README.md'),'Private backup. Restore from latest-success.json to a new directory. Do not publish.',{flag:'wx'});
   }
   await fsp.writeFile(lock,JSON.stringify({owner:OWNER,runId,pid:process.pid,started}),{flag:'wx'});locked=true;initialized=true;
  }
  const previousPath=path.join(dest,'latest-success.json');
  await realSafe(previousPath);const previous=await stat(previousPath)?await json(previousPath):null;
  if(previous&&previous.owner!==OWNER)throw Error('unrecognized previous manifest');
  const old=new Map((previous?.files||[]).map(e=>[key(e.source),e]));
  const addRoot=(id,source,policy,extra={})=>roots.push({id,source:path.resolve(source),policy,required:true,...extra});
  if(cfg.projectDiscovery)addRoot('projects',cfg.projectDiscovery.root,'projects');
  const credential=new RegExp(cfg.globalExclusions?.credentialFilenameRegex||'^(?:auth|credentials)(?:\\.|$)|^\\.env|\\.(pem|key)$','i');
  const excludedDirs=new Set([...(cfg.globalExclusions?.excludedDirs||[]),'node_modules','__pycache__','.git','cache','chat-memory','.运行中'].map(x=>x.toLowerCase()));
  const never=new Set((cfg.globalExclusions?.neverReadOrCopyCredentialFiles||[]).map(key));
  const badTypes=new Set((cfg.globalExclusions?.excludedProjectTypes||[]).map(s=>s.toLowerCase()));
  const seen=new Set();
  function select(root,p,rel,s,policy,policyRel=rel,nature='authoritative'){
   const n=path.basename(p),ext=path.extname(n).toLowerCase(),r=slash(policyRel);
   const safe=(root.knownSafeExactFiles||[]).includes(rel);
   if(never.has(key(p))||(!safe&&credential.test(n)))return omit(p,'credential-related-name; never read or copy',s.size);
   if(/^(lock|\.lock|卡缓存\.json|扫描\.json|占用\.json)$/i.test(n)||/\.(lock|tmp|pyc)$/i.test(n))return omit(p,'runtime lock/cache; do not restore',s.size);
   if(badTypes.has(ext))return omit(p,'large project/media type excluded',s.size);
   let accepted=false,category=policy,reason=root.reason||'动态元数据与小型证据白名单';
   if(policy==='project'){
    const rule=(cfg.projectRules||[]).find(x=>matches(r,x.paths));
    if(!rule)return omit(p,'project path is outside metadata allowlist',s.size);
    category='project-'+rule.category;reason=rule.reason||reason;
    if((rule.excludeBasenames||[]).includes(n))return omit(p,'regenerable project cache',s.size);
    if(rule.category==='ledger'||rule.category==='state'){
     accepted=textExt.test(n);
     if(textExt.test(n)&&s.size>rule.textMaxBytes)reason+='; authoritative metadata exceeds advisory size threshold, still retained';
    }
   }
   if(!accepted)return omit(p,'unknown type/name or oversize; review needed',s.size);
   if(seen.has(key(p)))return;seen.add(key(p));
   if(/技能备份/.test(rel))nature='historical-backup';else if(/INDEX-ARCHIVE/.test(n))nature='historical-index';else if(root.nature)nature=root.nature;
   const logicalTarget=(root.layer||'knowledge')+'/'+root.id+'/'+slash(rel);
   candidates.push({source:p,rootId:root.id,sourceRoot:root.source,relative:slash(rel),logicalTarget,layer:root.layer||'knowledge',category,nature,reason,sourceSignature:signature(s),modified:s.mtime.toISOString()});
  }
  async function walk(root,dir,policy,base=dir,nature='authoritative'){
   await realSafe(dir);
   for(const d of await fsp.readdir(dir,{withFileTypes:true})){
    const p=path.join(dir,d.name),rel=path.relative(root.source,p),r=path.relative(base,p),s=await fsp.lstat(p);
    if(s.isSymbolicLink()){omit(p,'reparse-point; not followed',s.size,{target:await fsp.readlink(p).catch(()=>null)});continue;}
    if(s.isDirectory()){
     if(credential.test(d.name)){omit(p,'credential-related directory; not traversed');continue;}
     if(excludedDirs.has(d.name.toLowerCase())||(root.excludeDirs||[]).includes(d.name)){omit(p,'excluded directory; subtree not traversed');continue;}
     if(root.includeDepth===1){omit(p,'tool root-only policy; subtree not traversed');continue;}
     if(policy==='project'&&!cfg.projectRules.some(rule=>rule.paths.some(pat=>pat.startsWith(slash(r)+'/')||pat.endsWith('/**')&&slash(r).startsWith(pat.slice(0,-3))))){omit(p,'project directory outside metadata allowlist; subtree not traversed');continue;}
     await walk(root,p,policy,base,nature);
    }else if(s.isFile())select(root,p,rel,s,policy,r,nature);else omit(p,'not regular file',s.size);
   }
  }
  for(const root of roots){
   try{
    await realSafe(root.source);const rs=await stat(root.source);
    rootStates.push({...root,status:rs?'present':root.required?'source-missing':'not-yet-created'});
    if(!rs){if(root.required)fail(root.source,'required source missing','SOURCE_MISSING');continue;}
    if(inside(root.source,dest))throw Error('destination must not be inside a source');
    if(root.policy==='single'){select(root,root.source,path.basename(root.source),rs,'single');continue;}
    if(!rs.isDirectory())throw Error('source root is not a directory');
    if(root.policy!=='projects'){await walk(root,root.source,root.policy);continue;}
    const pd=cfg.projectDiscovery;
    for(const de of await fsp.readdir(root.source,{withFileTypes:true})){
     const p=path.join(root.source,de.name),ps=await fsp.lstat(p);
     if(ps.isSymbolicLink()||!ps.isDirectory()||de.name.startsWith('.')||de.name.startsWith('_'))continue;
     const hub=path.join(p,pd.hubName),hs=await stat(hub);
     if(hs?.isDirectory()&&!hs.isSymbolicLink())await walk(root,hub,'project',hub);
    }
   }catch(e){fail(root.source,e.message,e.code||'DISCOVERY_FAILED');}
  }
  summary.counts.selected=candidates.length;summary.counts.excluded=exclusions.length;
  summary.bytes.selected=candidates.reduce((n,e)=>n+e.sourceSignature.bytes,0);
  for(const p of old.values())if(!seen.has(key(p.source))){
   const s=await stat(p.source);
   if(!s){summary.counts.sourceMissing++;fail(p.source,'previously retained source missing; previous object preserved','SOURCE_MISSING');entries.push({...p,status:'source-missing',retainedFrom:previous.runId});}
  }
  if(dry){summary.ok=failures.length===0;summary.failures=failures.length;return {summary,plan:{owner:OWNER,runId,environment,roots:rootStates,files:candidates,exclusions,failures}};}
  const runDir=path.join(dest,'runs',runId);await realSafe(runDir);await fsp.mkdir(runDir,{recursive:true});
  for(const c of candidates){
   try{
    await realSafe(c.source);const s=await fsp.lstat(c.source);if(!s.isFile()||s.isSymbolicLink())throw Error('source changed to non-regular file');
    const before=signature(s),prior=old.get(key(c.source));
    let digest,objectRel,status,chunks,observedAfter=before;
    if(prior&&same(prior.sourceSignature,before)&&prior.status!=='source-missing'){
     if(await verifyEntry(dest,prior)){digest=prior.sha256;objectRel=prior.object;chunks=prior.chunks;status='reused';}
    }
    if(!status){
     const temp=path.join(runDir,'object-'+crypto.randomUUID()+'.tmp'),h=crypto.createHash('sha256');
     const sourceHandle=await fsp.open(c.source,'r');const output=await fsp.open(temp,'wx');let copied=0;
     try{
      const opened=signature(await sourceHandle.stat());if(!same(before,opened))throw Error('source changed before read');
      const buffer=Buffer.allocUnsafe(1024*1024);
      while(copied<before.bytes){const {bytesRead}=await sourceHandle.read(buffer,0,Math.min(buffer.length,before.bytes-copied),copied);if(!bytesRead)throw Error('source truncated during bounded copy');let wrote=0;while(wrote<bytesRead){const result=await output.write(buffer,wrote,bytesRead-wrote,copied+wrote);if(!result.bytesWritten)throw Error('zero-byte destination write');wrote+=result.bytesWritten;}h.update(buffer.subarray(0,bytesRead));copied+=bytesRead;}
      await output.sync();observedAfter=signature(await sourceHandle.stat());
     }finally{await sourceHandle.close();await output.close();}
     digest=h.digest('hex');if(await fileHash(temp)!==digest)throw Error('temporary object SHA256 verification failed');
     await realSafe(c.source);const pathAfter=signature(await fsp.lstat(c.source));
     if((!same(before,observedAfter)||!same(before,pathAfter)))throw Error('metadata source changed during snapshot; rerun');
     objectRel=`objects/${c.layer}/${digest.slice(0,2)}/${digest}`;const object=path.join(dest,objectRel);await realSafe(object);await fsp.mkdir(path.dirname(object),{recursive:true});
     const os=await stat(object);
     if(os){if(!os.isFile()||os.size!==copied||(await fileHash(object))!==digest)throw Error('existing immutable object is corrupt/non-file');if(!inside(runDir,temp)||!/^object-[0-9a-f-]+\.tmp$/.test(path.basename(temp))||(await json(path.join(dest,'.collector-owner.json'))).owner!==OWNER)throw Error('temporary cleanup ownership/path check failed');await fsp.unlink(temp);}
     else await fsp.rename(temp,object);
     status='copied';summary.counts.copied++;summary.bytes.copied+=copied;
     c.snapshot={started:started,readCompleted:new Date().toISOString(),boundaryBytes:before.bytes,sourceBefore:before,sourceAfter:observedAfter,pathAfter,sourceChanged:!same(before,observedAfter)||!same(before,pathAfter),consistency:'stable-file-copy'};
    }else{const after=signature(await fsp.lstat(c.source));if(!same(before,after))throw Error('metadata changed during reuse verification');summary.counts.reused++;summary.bytes.reused+=before.bytes;c.snapshot={checked:new Date().toISOString(),boundaryBytes:before.bytes,sourceBefore:before,sourceAfter:after,sourceChanged:!same(before,after),consistency:'unchanged-stat-and-object-hash-verified'};}
    if(c.snapshot.sourceChanged)summary.counts.activeSnapshots++;
    entries.push({...c,sourceSignature:before,bytes:before.bytes,modified:s.mtime.toISOString(),sha256:digest,object:objectRel,chunks,status});
   }catch(e){fail(c.source,e.message,e.code||'COPY_FAILED');}
  }
  summary.failures=failures.length;summary.ok=!failures.length;
  const manifest={schemaVersion:1,owner:OWNER,environment,runId,started,finished:new Date().toISOString(),status:summary.ok?'success':'failed',configPath,configSha256:hash(await fsp.readFile(configPath)),previousSuccessfulRun:previous?.runId||null,roots:rootStates,counts:summary.counts,bytes:summary.bytes,files:entries,exclusions,failures,limitations:['File selection cannot detect secrets embedded in listed text.','Objects and successful manifests are retained until manually removed.']};
  summary.manifest=path.join(runDir,'manifest.json');
  await atomicJson(summary.manifest,manifest);
  if(summary.ok)await atomicJson(previousPath,manifest);
  await atomicJson(summary.lastRun,{...summary,finished:manifest.finished});
  return {summary,plan:manifest};
 }catch(e){
  fail(e.source||dest,e.message,e.code||'COLLECT_FAILED');summary.ok=false;summary.failures=failures.length;summary.error={reason:e.message,code:e.code||'COLLECT_FAILED'};
  if(initialized)await atomicJson(path.join(dest,'last-run.json'),{...summary,failuresDetail:failures}).catch(()=>{});
  return {summary,plan:{failures}};
 }finally{
  if(locked){try{const lockData=await json(lock);if(lockData.owner===OWNER&&lockData.runId===runId&&inside(dest,lock))await fsp.unlink(lock);}catch{}}
 }
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 let opts={};try{for(let i=2;i<process.argv.length;i++){const a=process.argv[i];if(a==='--dry-run')opts.dryRun=true;else if(a==='--config'||a==='--dest'){if(!process.argv[i+1])throw Error('missing value '+a);opts[a.slice(2)]=process.argv[++i];}else throw Error('unknown argument '+a);}const {summary}=await collect(opts);console.log(JSON.stringify(summary));process.exitCode=summary.ok?0:1;}catch(e){console.log(JSON.stringify({ok:false,mode:opts.dryRun?'dry-run':'unknown',failures:1,error:{reason:e.message}}));process.exitCode=1;}
}
