import assert from 'node:assert/strict';
import {unique,comps} from './plan.mjs';
import {only} from './operations.mjs';
import {suggested,resolveTrack} from './selectors.mjs';

const selector=n=>typeof n==='string' && /^#\d+$/.test(n)?Number(n.slice(1)):n;
const list=x=>Array.isArray(x)?x:[x];
function summary(l) {
  const names=suggested(l);
  const tracks=Object.fromEntries(Object.entries(l.tracks).map(([key,t])=>[key,{
    selector:names.get(key),label:t.label,match:t.match,dim:t.dim,count:t.count,block:t.block,
    value:t.shape?undefined:t.value
  }]));
  return {...l,tracks};
}
function detail(t,o) {
  let keys=t.keys;
  if(o.frames!==undefined) {
    const span=typeof o.frames==='string' && /^(-?\d+):(-?\d+)$/.exec(o.frames);
    assert(span && +span[1]<=+span[2] && keys,'--frames 需要有键轨道和起止帧，如 0:25');
    keys=keys.filter(k=>k.frame>=+span[1]-1e-6 && k.frame<=+span[2]+1e-6);
  }
  return {...t,keys:o.raw?keys:keys?.map(k=>[+k.frame.toFixed(5),...[k.value].flat(),k.type.join('/')])};
}
function expand({model,doc},o) {
  only(o,'comp layer track frames raw');
  assert(o.raw===undefined||typeof o.raw==='boolean','raw 需布尔值');
  const layers=list(o.layer),tracks=o.track===undefined?[]:list(o.track);
  assert(layers.length && (o.track===undefined||tracks.length),'空查询');
  assert(tracks.length || (!o.raw && o.frames===undefined),'--frames/--raw 需要指定轨道');
  const c=unique(comps(model),o.comp===undefined?doc.comp:selector(o.comp),'合成');
  return layers.map(name=>{
    const l=unique(c.rows,selector(name),'图层');
    const ref={comp:[c.id,c.name],layer:[l.id,l.name]};
    if(!tracks.length)return {...ref,summary:summary(l)};
    const found=tracks.map(s=>{
      const key=resolveTrack(l,s);
      return [key,detail(l.tracks[key],o)];
    });
    assert(new Set(found.map(([k])=>k)).size===found.length,'同一轨道重复查询');
    return {...ref,tracks:Object.fromEntries(found)};
  });
}
export function batch(input,queries) {
  assert(Array.isArray(queries)&&queries.length,'--batch 文件需要非空查询数组');
  return queries.flatMap((o,i)=>{
    try {return expand(input,o);}
    catch(e){throw Error('queries['+i+'] '+e.message);}
  });
}
export function show(input,o) {
  if(o.layer===undefined) {
    assert(o.track===undefined && o.frames===undefined && !o.raw,'指定 --layer 后才能选轨道');
    const cs=comps(input.model);
    if(o.comp===undefined)return cs.map(({rows,...c})=>c);
    return unique(cs,selector(o.comp),'合成').rows.map(l=>[l.id,l.name,l.kind,l.locked?'locked':'',Object.keys(l.tracks).filter(k=>l.tracks[k].count)]);
  }
  const result=expand(input,o);
  // Preserve the object returned by a single legacy query.
  if(result.length>1||list(o.track).length>1)return result;
  return result[0].summary??Object.values(result[0].tracks)[0];
}
