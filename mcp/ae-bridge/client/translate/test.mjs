import {test} from 'node:test';
import assert from 'node:assert/strict';
import {schema,plan,differences,preview} from './plan.mjs';

function fixture() {
  const track=(match,dim,value)=>({match:'ADBE '+match,dim,count:0,value});
  const layer=(id,name)=>({id,index:id,name,kind:'ADBE Text Layer',tracks:{
    position:track('Position',2,[50,50]),rotation:track('Rotate Z',1,0),
    opacity:track('Opacity',1,100),scale:track('Scale',2,[100,100])}});
  const rows=[layer(1,'同名'),layer(2,'同名'),layer(3,'C.1'),layer(4,'C.2'),layer(5,'Cat'),layer(6,'dense')];
  rows[1].locked=true;
  rows[4].tracks.rotation.expr='time';
  rows[5].tracks.rotation={match:'ADBE Rotate Z',dim:1,count:125,
    keys:Array.from({length:125},(_,i)=>({frame:i,value:i,type:['linear','linear']}))};
  return {items:[{kind:'comp',id:11,name:'主',rows,frameDuration:1001/24000,duration:6}]};
}
const run=(m,edits,comp='主')=>plan(m,{schema,edits,comp});
const edit={layer:1,track:'rotation',value:35};
for(const [label,patch] of [
  ['unknown fields',{offsets:3}],['duplicate name',{layer:'同名'}],['unknown layer',{layer:7}],
  ['empty group',{layer:[]}],['duplicate target',{layer:[1,1]}],['locked',{layer:2}],['expression',{layer:'Cat'}],
  ['track injection',{track:'__proto__'}],['empty keys',{value:undefined,keys:[]}],
  ['wrong vector',{track:'position',value:[1,2,3]}],['range',{track:'opacity',value:110}],
  ['value on keys',{layer:6}],['no comp',{comp:'none'}],['no gain plus value',{gain:2}],
  ['nonfinite',{value:Infinity}],['invalid null',{value:null}],['no mixed selectors',{pattern:'C*'}]
]) test(label,()=>assert.throws(()=>run(fixture(),[{...edit,...patch}])));
for(const [label,keys] of [['backwards',[[5,0],[3,1]]],['collision',[[1,0],[1,1]]],['negative',[[-1,1]]],
    ['fractional',[[1.5,1]]],['beyond end',[[144,1]]],['empty',[]],['wrong shape',[[0,2,3]]]]) {
  test(label,()=>assert.throws(()=>run(fixture(),[{layer:1,track:'rotation',keys}])));
}
test('ordered wildcard + stagger + scale center',()=>{
  const out=run(fixture(),[{pattern:'C.*',track:'scale',keys:[[0,80,90],[25,100,100]],stagger:3,falloff:0.5}]);
  assert.deepEqual(out.map(t=>t.layer),[3,4]);
  assert.deepEqual(out[1].after,[[3,[90,95]],[28,[100,100]]]);
});
test('overlapping selectors',()=>assert.throws(()=>run(fixture(),[edit,edit])));
test('no silent edit of separated leader, roving or protected keys',()=>{
  for(const block of ['roving','separated','dense-over-2000']) {
    const m=fixture();m.items[0].rows[0].tracks.rotation.block=block;
    assert.throws(()=>run(m,[edit]));
  }
});
test('camera and lights',()=>{
  for(const kind of ['ADBE Light Layer','ADBE Camera Layer']) {
    const m=fixture();m.items[0].rows[0].kind=kind;
    assert.throws(()=>run(m,[edit]));
  }
});
test('source immutable, long tracks retained, short preview',()=>{
  const m=fixture(),out=run(m,[{layer:6,track:'rotation',gain:0.5,pivot:4,offset:1}]);
  assert.equal(preview(out)[0].after.count,125);
  assert.equal(m.items[0].rows[5].tracks.rotation.keys[124].value,124);
  assert.deepEqual(out[0].after.at(-1),[124,65]);
});
test('refuse bezier gain but preserve handles for offset',()=>{
  const m=fixture(),k=m.items[0].rows[5].tracks.rotation.keys[1];
  k.ease=[[[0,80]],[[0,80]]];
  assert.throws(()=>run(m,[{layer:6,track:'rotation',gain:2}]));
  const ops=run(m,[{layer:6,track:'rotation',offset:5}]),after=structuredClone(m);
  for(const key of after.items[0].rows[5].tracks.rotation.keys) key.value+=5;
  assert.deepEqual(differences(m,after,ops),[]);
  after.items[0].rows[5].tracks.rotation.keys[1].ease[1][0][1]=70;
  assert(differences(m,after,ops).length);
});
test('verify intended and unintended changes',()=>{
  const m=fixture(),ops=run(m,[edit]),after=structuredClone(m);
  assert(differences(m,after,ops).length);
  after.items[0].rows[0].tracks.rotation.value=35;
  assert.deepEqual(differences(m,after,ops),[]);
  after.items[0].rows[4].tracks.rotation.expr='';
  assert(differences(m,after,ops).length);
});
test('verify key style and frame',()=>{
  const m=fixture(),ops=run(m,[{layer:1,track:'rotation',keys:[[5,6]],ease:'hold'}]);
  const a=structuredClone(m),t=a.items[0].rows[0].tracks.rotation;
  delete t.value;t.count=1;t.keys=[{frame:5,value:6,type:['hold','hold']}];
  assert.deepEqual(differences(m,a,ops),[]);
  t.keys[0].type[1]='linear';assert(differences(m,a,ops).length);
  t.keys[0].type[1]='hold';t.keys[0].frame=6;assert(differences(m,a,ops).length);
});
