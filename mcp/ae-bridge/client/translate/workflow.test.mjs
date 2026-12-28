import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import {batch,show} from './query.mjs';
import {suggested,resolveTrack} from './selectors.mjs';
import {plan,schema,preview} from './plan.mjs';
import {validateRender} from './output.mjs';
import {measured,stats,statusCheck,bridgeCall,stage} from './metrics.mjs';

function fixture() {
  const slider=group=>({label:group+' / 滑块',match:'ADBE Slider Control-0001',count:0,dim:1,value:2,
    min:0,max:10,path:[['ADBE Effect Parade','ADBE Effect Parade'],[1,'ADBE Slider Control'],[1,'ADBE Slider Control-0001']]});
  function layer(id,name,n) {
    return {name,id,index:id,kind:'ADBE AV Layer',tracks:{
      ['fx/'+n+'/1']:slider('调整'),
      rotation:{match:'ADBE Rotate Z',dim:1,count:3,keys:[0,12,23].map(frame=>({frame,value:frame,type:['linear','linear']}))}
    }};
  }
  const comp={kind:'comp',name:'主',id:11,width:320,height:180,frameDuration:1/24,duration:1,rows:[layer(1,'甲',1),layer(2,'乙',3)]};
  return {model:{format:2,items:[comp,{...comp,name:'副',id:12,rows:[layer(3,'甲',2)]}]},doc:{schema,comp:'主'}};
}
const first=f=>f.model.items[0].rows[0];
const edit={layer:'甲',track:'fx.slider',value:6};
const run=(f,edits)=>plan(f.model,{...f.doc,edits});

