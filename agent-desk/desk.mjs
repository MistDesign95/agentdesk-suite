#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const cfg = JSON.parse(fs.readFileSync(path.join(DIR, 'config.json'), 'utf8'));
const PORT = Number(process.env.AGENT_DESK_PORT || cfg.port);
const DATA = path.resolve(DIR, process.env.AGENT_DESK_DATA || cfg.dataDir);
const BASE = `http://127.0.0.1:${PORT}`;

const HELP = `agent desk 命令行   node "${path.join(DIR, 'desk.mjs')}" <命令> …

登记与入群
  register --name <名> --mode resident --wake A|B|C|D|E [--label …] [--client …] [--open-hint …] [--quota <额度看板id>] [--color #hex] [--update]
           [--wake-timeout 120]
                                 E = 唤起：需手动启用固定 Codex 适配器；返回 0 = 已投递，非 0 = 拒绝（stderr 写原因）；领单才算成功
  join <席位> [--client …] [--title desk·S01·群名] [--takeover] [--session <客户端会话ID>] [--provision <管家代建单号>]
                                 --takeover = 新会话接班：结束旧窗口守候（它退出码 4），打印恢复信息

接班
  resume <席位>                  恢复入口：没交的单、对话链、接班留言、读取位置、该用的标题
  handoff <席位> (--text "…" | --text-file <文件>)   上下文快满 / 要关窗口前写接班留言
  rotate <席位> [--handoff "…" | --handoff-file <文件>] [--reason "…"] [--cwd <工作目录>]
                                 Codex 自接班，须另行启用会话管理。注意区分投递与实际领单

测试
  test-say <席位> --text "…"     测试口：模拟用户发一条（照用户规则派活），标明由你代发。agent 不能用网页接口冒充用户

守候与取活
  watch <席位> [--max-min 0]     后台守候（唤醒方式 A）：有新活就打印通知并退出；0 = 一直等
  wait  <席位> [--sec 50]        等一次（唤醒方式 B 的命令行版）
  inbox <席位>                   查一次，不等待（C / D）

读（按层，越靠前越常用）
  task  <T编号> --seat <席位>    1 派活单：任务原文 + 引用 + 群公告
  since <席位>                   2 你上次读到之后的新消息
  msgs  <席位> <M1,M3-M5>  3 指定消息
  all   <席位> --task <T编号>    4 整个群（需要用户写了「读全部」）
  file  <F编号> --seat <席位>    按 F 编号查文件路径（task / since / msgs 也会把消息里的文件展开成路径）

写
  reply <席位> [--task T1] (--text "…" | --text-file <文件> | 从标准输入) [--file <路径>]… [--version V001] [--ask] [--progress] [--failed]
        [--rig-spec <rig-spec.draft.json 或角色目录> [--psd <PSD路径>]]
        [--to 名字或职位（可重复或用逗号分隔） (--brief "…" | --brief-file <文件>)]
                                 交给别的 agent 的话写在 --brief，--text 只写给用户看的（--text 里的 @ 不算点名）；--rig-spec 发一张可点击一键直开的 Spine 校准卡片
  todo-add <席位> --text "…" [--due YYYY-MM-DD] [--parent 12]   帮用户在群待办里记一条（只能加；--parent 记成那条的子项；清单是用户自己看的，不用读）
  pits <席位> [--days 30] [--with-user]   只读：导出本群交活时附的「[软件坑] 现象 → 绕法」行（加 --with-user 再带上用户的纠正）
  pits <席位> --project <项目> [--days N] [--json]   只读：绑定这个台账项目的所有群里的坑（台账收尾素材会自动读）
  client-record <席位> <M编号> --card F001-2   把群里「甲方反馈」那条消息标成已记入台账（记进 F 卡之后调）
  attach <席位> <文件路径>       登记进文件库，得到 F 编号

镜头制（群绑定了台账项目时；一个会话按镜号干活）
  shot <席位> [镜号] [--full]    镜头包：没闭环的要求原文、版本（最新交付 / 实挂 / 用户认可分开）、没结的甲方反馈、群里提到它的用户原话
                                 不写镜号 = 列出所有镜头；席位职位设成镜号（如 s01）后默认读它
  card <席位> <卡号>             读台账卡全文（R001、V001…）
  flow <席位> [--shot s01] [--file 路径片段] [--brief] [--full]
                                 工程流转索引：每个工程文件用什么软件/工具/技能做的、现行版、做法、脚本、出片目录、上下游。接班先看它
  deliver <席位> --shot s01 --file <文件>… [--line L01] [--part 主画面] [--solve R001] [--task T1] [--note "改了什么"] [--next "下一步"]
          [--title …] [--spec "第一次出片的审阅规格"] [--base V001] [--progress] [--key …] [--pack W01（旧项目）]
                                 一条命令交活：文件进项目（项目外的复制到 交付/<镜头>/）→ 登记台账版本 → 群里回复带小样。已记录回执的交付可在同项目、席位和镜头内重试。不会改主工程
  note <席位> --text "…" [--shot s01] [--line L01]   记一笔：事实记成补录卡交中台整理，不占你的上下文

互相协作（群设置开了才有；一轮 = 问 → 答 → 确认，只有提问占轮次）
  提问：在用户派的单上 reply --task T1，指定 --to 成员 --brief "…"   → 直接投递给对方（ask 单），T1 保持在做
  答复：reply --task <ask 单>，不要写 @                  → 自动送回提问人（answer 单）
  确认：reply --task <answer 单>，不写 @                 → 本轮收口，不再通知对方
  追问：reply --task <answer 单>，指定 --to 对方 --brief "…"               → 下一轮
  到上限、对方没守候：自动转成提议卡给用户批。最后在根任务上给用户交结论。

其他
  status                         已登记 agent 和各群成员
  tools                          挂在 agent desk 上的外部工具
  ping                           服务在不在

席位格式：S01/writer。服务启动命令为 node server.mjs。`;

