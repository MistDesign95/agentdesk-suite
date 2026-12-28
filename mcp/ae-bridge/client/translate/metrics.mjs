import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {createHash,randomUUID} from 'node:crypto';
import assert from 'node:assert/strict';

export const version='0.3.0';
const context=new AsyncLocalStorage();
const schema='ae-translate/metrics-1';
const folder=dir=>path.resolve(dir||process.env.AEB_TRANSLATE_METRICS||path.join(os.tmpdir(),'ae-translate-metrics'));
const counters=['bridgeCalls','bridgeFailures','hostMs','statusChecks','statusRepolls'];
const zero=()=>Object.fromEntries(counters.map(k=>[k,0]));
const ms=t=>Math.round(performance.now()-t);
export function statusCheck(repoll) {
  const s=context.getStore();
  if(s){s.statusChecks++;if(repoll)s.statusRepolls++;}
}
export async function bridgeCall(send) {
  const s=context.getStore();
  if(!s)return send();
  s.bridgeCalls++;
  let result;
  try {
    result=await send();
    if(Number.isFinite(result?.ms))s.hostMs+=result.ms;
    return result;
  } finally {
    if(!result?.ok)s.bridgeFailures++;
  }
}
export async function stage(name,fn) {
  const s=context.getStore(),t=performance.now();
  const part={name,ok:false};
  if(s)s.stages.push(part);
  try {
    const value=await fn();
    part.ok=true;
    return value;
  } finally {part.elapsedMs=ms(t);}
}
// One private file per command. Never serialize the project, argv, expressions or errors.
// A logging failure must not make an already completed edit look safe to resubmit.
export async function measured(command,file,options,dir,fn) {
  const started=performance.now();
  const key=createHash('sha256').update(JSON.stringify([command,file,
    Object.keys(options).sort().map(k=>[k,['out','against','batch'].includes(k) && options[k]?path.resolve(options[k]):options[k]])])).digest('hex');
  const r={schema,version,command,key,startedAt:new Date().toISOString(),startMs:performance.timeOrigin+started,ok:false,...zero(),stages:[]};
  try {
    const value=await context.run(r,fn);
    r.ok=true;
    return value;
  } finally {
    r.elapsedMs=ms(started);
    r.endMs=performance.timeOrigin+performance.now();
    r.endedAt=new Date().toISOString();
    try {
      const root=folder(dir);
      fs.mkdirSync(root,{recursive:true,mode:0o700});
      const dest=path.join(root,'aet-'+randomUUID()+'.json');
      fs.writeFileSync(dest+'.tmp',JSON.stringify(r)+'\n',{flag:'wx',mode:0o600});
      fs.renameSync(dest+'.tmp',dest);
    } catch(e) {console.error('计时记录未保存 ('+e.code+')，请检查 --metrics 目录。');}
  }
}
export function stats(dir) {
  const root=folder(dir);
  const names=fs.existsSync(root)?fs.readdirSync(root).filter(f=>/^aet-[\da-f-]{36}\.json$/.test(f)):[];
  const records=names.map(f=>{
    const r=JSON.parse(fs.readFileSync(path.join(root,f),'utf8'));
    assert(r.schema===schema && typeof r.ok==='boolean' && typeof r.command==='string' &&
      /^[a-f0-9]{64}$/.test(r.key) && Number.isFinite(Date.parse(r.startedAt)) && Number.isFinite(Date.parse(r.endedAt)) &&
      [...counters,'elapsedMs'].every(k=>Number.isFinite(r[k])&&r[k]>=0),'无效的计时文件 '+f);
    r.startMs??=Date.parse(r.startedAt);
    r.endMs??=Date.parse(r.endedAt);
    assert(Number.isFinite(r.startMs)&&Number.isFinite(r.endMs),'计时戳异常 '+f);
    return r;
  }).sort((a,b)=>a.startMs-b.startMs||a.endMs-b.endMs);
  const previous=new Map(),byCommand=Object.create(null);
  const totals={commands:0,failed:0,retries:0,commandMs:0,...zero()};
  let end=0;
  for(const r of records) {
    const prev=previous.get(r.key);
    const retry=prev && !prev.ok && prev.endMs<=r.startMs;
    previous.set(r.key,r);
    const group=byCommand[r.command]??={commands:0,failed:0,retries:0,commandMs:0,...zero()};
    for(const x of [group,totals]) {
      x.commands++;x.commandMs+=r.elapsedMs;
      if(!r.ok)x.failed++;
      if(retry)x.retries++;
      for(const k of counters)x[k]+=r[k];
    }
    end=Math.max(end,r.endMs);
  }
  const spanMs=records.length?Math.round(end-records[0].startMs):0;
  return {directory:root,versions:[...new Set(records.map(r=>r.version))],...totals,spanMs,byCommand,
    retryRule:'同目录内，同命令、输入路径和选项（含输出目录）失败后再次执行计一次。排队轮询另计，不自动重投。'};
}