test('semantic query, canonical preview and old key agree',()=>{
  const f=fixture(),l=first(f);
  for(const s of ['fx.slider','fx.slider@调整','label:调整 / 滑块','match:ADBE Slider Control-0001','fx/1/1']) {
    assert.equal(resolveTrack(l,s),'fx/1/1');
    assert.deepEqual(show(f,{layer:'甲',track:s}),show(f,{layer:'#1',track:'fx/1/1'}));
  }
  assert.equal(show(f,{layer:'甲'}).tracks['fx/1/1'].selector,'fx.slider');
  assert.equal(preview(run(f,[edit]))[0].selector,'fx.slider');
  assert.deepEqual(run(f,[{...edit,layer:['甲','乙']}]).map(e=>e.track),['fx/1/1','fx/3/1']);
  assert.throws(()=>run(f,[edit,{...edit,track:'fx/1/1'}]),/目标重复/);
});
test('ambiguous sliders, exact groups, duplicate labels and partial scans',()=>{
  const f=fixture(),l=first(f);
  l.tracks['fx/2/1']={...l.tracks['fx/1/1'],label:'速度 / 滑块'};
  assert.throws(()=>run(f,[edit]),/重名.*fx\/1\/1.*fx\/2\/1/);
  assert.equal(suggested(l).get('fx/2/1'),'fx.slider@速度');
  assert.equal(run(f,[{...edit,track:'fx.slider@速度'}])[0].track,'fx/2/1');
  l.tracks['fx/2/1'].label='调整 / 滑块';
  assert.throws(()=>run(f,[{...edit,track:'fx.slider@调整'}]),/重名/);
  assert.equal(suggested(l).size,0);
  l.partial=true;
  assert.throws(()=>run(f,[edit]),/索引不完整/);
  assert.equal(run(f,[{...edit,track:'fx/1/1'}]).length,1);
});
test('numeric limits, expression protection, protected plugins and locked layers still apply',()=>{
  const f=fixture(),l=first(f),t=l.tracks['fx/1/1'];
  assert.throws(()=>run(f,[{...edit,value:11}]));
  t.expr='time';assert.throws(()=>run(f,[edit]));delete t.expr;
  t.block='plugin-version';assert.throws(()=>run(f,[edit]));delete t.block;
  l.locked=true;assert.throws(()=>run(f,[edit]));
});
test('matching is literal, family restricted and prototype safe',()=>{
  const f=fixture();
  for(const bad of ['FX.slider','fx','fx.slider@调','__proto__','constructor',{},null,['fx.slider']])
    assert.throws(()=>run(f,[{...edit,track:bad}]));
  first(f).tracks['fx/1/1'].match='ADBE Mask Shape';
  assert.throws(()=>run(f,[{...edit,track:'mask.path'}]));
});
test('cross-comp batch and independent frame ranges never change the snapshot',()=>{
  const f=fixture(),before=structuredClone(f);
  const a=batch(f,[{layer:['甲','乙'],track:['rotation','fx.slider']},
    {layer:'甲',track:'rotation',frames:'0:0'}, {layer:'甲',track:'rotation',frames:'12:23',raw:true},
    {comp:'#12',layer:3,track:'fx.slider'}]);
  assert.equal(a.length,5);
  assert.equal(a[0].tracks.rotation.keys.length,3);
  assert.equal(a[1].tracks['fx/3/1'].value,2);
  assert.equal(a[2].tracks.rotation.keys.length,1);
  assert.equal(a[3].tracks.rotation.keys[0].frame,12);
  assert.equal(a[4].comp[0],12);
  assert.deepEqual(f,before);
});
test('batch fails with location for malformed and missing queries',()=>{
  for(const q of [{layer:'甲',tracks:[]},{layer:'乙',raw:true},{layer:[]},{layer:'甲',track:[]},
      {layer:'甲',track:['fx.slider','fx/1/1']},{layer:'丙'},{comp:'其他',layer:'甲'},null])
    assert.throws(()=>batch(fixture(),[{layer:'甲'},q]),/queries\[1\]/);
  assert.throws(()=>batch(fixture(),[]));
});
test('repeat flags and original single show formats',()=>{
  const f=fixture();
  assert.equal(show(f,{}).length,2);
  assert.equal(show(f,{comp:'主'})[0][1],'甲');
  assert.equal(show(f,{layer:['甲','乙'],track:['fx.slider','rotation']}).length,2);
  assert.equal(show(f,{layer:['甲'],track:['rotation']}).keys[2][0],23);
});
test('reject invalid delivery before building',()=>{
  const {model}=fixture(),o={comp:'主',frames:'0,23'};
  validateRender(model,o);
  for(const bad of [{frames:'24'},{comp:'不在'},{roi:'1,0,320,180'},{identical:true},{roi:'0,0,,4'}])
    assert.throws(()=>validateRender(model,{...o,...bad}));
});
function tmp(t) {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'ae-metrics-test-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  return root;
}
test('count POST, unconfirmed requests, status repolls and manual retries separately',async t=>{
  const dir=tmp(t);
  const run=(out,fn)=>measured('deliver','ignore_me.aep',{out,comp:'omit_me'},dir,fn);
  await assert.rejects(()=>run('first',async()=>{
    statusCheck(false);statusCheck(true);
    await bridgeCall(async()=>{throw Error('timeout');});
  }));
  await run('first',()=>stage('build',()=>bridgeCall(async()=>({ok:true,ms:12}))));
  await run('first',async()=>{});
  const s=stats(dir);
  assert.deepEqual([s.commands,s.failed,s.retries,s.hostMs,s.bridgeCalls,s.bridgeFailures,s.statusChecks,s.statusRepolls],[3,1,1,12,2,1,2,1]);
  for(const f of fs.readdirSync(dir))assert.doesNotMatch(fs.readFileSync(path.join(dir,f),'utf8'),/ignore_me|omit_me|timeout/);
});
test('concurrent commands keep separate counters and unrelated inputs are not retries',async t=>{
  const dir=tmp(t);
  await assert.rejects(()=>measured('show','a',{},dir,async()=>{throw Error('bad');}));
  await Promise.all(['b','c','d'].map(file=>measured('show',file,{},dir,async()=>{
    await new Promise(done=>setTimeout(done,1));
    await bridgeCall(async()=>({ok:true,ms:5}));
  })));
  await measured('show','a',{out:'independent'},dir,async()=>{});
  const s=stats(dir);
  assert.equal(s.retries,0);assert.equal(s.commands,5);assert.equal(s.hostMs,15);
  assert.equal(fs.readdirSync(dir).length,5);
});