function parse(args) {
  const pos = [], opt = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--')) {
      const k = a.slice(2); const nxt = args[i + 1];
      if (nxt === undefined || nxt.startsWith('--')) {
        if (k === 'to') die('--to 后面要写接收的成员名或职位');
        opt[k] = true;
      } else {
        if (k === 'file' || k === 'to') (opt[k] ||= []).push(nxt);
        else opt[k] = nxt;
        i++;
      }
    } else pos.push(a);
  }
  return { pos, opt };
}
function token() {
  try { return fs.readFileSync(path.join(DATA, 'token.txt'), 'utf8').trim(); }
  catch { die('读不到令牌 ' + path.join(DATA, 'token.txt') + '。agent desk 服务还没启动过？'); }
}
function die(msg, code = 1) { console.error(msg); process.exit(code); }
const callerThreadId = () => String(process.env.CODEX_THREAD_ID || process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim();
const isSubagentEnv = () => {
  const cid = String(process.env.ANTIGRAVITY_CONVERSATION_ID || '').trim().toLowerCase();
  const rid = String(process.env.ANTIGRAVITY_ROOT_CONVERSATION_ID || '').trim().toLowerCase();
  return !!(cid && rid && cid !== rid);
};
async function call(tool, args, { timeoutMs = 120000 } = {}) {
  let r;
  const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token() };
  const threadId = callerThreadId();
  if (threadId) headers['X-Desk-Thread-Id'] = threadId;
  if (isSubagentEnv()) headers['X-Desk-Subagent'] = '1';
  try {
    r = await fetch(BASE + '/api/agent/call', { method: 'POST', headers,
      redirect: 'error', body: JSON.stringify({ tool, args }), signal: AbortSignal.timeout(timeoutMs) });
  } catch (e) { throw Object.assign(new Error(`连不上 agent desk（${BASE}）：${e.cause?.code || e.message}`), { offline: true }); }
  const j = await r.json().catch(() => ({}));
  if (!j.ok) throw new Error(j.error || ('HTTP ' + r.status));
  return j.text;
}
const need = (v, what) => { if (!v) die(`缺少${what}。node desk.mjs help 看用法`); return v; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

const [cmd, ...rest] = process.argv.slice(2);
const { pos, opt } = parse(rest);
try {
  switch (cmd) {
    case undefined: case 'help': case '-h': case '--help': console.log(HELP); break;
    case 'ping': { const r = await fetch(BASE + '/api/ping').then(r => r.json()).catch(() => null); console.log(r?.app === 'agent-desk' ? `在线 ${BASE}（${r.version}）` : '不在线'); if (r?.app !== 'agent-desk') process.exit(1); break; }
    case 'register':
      if (opt['wake-cmd'] || opt['wake-cmd-file']) die('仅支持内置的固定唤醒适配器');
      console.log(await call('desk_register', { name: need(opt.name, ' --name'), label: opt.label, client: opt.client, mode: opt.mode || 'resident', wake: need(opt.wake, ' --wake'),
      open_hint: opt['open-hint'], open_link: opt['open-link'], quota_provider: opt.quota, color: opt.color, update: !!opt.update,
      wake_timeout_sec: opt['wake-timeout'] ? Number(opt['wake-timeout']) : undefined })); break;
    case 'join': console.log(await call('desk_join', { seat: need(pos[0], '席位'), client: opt.client === true ? '' : opt.client, title: opt.title === true ? '' : opt.title, takeover: !!opt.takeover,
      session: typeof opt.session === 'string' ? opt.session : callerThreadId(),
      provision: typeof opt.provision === 'string' ? opt.provision : '' })); break;
    case 'rotate': {
      const ho = typeof opt.handoff === 'string' ? opt.handoff : opt['handoff-file'] ? fs.readFileSync(opt['handoff-file'], 'utf8') : '';
      console.log(await call('desk_rotate', { seat: need(pos[0], '席位'), handoff: ho, reason: typeof opt.reason === 'string' ? opt.reason : '', cwd: typeof opt.cwd === 'string' ? opt.cwd : '' }, { timeoutMs: 120000 }));
      break;
    }
    case 'resume': console.log(await call('desk_resume', { seat: need(pos[0], '席位') })); break;
    case 'test-say': {
      const text = typeof opt.text === 'string' ? opt.text : opt['text-file'] ? fs.readFileSync(opt['text-file'], 'utf8') : '';
      console.log(await call('desk_test_say', { seat: need(pos[0], '席位'), text: need(text.trim(), ' --text') })); break;
    }
    case 'todo-add': console.log(await call('desk_todo_add', { seat: need(pos[0], '席位'), text: need(typeof opt.text === 'string' ? opt.text : '', ' --text'), due: typeof opt.due === 'string' ? opt.due : '', parent: opt.parent !== undefined && opt.parent !== true ? String(opt.parent) : '' })); break;
    case 'pits': console.log(await call('desk_pits', { seat: need(pos[0], '席位'), days: Number(opt.days) || (opt.project ? 0 : 30), with_user: !!opt['with-user'], project: typeof opt.project === 'string' ? opt.project : undefined, json: !!opt.json })); break;
    case 'client-record': console.log(await call('desk_client_record', { seat: need(pos[0], '席位'), msg: need(pos[1], '消息号'), card: need(opt.card, ' --card') })); break;
    case 'handoff': {
      let text = typeof opt.text === 'string' ? opt.text : opt['text-file'] ? fs.readFileSync(opt['text-file'], 'utf8') : '';
      if (!text && !process.stdin.isTTY) { const chunks = []; for await (const c of process.stdin) chunks.push(c); text = Buffer.concat(chunks).toString('utf8'); }
      console.log(await call('desk_handoff', { seat: need(pos[0], '席位'), text: need(text.trim(), '留言内容（--text / --text-file / 标准输入）') }));
      break;
    }
    case 'wait': { const sec = Number(opt.sec) || 50; console.log(await call('desk_wait', { seat: need(pos[0], '席位'), timeout_sec: sec }, { timeoutMs: (sec + 30) * 1000 })); break; }
    case 'watch': {
      const seat = need(pos[0], '席位'); const maxMin = Number(opt['max-min']) || 0; const t0 = Date.now(); let fails = 0;
      console.log(`[agent desk] ${seat} 守候中…（有新派活时本命令打印通知并结束）`);
      for (;;) {
        try {
          const r = await call('desk_wait', { seat, timeout_sec: 300 }, { timeoutMs: 330000 });
          fails = 0;
          if (!/秒内没有新活/.test(r)) { console.log(r); if (/已被新会话接班/.test(r)) process.exitCode = 4; break; }
        } catch (e) {
          if (!e.offline) {
            console.error('[agent desk] 守候出错：' + e.message);
            process.exitCode = 1;
            break;
          }
          if (++fails === 1) console.log('[agent desk] 服务暂时连不上，30 秒后重试…（可能在维护重启。不要自己运行 node server.mjs；长时间连不上请用户检查服务）');
          await sleep(30000);
        }
        if (maxMin && Date.now() - t0 > maxMin * 60000) {
          console.log(`[agent desk] ${maxMin} 分钟内没有新活，守候结束。需要的话重新运行 watch。`);
          process.exitCode = 3;
          break;
        }
      }
      break;
    }

    case 'shot': console.log(await call('desk_shot', { seat: need(pos[0], '席位'), shot: pos[1] || (typeof opt.shot === 'string' ? opt.shot : ''), full: !!opt.full })); break;
    case 'card': console.log(await call('desk_card', { seat: need(pos[0], '席位'), id: need(pos[1], '卡号') })); break;
    case 'deliver': {
      const s = k => typeof opt[k] === 'string' ? opt[k] : '';
      console.log(await call('desk_deliver', { seat: need(pos[0], '席位'), shot: need(s('shot'), ' --shot'), files: (opt.file || []).map(f => path.resolve(f)),
        line: s('line'), part: s('part'), solve: s('solve'), title: s('title'), note: s('note'), next: s('next'), spec: s('spec'), base: s('base'), pack: s('pack'),
        task: s('task'), progress: !!opt.progress, key: s('key') }, { timeoutMs: 300000 }));
      break;
    }
    case 'flow': console.log(await call('desk_flow', { seat: need(pos[0], '席位'), shot: typeof opt.shot === 'string' ? opt.shot : (pos[1] || ''), file: typeof opt.file === 'string' ? opt.file : (Array.isArray(opt.file) ? opt.file[0] : ''), brief: !!opt.brief, full: !!opt.full })); break;
    case 'note': {
      const text = typeof opt.text === 'string' ? opt.text : opt['text-file'] ? fs.readFileSync(opt['text-file'], 'utf8') : '';
      console.log(await call('desk_note', { seat: need(pos[0], '席位'), text: need(text.trim(), ' --text'), shot: typeof opt.shot === 'string' ? opt.shot : '', line: typeof opt.line === 'string' ? opt.line : '' }));
      break;
    }
    case 'inbox': console.log(await call('desk_inbox', { seat: need(pos[0], '席位') })); break;
    case 'task': console.log(await call('desk_read_task', { seat: need(opt.seat, ' --seat'), task: need(pos[0], 'T 编号') })); break;
    case 'since': console.log(await call('desk_read_since', { seat: need(pos[0], '席位') })); break;
    case 'msgs': console.log(await call('desk_read_msgs', { seat: need(pos[0], '席位'), ids: need(pos.slice(1).join(','), '消息编号') })); break;
    case 'all': console.log(await call('desk_read_all', { seat: need(pos[0], '席位'), task: need(opt.task, ' --task') })); break;
    case 'reply': {
      let text = typeof opt.text === 'string' ? opt.text : opt['text-file'] ? fs.readFileSync(opt['text-file'], 'utf8') : '';
      const brief = typeof opt.brief === 'string' ? opt.brief : opt['brief-file'] ? fs.readFileSync(opt['brief-file'], 'utf8') : '';
      const rigSpec = typeof opt['rig-spec'] === 'string' ? path.resolve(opt['rig-spec']) : '';
      const psd = typeof opt.psd === 'string' ? path.resolve(opt.psd) : '';
      if (!text && !brief && !rigSpec && !process.stdin.isTTY) { const chunks = []; for await (const c of process.stdin) chunks.push(c); text = Buffer.concat(chunks).toString('utf8'); }
      const version = typeof opt.version === 'string' ? opt.version : '';
      if (!text.trim() && !brief.trim() && !opt.file && !rigSpec && !version) die('回复内容为空：用 --text、--text-file、--rig-spec 或从标准输入给内容');
      console.log(await call('desk_reply', { seat: need(pos[0], '席位'), text, task: typeof opt.task === 'string' ? opt.task : undefined, files: (opt.file || []).map(f => path.resolve(f)),
        ask: !!opt.ask, progress: !!opt.progress, failed: !!opt.failed, to: (opt.to || []).join(','), brief, rig_spec: rigSpec, psd, version }));
      break;
    }
    case 'file': console.log(await call('desk_file', { seat: need(opt.seat, ' --seat'), file: need(pos[0], 'F 编号') })); break;
    case 'attach': console.log(await call('desk_attach', { seat: need(pos[0], '席位'), path: path.resolve(need(pos[1], '文件路径')) })); break;
    case 'status': console.log(await call('desk_status', {})); break;
    case 'tools': console.log(await call('desk_tools', {})); break;
    default: die(`不认识的命令：${cmd}\n\n${HELP}`);
  }
} catch (e) { die('[agent desk] ' + e.message); }
