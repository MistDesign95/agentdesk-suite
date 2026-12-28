#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {parseArgs} from 'node:util';
import {pathToFileURL} from 'node:url';
import {Bridge} from './bridge.mjs';
import {plan,preview,differences,schema,comps} from './plan.mjs';
import {produce,render,embed,project,validateRender,hash as digest} from './output.mjs';
import {batch,show} from './query.mjs';
import {suggested} from './selectors.mjs';
import {measured,stats,stage,version} from './metrics.mjs';

const join=path.join;
const read=f=>JSON.parse(fs.readFileSync(f,'utf8').replace(/^\uFEFF/,''));
const save=(file,o,pretty=true)=>fs.writeFileSync(file,JSON.stringify(o,null,pretty?2:0)+'\n','utf8');
const copy=(a,b)=>fs.copyFileSync(a,b,fs.constants.COPYFILE_EXCL);
const print=o=>console.log(JSON.stringify(o,null,2));
const clean=s=>String(s).replace(/[\r\n\t]+/g,' ').replace(/[|]/g,'｜').slice(0,100);
function fresh(root) {
  fs.mkdirSync(path.dirname(root),{recursive:true});
  for(let i=0;i<10000;i++) {
    const d=root+(i?'_'+i:'');
    try { fs.mkdirSync(d);return d; }
    catch(e) { if(e.code!=='EEXIST') throw e; }
  }
  throw Error('输出目录重名过多');
}
function overview(m,meta) {
  const all=comps(m),rows=all.flatMap(c=>c.rows),tracks=rows.flatMap(l=>Object.values(l.tracks));
  const missing=m.items.filter(i=>i.missing);
  const a=['# AE 工程摘要','',clean(meta.source||'未命名工程')+' · '+(meta.baseHash?'可生成副本':'只读快照'),
    all.length+' 个合成，'+rows.length+' 层，变换键 '+tracks.reduce((s,t)=>s+t.count,0)+'，受保护轨道 '+tracks.filter(t=>t.block).length+'，缺失素材 '+missing.length,
    '','只改 edit.ai.json 的 edits。帧从合成零点起算。数字为 ID，同名时用 ID。先 plan，再 build。需收集和出帧可直接 deliver。',
    '示例 '+JSON.stringify({layer:'图层名',track:'rotation',offset:5})+'。show 可重复 --layer / --track，跨合成用 --batch 查询.json。build 看 audit/report.json，deliver 看根目录 report.json，均需 status=passed。','',
    '|ID|合成|画幅|fps|帧数|层|','|---|---|---|---|---|---|'];
  for(const c of all.slice(0,100)) a.push('|'+[c.id,clean(c.name),c.width+'×'+c.height,(1/c.frameDuration).toFixed(4),Math.round(c.duration/c.frameDuration),c.layers].join('|')+'|');
  if(all.length>100) a.push('其余合成用 show 查询。');
  for(const c of all.slice(0,8)) {
    a.push('','## '+c.id+' '+clean(c.name),'','|ID|图层|父层|轨道与保护|','|---|---|---|---|');
    for(const l of c.rows.slice(0,18)) {
      const tags=[l.locked?'锁定':'',l.threeD?'3D':'',l.text?'文字':'',l.effects.length?'效果×'+l.effects.length:'',
        l.masks?'蒙版×'+l.masks:'',l.source?'来源#'+l.source:''];
      const names=[...suggested(l).values()].filter(s=>!s.startsWith('match:')&&!s.startsWith('label:'));
      if(names.length)tags.push(...names.slice(0,5).map(clean));
      for(const [name,t] of Object.entries(l.tracks)) if(t.count||t.block) tags.push(name+'×'+t.count+(t.block?'('+t.block+')':''));
      a.push('|'+[l.id,clean(l.name),l.parent??'',tags.filter(Boolean).join(' ')].join('|')+'|');
    }
    if(c.rows.length>18) a.push('余下 '+(c.rows.length-18)+' 层请用 show --comp "#'+c.id+'" 查询。');
  }
  return a.join('\n')+'\n';
}
async function capture(file,out) {
  const b=new Bridge();
  const state=await b.open(file,true);
  const source=state.file;
  const native=!!source && (!state.dirty || !!b.owned) && /\.aep$/i.test(source);
  const dir=fresh(out|| (source?source.slice(0,-path.extname(source).length)+'_AI':path.resolve('AE_AI')));
  const data=join(dir,'data');fs.mkdirSync(data);
  console.log('读取目录',dir);
  const meta={schema,source,baseHash:null,aeSession:b.session,dirty:state.dirty};
  const base=join(data,'base.aep'), map=join(data,'map.json');
  if(native) {
    meta.baseHash=await digest(source);
    copy(source,base);
    assert.equal(await digest(base),meta.baseHash,'复制期间文件变化');
  }
  const m=await b.snapshot();
  await b.close();
  if(native) assert.equal(await digest(source),meta.baseHash,'读取期间原件已变更');
  save(map,m,false);meta.mapHash=await digest(map);meta.calls=b.calls;
  const manifest=join(data,'manifest.json');
  save(manifest,meta);
  fs.writeFileSync(join(dir,'overview.md'),overview(m,meta));
  save(join(dir,'edit.ai.json'),{schema,base:await digest(manifest),comp:comps(m)[0]?.id??null,edits:[]});
  console.log(native?'可编辑':'只读，工程未保存或有未存修改',join(dir,'edit.ai.json'));
}
async function load(file) {
  const doc=read(file),dir=path.dirname(file),data=join(dir,'data');
  const manifest=join(data,'manifest.json'),map=join(data,'map.json');
  assert(doc.schema===schema && doc.base===await digest(manifest),'编辑文件不属于这份快照');
  const meta=read(manifest);
  assert(meta.schema===schema && meta.mapHash===await digest(map),'工程索引已变化');
  return {doc,dir,meta,model:read(map),base:join(data,'base.aep')};
}
async function build(input,out) {
  const {base,dir,model,meta,doc}=input, changes=plan(model,doc,dir);
  assert(meta.baseHash,'当前快照只读，请先保存工程并重新读取');
  assert(await digest(base)===meta.baseHash,'base.aep 已变化，请重新读取');
  const dest=fresh(out||dir+'_build'), audit=join(dest,'audit');fs.mkdirSync(audit);
  const work=join(dest,'pending.aep'),result=join(dest,'result.aep'),report=join(audit,'report.json');
  const b=new Bridge();
  const rows=comps(model).flatMap(c=>c.rows), tracks=rows.flatMap(l=>Object.values(l.tracks));
  const log={schema,status:'pending',baseHash:meta.baseHash,changes:preview(changes),calls:b.calls,assets:[],
    counts:{comps:comps(model).length,layers:rows.length,tracks:tracks.length,
      skippedDense:tracks.filter(t=>t.block==='dense-over-2000'||(t.count>2000&&!t.keys)).length,
      opaque:rows.reduce((n,l)=>n+(l.opaque||0),0),partial:rows.filter(l=>l.partial).length,
      edited:changes.length,untargeted:tracks.length-changes.filter(x=>x.match).length},
    numericTolerance:0.0001,
    scope:'核对已索引的工程结构、轨道、文字、效果、路径与素材引用。opaque 和 partial 为不可读与超限统计。视觉验收另用 render。'};
  console.log('生成目录',dest);
  save(report,log);save(join(audit,'edit.ai.json'),doc);
  try {
    copy(base,work);
    assert(await digest(work)===meta.baseHash,'副本校验失败');
    if(changes.length) {
      for(const x of changes)if(x.asset)x.asset=await embed(dest,x.asset,log.assets);
      log.phase='preflight';
      const opened=await b.open(work);
      log.dirtyOnOpen=opened.dirty;
      const prior=await b.snapshot();
      // Legacy maps have no effect parameter paths or style metadata.
      // Verify the old projection first, then audit all expanded properties.
      const view=structuredClone(prior);
      if(model.format===undefined) {
        delete view.format;
        for(const item of view.items) {
          if(item.kind==='footage') { delete item.still;delete item.proxy;delete item.aspect; }
          for(const l of item.rows??[]) {
            delete l.opaque;delete l.partial;
            if(l.text){delete l.text.fill;delete l.text.applyFill;delete l.text.uniform;}
            for(const [k,t] of Object.entries(l.tracks)) {
              if(t.path)delete l.tracks[k];
              else if(/^ADBE (Camera|Light) Layer$/.test(l.kind))t.block='camera-light';
            }
          }
        }
      }
      log.differences=differences(model,view);
      if(log.differences.length || prior.items.some(i=>i.missing)) {
        await b.close();
        throw Error('打开副本后索引发生偏移或有缺失素材，停止写入');
      }
      log.phase='apply';
      await b.apply(changes);
      await b.close();
      log.phase='verify';
      const saved=await b.open(work);
      assert(!saved.dirty,'回读副本有未存改动');
      const after=await b.snapshot();
      await b.close();
      save(join(audit,'after.json'),after,false);
      log.differences=differences(prior,after,changes);
      assert(!log.differences.length,'另存后的回读不符，请查 audit/report.json');
      log.method='reopen-and-compare';
    } else {
      log.method='byte-copy';log.differences=[];
    }
    assert(await digest(base)===meta.baseHash,'构建期间基线发生变化');
    log.outputHash=await digest(work);
    assert(!fs.existsSync(result),'目标已存在');
    fs.renameSync(work,result);
    log.status='passed';log.phase='complete';
  } catch(e) {
    log.status='failed';log.error=e.message;
    if(b.owned && b.calls.at(-1)?.ok && ['items','layers','open'].includes(b.calls.at(-1).op))await b.close().catch(()=>{});
    throw e;
  } finally { save(report,log); }
  console.log('PASS',result,'\n'+log.method,'改动轨道',log.counts.edited,'索引差异 0','\n报告',report);
  return result;
}
async function deliver(input,out,o) {
  validateRender(input.model,o);
  const root=fresh(out||input.dir+'_delivery');
  const log={version,status:'pending',stages:[]},report=join(root,'report.json');
  const start=performance.now();
  async function step(name,fn) {
    const t=performance.now(),part={name,status:'pending'};
    log.stages.push(part);
    save(report,log);
    try {
      const value=await stage(name,fn);
      part.status='passed';
      return value;
    } catch(e) {part.status='failed';throw e;}
    finally {part.elapsedMs=Math.round(performance.now()-t);}
  }
  console.log('交付目录',root);
  try {
    const built=await step('build',()=>build(input,join(root,'build')));
    const draft=await step('collect',()=>produce('collect',built,fresh(join(root,'edit')),{defer:true}));
    const review=fresh(join(root,'review'));
    await step('render',()=>render(draft.work,review,o));
    await step('publish',async()=>{
      const audit=read(draft.report),framesFile=join(review,'report.json'),frames=read(framesFile);
      assert(audit.status==='verified' && frames.status==='passed' && frames.source===draft.work);
      assert.equal(await digest(draft.work),draft.hash,'渲染期间交付工程发生变化');
      assert(!fs.existsSync(draft.out),'交付工程已被占用');
      fs.renameSync(draft.work,draft.out);
      save(draft.report,{...audit,status:'passed'});
      save(framesFile,{...frames,renderedFrom:draft.work,source:draft.out,outputHash:draft.hash});
      Object.assign(log,{output:draft.out,outputHash:draft.hash,review,frames:frames.numbers});
    });
    log.status='passed';
    console.log('交付 PASS',draft.out,report);
  } catch(e) {
    log.status='failed';log.error=e.message;
    throw e;
  } finally {
    log.elapsedMs=Math.round(performance.now()-start);
    save(report,log);
  }
}

