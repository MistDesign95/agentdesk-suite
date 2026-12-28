import {test} from 'node:test';
import assert from 'node:assert/strict';
import {schema,plan,differences} from './plan.mjs';
import {sceneSpec,shape} from './operations.mjs';
import {metric} from './output.mjs';

function fixture() {
  const layer=(id,name)=>({id,name,index:id,source:3,kind:'ADBE AV Layer',effects:[],tracks:{
    rotation:{dim:1,match:'ADBE Rotate Z',count:3,keys:[0,12,30].map(frame=>({frame,value:frame,type:['bezier','bezier'],ease:[[[3,50]],[[4,50]]]}))},
    'mask/1/1':{path:[[1,'Shape']],shape:true,value:shape({vertices:[[0,1],[1,2],[0,4]]}),count:0},
    'fx/1/1':{match:'test-control',dim:1,value:5,path:[[1,'effect']],min:1,max:20,count:0}
  }});
  const rows=[layer(1,'First'),layer(2,'Last')];
  rows[0].text={uniform:true,keys:0,value:'source'};
  const c={kind:'comp',rows:[],frameDuration:1/24,duration:2,width:640,height:360,aspect:1};
  return {format:2,items:[{...c,name:'Root',id:1,rows},{...c,name:'New',id:2},{...c,name:'Old',id:3}]};
}
const one=(e,m=fixture())=>plan(m,{schema,comp:'Root',edits:[{layer:'First',...e}]})[0];
const single={track:'rotation',frames:[12,12],shift:3};
test('subset key shift preserves adjacent keys',()=>{
  const x=one(single);assert.deepEqual(x.full.map(k=>k.frame),[0,15,30]);assert.equal(x.full[1].ease[0][0][0],3);
});
test('gain scales signed handle speeds',()=>{
  const x=one({track:'rotation',gain:-2});assert.deepEqual(x.full[1].ease,[[[-6,50]],[[-8,50]]]);
});
test('curve explicit handle and type',()=>{
  const x=one({...single,curve:[[1,52],[2,48]]});assert.deepEqual(x.full[1].ease,[[[1,52]],[[2,48]]]);
});
for(const [reason,e] of [
  ['key collision',{...single,shift:18}],['wrong interval',{...single,frames:[20,18]}],['empty key selection',{...single,frames:[18,20]}],
  ['bad speed',{...single,curve:[[1,0],[2,50]]}],['wrong range',{range:[5,55]}],['effect bounds',{track:'fx/1/1',value:29}],
  ['bad text',{text:{size:-1}}],['mixed operations',{text:{value:'A'},range:[0,20]}],['cycle',{sourceComp:'Root'}],
  ['missing path handles',{track:'mask/1/1',path:{vertices:[[0,0],[0,1],[0,2]],inTangents:[]}}]
])test(reason,()=>assert.throws(()=>one(e)));
test('reuse list names all prior users of a source',()=>assert.deepEqual(one({sourceComp:2}).uses,[[1,1],[1,2]]));
test('uniform text guard',()=>{const m=fixture();m.items[0].rows[0].text.uniform=false;assert.throws(()=>one({text:{value:'B'}},m));});
test('expression expected error is checked',()=>{
  const x=one({track:'rotation',expression:'time'}),m=fixture(),other=fixture();
  Object.assign(other.items[0].rows[0].tracks.rotation,{expr:'time',active:true,block:'expression',error:'failed'});
  assert(differences(m,other,[x]).length);
});
test('unknown plugin version remains read-only',()=>{
  const m=fixture();m.items[0].rows[0].tracks['fx/1/1'].block='plugin-version';assert.throws(()=>one({track:'fx/1/1',value:7},m));
});
test('precompose detects cross-boundary dependency',()=>{
  const m=fixture();m.items[0].rows[0].parent=2;assert.throws(()=>one({precompose:'Nested'},m));
});
test('precompose rejects repeated selection',()=>assert.throws(()=>one({layer:[1,1],precompose:'Nested'})));
const scene=layers=>({comps:[{name:'A',width:32,height:32,fps:24,frames:48,layers}]});
for(const [name,layers] of [
  ['nested cycle',[{name:'x',kind:'comp',source:'A'}]],['unknown parent',[{name:'x',kind:'null',parent:'z'}]],
  ['parent cycle',[{name:'x',kind:'null',parent:'y'},{name:'y',kind:'null',parent:'x'}]],
  ['unsupported rig creation',[{name:'x',kind:'null',effects:[{match:'ADBE FreePin3'}]}]],
  ['bad transform',[{name:'x',kind:'null',transform:{position:[1,2,3]}}]]
])test(name,()=>assert.throws(()=>sceneSpec(scene(layers),'.')));
test('pixel regions count transparent and changed pixels',()=>{
  const a={w:2,h:1,rgba:Buffer.from([1,2,3,0,4,5,6,255])};
  const b={...a,rgba:Buffer.from([1,2,3,0,4,5,7,255])};
  assert.equal(metric(a,b).changed,1);assert.equal(metric(a,b).transparent,1);
  assert.equal(metric(a,b,[0,0,1,1]).changed,0);assert.throws(()=>metric(a,b,[0,0,3,1]));
});
