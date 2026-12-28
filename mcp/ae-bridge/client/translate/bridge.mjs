import fs from 'node:fs';
import { beforeNewJob, authHeaders, resolveBridgeHome } from '../preflight.mjs';
import path from 'node:path';
import {Script} from 'node:vm';
import {bridgeCall,statusCheck} from './metrics.mjs';
import {strict as assert} from 'node:assert';

function jsxFile(name) {
  const raw=new URL('./'+name+'.jsx',import.meta.url);
  return fs.readFileSync(fs.existsSync(raw)?raw:new URL(raw.href+'.txt'),'utf8');
}
const host=jsxFile('host').replace('/*__ADVANCED__*/',()=>jsxFile('extra')+'\n'+jsxFile('scene'));
const port=Number(process.env.AEB_CEP_PORT||28160);
assert(Number.isInteger(port) && port>0 && port<=65535,'无效的 AEB_CEP_PORT');
const base='http://127.0.0.1:'+port;
const ascii = obj => JSON.stringify(obj).replace(/[^\x20-\x7e]/g, c => '\\u'+c.charCodeAt(0).toString(16).padStart(4,'0'));
export const same = (a,b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

export class Bridge {
  calls = [];
  async request(op, params={}) {
    // The result file can be visible a tick before the idle heartbeat.
    // Only poll GET /status here. Never retry POST /exec.
    let st;
    for(let attempt=0;attempt<12;attempt++) {
      statusCheck(attempt>0);
      st = await (await fetch(base+'/status',{headers:authHeaders(),signal:AbortSignal.timeout(4000),redirect:'error'})).json();
      if(st.state!=='alive' || st.degraded || st.recoveryPause || st.recoverInFlight ||
        (!st.alive?.busy && !st.alive?.pending && !st.activeTask)) break;
      await new Promise(done=>setTimeout(done,100));
    }
    // Only a new operation can re-arm the timer. Never intervene mid-project.
    if(!this.session && op==='state' && st.state==='stale') {
      const home=resolveBridgeHome();
      st=(await beforeNewJob({alive:st.alive,home,port,status:st,check:()=>statusCheck(true)}))??st;
    }
    assert(st.gateway==='cep' && st.state==='alive' && !st.degraded && !st.recoverInFlight &&
      !st.recoveryPause && st.alive?.ready && !st.alive.busy && !st.alive.pending && !st.activeTask,
      'AE Bridge 不空闲或弹窗阻塞。请先检查 AE 和桥状态。');
    this.session ??= st.alive.session;
    assert(st.alive.session === this.session && this.session,'AE 会话已更换');
    const jsx = host.replace('__REQUEST__',()=>ascii({...params,op,session:this.session,guard:this.guard}));
    new Script(jsx);
    assert(jsx.length < 8*1024*1024,'编辑批次过大，请拆分');
    let r;
    try {
      r=await bridgeCall(async()=>{
        const resp = await fetch(base+'/exec',{method:'POST',redirect:'error',headers:{...authHeaders(),'Content-Type':'application/json'},
          body:JSON.stringify({jsx,caller:'ae-translate/'+op,timeout_ms:60000}),signal:AbortSignal.timeout(67000)});
        return resp.json();
      });
    } catch(e) {
      throw Error(op+' 回包未确认。检查任务和当前工程，切勿自动重投。'+e.message);
    }
    this.calls.push({op,id:r.id,ms:r.ms,ok:r.ok});
    assert(r.ok && r.session===this.session && typeof r.result==='string',
      op+' '+(r.id||'')+' '+(r.error?.msg||r.diagnosisHint||'回包未确认，先核查任务，勿重投'));
    const out=JSON.parse(r.result);
    if(['state','open','apply','create','collect'].includes(op)) this.guard=out;
    return out;
  }
  async open(file, allowSame=false) {
    const s=await this.request('state');
    assert(!s.rendering,'正在渲染');
    if(!file || (allowSame && s.file && same(file,s.file))) return s;
    assert(!s.dirty && !s.file && !s.count && !s.renders,'请保留当前工程，另存并切到空白工程后再执行。不会替你关闭。');
    const opened=await this.request('open',{file});
    assert(opened.file && same(opened.file,file),'AE 打开的文件不符');
    this.owned=opened.file;
    this.atOpen=opened;
    return opened;
  }
  async close() {
    if(this.owned) {
      await this.request('close',{file:this.owned,atOpen:this.atOpen});
      this.owned=null;
    }
  }
  async snapshot() {
    const collect=async(op,count,comp)=>{
      const rows=[];
      while(rows.length<count) {
        const page=await this.request(op,{start:rows.length+1,comp});
        assert(Array.isArray(page) && page.length && rows.length+page.length<=count,'工程分页数量不符');
        rows.push(...page);
      }
      assert.equal(new Set(rows.map(o=>o.id)).size,count,'重复 ID');
      return rows;
    };
    // Reopening can reorder the project panel. Layer order within a comp
    // is meaningful and must stay unchanged.
    const items=(await collect('items',this.guard.count)).sort((a,b)=>a.id-b.id);
    for(const c of items) if(c.kind==='comp') c.rows=await collect('layers',c.layers,c.id);
    return {format:2,renders:this.guard.renders,items};
  }
  async apply(changes) {
    assert(this.owned && this.owned===this.guard.file,'只允许操作翻译器新建的副本');
    const clean=changes.map(({comp,layer,index,match,after,replace,style,path,mode,asset,full,indices})=>({comp,layer,index,match,after,replace,style,path,mode,asset,full,indices}));
    return this.request('apply',{changes:clean,output:this.owned,atOpen:this.atOpen});
  }
}
