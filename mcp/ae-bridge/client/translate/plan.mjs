import assert from 'node:assert/strict';
import path from 'node:path';
import {onLayer,checkTargets} from './operations.mjs';
import {resolveTrack} from './selectors.mjs';

export const schema='ae-translate/1';
const allowed = new Map(Object.entries({
  anchor:'ADBE Anchor Point',position:'ADBE Position',scale:'ADBE Scale',
  rotation:'ADBE Rotate Z',rotationX:'ADBE Rotate X',rotationY:'ADBE Rotate Y',
  positionX:'ADBE Position_0',positionY:'ADBE Position_1',positionZ:'ADBE Position_2',
  orientation:'ADBE Orientation',opacity:'ADBE Opacity',pointOfInterest:'ADBE Anchor Point'
}));
const owns=(obj,k)=>Object.hasOwn(obj,k);
function fields(o,list) {
  assert(o && typeof o==='object' && !Array.isArray(o),'应为 JSON 对象');
  for(const k of Object.keys(o)) assert(list.split(' ').includes(k),'未知字段 '+k);
}
export function unique(rows,selector,kind) {
  assert((typeof selector==='string' && selector) || Number.isSafeInteger(selector),kind+' 请填名称或数字 ID');
  const found=rows.filter(x=>typeof selector==='string' ? x.name===selector : x.id===selector);
  assert(found.length===1,kind+' '+selector+(found.length?' 重名，请改用 ID '+found.map(x=>x.id).join(','):' 不存在'));
  return found[0];
}
export const comps=m=>m.items.filter(i=>i.kind==='comp');
const scalar=n=>{assert(Number.isFinite(n),'应为有限数字');return n;};
const arr=x=>Array.isArray(x)?x:[x];
function vector(x,d) {
  assert(d===1 ? Number.isFinite(x) : Array.isArray(x) && x.length===d,'需要 '+d+' 维数值');
  return arr(x).map(scalar);
}
function group(c,e) {
  assert(owns(e,'pattern')!==owns(e,'layer'),'指定 layer 或 pattern 其中一个');
  if(owns(e,'pattern')) {
    assert(typeof e.pattern==='string' && e.pattern.includes('*') && e.pattern.length<=120,'pattern 需含 *');
    const re=new RegExp('^'+e.pattern.split('*').map(v=>v.replace(/[.*+?^$()|[\]\\{}]/g,'\\$&')).join('.*')+'$','u');
    const found=c.rows.filter(l=>re.test(l.name));
    assert(found.length,'通配未命中 '+e.pattern);
    return found;
  }
  const names=arr(e.layer);
  assert(names.length,'空图层列表');
  return names.map(n=>unique(c.rows,n,'图层'));
}
function buildTrack(c,l,e,n,advanced) {
  const t=owns(l.tracks,e.track)?l.tracks[e.track]:null;
  assert(t && !t.shape && ((allowed.has(e.track) && t.match===allowed.get(e.track)) || (advanced && t.path)),'没有可编辑轨道 '+e.track);
  assert(!l.locked && (['ADBE AV Layer','ADBE Text Layer','ADBE Vector Layer'].includes(l.kind) ||
    (advanced && ['ADBE Camera Layer','ADBE Light Layer'].includes(l.kind))),'锁定或保护层 '+l.name);
  assert(!t.block && !t.expr && !t.active,l.name+' 轨道受保护 '+(t.block||'expression'));
  const d=t.dim;
  const fresh=owns(e,'keys'), fixed=owns(e,'value');
  assert(!(fresh && fixed),'keys 和 value 不可并用');
  const extra=['gain','offset','pivot','falloff'].some(k=>owns(e,k));
  assert(fresh || fixed || extra,'缺少有效改动');
  if(!fresh) for(const k of ['ease','stagger','delay']) assert(!owns(e,k),k+' 只支持新 keys');
  if(fixed) assert(!extra && !t.count,'value 只用于无关键帧的静态属性，不可合并调幅');
  const gain=(owns(e,'gain')?scalar(e.gain):1)*Math.pow(owns(e,'falloff')?scalar(e.falloff):1,n);
  const plus=owns(e,'offset')?vector(e.offset,d):Array(d).fill(0);
  const origin=owns(e,'pivot')?vector(e.pivot,d):Array(d).fill(e.track==='scale'?100:0);
  if(e.track.startsWith('position') && gain!==1) assert(owns(e,'pivot'),'位置调幅请明确 pivot');
  if(!fresh && t.count && gain!==1) {
    assert(!t.spatial && !t.keys.some(k=>k.ease),'已有空间或贝塞尔键仅支持 offset，避免改变曲线手柄');
  }
  function value(v) {
    const a=vector(v,d).map((x,i)=>scalar(gain===1?x+plus[i]:origin[i]+(x-origin[i])*gain+plus[i]));
    if(e.track==='opacity') assert(a[0]>=0 && a[0]<=100,'不透明度超出 0–100');
    return d===1?a[0]:a;
  }
  let after;
  const style=owns(e,'ease')?e.ease:'linear';
  assert(['linear','smooth','hold'].includes(style),'不支持的 ease');
  if(fresh) {
    assert(Array.isArray(e.keys) && e.keys.length && e.keys.length<=2000,'keys 需要 1–2000 个键');
    const delay=(owns(e,'delay')?scalar(e.delay):0)+n*(owns(e,'stagger')?scalar(e.stagger):0);
    let prev=-1;
    after=e.keys.map(row=>{
      assert(Array.isArray(row) && row.length===d+1,'每行按 [帧,分量…] 填写');
      const f=scalar(row[0])+delay;
      assert(Number.isSafeInteger(f) && f>=0 && f>prev && f*c.frameDuration<=c.duration+1e-6,'帧越界、非整数、重复或倒序');
      prev=f;
      return [f,value(d===1?row[1]:row.slice(1))];
    });
  } else if(t.count) {
    after=t.keys.map(k=>[k.frame,value(k.value)]);
  } else {
    after=value(fixed?e.value:t.value);
  }
  return {comp:c.id,compName:c.name,layer:l.id,layerName:l.name,index:l.index,
    track:e.track,match:t.match,path:t.path,replace:fresh,style,after,priorKeys:t.count,
    prior:t.count?t.keys.map(k=>[k.frame,k.value]):t.value};
}
export function plan(m,doc,dir=process.cwd()) {
  fields(doc,'schema base comp edits');
  assert(doc.schema===schema && Array.isArray(doc.edits),'编辑文件格式不符');
  const seen=new Set(),ops=[];
  for(const [i,e] of doc.edits.entries()) {
    try {
      assert(e && typeof e==='object' && !Array.isArray(e),'需要编辑对象');
      const c=unique(comps(m),owns(e,'comp')?e.comp:doc.comp,'合成');
      if(owns(e,'precompose')) {
        fields(e,'comp layer precompose');
        assert(m.format===2 && doc.edits.length===1,'预合成单独执行，之后重新读取结构');
        assert(typeof e.precompose==='string'&&e.precompose.trim() && !comps(m).some(a=>a.name===e.precompose),'新合成名无效或已存在');
        const ls=group(c,e).sort((a,b)=>a.index-b.index);
        assert(ls.every((l,k)=>l.index===ls[0].index+k&&!l.locked&&!l.threeD&&!l.solo),'只支持连续、未锁定且未独奏的二维层');
        const ids=new Set(ls.map(l=>l.id));
        for(const l of c.rows){
          for(const dep of [l.parent,l.matte?.[0]])if(dep)assert(ids.has(l.id)===ids.has(dep),'不能拆开父子或遮罩关系');
          assert(!l.text?.expr && !Object.values(l.tracks).some(t=>t.expr),'源合成存在表达式，请先检查依赖');
        }
        ops.push({mode:'precompose',track:'@precompose',comp:c.id,compName:c.name,layer:ls[0].id,
          index:ls[0].index,layerName:ls[0].name,prior:ls.map(l=>l.name),indices:ls.map(l=>l.index),after:e.precompose});
        return ops;
      }
      for(const [n,l] of group(c,e).entries()) {
        const edit=owns(e,'track')?{...e,track:resolveTrack(l,e.track)}:e;
        let x=m.format===2 ? onLayer(m,c,l,edit,dir,unique):null;
        if(!x) {
          fields(edit,'comp layer pattern track keys ease value offset gain pivot delay stagger falloff');
          x=buildTrack(c,l,edit,n,m.format===2);
        }
        if(edit.track!==e.track)x.selector=e.track;
        const key=[x.comp,x.layer,x.track].join('/');
        assert(!seen.has(key),'目标重复 '+key);
        seen.add(key);ops.push(x);
      }
    } catch(err) { throw Error('edits['+i+'] '+err.message); }
  }
  if(m.format===2)checkTargets(m,ops);
  return ops;
}
export function preview(ops) {
  return ops.map(x=>{
    const brief=v=>Array.isArray(v) && Array.isArray(v[0]) && v.length>6 ?
      {count:v.length,first:v[0],last:v.at(-1)}:v;
    return {comp:[x.comp,x.compName],layer:[x.layer,x.layerName],track:x.track,selector:x.selector,
      mode:x.mode??(x.replace?'replace/'+x.style:x.priorKeys?'adjust':'set'),uses:x.uses,before:brief(x.prior),after:brief(x.after)};
  });
}