const usage='AE Translate '+version+`
read <工程.aep> | read --current [-o 新目录]
show <edit.ai.json> [--comp 名称或"#ID"] [--layer 名称或"#ID"]... [--track rotation]... [--frames 0:25] [--raw]
show <edit.ai.json> --batch 多合成查询.json  如 [{"comp":"主","layer":["甲","乙"],"track":["position","opacity"]}]
track 支持 shape.path、shape.fillColor、mask.path、fx.slider@强度、match:名称、label:完整路径
plan <edit.ai.json>
deliver <edit.ai.json> --comp 名称 --frames 0,15,30|0:30|all [-o 新目录]  构建、收集、渲染、校验后发布
build <edit.ai.json> [-o 新目录]
create <scene.json> [-o 新目录]
collect <工程.aep> [-o 新目录]
render <工程.aep> --comp 名称 --frames 0,15,30|0:30|all [-o 新目录]
deliver 和 render 可加 [--against 原件.aep] [--roi x,y,w,h] [--identical]
project <工程.aep> --comp 名称 --layer 名称 --frames 0,12 [--point x,y,z] [-o 新目录]
stats [--metrics 目录]  汇总耗时、调用、失败和重试。各操作可用 --metrics 或 AEB_TRANSLATE_METRICS 指定记录目录。`;
export async function runTranslate(args) {
  const {positionals:[cmd,f,...rest],values:o}=parseArgs({args,allowPositionals:true,options:{
    against:{type:'string'},roi:{type:'string'},identical:{type:'boolean'},point:{type:'string'},
    current:{type:'boolean'},out:{type:'string',short:'o'},comp:{type:'string'},layer:{type:'string',multiple:true},
    track:{type:'string',multiple:true},batch:{type:'string'},metrics:{type:'string'},
    frames:{type:'string'},raw:{type:'boolean'},help:{type:'boolean',short:'h'}}});
  if(!cmd||o.help||cmd==='help')return console.log(usage);
  const metrics=o.metrics;
  delete o.metrics;
  if(cmd==='stats') {
    assert(!f && !rest.length && !Object.keys(o).length,usage);
    return print(stats(metrics));
  }
  const file=f?path.resolve(f):null;
  const visual=['out','comp','frames','against','roi','identical'];
  const permitted={read:['out','current'],show:['comp','layer','track','frames','raw','batch'],plan:[],build:['out'],
    create:['out'],collect:['out'],render:visual,deliver:visual,project:['out','frames','layer','comp','point']};
  assert(Object.hasOwn(permitted,cmd),usage);
  return measured(cmd,file,o,metrics,async()=>{
    assert(!rest.length,'多余参数');
    assert(Object.keys(o).every(k=>permitted[cmd].includes(k)),usage);
    const out=o.out?path.resolve(o.out):null;
    if(cmd==='read') {
      assert(o.current?!file:(file && /\.aep$/i.test(file) && fs.statSync(file).isFile()),usage);
      return capture(file,out);
    }
    assert(file,usage);
    if(['create','collect','render','project'].includes(cmd)){
      assert(fs.statSync(file).isFile() && (!o.identical || o.against),usage);
      if(cmd==='project')assert(o.layer?.length===1,'project 需要一个 --layer');
      const folder=fresh(out||join(path.dirname(file),path.parse(file).name+'_'+cmd));
      if(cmd==='render')return render(file,folder,o);
      if(cmd==='project')return project(file,folder,{...o,layer:o.layer[0]});
      return produce(cmd,file,folder);
    }
    const input=await load(file);
    if(cmd==='show') {
      if(o.batch!==undefined) {
        assert(Object.keys(o).length===1,'--batch 不可和单项查询选项混用');
        return console.log(JSON.stringify(batch(input,read(o.batch))));
      }
      const info=show(input,o);
      if(o.layer && Array.isArray(info))return console.log(JSON.stringify(info));
      return print(info);
    }
    if(cmd==='plan')return print({snapshotWritable:!!input.meta.baseHash,changes:preview(plan(input.model,input.doc,input.dir))});
    if(cmd==='deliver')return deliver(input,out,o);
    return build(input,out);
  });
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  runTranslate(process.argv.slice(2)).catch(e=>{console.error('AE Translate ‒',e.message,e.cause?.code||'');process.exitCode=1;});
}
