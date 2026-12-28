import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { flowText } from './flow.mjs';

const S = (props, required = []) => ({ type: 'object', properties: props, required });
const seat = { type: 'string', description: '你的席位，如 S01/writer' };
const KB = 1024;
const clip = (s, n) => { s = String(s || '').trim(); return s.length > n ? s.slice(0, n) + `…（共 ${s.length} 字）` : s; };
const esc = s => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const stamp = () => { const d = new Date(), p = n => String(n).padStart(2, '0'); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`; };
const fmtTs = ts => new Date(ts).toLocaleString('zh-CN', { hour12: false });

export function shotPattern(shot) {
  const n = String(shot).match(/(\d+)\s*$/)?.[1];
  if (!n) return new RegExp(`(?<![A-Za-z0-9])${esc(shot)}(?![A-Za-z0-9])`, 'i');
  const d = `0*${Number(n)}(?![0-9])`;
  return new RegExp(`(?<![A-Za-z0-9])(?:[Ss][Cc]${d}|s${d})|镜头\\s*${d}|第\\s*${d}\\s*镜`);
}

export function shotTools({ store, hub, hubDir, node = process.execPath }) {
  function ctx(seatArg) {
    const { gid, agent } = store.parseSeat(seatArg);
    store.touch(gid, agent);
    const g = store.getGroup(gid);
    const project = g?.project?.trim();
    if (!project) throw new Error('本群没有绑定台账项目：镜头制要先在群设置里绑定项目');
    const label = store.agents()[agent]?.label || agent;
    const mem = g.members.find(m => m.agent === agent);
    return { gid, agent, g, project, label, mem };
  }
  const runHub = (args, timeout = 180000) => new Promise(resolve => {
    execFile(node, [path.join(hubDir, 'hub.mjs'), ...args], { timeout, windowsHide: true, maxBuffer: 8 * KB * KB, env: { ...process.env } },
      (err, stdout, stderr) => resolve({ ok: !err, code: err?.code ?? 0, out: String(stdout || '').trim(), err: String(stderr || err?.message || '').trim() }));
  });

  async function shotText(a) {
    const c = ctx(a.seat);
    let want = String(a.shot || '').trim();
    const role = String(c.mem?.role || '').trim();
    if (!want && /^(?:sc?)?\d+$/i.test(role)) want = role;
    const d = await hub.shotData(c.project, want);
    if (!d.shot) {
      return [`# ${c.project} 的镜头（${d.list.length}）`, ...d.list.map(s => `- ${s.镜头}：需求 ${s.需求数}，未闭环 ${s.未闭环}${s.执行线.length ? `，执行线 ${s.执行线.join('、')}` : ''}`),
        '', `看一个镜头：desk shot ${a.seat} <镜号>。席位职位设成镜号（比如 s01）以后，不写镜号就默认它。`].join('\n');
    }
    const full = !!a.full;
    const budget = 10 * KB;

    let flowNodes = [];
    try { flowNodes = hub.flowData ? hub.flowData(c.project, { shot: d.shot }).nodes : []; } catch { flowNodes = []; }
    const render = (noteN, mentionN, mentionMax, oldN) => {
      const out = [], clipped = [];
      const cut = (id, s, n) => { const t = clip(s, full ? Infinity : n); if (t !== String(s || '').trim()) clipped.push(id); return t; };
      out.push(`# 镜头 ${d.shot} · 项目 ${d.project}`);
      out.push(`主需求：${d.roots.map(r => `${r.id} ${r.title}（${r.status}）`).join('、') || '还没登记'}`);
      for (const r of d.roots) if (r.note) out.push(`> ${cut(r.id, r.note, noteN).replace(/\n/g, '\n> ')}`);
      const open = [], closed = [];
      for (const l of d.lines) for (const r of l.reqs) (['完成', '作废', '制作完成'].includes(r.status) ? closed : open).push({ ...r, lineName: l.name });
      out.push('', `## 没闭环的要求（${open.length}）：逐条列出，长文可用 --full`);
      if (!open.length) out.push('（没有）');
      for (const r of open) {
        out.push(`- ${r.id}「${r.title}」${r.status} · ${r.line || '未归线'} ${r.lineName || ''}${r.shots && r.shots !== d.shot ? ` · 跨镜：${r.shots}` : ''}${r.source ? ` · 来源 ${r.source}` : ''}${r.parent ? ` · 上级 ${r.parent}` : ''}`);
        if (r.note) out.push('  ' + cut(r.id, r.note, noteN).replace(/\n/g, '\n  '));
        if (r.progress) out.push('  进度：' + cut(r.id, r.progress, Math.min(noteN, 300)).replace(/\n/g, '\n  '));
      }
      if (closed.length) out.push('', `## 已闭环（${closed.length}，只列编号；它们的要求只要没被改口就仍然有效）`, closed.slice(0, oldN).map(r => `${r.id} ${r.title}（${r.status}）`).join('；') + (closed.length > oldN ? `；…还有 ${closed.length - oldN} 条` : ''));
      out.push('', `## 版本（交付 / 实挂 / 认可 分开看${d.liveKnown ? '' : '；主时间线没选合成，实挂未核实'}）`);
      for (const l of d.lines) {
        if (!l.versions.length) { out.push(`- ${l.id || '未归线'} ${l.name}：还没有版本`); continue; }
        const latest = l.versions.find(v => v.status !== '废弃');
        const approved = l.versions.find(v => v.approved);
        const live = l.versions.filter(v => v.live);
        out.push(`- ${l.id || '未归线'} ${l.name}：最新交付 ${latest ? `${latest.id}（${latest.status}${latest.part ? '，部件 ' + latest.part : ''}，${latest.worker || '?'}，${latest.time}）` : '无'}`
          + ` · 实挂 ${live.length ? live.map(v => v.id).join('、') : d.liveKnown ? '无' : '未核实'} · 用户认可 ${approved ? `${approved.id}${approved.status === '定稿' ? '（定稿）' : '（审阅认可）'}` : '还没有'}`);
        for (const v of l.versions.slice(0, full ? Infinity : 4)) {
          const tags = [v.status, v.part && '部件 ' + v.part, v.live && '实挂', v.approved && '认可', v.review === '需修改' && '用户要改'].filter(Boolean).join(' · ');
          out.push(`  ${v.id}「${v.title}」${tags}${v.files.length ? ' · ' + v.files.slice(0, full ? Infinity : 3).join('；') : ''}`);
          if (v.change) out.push('    改动：' + cut(v.id, v.change, 200).replace(/\n/g, ' '));
          if (v.left) out.push('    遗留：' + cut(v.id, v.left, 200).replace(/\n/g, ' '));
        }
        if (!full && l.versions.length > 4) out.push(`  …更早 ${l.versions.length - 4} 版`);
      }
      if (d.feedback.length) {
        out.push('', `## 没结的甲方反馈（全项目 ${d.feedback.length} 轮；跟本镜头有关的照做）`);
        for (const f of d.feedback) { out.push(`- ${f.id}「${f.title}」${f.status}`); if (f.todo) out.push('  ' + cut(f.id, f.todo, noteN).replace(/\n/g, '\n  ')); }
      }
      if (flowNodes.length) out.push('', flowText(flowNodes, { title: `${d.shot} 的工程流转（原始怎么做的，接班先看这里）`, detail: noteN >= 600, limit: full ? Infinity : noteN >= 600 ? 6 : 4 }),
        `（全项目或按工程文件查：desk flow ${a.seat} [--file 路径片段]）`);
      const men = store.shotMentions(c.gid, shotPattern(d.shot), mentionN);
      out.push('', `## 群里提到 ${d.shot} 的用户原话（最近 ${men.length} 条，新的在前；改过的是最新原文）`);
      if (!men.length) out.push('（没有）');
      for (const m of men) out.push(`- ${m.id} [${fmtTs(m.ts)}]${m.edited ? '（改过）' : ''}${m.client ? `（甲方反馈 · ${m.client}）` : ''}：${cut(m.id, m.text, mentionMax).replace(/\n/g, ' ')}`);
      out.push('', '## 交活', `desk deliver ${a.seat} --shot ${d.shot} --file <成品或工程> [--file …] [--line L..] [--part 部件] [--solve R..] [--task T..] --note "改了什么" [--next "下一步"]`,
        `记一笔（事实交给中台，不占你的上下文）：desk note ${a.seat} --shot ${d.shot} --text "…"`);
      if (clipped.length) out.push('', `（为控制长度截短了 ${[...new Set(clipped)].join('、')}：读全文用 desk card ${a.seat} <卡号>，消息用 desk msgs ${a.seat} <M号>；或 desk shot … --full）`);
      return out.join('\n');
    };

    if (full) return render(Infinity, Infinity, Infinity, Infinity);
    for (const [n, mn, mm, on] of [[1200, 12, 600, 40], [600, 8, 300, 20], [300, 5, 200, 10], [160, 3, 120, 5]]) {
      const t = render(n, mn, mm, on);
      if (Buffer.byteLength(t) <= budget) return t;
    }
    return render(160, 3, 120, 5);
  }

  const pending = new Set();
  async function deliver(a) {
    const c = ctx(a.seat);
    const p = hub.resolveProject(c.project);
    const d = await hub.shotData(c.project, a.shot);
    if (!d.shot) throw new Error('要写 --shot 镜号');
    const shot = d.shot;
    if (/[/\\:\x00-\x1f]/.test(shot) || /^\.+$/.test(shot)) throw new Error('镜号不能用作路径');
    const files = [].concat(a.files || []).flatMap(f => String(f).split(/\s*[;\n]\s*/)).map(f => f.trim()).filter(Boolean).map(f => path.resolve(f));
    if (!files.length) throw new Error('要用 --file 给交付的文件（成品、小样或工程）');
    for (const f of files) if (!fs.existsSync(f) || !fs.statSync(f).isFile()) throw new Error(`文件不存在：${f}`);
    const sig = files.map(f => { const st = fs.statSync(f); return `${f}|${st.size}|${Math.round(st.mtimeMs)}`; }).join('\n');
    const root = path.resolve(p.root);
    const custom = String(a.key || '').trim();
    const legacyKey = custom || crypto.createHash('sha1').update([a.seat, shot, a.part || '', a.line || '', sig].join('\n')).digest('hex');
    // 群可以换绑项目，自定义键也必须留在本项目、本席位和本镜头。
    const key = 'v2:' + crypto.createHash('sha256').update(JSON.stringify([
      root, c.gid, c.agent, shot, custom ? ['manual', custom] : ['auto', a.part || '', a.line || '', sig]
    ])).digest('hex');
    const prev = store.findDelivery(key);
    if (prev) return `这批文件已经交过：${prev.version}${prev.msg ? `，群里 M${prev.msg}` : ''}（重试不会重复登记）。\n${prev.result}`;

    // 旧记录没有项目字段，不能把它当作本项目的回执。
    const old = store.findDelivery(legacyKey);
    if (old && old.gid === c.gid && old.agent === c.agent && old.shot === shot)
      throw new Error('发现旧版交活记录，无法核实项目归属。请先查台账，确需另交时使用新的 --key。');
    if (pending.has(key)) throw new Error('这批文件正在登记，请稍后重试');
    store.checkReply(a.seat, a.task);
    pending.add(key);
    try { return await registerDelivery(a, c, root, shot, files, key); }
    finally { pending.delete(key); }
  }

  async function registerDelivery(a, c, root, shot, files, key) {
    const rels = [], copied = [];
    for (const f of files) {
      const rel = path.relative(root, f);
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) { rels.push(rel); continue; }
      const dir = path.join(root, '交付', shot); fs.mkdirSync(dir, { recursive: true });
      let dest = path.join(dir, `${stamp()}_${path.basename(f)}`);
      for (let i = 2; fs.existsSync(dest); i++) dest = path.join(dir, `${stamp()}-${i}_${path.basename(f)}`);
      fs.copyFileSync(f, dest, fs.constants.COPYFILE_EXCL); copied.push(dest); rels.push(path.relative(root, dest));
    }
    const title = String(a.title || '').trim() || `${shot}${a.part ? ' ' + a.part : ''} 交付`;
    const args = ['new', 'V', title, '-p', root, '--by', c.label, '--镜头', shot, '--文件', rels.join(';')];
    const opt = { 线: a.line, 部件: a.part, 解决: a.solve, 改动: a.note, 下一步: a.next, 审阅规格: a.spec, 基于: a.base, 工作包: a.pack };
    for (const [k, v] of Object.entries(opt)) if (String(v ?? '').trim()) args.push('--' + k, String(v).trim());
    const r = await runHub(args);
    const id = r.out.match(/^(V\d+) 已建/m)?.[1];
    if (!r.ok || !id) {
      // 仅在 Hub 明确拒绝建卡时清理。超时或写后报错时版本可能已引用这些文件。
      const detail = [r.err, r.out].filter(Boolean).join('\n');
      if (r.code === 65 && !id) {
        for (const f of copied) try { fs.rmSync(f); } catch { /* 保留未能清理的副本 */ }
        throw new Error('版本校验未通过：\n' + detail);
      }
      const kept = copied.map(f => path.relative(root, f)).join('；');
      throw new Error('未能确认登记成功，请先核对台账再重试。' + (kept ? '已保留复制件：' + kept : '') + '\n' + detail);
    }
    const hubNote = r.out.split('\n').filter(l => l && !l.startsWith(id + ' 已建')).join('\n');
    const text = [`【交付】${shot}${a.part ? ' · ' + a.part : ''} → ${id}「${title}」${a.solve ? ` · 解决 ${a.solve}` : ''}`, a.note ? `改动：${a.note}` : '', a.next ? `下一步：${a.next}` : '',
      copied.length ? `文件已放进项目：${copied.map(f => path.relative(root, f)).join('；')}` : ''].filter(Boolean).join('\n');
    let replied = '', msg = null;
    if (store.getGroup(c.gid)?.project?.trim() !== c.project) {
      replied = '群的项目绑定已改变，未发送回执。版本 ' + id + ' 已登记，请核对项目后补发。';
    } else try {
      replied = store.reply(a.seat, { text, task: a.task || undefined, version: id, progress: !!a.progress });
    } catch (e) {
      try { replied = store.reply(a.seat, { text, task: a.task || undefined, files, progress: !!a.progress }) + `\n（${e.message}，改成直接附文件）`; }
      catch (e2) { replied = `群里没发出去：${e2.message}。版本 ${id} 已登记，用 desk reply … --version ${id} 补发`; }
    }
    msg = Number(String(replied).match(/M(\d+)/)?.[1]) || null;
    const result = [`${id} 已登记（台账原有规则照旧：存档、旧版收为过版、需求转待审）`, hubNote, replied].filter(Boolean).join('\n');
    store.saveDelivery({ key, gid: c.gid, agent: c.agent, shot, version: id, msg, result });
    return result + `\n这次交活的去重键：${key.slice(0, 12)}…（断线重试会查回这次结果）`;
  }

  async function note(a) {
    const c = ctx(a.seat);
    const p = hub.resolveProject(c.project);
    const text = String(a.text || '').trim(); if (!text) throw new Error('要写 --text');
    let shot = '';
    if (a.shot) shot = (await hub.shotData(c.project, a.shot)).shot;
    const title = clip(text.replace(/\s+/g, ' '), 40).replace(/…（共 \d+ 字）$/, '…');
    const args = ['new', 'C', title, '-p', path.resolve(p.root), '--by', c.label, '--事实', text, '--来源', `desk ${a.seat}`];
    if (shot) args.push('--镜头', shot);
    if (a.line) args.push('--线', String(a.line));
    const r = await runHub(args);
    const id = r.out.match(/^(C\d+) 已建/m)?.[1];
    if (!r.ok || !id) throw new Error(`没记上：\n${[r.err, r.out].filter(Boolean).join('\n')}`);
    return `${id} 已记（补录，等中台整理）${shot ? ' · ' + shot : ''}：${title}`;
  }

  async function flow(a) {
    const c = ctx(a.seat);
    if (!hub.flowData) throw new Error('desk 服务还没重启到带工程流转的版本');
    const d = hub.flowData(c.project, { shot: a.shot ? String(a.shot) : '', file: a.file ? String(a.file) : '' });
    const scope = [d.shot && '镜头 ' + d.shot, a.file && '路径含「' + a.file + '」'].filter(Boolean).join('、');
    const text = flowText(d.nodes, { title: `${d.project} 工程流转${scope ? '（' + scope + '）' : ''}`, detail: a.brief ? false : true, limit: a.full ? Infinity : (scope ? 20 : 40) });
    return text + (scope ? '' : `\n\n按镜头看：desk flow ${a.seat} --shot <镜号>；按工程看：--file <路径片段>。数据来自版本卡（文件、软件、工具、技能、基于、来源、改动、遗留），交活写准 --base 和 --note，索引就准。`);
  }

  async function card(a) {
    const c = ctx(a.seat);
    return hub.cardText(c.project, a.id);
  }

  return {
    desk_shot: {
      description: '镜头制：读一个镜头的镜头包（只读）。有这个镜头没闭环的要求原文、已闭环编号、各执行线的版本（最新交付 / 主时间线实挂 / 用户认可分开标）、没结的甲方反馈、群里提到这个镜头的用户原话。首屏控制在 10 KB 左右，截短的会列出卡号，full=true 展开镜头包（原话只在最近 3000 条未撤回用户消息中匹配）。不写 shot 时列出所有镜头；席位职位设成镜号时默认读它。',
      inputSchema: S({ seat, shot: { type: 'string', description: '镜号，如 s01（写 sc04、4 也行）' }, full: { type: 'boolean' } }, ['seat']),
      run: shotText,
    },
    desk_flow: {
      description: '工程流转索引（只读）：每个工程文件（aep/c4d/spine/psd…，没有工程文件的按产物目录）用什么软件、工具、技能做的，现行版和最新版，做法（取自版本卡「改动」），下一步，脚本，出片目录，上游从哪个工程来、下游给了谁。接班时先看它，不用去工程里翻原始做法。可按镜头或路径片段过滤。',
      inputSchema: S({ seat, shot: { type: 'string', description: '镜号，如 s01' }, file: { type: 'string', description: '工程路径片段，如 demo.aep 或 scene/main' },
        brief: { type: 'boolean', description: '每个工程只给 2–3 行' }, full: { type: 'boolean', description: '不限条数' } }, ['seat']),
      run: flow,
    },
    desk_card: {
      description: '读台账卡片全文（只读），如 R001、V001、C001。镜头包里截短的原文用它读。',
      inputSchema: S({ seat, id: { type: 'string' } }, ['seat', 'id']), run: card,
    },
    desk_deliver: {
      description: '镜头制：一条命令交活。把文件（项目外的复制进项目 交付/<镜头>/）登记成台账版本（走 hub new V，台账原有规则照旧），再在群里回复并带上小样；task 写派活单号就同时回这张单。同项目、席位、镜头下已记录回执的交付可以重试。不碰主工程，不自动回接。',
      inputSchema: S({ seat, shot: { type: 'string' }, files: { type: 'array', items: { type: 'string' }, description: '本机文件绝对路径' },
        line: { type: 'string', description: '执行线，如 L01' }, part: { type: 'string', description: '部件，如 主画面、角色、特效；同镜多人分工时用' },
        solve: { type: 'string', description: '解决哪些需求，如 R001,R002' }, title: { type: 'string' }, note: { type: 'string', description: '改了什么' }, next: { type: 'string', description: '下一步' },
        spec: { type: 'string', description: '这条线第一次出片时的审阅规格' }, base: { type: 'string', description: '基于哪一版' }, pack: { type: 'string', description: '工作包（有的话）' },
        task: { type: 'string', description: '同时回复的派活单' }, progress: { type: 'boolean', description: '回单只算进度，不结单' }, key: { type: 'string', description: '自定义批次号（限项目、席位和镜头内使用，默认按部件、线、文件路径、大小和修改时间计算）' } }, ['seat', 'shot', 'files']),
      run: deliver,
    },
    desk_note: {
      description: '镜头制：记一笔。把一个事实（用户口头说的、你发现的、要中台整理的）记成台账补录卡（C），不占你的上下文，中台在面板里整理。',
      inputSchema: S({ seat, text: { type: 'string' }, shot: { type: 'string' }, line: { type: 'string' } }, ['seat', 'text']), run: note,
    },
  };
}