// Compare all indexed fields, including non-targets. Only newly authored keys
// have dynamic metadata. Verify their values, times and interpolation separately.
export function differences(before,actual,ops=[]) {
  const diff=[];
  function compare(a,b,p) {
    if(diff.length>=50 || a===b) return;
    if(typeof a==='number' && typeof b==='number' && Math.abs(a-b)<=1e-4) return;
    if(a && b && typeof a==='object' && typeof b==='object' && Array.isArray(a)===Array.isArray(b)) {
      for(const k of new Set([...Object.keys(a),...Object.keys(b)])) compare(a[k],b[k],p+'/'+k);
    } else diff.push({path:p,expected:a,actual:b});
  }
  const wanted=structuredClone(before);
  for(const x of ops) {
    const row=m=>comps(m).find(c=>c.id===x.comp)?.rows.find(l=>l.id===x.layer);
    const find=m=>row(m)?.tracks[x.track];
    const t=find(wanted), a=find(actual), label=[x.comp,x.layer,x.track].join('/');
    if(x.mode==='precompose'){
      const old=comps(wanted).find(c=>c.id===x.comp),next=comps(actual).find(c=>c.name===x.after);
      const wrapper=comps(actual).find(c=>c.id===x.comp)?.rows[x.index-1];
      if(!next || !wrapper || wrapper.source!==next.id || wrapper.name!==x.after || next.rows.length!==x.indices.length) {
        diff.push({path:label,error:'precompose structure'});continue;
      }
      const moved=old.rows.splice(x.index-1,x.indices.length,wrapper);
      const ids=new Map(moved.map((l,i)=>[l.id,next.rows[i].id]));
      for(const [i,l] of moved.entries()){
        l.index=i+1;l.id=ids.get(l.id);
        if(l.parent)l.parent=ids.get(l.parent);
        if(l.matte)l.matte[0]=ids.get(l.matte[0]);
      }
      old.layers=old.rows.length;
      old.rows.forEach((l,i)=>{l.index=i+1;});
      wanted.items.push({...next,rows:moved,width:old.width,height:old.height,frameDuration:old.frameDuration,duration:old.duration});
      wanted.items.sort((a,b)=>a.id-b.id);
      continue;
    }
    if(x.mode==='text') {
      Object.assign(row(wanted).text,x.after);
      if(x.after.fill)row(wanted).text.applyFill=true;
      continue;
    }
    if(x.mode==='range') { row(wanted).range=x.after;continue; }
    if(x.mode==='source') {
      const prior=before.items.find(i=>i.id===x.prior);
      if(x.asset) {
        const src=actual.items.find(i=>i.id===row(actual)?.source);
        if(!src || !src.file || path.resolve(src.file).toLowerCase()!==path.resolve(x.asset).toLowerCase() ||
          src.missing || !src.still || src.width!==prior.width || src.height!==prior.height ||
          before.items.some(i=>i.id===src.id)) {diff.push({path:label,error:'wrong asset'});continue;}
        wanted.items.push(src);wanted.items.sort((a,b)=>a.id-b.id);
        row(wanted).source=src.id;
      } else row(wanted).source=x.after;
      continue;
    }
    if(!a){diff.push({path:label,error:'missing'});continue;}
    if(x.mode==='expression') {
      t.expr=x.after;t.active=!!x.after;
      if(x.after){t.block='expression';t.error='';}
      else {delete t.block;delete t.error;}
      continue;
    }
    if(x.mode==='curve') {t.keys=x.full;continue;}
    if(!x.replace && !t.count) t.value=x.after;
    else if(!x.replace) t.keys.forEach((k,i)=>{k.value=x.after[i][1];});
    else {
      delete t.value;
      t.count=x.after.length;
      t.keys=x.after.map(([frame,value],i)=>{
        const k=a.keys?.[i], type=x.style==='smooth'?'bezier':x.style;
        if(k) {
          compare([type,type],k.type,label+'/'+i+'/type');
          if(x.style==='smooth') {
            // AE 26.5 returns three ease components for 2D Scale too.
            const count=t.spatial?1:(x.track==='scale'?3:t.dim);
            const ease=Array.from({length:count},()=>[0,100/3]);
            compare([ease,ease],k.ease,label+'/'+i+'/ease');
          }
          if(t.spatial) {
            const zero=Array(t.dim).fill(0);
            compare([zero,zero],k.tan,label+'/'+i+'/tangent');
            compare(false,k.roving,label+'/'+i+'/roving');
          }
        }
        return {...k,frame,value};
      });
    }
  }
  compare(wanted,actual,'project');
  return diff;
}
