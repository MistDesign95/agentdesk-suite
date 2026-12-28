// Called only before a NEW operation, never by status, offline tools or a timeout handler.
// Never submit the user's JSX here. The panel does the native window checks, enforces
// single-flight recovery and verifies its own read-only request via the queue.
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {spawnSync} from 'node:child_process';

export function resolveBridgeHome(){
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
}
export function authHeaders(){
  const key=process.env.AEB_ACCESS || '';
  if (!/^[a-zA-Z0-9_-]{40,128}$/.test(key)) throw Error('Configure AEB_ACCESS in the environment.');
  return {'x-bridge-auth':key};
}

// Call only for a stale beat. Older bridge builds omitted generation.
export function earlyStall(a) {
  return a?.processed===0 && !a.lastReq &&
    (a.generation===1 || (a.generation==null && a.timerId===1) ||
     (a.generation===2 && a.startupWatch?.state==='rearmed')) &&
    Number.isFinite(a.ticks) && a.ticks>=0 && a.ticks<=1200;
}
export const startupAdvice='请先点击 AE 的「项目」面板，检查并处理弹窗，等待启动守护恢复心跳。若仍停跳，确认 AE 空闲后手动执行一次 node aeb.mjs recover。勿重投未确认的写任务。';

const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
function sameIdle(a,b,allowStarting=false) {
  return b?.session && b.session===a.session && ((b.alive===true && b.ready===true) ||
    (allowStarting && b.ready===false && (b.alive===true || b.driver==='starting'))) &&
    b.busy===false && b.pending===0 && !b.currentReqId && !b.stopped && !b.reason;
}
function uncertain(s) {
  return !s || s.gateway!=='cep' || s.degraded!==false || s.recoverInFlight!==false ||
    s.recoveryPause || s.activeTask || s.degradedReqId || !s.evalScriptAvailable;
}
// Only an explicit *window refusal* can be rechecked on a later new job.
// A missing eval callback, a failed boot or an unverified response never qualify.
const windowRefusal=reason=>['modal_blocked','window_unknown','host_unresponsive','activate_ae'].includes(reason);
function canRecover(a,s,host) {
  const rechecked=host && windowRefusal(s?.recoveryPause);
  return !uncertain(rechecked?{...s,recoveryPause:null}:s) && s.state==='stale' && s.diagnosisHint==='stale_timer' &&
    s.ageMs>=15000 && sameIdle(a,s.alive) && s.alive.timerId===a.timerId &&
    s.alive.tsMs===a.tsMs && (!s.lastRecover || s.lastRecover.tsMs<a.tsMs ||
      (rechecked && s.lastRecover.ok===false && windowRefusal(s.lastRecover.action)));
}
function readReadyHost(home,verifyWindow) {
  if(process.platform!=='win32')return null;
  const exe=path.join(process.env.SystemRoot||'','System32/WindowsPowerShell/v1.0/powershell.exe');
  // Process identity is available even to a CLI on an isolated desktop. The
  // panel always runs the native two-sample gate on AE's desktop before eval.
  if(!verifyWindow) {
    const query='Get-Process -Name AfterFX -ErrorAction Stop | Select-Object Id,StartTime | ConvertTo-Json -Compress';
    const r=spawnSync(exe,['-NoProfile','-NonInteractive','-Command',query],{windowsHide:true,timeout:3000,encoding:'utf8'});
    if(r.status!==0)return null;
    const p=JSON.parse(r.stdout);
    if(!p || Array.isArray(p))return null;
    const stamp=/^\/Date\((\d+)\)\/$/.exec(p.StartTime);
    return stamp?{pid:p.Id,startMs:Number(stamp[1])}:null;
  }
  const script=path.join(home,'scripts','ae-probe-dialogs.ps1');
  if(!fs.existsSync(script))return null;
  const r=spawnSync(exe,['-NoProfile','-NonInteractive','-File',script,'-Gate','-RecoveryInfo'],
    {windowsHide:true,timeout:4000,encoding:'utf8'});
  return r.status===0 && r.stdout.trim().startsWith('{')?JSON.parse(r.stdout):null;
}
// An inbox rename updates ctime on NTFS even when the original request was
// queued before startup. A stale mtime alone is NOT evidence of a past claim.
export function priorClaim(name,stat,host) {
  return !!host && /^[rc][0-9]{13}[A-Za-z0-9_-]*\.running$/.test(name) &&
    stat.isFile() && [stat.ctimeMs,stat.birthtimeMs,stat.mtimeMs].every(
      t=>Number.isFinite(t) && t>0 && t+1000<host.startMs);
}
function queueClear(home,a,host) {
  // Refuse a stale copy, a different queue, or work that appeared since the last beat.
  const dir=path.join(home,'queue');
  const b=JSON.parse(fs.readFileSync(path.join(dir,'alive.json'),'utf8').replace(/^\uFEFF/,''));
  return sameIdle(a,b) && a.timerId===b.timerId && a.tsMs===b.tsMs &&
    fs.readdirSync(path.join(dir,'inbox')).every(n=>!(/\.(req|claim|running)$/i.test(n)) ||
      priorClaim(n,fs.lstatSync(path.join(dir,'inbox',n)),host)) &&
    !fs.readdirSync(path.join(dir,'ctl')).length;
}
export async function beforeNewJob({alive:a,home,port,status,check=()=>{},readHost=readReadyHost}) {
  if(process.env.AEB_AUTO_RECOVER==='0' || process.env.AEB_CEP_AUTO_RECOVER==='0' || !a?.session ||
      !Number.isSafeInteger(a.timerId) || !Number.isFinite(a.tsMs) || Date.now()-a.tsMs<(earlyStall(a)?6500:15000))return null;
  const startup=earlyStall(a);
  if(!sameIdle(a,a,startup))return null;
  const base='http://127.0.0.1:'+port;
  async function current() {
    check();
    const response=await fetch(base+'/status',{redirect:'error',headers:authHeaders(),signal:AbortSignal.timeout(3000)});
    if(response.ok)return response.json();
  }
  const fresh=s=>!uncertain(s) && s.state==='alive' && sameIdle(a,s.alive) && s.alive.tsMs>a.tsMs &&
    (!earlyStall(s.alive) || (Date.now()-s.alive.tsMs>=0 && Date.now()-s.alive.tsMs<6500));
  // Startup modals can be invisible to the native window check. Only observe
  // recovery here. Never post a probe or a /recover for an unproven first timer.
  if(startup) {
    if(fresh(status))return status;
    const latest=await current().catch(()=>null);
    if(fresh(latest))return latest;
    // File clients can use a fresh heartbeat without CEP. HTTP clients need a
    // positive /status and may not infer readiness from a file alone.
    if(!status && (!latest || (!uncertain(latest) && latest.state==='stale' && latest.alive?.session===a.session))) {
      try {
        const beat=JSON.parse(fs.readFileSync(path.join(home,'queue','alive.json'),'utf8').replace(/^\uFEFF/,''));
        const ageMs=Date.now()-beat.tsMs;
        if(sameIdle(a,beat) && beat.tsMs>a.tsMs && ageMs>=0 && ageMs<(earlyStall(beat)?6500:15000))
          return {state:'alive',alive:beat,ageMs};
      } catch { /* No confirmed fresh beat. */ }
    }
    throw Object.assign(Error('startup_stalled，AE 在首次处理请求前停跳，任务未提交。'+startupAdvice),{code:'startup_stalled'});
  }
  let posted=false;
  try {
    const first=status??await current();
    if(fresh(first))return first;
    const needHost=windowRefusal(first?.recoveryPause) ||
      fs.readdirSync(path.join(home,'queue','inbox')).some(n=>/\.running$/i.test(n));
    // A foreground-only refusal means no script was sent. The updated panel
    // checks the foreground again from AE's own desktop on the next new job.
    const panelChecksFocus=first?.recoveryPause==='activate_ae' &&
      ['local-v1'].includes(first.recoveryGuard);
    const host=needHost?readHost(home,!panelChecksFocus && windowRefusal(first?.recoveryPause)):null;
    if(first?.recoveryPause==='activate_ae' && !host) {
      throw new Error('activate_ae');
    }
    if(needHost && !(Number.isSafeInteger(host?.pid) && host.pid>0 &&
        Number.isSafeInteger(host.startMs) && host.startMs>0 && host.startMs<=a.tsMs))return null;
    if(!canRecover(a,first,host) || !queueClear(home,a,host))return null;
    // Give AE a chance to finish a brief pause on its own.
    await wait(450);
    const next=await current();
    if(fresh(next))return next;
    if(next?.recoveryPause!==first?.recoveryPause || next?.lastRecover?.tsMs!==first?.lastRecover?.tsMs ||
       !canRecover(a,next,host) || !queueClear(home,a,host))return null;
    posted=true;

    const response=await fetch(base+'/recover',{method:'POST',redirect:'error',
      headers:{...authHeaders(),'Content-Type':'application/json'},body:JSON.stringify({force:false,timeout_ms:4000}),
      signal:AbortSignal.timeout(35000)});
    const r=await response.json();
    if(!response.ok || r.ok!==true || !r.verifiedByQueue || r.timerVerified===false)
      throw Error(r.reason||'queue_verification_missing');
    let after=await current();
    for(let i=0;r.verificationId && i<15 && after?.alive?.session===a.session &&
        after.alive.currentReqId===r.verificationId && !uncertain({...after,activeTask:null});i++) {
      await wait(40);
      after=await current();
    }
    if(!fresh(after) || (r.verificationId && (after.alive.lastReq!==r.verificationId ||
        after.alive.timerId!==r.newTimerId || after.alive.driver!=='timer')))throw Error('session_changed_or_busy');
    return after;
  } catch(e) {
    if(e.message==='activate_ae')throw Error('AE 启动后尚未成功处理请求，后台恢复已暂停。请切到 AE 主窗口，确认没有提示框。任务未提交。');
    if(!posted)return null;
    throw Error('AE 恢复未确认 ('+e.message+')。用户任务未提交。先检查 AE 弹窗与桥状态，勿反复恢复。');
  }
}
