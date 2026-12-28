import path from 'node:path';
import fs from 'node:fs';
import http from 'node:http';
import { spawnSync } from 'node:child_process';
import * as S from './store.mjs';
import { TYPES, typeOf, isUser, PROJECT_EXT, PROJECT_STATUSES, FB_TID, normCriteria, JUDGES } from './schema.mjs';
import { rollup } from './rollup.mjs';
import { brief, handoffLine } from './brief.mjs';
import { scanProject, refreshIndex, markRegistered, sinceLastScan } from './scan.mjs';
import { checkpoint, archiveForVersion, restoreVersion, tidyPlan, tidyApply, tidyUndo, historySize } from './history.mjs';
import { occupy, release, whoUses } from './occupy.mjs';
import { listIssues, newIssue, updateIssue } from './issues.mjs';
import { saveVersion, listVersions, rollback } from './versions.mjs';
import { aeReconcile } from './aediff.mjs';
import { doctor } from './doctor.mjs';
import { splitList, fmtSize, now, readJSON, ensureDir } from './util.mjs';
import { getSection } from './fm.mjs';
import { writeProgress, handoffNudge } from './handoff.mjs';
import { renderDirFor, checkRenderPaths, noteRenderDir } from './render.mjs';
import { aeLoose, fileLoose, looseWarnings } from './usecheck.mjs';
import { foldOnRegister, afterVersionStatus, statusInfo, foldPlan, foldApply } from './fold.mjs';

const BOOL = new Set(['full', 'force', 'json', '执行', '撤销', '收工', '开工', 'all', 'open', 'no-scan', 'scan', 'help', '只存', '重来', '文件夹', '新一轮', '整理完', '恢复', '口令', '缺项记无法判定', '缺项记看不出', '自动', '整体', '停改', '临时执行', '素材库']);
function parseArgs(argv) {
  const pos = []; const opt = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-p') { opt.p = argv[++i]; continue; }
    if (a.startsWith('--')) {
      let k = a.slice(2); let v;
      const eq = k.indexOf('=');
      if (eq > 0) { v = k.slice(eq + 1); k = k.slice(0, eq); }
      else if (BOOL.has(k)) v = true;
      else v = argv[++i];
      opt[k] = v; continue;
    }
    pos.push(a);
  }
  return { pos, opt };
}

const LETTER = { 需求: 'R', 版本: 'V', 决定: 'D', 工作包: 'W', 交班: 'H', 补录: 'C', 素材: 'A', 到货: 'J' };
const toLetter = s => { s = String(s || ''); if (TYPES[s.toUpperCase()]) return s.toUpperCase(); if (LETTER[s]) return LETTER[s]; throw new Error(`没有这种卡：${s}（可用：R 需求 / V 版本 / D 决定 / W 工作包 / C 补录 / A 素材）`); };
const RESERVED = new Set(['p', 'by', 'full', 'force', 'json', 'note', '备注', '用户同意']);

function needBy(opt) { if (!opt.by) throw new Error('要写明是谁：--by 用户 / Claude / Codex …'); return String(opt.by); }
function out(opt, obj, text) { if (opt.json) console.log(JSON.stringify(obj, null, 2)); else if (text) console.log(text); }
function warnAll(ws) { for (const w of ws || []) console.log(`⚠ ${w}`); }
function fieldsAndSections(letter, opt, p) {
  const T = TYPES[letter];
  const fields = {}; const sections = {};
  for (const [k, v] of Object.entries(opt)) {
    if (RESERVED.has(k)) continue;
    if (T.sections.includes(k)) sections[k] = String(v).replace(/\\n/g, '\n');
    else fields[k] = v;
  }
  if (fields.线 && p) fields.线 = S.resolveLine(p, fields.线);
  return { fields, sections };
}

const HELP = `视觉工作室 hub —— 常用命令（-p 后面写项目名；在项目文件夹里运行可省略）

镜头制（从使用说明.md 开始）
  用户在绑定项目的 Desk 群里点名执行者。中台只记账，不派活。新项目无需工作包。
  desk shot <席位> s01 读镜头包，desk deliver 交活，desk note 补录，desk flow 查工程流转。
  在套件根目录用 node agent-desk/desk.mjs 调用以上 desk 命令。

开工 / 交接
  hub list [--all]                           列出协作项目（按 进行中 / 已完成 / 已归档 分组；已归档默认只列名字）
  hub anchor show -p 项目                       查看已停用的防偏移历史
  hub brief [W07|L01] -p 项目                接班阅读包（先扫描一次，一分钟内扫过就不重扫）；加 --full 给读不到本机文件的对话用
  hub claim W07 -p 项目 --by Codex           接手工作包
  交班（PROTOCOL 第 3 节）：默认轻交班——登记版本时写 --下一步；没有版本时：
  hub next W07 --做到 … --下一步 … [--续接 _hub/脚本/R019/续接.md] -p 项目 --by Codex
                                             把进度写进工作包 / 需求（只留最新一条），输出接班口令
  hub handoff W07 --做到 … --下一步 … [--坑 …] [--在改文件 a,b] -p 项目 --by Codex
                                             交班卡：只在有没进台账的东西、换人 / 换软件接手、有坑要留时写
建卡 / 改卡
  hub new R --标题 … [--线 动画] [--执行人 用户] [--说明 …] -p 项目 --by 用户
  hub req new --标题 … [--线 L03] [--上级 R003] [--镜头 sc08] [--对象 角色甲] -p 项目 --by 你
  hub req set R012 上级=R003 镜头=sc08 对象=角色甲 -p 项目 --by 你
  hub line set L03 镜头=sc01,sc08 -p 项目 --by 你
  hub shot [sc08 | --线 L03] [-p 项目] [--json]  镜头列表、镜头进度或执行线各版本的镜头
  hub timeline -p 项目 --json                  读取项目时间线
  hub timeline capture -p 项目 [--交付合成 名称或ID]  从当前已保存的 AE 工程更新时间线快照
  hub render 03_工程/c4d/主场景.c4d [--名 镜头06] -p 项目     渲染前：在工程旁建好 render\\（和这次的子文件夹），给出完整路径填进渲染设置
  hub new V --标题 … --线 动画 --文件 03_工程/片头.aep [--小样 03_工程/ae/render/片头.mp4] [--基于 V005] [--解决 R003]
            [--来源清单 来源.json]              登记供后续工程引用的文件和序列
            [--软件 AE] [--工具 AE Bridge] [--技能 用了的 skill] [--模型 背后的模型] [--工作包 W03] [--画面 …] [--改动 …] [--遗留 …] [--下一步 …] -p 项目 --by Claude
                                             --工作包 不写：自动挂在你正在做的那个包上
            这条线第一次出片要带 --审阅规格 "看什么、格式尺寸、哪几帧、跟谁对照"（之后每版照它出，执行人不能换）
            工作包要先定方向（先定方向=是）时：先登记 --阶段 方向稿（关键帧和参照并排），用户认可了再出整版
            要用户几版里选一版时：这几版都带同一个 --备选 "组名"（同一条线；互相别写 --基于）。用户认可一版，其余自动收为历史
  hub new D --标题 … [--线 全局] [--内容 …]      决定
  hub pack 动画 --需求 R005,R006 --标题 … [--要做 …] [--不许碰 …] [--完成标准 "要求｜脚本：怎么判\n要求｜审核\n…"] [--画面级别 缩略图]
                                             完成标准一项一行，末尾写谁判：脚本 / 审核 / 自查 / 你 / 甲方（PROTOCOL-检查.md）
  hub client-event V007 [已发甲方|甲方过了|甲方要求修改 --范围 1,R001 --原话 … --来源 …] -p 项目 --by …
  hub asset-history [lock|unlock <素材路径> | restore <素材路径> <版号>] -p 项目 --by 用户
  hub set V007 状态=当前 标题=… -p 项目 --by …     改字段（用户改过的字段 agent 改不了，会记成建议）
                                             版本的打分和归因只有用户能定：质量=1–5 贴合=1–5 归因=理解偏了,甲方推翻 归因说明=…
  hub note V007 "说明" -p 项目 --by …
  hub propose V007 定稿 -p 项目 --by Claude       提议定稿/废弃（只有用户能定）
  hub show V007 -p 项目
  hub line 动画 [--路径 03_工程/ae] [--上游 L02] [--目标 …] -p 项目 --by …
  hub line-edit L03 [--名称 …] [--目标 …] [--路径 …] [--状态 进行中|暂停|完成] -p 项目 --by …   改线（名称不能重复）
  hub line-delete L03 [--挪到 L02] -p 项目 --by 用户   删线（只有用户能做）：线上的卡挪到未归线 / 别的线，一张不删，项目文件不动
  hub line-restore [L03] -p 项目 --by …               不写编号 = 列出删掉的线；写了 = 恢复（挪走的卡没被动过的挪回来）
  hub line-spec L03 [-p 项目]                          看这条线的审阅规格（每版给用户看什么）
  hub line-spec L03 "新规格" --原话 "用户的话" -p 项目 --by 中台   用户要换审阅内容时，中台带用户原话改（执行人不能改）
  hub verdict V007 认可|需修改 --原话 "用户在聊天里说的" -p 项目 --by 中台   代记用户对这一版的结论
  hub pointer V007 -p 项目                           指向一张卡 / 一条线的一行话（和看板上「复制指令」一样）
  hub done W07 -p 项目 --by …                 工作包完成（范围内需求转"待审"；完成标准还有没过的会提醒）

检查和审核（PROTOCOL-检查.md）
  hub check V007 --项 1,2 --结论 通过|不通过|无法判定 --查了 "…" --没查 "…" [--证据 _hub/检查/a.png] [--命令 "…"] [--模型 …] [--说明 …] -p 项目 --by …
                                             记一条检查（只增不删）。执行人记的算自查，写了 --命令 算脚本，别人记的算审核
  hub check V007 -p 项目                      看这一版的检查；工作包的验收在 hub brief W07 里
  hub review V007 -p 项目                     审核单（工具生成：要求、完成标准、产物）；--口令 只出给审核会话的那一行
旧工作包的调度与审核命令（用户指定沿用时使用，镜头制见 PROTOCOL-中台.md）
  hub takeover -p 项目 --by 名字                      接班一个项目（不是接某个包）：接已有中台的班；未登记中台时只读项目接班资料
  hub hq 交班 --轮数 10 [--开始写 8] [--宽限 2] --原话 "用户的话" --by 名字   改中台交班轮数（用户定）；不带数字看现在的设置
  hub hq on [--默认执行 Codex] -p 项目 --by 名字   登记为这个项目的中台（默认执行者 Codex，别的算专家）；hub hq -p 项目 看中台状态（等你的、直接做的、每个包到哪一步）
  hub dispatch W03 --给 <默认执行者或专家名> --依据 "匹配理由" [--临时执行] -p 项目 --by 中台    先匹配、留依据和档案修订，再派活；一次性无档案执行用 --临时执行
  hub route list -p 项目                        调度记一笔；show 看详情，note 补理由，reflect 提经验
  hub review V007 --给 dsh -p 项目              给独立审核会话的任务书（--给 dsh 或复审专家角色；带输出格式）
  hub review-run V007 -p 项目 --by 中台        项目固定 DSH 速审会话派子代理，收回原文并入账；--重审 明确再审
  hub review-session -p 项目                   查看项目速审父会话与运行状态
  hub review-import V007 --文件 输出.txt --审核人 DSH审核 --模型 … --会话 <审核会话编号> -p 项目 --by 中台   按原文导入审核结论（格式不合格不导，续问补齐）
  hub rework W03 -p 项目 --by 中台                没过的项整理成返工单交回执行人
  hub rework W03 --整体 --范围 "受影响部位" --判法 "下一轮怎么判"（停改用 --停改 --依据 "理由"）
  旧工作包按用户明确的分工登记，收尾须带 --用户同意
台账自检（查规矩守没守、有没有用，不看活；到点了 hub hq / hub new 会提醒）
  hub audit -p 项目 > 自检单.md               出台账自检单，交给审核端（DSH 不带审核章程）；hub audit status -p 项目 看到点没
  hub audit-import --文件 输出.txt --审核人 DSH审核 --模型 … --会话 … -p 项目 --by 你   按原文导入（格式不对不导，续问补齐）
  hub audit run -p 项目                         一步做完：出单、调审核端、按原文导入（格式不对自动续问两次）；看板「台账自检」里开了自动唤醒，到点后工具自己在后台跑这个
  hub audit list [-p 项目] | show A001         看记录；痛点认不认、自动唤醒的开关和间隔只有用户在看板「台账自检」里定
专家档案（PROTOCOL-专家.md；跨项目，放 <项目文件夹>\_专家\；建档、改档都先问用户）
  hub expert [list]                           列出专家档案和各自的干活情况
  hub expert show "名字" [--版 N]               档案、干活情况（各项目台账汇总，按档案版本分开算）、最近的问题；--版 看旧版原文
  hub expert new "名字" --执行端 Codex --适合 "…" [--不做 "…"] --技能 a,b --软件 C4D --规矩 "…\\n…" --验收 "…\\n…" --原因 "…" --用户同意 "原话" --by 你
    登记中台建立本项目试用档案可不带用户同意，改带 -p 项目 --来源 R003 --查重 "已有档案为何不适合"；不做、规矩、验收必填，新建为试用
  hub expert edit "名字" [--规矩 …] [--验收 …] [--技能 …] … --原因 "依据：项目 W03 V011 …" --用户同意 "原话" --by 你    给了的字段整段替换，存成新的一版
  hub expert 状态 "名字" 试用|在用|停用 --by 用户     只有用户能改；停用的派不出去
  hub live -p 项目                            现场：本机各 agent 的会话里，正在这个项目上干活的（在做什么、在看什么、token 用量）

工程与历史（工程只留一个固定名字，历史收进 _hub/历史）
  hub checkpoint 03_工程/片头.aep -p 项目 --by …   改之前先备份
  hub restore V004 [--文件 03_工程/片头.aep] -p 项目 --by …   恢复为工作版本
  hub tidy -p 项目                             列出旧备份（同名多版本）；--执行 收进历史；--撤销 撤回上次整理
  hub fold -p 项目                             收起历史版本：同线同工程只留最新一版待审，列出能归为过版的旧版本；--apply 只在用户说了时加
  hub ae-diff 摘要.json --文件 03_工程/片头.aep -p 项目 --by … [--收工]
                                             AE 工程对账（摘要由 ae/ae-summary.jsx 在 AE 里生成）
扫描与体检
  hub scan [-p 项目|--all]                    扫描没登记的改动（补录卡、当天快照、收件箱）
  hub rollup -p 项目                          重新汇总线卡/项目卡/画布
  hub doctor -p 项目                          体检（只报告）
临时存储区（别人给的东西：交接工程、甲方/内部素材、参考；先读 PROTOCOL-到货.md）
  hub intake [-p 项目]                         看临时存储区：拷完的新东西编成一批（到货卡 J），列出待处理的
  hub intake sort [J003] [--素材库] -p 项目 --by …   用户说「新素材到货要整理」：编批 → 出方案 → 自检入库一条做完；认不出的留在临时存储区。用户说「整理为素材」或你判断是通用素材包时加 --素材库，整批进通用素材库
  hub intake add <文件或文件夹>… [--说明 …] -p 项目 --by …   用户让你用新素材时（聊天里发的、给了路径的）：复制进临时存储区、马上编批（原文件不动），再 sort；放好之前别引用
  hub intake info J003 [--提供方 …] [--说明 …] [--来源 第三方] -p 项目 --by …   补一句说明（来源不用分；只有第三方素材包要进通用素材库时写 --来源 第三方）
  hub intake plan J003 -p 项目 --by …          按存放规则出方案初稿（_hub/到货/J003-方案.md，压缩包会先解开）
  hub intake check J003 -p 项目 --by …         校验通过后直接入库；冲突或归类不明确时停下来
  hub intake apply J003 -p 项目 --by …           执行已检查方案  |  hub intake undo J003 --by 用户
迁入 / 整理工程（正在做的工程从旧工作目录搬进来，或者把项目里的交接包整理成正式结构；先读 PROTOCOL-迁入.md）
  hub migrate new <旧文件夹完整路径 | 项目里的文件夹> [更多来源…] [--说明 …] -p 项目 --by …   盘点并出方案初稿（_hub/迁移/M001-盘点.md、M001-方案.md）
  hub migrate check M001 -p 项目 --by …        校验通过后直接入库；冲突或归类不明确时停下来
  hub migrate apply M001 -p 项目 --by 用户      执行（只有用户；平时在看板上点确认）  |  hub migrate undo M001 --by 用户（完成前可撤销）
  hub migrate refs M001 -p 项目                查项目里的工程文件还有哪些路径指向旧位置（搬完、重新链接后都跑一次）
  hub migrate done M001 -p 项目 --by 用户       完成  |  hub migrate seal M001 1 --by 用户  封存第 1 个来源（旧目录改名加说明，不删）
  hub migrate [list] -p 项目                    看这个项目的迁移
  hub move <从> <到> -p 项目 --by …             项目里搬一个文件或文件夹（同盘改名），版本卡、历史存档、扫描记录跟着改。先在软件里关掉相关工程
  hub refs <工程文件> --找 <文件夹>[,<文件夹>]     查一个工程文件里有没有写死指向这些文件夹的路径
软件占用
  hub occupy AE -p 项目 --by Codex [--note …]   动手前占用；被别人占着会失败
  hub release AE --by Codex                     [--force：清超过 2 小时的旧占用]
  hub occupy AE --方式 桥 -p 项目 --by 名字      经 AE Bridge 投递：多个会话可同时登记，先后由桥排队；用户手动开 AE 时被拦
  hub occupy Spine --文件 <工程.spine> -p 项目 --by 名字     编辑器独占，可登记当前文件
  hub occupy Spine --方式 命令行 --文件 <工程.spine> -p 项目 --by 名字
  hub occupy Spine --方式 命令行 --目录 <输出目录> -p 项目 --by 名字
  hub release Spine --锁 <命令行锁号> --by 名字
  hub who
项目
  hub init 项目名 [--规格 "1920×1080 25fps 30s"] [--一句话 …] --by 用户
  hub adopt <文件夹路径> --by 用户               给已有文件夹接入台账（不移动任何文件）
  hub project-status 已完成 -p 项目 --by … [--why …]   项目状态：进行中 / 已完成 / 已归档（只有用户能定，agent 调用记为建议）
  hub project-rename "新名字" [--文件夹] -p 项目 --by 用户   改名（--文件夹 = 项目文件夹也改名）。只有用户能做
  hub project-delete -p 项目 --by 用户          从台账删除：只删台账（_hub），项目里的文件都不动；台账先挪到 .hub\已删除\，能恢复。只有用户能做
  hub project-restore [编号] --by 用户           列出 / 恢复删掉的台账
项目反馈待办（甲方对这个项目的反馈，和「报告问题」不是一回事；先读 PROTOCOL-项目反馈.md）
  hub fb add [截图或视频…] --文字 "…" [--文字文件 聊天.txt] [--渠道 微信] [--谁 …] [--链接 …] -p 项目 --by …   原样记一条原话（附件复制进项目）
  hub fb [list] [F003] -p 项目                 每轮一行 / 一轮的原话（附件完整路径）和待办
  hub fb plan F003 --文件 清单.md -p 项目 --by …   整理成待办（每行「- 要改什么 | 出处 1,3 | 推翻 F002-3」）  |  hub fb todo F003 "…" [--出处 1] [--关系 细化:F001-2]
  hub fb show F003-2 -p 项目                   一条待办的交接（原话摘录、截图路径、用户的修改建议）  |  hub fb show F003  这一轮待做的全部
  hub fb done F003-2 [--版本 V012] [--说明 …] -p 项目 --by …   标「改好了」（登记版本时 --解决 F003-2 会自动标）；勾完成只有用户
  hub fb new [--标题 …] -p 项目 --by …          开新一轮：只在用户说开时  |  hub fb edit / move / withdraw / req / summary（见 PROTOCOL-项目反馈.md）
经验与收尾（收尾先读 PROTOCOL-收尾.md）
  hub exp "一句话" --类 好用|坑|流程 [--卡 V007] [--软件 AE] -p 项目 --by …   随手记一条经验  |  hub exp list -p 项目
  hub retro -p 项目                           汇总复盘素材（_hub/收尾/复盘素材.md）：照它写复盘、挑 skill 候选；做到一半也能用
  hub cross [list] | new "主题" --项目 A,B,C [--说明 …] | add / remove "主题" --项目 D | build "主题" | show "主题"  --by …
                                             跨项目总结：几个同类项目一起提炼骨架、流程、路由类 skill（候选、写、done 都加 --主题 "主题" 代替 -p）
                                             跨项目的候选只提 --类型 骨架|流程|路由|规律，并带 --查重 "最像的 skill：差在哪"（工具算的最像的没点名就拒收）
  hub lib find 关键词…                         在通用素材库里找素材（按总索引：包名、一句话、关键词、说明、文件名）
  hub lib todo | prep "<包>" | done "<包>" --by …   新放进库的包做说明和预览（PROTOCOL-到货.md「通用素材库」）；hub lib index 重建总索引
  hub find 关键词… [-p 项目]                   在以前所有项目里搜：经验、交班的坑、存的案例、复盘，加上已有 skill 和总 skill 的参考页
  hub skill propose --名称 英文名 --标题 中文 --说明 "做什么、什么时候用" --来源 E002,H003 --范围 通用|领域|专项
                    [--改进 已有名 | --并入 总skill名 | --去向 案例] -p 项目 --by …
                                             提候选。去向：独立 skill（默认）/ 并进总 skill 当一页参考 / 存成案例（不进 skill 列表）
  hub skill list -p 项目  |  hub skill find 关键词（查已有的 skill）  |  hub skill where（skill 放在哪）
  hub skill write K001 -p 项目 --by …          用户选了去向才能写：新的建骨架，改进先备份原件，并入写一页参考，案例写进 _hub/收尾/案例/
  hub skill done K001 -p 项目 --by …           写完检查并记下  |  hub skill drop K001 -p 项目 --by …（撤回还没选的）
  hub skill pick K001 skill|并入|案例|不要 [--并入 总skill名] -p 项目 --by 用户   选去向（只有用户；平时在看板上选）
  hub final plan -p 项目 [--到 <包文件夹>]        打包终版：按台账写打包方案初稿（_hub/收尾/打包方案.md），agent 按格式、文件、引用改，用户确认后再打包
  hub final check <包文件夹> -p 项目 [--找 <文件夹>]  打包后：查包里的工程还有没有写着原项目、通用素材库位置的路径
本地设置
  hub setup [<项目文件夹>] [--技能位置 <文件夹>] [--技能规矩 <文件>] [--素材库 <文件夹>]
                                             这台电脑自己的设置（不分享）：放协作项目的文件夹、skill 放在哪（多个 agent 共用就填约定的共享位置）、
                                             写 skill 前要读的规矩文件（可不填）、通用素材库；不带参数 = 看现在的设置
通用素材库（项目外、多项目共用；规矩在库里的 分类手册.md）
  hub lib                                     建好 / 查看通用素材库的目录   |  hub lib reindex  直接往库里拷了东西后重建指纹（认重复用）
  hub intake … -p 通用素材库                    往库里加东西也走临时存储区：出方案 → check 自检入库
工具维护（先读 README.md）
  hub issue "现象" [-p 项目] --by …  |  hub issue list  |  hub issue claim P003 --by …
  hub issue fix P003 --验证 "…" --by …  |  hub issue wontfix P003 --note "…" --by …
  hub selftest                                自检（修完工具必须全过）
  hub maint on --by … [--说明 …]  |  hub maint off --by …   装新版本前后标「维护中 / 空闲」：维护中时别的 agent 的命令和看板会等装完再跑（最多 3 分钟，超过 15 分钟的标记作废）
  hub save-version "说明" --by …              存一份能用的版本   |  hub versions  |  hub rollback [版本]
  hub serve [--open]                          启动看板`;

// 仅 new V 的建卡前校验失败返回 65，供 Desk 安全地清理本次复制件。
let validatingVersion = false;
async function main() {
  const [command, ...rest] = process.argv.slice(2);
  const { pos, opt } = parseArgs(rest);
  let cmd = command;
  if (!cmd || cmd === 'help' || opt.help) { console.log(HELP); return; }
  if (cmd === 'req') {
    cmd = pos.shift();
    if (cmd === 'new') pos.unshift('R');
    else if (cmd === 'set' && /^R\d{3,}$/i.test(pos[0] || '')) pos[0] = pos[0].toUpperCase();
    else throw new Error('用法：hub req new --标题 … 或 hub req set R012 上级=R003 镜头=sc08 对象=…');
  }
  const P = () => S.openProject(opt.p);
  switch (cmd) {
    case 'anchor': {
      const p=P(),G=await import('./goal-state.mjs'),A=await import('./goal-review.mjs');
      const [sub]=pos;
      if(sub&&sub!=='show') throw Error('防偏移已停用，历史可用 hub anchor show 查看');
      const v=A.goalView(p,S.listCards(p));out(opt,v,[...G.goalLines(p),...v.关系.filter(r=>r.状态==='待用户确认').map(r=>r.卡+' 指纹 '+r.指纹),...v.审核.map(r=>r.版本+' · r'+r.修订+' · '+(r.结论||r.状态)+' '+(r.差距||r.错误||''))].join('\n'));break;
    }
    case 'setup': {
      let did = false;
      if (pos[0]) { console.log(`已设置这台电脑的项目文件夹：${S.setCollabRoot(pos.join(' '))}`); did = true; }
      if (opt.技能位置 !== undefined || opt.技能规矩 !== undefined) { const r = S.setSkillsRoot(opt.技能位置, opt.技能规矩); console.log(`skill 放在：${r.技能位置 || '（没定）'}${r.技能规矩 ? `｜写之前读：${r.技能规矩}` : ''}`); did = true; }
      if (opt.素材库 !== undefined) { console.log(`通用素材库：${S.setLibraryRoot(opt.素材库)}`); did = true; }
      if (!did) console.log([`这台电脑的设置（${S.LOCAL_FILE()}）：`, `- 项目文件夹：${S.collabRoot() || '（还没设置）'}`, `- 通用素材库：${S.libraryRoot() || '（还没设置）'}`, `- skill 放在：${S.skillsRoot() || '（还没定：收尾写 skill 前要问用户）'}`, `- 写 skill 前要读的规矩：${S.skillsRules() || '（没有）'}`, `- 本机说明：${fs.existsSync(S.LOCAL_NOTE()) ? S.LOCAL_NOTE() + '（这台电脑自己的约定，动手前先读）' : '（没有）'}`, '设置：hub setup <项目文件夹> [--技能位置 <文件夹>] [--技能规矩 <文件>] [--素材库 <文件夹>]'].join('\n'));
      break;
    }
    case 'find': case '搜': {
      const q = pos.join(' ').trim(); if (!q) throw new Error('要写搜什么：hub find AE 相机 胶片偏移');
      const { findEverything } = await import('./find.mjs');
      const hits = findEverything(q, { project: opt.p ? P() : null, limit: +opt.条 || 20 });
      out(opt, hits, hits.length ? [`找到 ${hits.length} 条（按相关排；要细节打开「位置」那个文件，或按编号 hub show）：`, ...hits.map(h => `- [${h.类}] ${h.项目 ? h.项目 + ' ' : ''}${h.编号}${h.标题 && h.类 !== '复盘' ? '「' + h.标题 + '」' : ''}：${h.摘录}\n  ${h.位置}`)].join('\n') : `以前的项目和 skill 里都没搜到「${q}」。换几个词再试（软件名、现象、报错里的字）`);
      break;
    }
    case 'exp': case '经验': {
      const E = await import('./exp.mjs');
      const p = P();
      if (!pos.length || (pos[0] === 'list' && pos.length === 1)) {
        const es = E.listExp(p); const pits = E.handoffPits(p);
        const lines = es.map(e => `${e.id}｜${e.类}｜${e.by}${e.卡.length ? '｜' + e.卡.join(',') : ''}${e.软件.length ? '｜' + e.软件.join(',') : ''}｜${e.内容}`);
        if (pits.length) lines.push(`（交班卡里还写了 ${pits.length} 条坑：hub retro 会一起汇总）`);
        out(opt, { 经验: es, 交班坑: pits }, lines.join('\n') || '还没记过经验。记一条：hub exp "一句话" --类 坑 -p 项目 --by 你');
        break;
      }
      const by = needBy(opt);
      if(pos[0]==='pin'){console.log(E.pinExperience(p,pos[1],pos.slice(2).join(','),by).join('、'));break;}
      const r = E.addExp(p, { 内容: pos.join(' '), 类: opt.类 || '好用', 卡: opt.卡 || '', 软件: opt.软件 || '' }, by);
      warnAll(r.warnings); out(opt, r.entry, `${r.entry.id} 已记下（${r.entry.类}）`);
      break;
    }
    case 'retro': {
      const R = await import('./retro.mjs');
      const p = P(); const r = R.buildRetro(p); const st = r.stats;
      out(opt, { file: r.file, ...st }, [`复盘素材：${r.file}`, `经验 ${st.经验}、交班的坑 ${st.交班坑}、desk 软件坑 ${st.软件坑 ?? 0}、决定 ${st.决定}、反复出现 ${st.重复 + st.跨项目} 处、已有 skill ${st.已有skill}、候选 ${st.候选}`, '下一步：读这份素材，写复盘到 _hub/收尾/复盘.md，再按素材最后「接下来」一节挑 skill 候选（hub skill propose）。'].join('\n'));
      break;
    }
    case 'skill': {
      const R = await import('./retro.mjs');
      const sub = pos[0] || 'list';
      if (sub === 'where') { out(opt, { 技能位置: S.skillsRoot(), 技能规矩: S.skillsRules() }, S.skillsRoot() ? `skill 放在：${S.skillsRoot()}（${R.listSkills().length} 个）${S.skillsRules() ? `\n写之前先读：${S.skillsRules()}` : ''}` : '这台电脑还没定 skill 放在哪：问用户，让他在看板「经验 · 收尾」里设，或 hub setup --技能位置 <文件夹完整路径>'); break; }
      if (sub === 'find' || sub === 'existing') {
        if (!S.skillsRoot()) throw new Error('这台电脑还没定 skill 放在哪（hub skill where）');
        const q = pos.slice(1).join(' ');
        const ks = q ? R.findSkills(q, { limit: 12 }) : R.listSkills();
        out(opt, ks, ks.map(k => `- ${k.folder}${k.相似 != null ? `（${Math.round(k.相似 * 100)}%）` : ''}：${String(k.description).slice(0, 120)}`).join('\n') || `没找到和「${q}」相近的 skill`);
        break;
      }

      const p = opt.主题 ? (await import('./cross.mjs')).themeAt(String(opt.主题)) : P();
      const kid = String(pos.slice(1).find(x => /^K\d+$/i.test(x)) || opt.改 || '').toUpperCase();
      const needK = () => { if (!kid) throw new Error(`要写候选编号：hub skill ${sub} K001 -p 项目`); return kid; };
      if (sub === 'list') {
        const cs = R.listCandidates(p);
        out(opt, cs, cs.map(c => `${c.id}｜${c.状态}｜${c.名称}「${c.标题}」｜${c.类型 ? c.类型 + '｜' : ''}${c.范围 || '没写范围'}｜${c.改进 ? '改进 ' + c.改进 : R.DEST_NAME[R.destOf(c)]}${R.destOf(c) === '并入' ? ' ' + c.伞 : ''}${c.复用 ? `｜别的项目出现过 ${c.复用.项目数} 个` : ''}｜依据 ${[].concat(c.来源 || []).join(',')}${c.路径 ? '｜' + c.路径 : ''}`).join('\n') || '还没有 skill 候选（hub retro 汇总素材后用 hub skill propose 提）');
        break;
      }
      const by = needBy(opt);
      if (sub === 'propose') {
        const r = R.proposeSkill(p, { id: kid, 名称: opt.名称, 标题: opt.标题, 说明: opt.说明, 来源: opt.来源, 改进: opt.改进, 去向: opt.去向, 并入: opt.并入, 范围: opt.范围, 类型: opt.类型, 查重: opt.查重 }, by);
        const c = r.cand; const d = c.改进 ? `补进 ${c.改进}` : `${R.DEST_NAME[R.destOf(c)]}${c.伞 ? ' ' + c.伞 : ''}`;
        warnAll(r.warnings); out(opt, c, p.cross ? `${c.id} 候选已${kid ? '更新' : '提出'}：${c.名称}「${c.标题}」｜${c.类型}｜${c.范围}｜建议${d}｜来自 ${c.复用?.项目数 || 0} 个项目。告诉用户去 desk 的「跨项目总结」（台账页签或工具页签）选去向，选了再 hub skill write ${c.id} --主题 "${p.name}"` : `${c.id} 候选已${kid ? '更新' : '提出'}：${c.名称}「${c.标题}」｜${c.范围}｜建议${d}｜别的项目出现过 ${c.复用?.项目数 || 0} 个。告诉用户去 desk 群的「台账 → 复盘候选」选去向，选了再 hub skill write ${c.id}`);
        break;
      }
      if (sub === 'pick') { const c = R.pickCandidate(p, needK(), pos.slice(1).find(x => !/^K\d+$/i.test(x)) || opt.选, by, { 伞: opt.并入 || opt.伞 || '' }); console.log(`${c.id}：${c.状态}${c.状态 === '要' ? `（${c.改进 ? '补进 ' + c.改进 : R.DEST_NAME[R.destOf(c)]}${R.destOf(c) === '并入' ? ' ' + c.伞 : ''}）` : ''}`); break; }
      if (sub === 'drop') { const c = R.dropCandidate(p, needK(), by); console.log(`${c.id} 已撤回`); break; }
      if (sub === 'write') { const r = R.writeSkill(p, needK(), by); out(opt, { file: r.file, backup: r.backup, rules: r.rules }, r.text); break; }
      if (sub === 'done') { const r = R.finishSkill(p, needK(), by, { 说明: opt.说明 || '' }); warnAll(r.warnings); console.log(`${r.cand.id} 已写完：${r.cand.路径}`); break; }
      throw new Error(`hub skill 没有「${sub}」：list / propose / pick / drop / write / done / find / where`);
    }
    case 'expert': case '专家': {
      const E = await import('./expert.mjs'); const sub = pos[0] || 'list'; const nm = String(pos[1] || opt.名字 || '').trim();
      const needName = () => { if (!nm) throw new Error(`要写专家名字：hub expert ${sub} "示例建模师"`); return nm; };
      if (sub === 'list' || sub === '列表') { out(opt, E.expertList(), E.listText()); break; }
      if (sub === 'show' || sub === '看') { if (opt.版) { console.log(E.oldRevision(needName(), opt.版)); break; } if (opt.json) { out(opt, E.expertView(needName())); break; } console.log(E.showText(needName())); break; }
      if (sub === 'new' || sub === '建') {
        const by = needBy(opt); const r = E.newExpert(needName(), opt, by, opt.用户同意, opt.p ? P() : null); warnAll(r.warnings);
        console.log(`建好了专家「${r.ex.名字}」（试用，第 1 版）：${r.ex.file}\n派活时 --给 "${r.ex.名字}" --依据 "匹配理由"；登记中台直接匹配与派活。状态（试用 / 在用 / 停用）只有用户能在看板「专家」里改。`);
        break;
      }
      if (sub === 'edit' || sub === '改') {
        const by = needBy(opt); const r = E.editExpert(needName(), opt, by, opt.用户同意); warnAll(r.warnings);
        console.log(`专家「${r.ex.名字}」改了 ${r.changed.join('、')}，现在是第 ${r.ex.修订} 版（旧版存着）。之后派的包按新版算；已经在做的包照旧。`);
        break;
      }
      if (sub === '状态' || sub === 'status') {
        const by = needBy(opt); const st = pos[2] || opt.状态 || ''; const r = E.setExpertStatus(needName(), st, by);
        console.log(r.same ? `「${r.ex.名字}」本来就是${st}` : `「${r.ex.名字}」现在「${st}」：${E.EXPERT_STATUS_NOTE[st]}`);
        break;
      }
      if (!['list', 'show', 'new', 'edit'].includes(sub) && E.archiveOf(sub)) { console.log(E.showText(sub)); break; }
      throw new Error('hub expert [list] | show "名字" [--版 N] | new "名字" --执行端 Codex --适合 … [--不做 …] --技能 a,b --软件 C4D --规矩 "…\\n…" --验收 "…\\n…" --原因 … --用户同意 "…" --by 你 | edit "名字" [要改的字段] --原因 … --用户同意 "…" --by 你 | 状态 "名字" 试用|在用|停用 --by 用户');
    }
    case 'cross': case '跨项目': {
      const X = await import('./cross.mjs'); const R = await import('./retro.mjs');
      const sub = pos[0] || 'list'; const nm = pos[1] || opt.主题 || '';
      const needName = () => { if (!nm) throw new Error(`要写主题名：hub cross ${sub} "三维项目流程"`); return nm; };
      if (sub === 'list') { const ts = X.listThemes(); out(opt, ts, ts.map(t => `${t.名称}｜${t.项目数} 个项目｜${t.轮次 ? `第 ${t.轮次} 轮 ${String(t.上次).slice(0, 16)}` : '还没总结过'}${t.待选 ? `｜${t.待选} 个候选等用户选` : ''}${t.要写 ? `｜${t.要写} 个等写` : ''}`).join('\n') || '还没有跨项目总结主题。用户要把几个同类项目一起总结时：hub cross new "主题" --项目 A,B,C --by 你'); break; }
      if (sub === 'show') {
        const t = X.themeAt(needName()); const cs = R.listCandidates(t);
        out(opt, X.crossInfo(nm), [`跨项目总结「${t.名称}」：${t.root}`, t.说明 ? `说明：${t.说明}` : '', '项目（依据里用别名：P1:E002）：',
          ...t.项目.map(x => `- ${x.别名} ${x.名称}（${x.文件夹}${x.移出 ? `，${String(x.移出).slice(0, 10)} 移出` : ''}${x.在 ? '' : '，找不到了'}）`),
          `轮次：${t.轮次.length ? t.轮次.map(r => `第 ${r.n} 轮 ${String(r.时间).slice(0, 16)}`).join('；') : '还没总结过（hub cross build）'}`,
          ...cs.map(c => `${c.id}｜${c.状态}｜${c.名称}「${c.标题}」｜${c.改进 ? '改进 ' + c.改进 : R.DEST_NAME[R.destOf(c)]}${R.destOf(c) === '并入' ? ' ' + c.伞 : ''}｜依据 ${[].concat(c.来源 || []).join(',')}`)].filter(Boolean).join('\n'));
        break;
      }
      const by = needBy(opt);
      if (sub === 'new') { const t = X.newTheme(needName(), { 项目: opt.项目 || '', 说明: opt.说明 || '' }, by); out(opt, { name: t.name, 文件夹: t.root }, `建好跨项目总结「${t.名称}」：${t.项目.map(x => `${x.别名} ${x.名称}`).join('、')}\n文件夹：${t.root}\n下一步：hub cross build "${t.name}" --by ${by} 生成素材`); break; }
      if (sub === 'add' || sub === 'remove') { const r = X.editTheme(needName(), sub === 'add' ? { 加: opt.项目 || '' } : { 减: opt.项目 || '' }, by); console.log(sub === 'add' ? `加进来了：${r.added.join('、') || '（都已经在里面）'}` : `移出了：${r.removed.join('、') || '（本来就不在）'}（别名留着，以前的依据还查得到）`); break; }
      if (sub === 'edit') { X.editTheme(needName(), { 说明: opt.说明 ?? null }, by); console.log('已更新'); break; }
      if (sub === 'build' || sub === '素材') {
        const r = X.buildCross(needName(), by); const st = r.stats;
        out(opt, { file: r.file, 轮: r.轮, ...st }, [`跨项目总结素材（第 ${r.轮} 轮${r.新一轮 ? '' : '，今天已经生成过，更新了这一轮'}）：${r.file}`, `${st.项目} 个项目、经验和坑 ${st.经验} 条、两个以上项目都碰上的 ${st.反复} 组、提炼过的 skill ${st.提炼过} 个、这个主题的候选 ${st.候选} 个`, '下一步：读这份素材，按最后「接下来」写 总结.md、提候选（hub skill propose … --主题），然后告诉用户去 desk 的「跨项目总结」选去向。'].join('\n'));
        break;
      }
      throw new Error(`hub cross 没有「${sub}」：list / new / add / remove / edit / build / show`);
    }
    case 'lib': {
      const L = await import('./library.mjs');
      if (pos[0] === 'reindex') { const I = await import('./intake.mjs'); console.log(`重建了通用素材库的指纹：${I.reindexLibrary()} 个包/文件`); break; }

      const X = await import('./libindex.mjs');
      const sz = n => fmtSize(n);
      if (pos[0] === 'find' || pos[0] === '找') {
        const q = pos.slice(1).join(' ').trim(); if (!q) throw new Error('要写找什么：hub lib find 污迹 划痕');
        const hs = X.findInLibrary(q, { limit: +opt.条 || 8 });
        out(opt, hs, hs.length ? [`通用素材库里找到 ${hs.length} 个（先读说明、看拼图，别逐个打开原图；工程里引用原文件）：`, ...hs.map(h => [`- ${h.包}${h.散件 ? '（散件）' : ''}${h.状态 === '待做' ? '（还没做说明 / 预览）' : ''}：${h.一句话 || '—'}`, h.说明 ? `  说明：${h.说明}` : '', h.预览.length ? `  拼图：${h.预览.join('；')}` : '', h.文件.length ? `  对上的文件：${h.文件.join('、')}` : ''].filter(Boolean).join('\n'))].join('\n') : `通用素材库里没找到「${q}」。换几个词（中英文都试试），或者看总索引：${X.readLibIndex()?.root || ''}\\${X.INDEX_MD}`);
        break;
      }
      if (pos[0] === 'index' || pos[0] === '索引') { const r = X.buildLibIndex({ by: opt.by || '工具' }); out(opt, { 文件: r.文件, 包: r.包.length, 待做: r.待做.length }, `总索引：${r.文件}（${r.包.filter(p => !p.散件).length} 个包，${r.待做.length} 个还没做说明和预览${r.待做.length ? '：hub lib todo' : ''}）`); break; }
      if (pos[0] === 'todo' || pos[0] === '待做') {
        const r = X.buildLibIndex({ by: opt.by || '工具' });
        out(opt, r.待做, r.待做.length ? [`还没做说明和预览的包（${r.待做.length}）：`, ...r.待做.map(p => `- ${p.rel}：${p.文件数} 个文件 ${sz(p.大小)}｜缺：${p.缺.join('、')}${p.新到 ? `｜${String(p.新到.时间).slice(0, 10)} 新到` : ''}`), '', '每个包：hub lib prep "<包>" --by 你 → 做预览、写说明 → hub lib done "<包>" --by 你'].join('\n') : '库里的包都做好说明和预览了');
        break;
      }
      if (pos[0] === 'prep' || pos[0] === 'done') {
        const by = needBy(opt); const ref = pos.slice(1).join(' ') || opt.包 || '';
        if (pos[0] === 'prep') { const r = X.prepPackage(ref, by); out(opt, r, r.text); }
        else { const r = X.finishPackage(ref, by); out(opt, r, `${r.包} 做好了，总索引已更新：${r.总索引}${r.还没做 ? `（库里还有 ${r.还没做} 个包没做：hub lib todo）` : ''}`); }
        break;
      }
      const p = L.ensureLibrary(); if (!p) throw new Error('还没设置项目文件夹：hub setup <文件夹>');
      const o = L.libraryOverview();
      console.log([`通用素材库：${o.root}（规矩见 分类手册.md；往库里加东西：扔进 ${o.root}\\_临时存储，再 hub intake -p 通用素材库）`, ...o.分类.map(c => `- ${c.名称}：${c.小类.map(x => `${x.名称}${x.项 ? `(${x.项})` : ''}`).join(' / ')}${c.散放 ? `；散放 ${c.散放} 个` : ''}`)].join('\n'));
      break;
    }
    case 'list': {
      if (!S.isConfigured()) throw new Error('这台电脑还没设置项目文件夹：在看板里选，或 hub setup <文件夹完整路径>');
      const r = S.listProjects();
      const fmt = x => `- ${x.folder}${x.name !== x.folder ? '（' + x.name + '）' : ''}｜${x.updated}${x.建议 ? `｜有建议：${x.建议}` : ''}`;
      const lines = [`协作根：${S.collabRoot()}`];
      for (const st of PROJECT_STATUSES) {
        const ps = r.projects.filter(x => !x.sample && x.status === st);
        if (!ps.length) continue;
        if (st === '已归档' && !opt.all) { lines.push(`${st}（${ps.length}）：${ps.map(x => x.folder).join('、')}`); continue; }
        lines.push(`${st}（${ps.length}）${st === '进行中' ? '' : '：没有用户明确要求就别动'}`, ...ps.map(fmt));
      }
      const sm = r.projects.filter(x => x.sample);
      if (sm.length) lines.push(`示例（只读）：${sm.map(x => x.folder).join('、')}`);
      if (r.others.length) lines.push(`没接入的文件夹：${r.others.map(o => o.name).join('、')}`);
      out(opt, r, lines.join('\n'));
      break;
    }
    case 'project-status': {
      const by = needBy(opt); const st = pos[0];
      if (!st) throw new Error(`hub project-status <${PROJECT_STATUSES.join('|')}> -p 项目 --by …`);
      const r = S.setProjectStatus(P(), st, by, opt.why || '');
      out(opt, r, r.建议 ? `项目状态只有用户能定：已记为建议「${r.建议}」（现在仍是「${r.status}」，用户在看板上点一下就能采纳）` : [`项目状态：${r.status}`, ...r.warnings.map(w => `注意：${w}`)].join('\n'));
      break;
    }
    case 'project-rename': case 'project-delete': case 'project-restore': {
      const M = await import('./manage.mjs');
      if (cmd === 'project-restore') {
        if (!pos[0]) { const ds = M.listDeleted(); out(opt, ds, ds.map(d => `${d.id}｜${d.名称}｜${d.删除} 删除｜${fmtSize(d.大小)}｜${d.可恢复 ? '可以恢复' : d.为什么不能}`).join('\n') || '没有删掉的台账'); break; }
        const r = M.restoreDeleted(pos[0], needBy(opt)); console.log(`已恢复「${r.名称}」：${r.root}`); break;
      }
      const by = needBy(opt); const p = P();
      if (cmd === 'project-rename') { const r = M.renameProject(p, { 名称: pos.join(' '), 改文件夹: !!opt.文件夹 }, by); warnAll(r.warnings); console.log(`已改名：${r.名称}（文件夹：${r.root}）`); break; }
      const r = M.deleteProject(p, by);
      console.log(`已从台账删除「${r.项目}」。项目文件夹里的工程、素材、渲染都没动。\n台账（${fmtSize(r.大小)}，其中工程历史 ${fmtSize(r.历史)}）挪到了：${r.去处}\n要恢复：hub project-restore；确定不要了，自己删掉那个文件夹才会释放空间。`);
      break;
    }
    case 'init': {
      const by = needBy(opt); const name = pos[0]; if (!name) throw new Error('项目名？hub init 项目名 --by 用户');
      if (/^[._]|[. ]$/.test(name)) throw new Error('项目名称不能以点或下划线开头，也不能以点或空格结尾');
      const root = path.join(S.collabRoot(), name.replace(/[\\/:*?"<>|]/g, '_'));
      const p = S.initProject(root, { 名称: name, 规格: opt.规格 || '', 一句话: opt.一句话 || '', by });
      scanProject(p, { by }); rollup(p);
      out(opt, { root }, `已建项目：${root}\n下一步：hub line <线名> -p "${name}" --by ${by}`);
      break;
    }
    case 'adopt': {
      const by = needBy(opt); const dir = pos[0]; if (!dir) throw new Error('hub adopt <文件夹路径> --by 用户');
      const p = S.initProject(path.resolve(dir), { 名称: path.basename(dir), by });
      const r = scanProject(p, { by }); rollup(p);
      const plan = tidyPlan(p);
      out(opt, { root: p.root, files: r.数量, tidy: plan.length }, `已接入：${p.root}（建了基线 ${r.数量} 个文件，没有移动任何东西）${plan.length ? `\n发现 ${plan.length} 组像"同一工程的多个备份"，可以用 hub tidy -p "${p.name}" 查看` : ''}`);
      break;
    }
    case 'line': {
      const by = needBy(opt); const p = P();
      if (pos[0] === 'set') {
        const [ , target, assignment] = pos;
        const value = /^镜头[=＝](.*)$/.exec(assignment || '')?.[1] ?? opt.镜头;
        if (!target || value === undefined || pos.length > 3 || (assignment && !/^镜头[=＝]/.test(assignment))) {
          throw new Error('用法：hub line set L03 镜头=sc01,sc08（镜头= 清空）');
        }
        const { editLine } = await import('./lines.mjs');
        const result = editLine(p, S.resolveLine(p, target), { 镜头: value }, by);
        rollup(p); warnAll(result.warnings);
        out(opt, { id: result.card.id, 镜头: result.card.fields.镜头 || [], warnings: result.warnings }, `${result.card.id} 服务镜头：${(result.card.fields.镜头 || []).join('、') || '未登记'}`);
        break;
      }
      const l = S.createLine(p, { 名称: pos[0], 路径: opt.路径, 上游: opt.上游 ? splitList(opt.上游).map(x => S.resolveLine(p, x)) : [], 镜头: opt.镜头, 目标: opt.目标, by });
      rollup(p); out(opt, { id: l.id }, `${l.id} ${l.fields.名称}`);
      break;
    }
    case 'line-edit': {
      const by = needBy(opt); const p = P(); const L = await import('./lines.mjs');
      if (!pos[0]) throw new Error('要写线的编号：hub line-edit L03 --名称 … -p 项目 --by 你');
      const r = L.editLine(p, S.resolveLine(p, pos[0]), { 名称: opt.名称, 目标: opt.目标, 路径: opt.路径, 状态: opt.状态, 镜头: opt.镜头 }, by);
      warnAll(r.warnings); rollup(p); out(opt, { id: r.card.id, warnings: r.warnings }, `${r.card.id} ${r.card.fields.名称}：已改`);
      break;
    }
    case 'line-spec': case '审阅规格': {
      const p = P(); const L = await import('./lines.mjs');
      if (!pos[0]) throw new Error('要写线的编号：hub line-spec L03 [-p 项目]');
      const id = S.resolveLine(p, pos[0]); const text = opt.规格 != null ? String(opt.规格) : pos.slice(1).join(' ');
      if (!text.trim()) { const s = L.reviewSpec(p, id); out(opt, { id, 审阅规格: s }, s ? `${id} 的审阅规格：${s}` : `${id} 还没有审阅规格（这条线第一次出片时由出片的 agent 写）`); break; }
      const r = L.setReviewSpec(p, id, text, { 原话: opt.原话 }, needBy(opt));
      rollup(p); out(opt, { id, changed: r.changed }, r.changed ? `${id} 的审阅规格已${r.first ? '写好' : '改好'}，这条线下一版起照新的出` : `${id} 的审阅规格没变`);
      break;
    }
    case 'asset-history': {
      const AS = await import('./asset-history.mjs');
      const p = P(); const [sub, file, version] = pos;
      if (!sub) { const rows = AS.assetView(p); out(opt, rows, rows.map(r => `${r.路径}｜${r.锁定 ? '已锁定' : '跟随更新'}｜现行 ${r.当前 || '原版'}｜历史 ${r.版本.map(x => x.版本).join('、')}`).join('\n') || '暂无素材历史'); break; }
      if (!file || !['restore', 'lock', 'unlock'].includes(sub)) throw new Error('请用 asset-history lock|unlock <素材路径> 或 restore <素材路径> <版号>');
      const by = needBy(opt);
      if (sub === 'restore') {
        const restored = AS.restoreAsset(p, file, version, by);
        if (restored) { markRegistered(p, [file]); refreshIndex(p, [file]); }
        out(opt, restored, restored?.文本 || '原位已经是这个版本');
      } else {
        const row = AS.setAssetLock(p, file, sub === 'lock', by); out(opt, row, `${file} ${row.锁定 ? '已锁定' : '已解除锁定'}`);
      }
      break;
    }
    case 'client-event': {
      const p = P(); const vid = String(pos[0] || '').toUpperCase();
      if (!vid) throw new Error('请指定版本号，例如 V007');
      const CE = await import('./client-events.mjs');
      const v = S.readCard(p, vid);
      if (!pos[1]) { const events = CE.clientEvents(v); out(opt, events, events.map(e => `${e.id} ${e.time} ${e.kind} ${e.scope.join('、')}：${e.text}${e.ref ? `（${e.ref}）` : ''}`).join('\n') || `${vid} 暂无甲方事件`); break; }
      const event = CE.recordClientEvent(p, vid, pos[1], opt, needBy(opt));
      rollup(p); out(opt, event, `${vid} ${event.id} ${event.kind} 已登记`); break;
    }
    case 'verdict': case '代记': {
      const by = needBy(opt); const p = P(); const VD = await import('./verdict.mjs');
      if (!pos[0] || !pos[1]) throw new Error('hub verdict V007 认可|需修改 --原话 "用户在聊天里说的那句" -p 项目 --by 中台');
      const r = VD.recordVerdict(p, pos[0], pos[1], { 原话: opt.原话 }, by);
      warnAll(r.warnings);
      out(opt, r, `${r.id} 记为用户「${r.state}」${r.验收.length ? `；随版验收 ${r.验收.join('、')}` : ''}${r.收起.length ? `；${r.收起.join('、')} 归为过版` : ''}${r.state === '需修改' ? '。要改什么照用户原话开需求或返工' : ''}`);
      break;
    }
    case 'line-delete': {
      const by = needBy(opt); const p = P(); const L = await import('./lines.mjs');
      if (!pos[0]) throw new Error('要写线的编号：hub line-delete L03 [--挪到 L02] -p 项目 --by 用户');
      const r = L.deleteLine(p, S.resolveLine(p, pos[0]), { 挪到: opt.挪到 ? S.resolveLine(p, opt.挪到) : '' }, by);
      rollup(p); out(opt, r, `已删除执行线 ${r.id} ${r.名称}：${r.卡.length} 张卡挪到${r.挪到 || '「未归线」'}，项目文件没动。线卡在 _hub/线/已删除/，hub line-restore ${r.id} 能恢复`);
      break;
    }
    case 'line-restore': {
      const p = P(); const L = await import('./lines.mjs');
      if (!pos[0]) { const ds = L.listDeletedLines(p); out(opt, ds, ds.map(d => `${d.id} ${d.名称}｜${d.删除} 删除｜当时挪走 ${d.卡数} 张卡到${d.挪到}`).join('\n') || '没有删掉的执行线'); break; }
      const r = L.restoreLine(p, pos[0], needBy(opt));
      rollup(p); out(opt, r, `已恢复执行线 ${r.id} ${r.名称}${r.卡.length ? `，${r.卡.length} 张卡挪回来` : ''}`);
      break;
    }
    case 'pointer': case '指令': {
      const p = P(); if (!pos[0]) throw new Error('要写编号：hub pointer V007 -p 项目');
      const { pointerLine } = await import('./brief.mjs');
      console.log(pointerLine(p, pos[0])); break;
    }
    case 'new': {
      validatingVersion = pos[0] === 'V';
      const by = needBy(opt); const p = P(); const letter = toLetter(pos[0]);
      if (letter === 'H') throw new Error('交班用 hub handoff');
      if (letter === 'F') throw new Error('项目反馈待办用 hub fb（开新一轮：hub fb new，只在用户说开时）');
      if (opt.来源清单 != null && letter !== 'V') throw new Error('--来源清单 用于登记版本');
      const sources = opt.来源清单 == null ? [] : JSON.parse(fs.readFileSync(String(opt.来源清单), 'utf8').replace(/^\uFEFF/, ''));
      delete opt.来源清单;

      const nextStep = opt.下一步 != null ? String(opt.下一步).replace(/\\n/g, '\n').trim() : ''; delete opt.下一步;
      const specOpt = opt.审阅规格 != null ? String(opt.审阅规格).replace(/\\n/g, '\n').trim() : ''; delete opt.审阅规格;
      if (letter !== 'V' && specOpt) throw new Error('--审阅规格 只在登记版本时用；改线的审阅规格用 hub line-spec');
      const { fields, sections } = fieldsAndSections(letter, opt, p);
      if (nextStep && letter === 'V') sections.遗留 = [sections.遗留, `下一步：${nextStep}`].filter(Boolean).join('\n');
      else if (nextStep && ['W', 'R'].includes(letter)) sections.进度 = `更新：${now()} ${by}\n下一步：${nextStep}`;
      if (pos[1] && !fields.标题) fields.标题 = pos.slice(1).join(' ');
      const warns = []; const after = [];
      if (letter === 'V' && fields.工作包) {
        fields.工作包 = String(fields.工作包).trim().toUpperCase();
        const w = S.tryReadCard(p, fields.工作包); if (!w || w.type !== 'W') throw new Error(`没有工作包 ${fields.工作包}`);
      } else if (letter === 'V' && !isUser(by)) {

        const mine = S.listCards(p, { type: 'W' }).filter(w => w.fields.状态 === '进行中' && w.fields.接手 === by);
        const sol = splitList(fields.解决 || '').map(x => String(x).toUpperCase());
        const hit = mine.length > 1 ? mine.filter(w => [].concat(w.fields.范围 || []).some(r => sol.includes(String(r).toUpperCase()))) : mine;
        if (hit.length === 1) fields.工作包 = hit[0].id;
        else if (mine.length > 1) warns.push(`你同时在做 ${mine.map(w => w.id).join('、')}，这一版没挂工作包：hub set <版本> 工作包=W..`);
      }
      if (letter === 'W' && sections.完成标准) warns.push(...normCriteria(sections.完成标准).warnings);
      if (letter === 'W' && fields.先定方向 != null && !['是', '否'].includes(String(fields.先定方向).trim())) throw new Error('先定方向 只能写 是 或 否');
      const LN = letter === 'V' ? await import('./lines.mjs') : null; let lineSpec = '';
      if (letter === 'V') {
        const stage = String(fields.阶段 ?? '').trim(); if (stage && stage !== '方向稿') throw new Error('--阶段 只能写「方向稿」（正式版不用写）'); if (stage) fields.阶段 = stage; else delete fields.阶段;
        if (stage && splitList(fields.解决 || '').length) throw new Error('方向稿不挂 --解决：它只定方向，需求等整版来解决');

        if (fields.备选 != null) {
          const g = String(fields.备选).trim(); if (!g || g === 'true') throw new Error('--备选 后面写组名（几版用同一个名字，比如 --备选 "片头配色"）');
          if (g.length > 30) throw new Error('备选组名短一点（30 个字以内）'); if (!fields.线) throw new Error('--备选 要和 --线 一起写：同一条线上同组名的几版才算一组');
          fields.备选 = g;
          const par = fields.基于 && S.tryReadCard(p, String(fields.基于).toUpperCase());
          if (par && String(par.fields.备选 || '').trim() === g && ['待审', '当前'].includes(par.fields.状态)) warns.push(`${par.id} 也在备选「${g}」里：写了 --基于 ${par.id} 就是替换它（${par.id} 会收为历史）。并列的备选别互相写 --基于`);
        }

        const wp = fields.工作包 && S.tryReadCard(p, fields.工作包);
        if (wp && wp.fields.先定方向 === '是' && !fields.阶段 && !isUser(by)) {
          const CK = await import('./check.mjs');
          const drafts = S.listCards(p, { type: 'V' }).filter(v => String(v.fields.工作包 || '').toUpperCase() === wp.id && v.fields.阶段 === '方向稿');
          if (!drafts.some(v => CK.userTook(v) || CK.lastUserReview(v) === '认可')) throw new Error(drafts.length
            ? `${wp.id} 要先定方向：方向稿 ${drafts.map(v => v.id).join('、')} 用户还没认可。等用户在审阅器点认可（或中台按用户原话 hub verdict ${drafts[drafts.length - 1].id} 认可 --原话 "…"）再出整版`
            : `${wp.id} 要先定方向：先出方向稿——2–3 张关键帧和参照（上一认可版 / 参考图）并排成一张图，hub new V … --工作包 ${wp.id} --阶段 方向稿；用户认可了方向再出整版`);
        }

        const ln = fields.线 && S.tryReadCard(p, String(fields.线).toUpperCase());
        if (ln && ln.type === 'L') {
          lineSpec = LN.reviewSpec(p, ln.id);
          if (!lineSpec && !specOpt && !isUser(by)) throw new Error(`${ln.id}「${ln.fields.名称}」还没有审阅规格：这是这条线第一次出片，先写一份，以后这条线每一版都照它准备给用户看的东西。\n加 --审阅规格 "看什么（成片 / 关键帧 / 局部特写）、格式和尺寸、哪几帧或哪段、跟哪版或哪张参考图并排对照"`);
          if (lineSpec && specOpt && specOpt !== lineSpec && !isUser(by)) throw new Error(`${ln.id} 已有审阅规格，执行人不能自己换（用户要换会跟中台说，中台用 hub line-spec 带原话改）。去掉 --审阅规格 再登记。现在的规格：${lineSpec}`);
          if (!lineSpec && specOpt && specOpt.length < 6) throw new Error('审阅规格写具体：看什么、格式尺寸、哪几帧、跟谁对照');
        }
      }
      validatingVersion = false;
      let c = S.createCard(p, letter, { fields, sections, sources, by });
      if (letter === 'V' && c.fields.线) {
        const ln = S.tryReadCard(p, String(c.fields.线).toUpperCase());
        if (ln && ln.type === 'L' && specOpt && (!lineSpec || isUser(by))) { LN.setReviewSpec(p, ln.id, specOpt, {}, by); lineSpec = specOpt; after.push(`${ln.id} 的审阅规格已写好（以后这条线每一版照它准备；用户要换会跟中台说）：${specOpt}`); }
        else if (lineSpec) after.push(`按 ${ln.id} 的审阅规格备齐给用户看的东西（预览 / 小样里要有）：${lineSpec}`);
      }
      if (letter === 'V' && c.fields.阶段 === '方向稿') after.push(`${c.id} 是方向稿：不送审，交回中台直接给用户看方向；用户认可了再出整版`);
      if (letter === 'V' && c.fields.备选) {
        const mates = S.listCards(p, { type: 'V' }).filter(v => v.id !== c.id && String(v.fields.备选 || '').trim() === c.fields.备选 && (v.fields.线 || '') === (c.fields.线 || '') && ['待审', '当前', '定稿'].includes(v.fields.状态));
        after.push(mates.length ? `备选「${c.fields.备选}」现在 ${[...mates.map(v => v.id), c.id].join('、')} 并排等用户选一版；用户认可了哪版，其余收为历史` : `备选「${c.fields.备选}」现在只有 ${c.id} 一版：同组的其他方案也带 --备选 "${c.fields.备选}" 登记，用户才会并排看到`);
      }
      if (letter === 'V') {
        const files = [].concat(c.fields.文件 || []);
        markRegistered(p, [...files, ...[].concat(c.fields.小样 || [])]);
        const a = archiveForVersion(p, c.id, files, by);
        warns.push(...a.warn);
        if (a.done.length) c = S.updateCard(p, c.id, { fields: { 存档: a.done } }, by).card;

        const fo = c.fields.阶段 === '方向稿' ? { warns: [], done: [], kept: [] } : foldOnRegister(p, c, by); warns.push(...fo.warns);
        if (fo.done.length) after.push(`同一工程的旧版本 ${fo.done.join('、')} 已归为过版（被 ${c.id} 替代），等用户看的只留 ${c.id}`);
        for (const k of fo.kept) after.push(`${k.id} 留着：${k.why}`);
        const par = c.fields.基于 && S.tryReadCard(p, c.fields.基于);
        if (par && c.fields.阶段 !== '方向稿' && ['当前', '待审'].includes(par.fields.状态) && ['当前', '待审'].includes(c.fields.状态)) {
          const r = S.updateCard(p, par.id, { fields: { 状态: '过版' }, note: `被 ${c.id} 替代` }, by); warns.push(...r.warnings);
        }

        const fbs = [].concat(c.fields.解决 || []).filter(x => FB_TID.test(String(x).toUpperCase()));
        if (fbs.length) { const FB = await import('./feedback.mjs'); const r = FB.fixedByVersion(p, fbs, c.id, by); warns.push(...r.warns); if (r.done.length) console.log(`项目反馈待办 ${r.done.join('、')} 标为「改好了」（${c.id}），等用户在看板上勾完成`); }
        for (const rid of [].concat(c.fields.解决 || []).filter(x => !FB_TID.test(String(x).toUpperCase()))) {
          const r = S.tryReadCard(p, rid);
          if (r && ['待做', '在做'].includes(r.fields.状态)) { const u = S.updateCard(p, rid, { fields: { 状态: '待审' }, note: `${c.id} 已处理，等用户看` }, by); warns.push(...u.warnings); }
        }
      }
      if (letter === 'V' && !isUser(by)) warns.push(...checkRenderPaths(p, [].concat(c.fields.小样 || [])));
      if (letter === 'V' && !isUser(by)) {

        const files = [].concat(c.fields.文件 || []);
        const { keyFile, normSummary } = await import('./aediff.mjs');
        for (const f of files.filter(x => /\.aepx?$/i.test(x))) { const sm = readJSON(keyFile(p, f), null); if (sm && sm.摘要) warns.push(...looseWarnings({ ae: aeLoose(p, normSummary(sm.摘要)) }, `${f}（按 ${sm.时间} 的对账）`)); }
        warns.push(...looseWarnings({ files: fileLoose(p, files) }));
      }
      if (letter === 'R' && !isUser(by)) {

        const mine = S.listCards(p, { type: 'W' }).filter(w => w.fields.状态 === '进行中' && w.fields.接手 === by);
        if (mine.length) warns.push(`你正在做 ${mine.map(w => w.id).join('、')}：这条要是用户提的就留着；要是你自己拆出来的步骤，写进工作包的进度（hub next ${mine[0].id} --做到 … --下一步 …），别一步一条需求——每条需求都要用户验收`);
      }
      if (letter === 'V' && c.fields.工作包) {
        const CK = await import('./check.mjs'); const w = S.tryReadCard(p, c.fields.工作包); const cr = CK.criteriaOf(w);
        const of = j => cr.filter(x => x.判 === j).map(x => x.n);
        if (!cr.length) after.push(`挂在工作包 ${c.fields.工作包}（它没写完成标准）`);
        else {
          after.push(`挂在工作包 ${c.fields.工作包}（完成标准 ${cr.length} 项）：`);
          if (of('脚本').length || of('自查').length || of('').length) after.push(`- ${[of('脚本').length ? `第 ${of('脚本').join('、')} 项跑脚本` : '', of('自查').length ? `第 ${of('自查').join('、')} 项自查` : '', of('').length ? `第 ${of('').join('、')} 项没写谁判（先自查）` : ''].filter(Boolean).join('，')}：查完逐项 hub check ${c.id} --项 … --结论 … --查了 … --没查 … -p "${p.root}" --by ${by}`);
          if (of('审核').length) after.push(w && w.fields.派出 ? `- 第 ${of('审核').join('、')} 项要独立审核：别自己审。这个包是中台派的，查完上面的就把 ${c.id} 交回中台，它来送审` : `- 第 ${of('审核').join('、')} 项要独立审核：别自己审。把这一行交给另一个会话（没有中台就发给用户）：\n  ${CK.reviewLine(p, c.id)}`);
          if (of('你').length) after.push(`- 第 ${of('你').join('、')} 项等用户看`);
        }
      }
      if (letter === 'V' && !isUser(by) && !/下一步/.test(sections.遗留 || '')) warns.push(`没写 --下一步：这一版之后还有活，就补一条 hub next <工作包或需求> --下一步 "…"（轻交班）；没有后续可以不管`);
      rollup(p); warnAll(warns);
      out(opt, { id: c.id, 存档: c.fields.存档 }, `${c.id} 已建：${c.fields.标题}${c.fields.存档 && c.fields.存档.length ? `\n工程存档：${c.fields.存档.join('、')}` : ''}${after.length ? `\n${after.join('\n')}` : ''}`);
      break;
    }
    case 'set': {
      const by = needBy(opt); const p = P(); const id = pos[0];
      const fields = {}; const sections = {};
      const T = TYPES[typeOf(id)];
      for (const kv of pos.slice(1)) {
        const i = kv.search(/[=＝]/); if (i < 0) throw new Error(`参数要写成 字段=值：${kv}`);
        const k = kv.slice(0, i); const v = kv.slice(i + 1);
        if (T && T.sections.includes(k)) sections[k] = v.replace(/\\n/g, '\n'); else fields[k] = k === '线' ? S.resolveLine(p, v) : v;
      }
      for (const [k, v] of Object.entries(opt)) if (!RESERVED.has(k)) { if (T && T.sections.includes(k)) sections[k] = String(v); else fields[k] = k === '线' ? S.resolveLine(p, v) : v; }
      const before = S.tryReadCard(p, id)?.fields.状态;
      const r = S.updateCard(p, id, { fields, sections, note: opt.note }, by);
      const after = afterVersionStatus(p, id, before, by); const info = statusInfo(after);
      rollup(p); warnAll([...r.warnings, ...after.warns]); out(opt, r.card.fields, `${id} 已更新${info ? `\n${info}` : ''}`);
      break;
    }
    case 'note': { const by = needBy(opt); const p = P(); S.noteCard(p, pos[0], pos.slice(1).join(' '), by); rollup(p); console.log(`${pos[0]} 已记录`); break; }
    case 'propose': {
      const by = needBy(opt); const p = P(); const [id, st] = pos;
      const r = S.updateCard(p, id, { fields: { 状态: st }, note: opt.note || '' }, by);
      rollup(p); warnAll(r.warnings.filter(w => !w.includes('已记为建议'))); console.log(`${id}：已提议「${st}」，会出现在用户的"等我处理"里`);
      break;
    }
    case 'show': { const p = P(); const c = S.readCard(p, pos[0]); console.log(fs.readFileSync(c.file, 'utf8')); break; }
    case 'pack': {
      const by = needBy(opt); const p = P(); await roundGuard(p, by, '拆包');
      const line = S.resolveLine(p, pos[0] || opt.线);
      const { fields, sections } = fieldsAndSections('W', { ...opt, 线: line }, p);
      if (opt.需求) { fields.范围 = splitList(opt.需求); delete fields.需求; }
      if (!fields.画面级别) fields.画面级别 = '文字';
      const HQ = await import('./hq.mjs');
      const newExpert = fields.派给 ? HQ.guardPackExpert(p, fields.派给, by, opt.用户同意) : false;
      const deps = splitList(fields.依赖 || '').map(x => String(x).toUpperCase());
      const missing = deps.filter(d => !/^W\d+$/.test(d) || !S.tryReadCard(p, d));
      const c = S.createCard(p, 'W', { fields, sections, by });
      if (opt.用户同意) S.updateCard(p, c.id, { note: `用户同意（拆包）：${String(opt.用户同意).replace(/\s+/g, ' ').slice(0, 120)}` }, by);
      if (newExpert) S.updateCard(p, c.id, { note: `用户同意（专家）：派给 ${fields.派给}` }, by);
      rollup(p);
      warnAll([...(sections.完成标准 ? normCriteria(sections.完成标准).warnings : [`没写完成标准：做到什么算完，一项一行、末尾写谁判（｜${JUDGES.join(' / ')}），见 PROTOCOL-检查.md；补：hub set ${c.id} 完成标准="…"`]), ...(missing.length ? [`依赖里的 ${missing.join('、')} 不是这个项目的工作包`] : [])]);
      out(opt, { id: c.id }, `${c.id} 工作包已建：${c.fields.标题}\n${handoffLine(p, c.id)}`);
      break;
    }
    case 'claim': {
      const by = needBy(opt); const p = P(); const id = pos[0];
      const w = S.readCard(p, id);
      const ws = [];
      ws.push(...S.updateCard(p, id, { fields: { 状态: '进行中', 接手: by } }, by).warnings);
      for (const r of [].concat(w.fields.范围 || [])) { const rc = S.tryReadCard(p, r); if (rc && rc.fields.状态 === '待做') ws.push(...S.updateCard(p, r, { fields: { 状态: '在做', 执行人: rc.fields.执行人 || by } }, by).warnings); }
      rollup(p); warnAll(ws); console.log(`${id} 已由 ${by} 接手`);
      break;
    }
    case 'done': {
      const by = needBy(opt); const p = P(); const id = pos[0]; const w = S.readCard(p, id);
      if (w.fields.停改依据) throw new Error('用户已停改：'+w.fields.停改依据);
      const ws = [...S.updateCard(p, id, { fields: { 状态: '完成' }, closeConsent: opt.用户同意, note: [opt.note || '', opt.用户同意 ? `用户同意（收尾）：${String(opt.用户同意).replace(/\s+/g, ' ').slice(0, 120)}` : ''].filter(Boolean).join('；') }, by).warnings];
      for (const r of [].concat(w.fields.范围 || [])) { const rc = S.tryReadCard(p, r); if (rc && rc.fields.状态 === '在做') ws.push(...S.updateCard(p, r, { fields: { 状态: '待审' } }, by).warnings); }

      try { const CK = await import('./check.mjs'); const o = CK.openItems(p, S.readCard(p, id)); if (o.rows.length) ws.push(`${id} 的完成标准还有没过的（${o.版本 || '还没有挂在这个包上的版本'}）：${o.rows.map(r => `第 ${r.n} 项${r.状态}${r.依据 ? `（${r.依据}）` : ''}`).join('、')}。照常标完成了，用户会在验收里看到`); if (o.等你看.length) ws.push(`第 ${o.等你看.map(r => r.n).join('、')} 项等用户看`); } catch {}
      rollup(p); warnAll(ws); console.log(`${id} 完成；范围内的需求转为"待审"`);
      break;
    }
    case 'check': case '检查': {
      const p = P(); const vid = String(pos[0] || '').toUpperCase();
      if (!vid) throw new Error('hub check V007 --项 1,2 --结论 通过|不通过|无法判定 --查了 "…" --没查 "…" [--证据 …] [--命令 …] [--模型 …] [--说明 …] -p 项目 --by 你（不写 --结论 = 看这一版的检查）');
      const CK = await import('./check.mjs');
      if (opt.结论 == null) { const xs = CK.listChecks(p, vid); out(opt, xs, xs.length ? xs.map(CK.checkLine).join('\n') : `${vid} 还没有检查`); break; }
      const r = CK.addCheck(p, vid, opt, needBy(opt));
      rollup(p); warnAll(r.warnings);
      out(opt, r.item, `${vid} 检查 ${r.item.id} 已记（${r.item.方式}）：${CK.itemLabel(r.item)} ${r.item.结论}`);
      break;
    }
    case 'live': case '现场': {

      const p = P(); const L = await import('./live.mjs');
      const v = L.liveView(p, { files: false });
      out(opt, v, L.liveText(v));
      break;
    }
    case 'review': case '审核': {
      const p = P(); const vid = String(pos[0] || '').toUpperCase();
      if (!vid) throw new Error('hub review V007 -p 项目 [--口令]');
      const CK = await import('./check.mjs');
      if (opt.给) { const HQ = await import('./hq.mjs'); console.log(HQ.reviewTask(p, vid, { recipient: opt.给 })); break; }
      console.log(opt.口令 ? CK.reviewLine(p, vid) : CK.reviewBrief(p, vid));
      break;
    }
    case 'review-run': case '速审': {
      const by = needBy(opt); const p = P();
      const { runReview } = await import('./review-session.mjs');
      const r = runReview(p, pos[0], { by, 重审: !!opt.重审 });
      if (!r.重复) rollup(p);
      out(opt, r, `${r.重复 ? '同一审核单已有回执，未重复派发' : '速审已入账'}：${r.任务.版本} ${r.任务.结论}\n项目速审会话：${r.会话}\n审核子代理：${r.任务.子会话}`);
      break;
    }
    case 'review-session': {
      const { reviewSession } = await import('./review-session.mjs'); const r = reviewSession(P());
      out(opt, r, `项目速审：${r.状态}\n父会话：${r.会话 || '首次送审时建立'}${r.最近错误 ? '\n最近错误：' + r.最近错误 : ''}`); break;
    }
    case 'review-import': case '导入审核': {
      const by = needBy(opt); const p = P(); const vid = String(pos[0] || '').toUpperCase();
      if (!vid) throw new Error('hub review-import V007 --文件 <审核输出> --审核人 <名字> --模型 <模型> -p 项目 --by 中台');
      const HQ = await import('./hq.mjs');
      const f = opt.文件 || opt.file; const text = f ? fs.readFileSync(f, 'utf8') : fs.readFileSync(0, 'utf8');
      const r = HQ.reviewImport(p, vid, { text, 审核人: opt.审核人 || '', 模型: opt.模型 || '', 会话: opt.会话 || '', 缺项记无法判定: !!opt.缺项记无法判定, by });
      if (r.重复) { warnAll(r.warnings); out(opt, r, `没有新记。${r.stage.id} 现在：${r.stage.阶段}`); break; }
      rollup(p); warnAll(r.warnings);
      out(opt, r, `导入 ${vid} 的审核（${r.verdict || '没写 VERDICT'}）：${r.items.map(x => `${x.id} ${x.项.map(i => '第' + i.n + '项').join('、') || '整版'} ${x.结论}`).join('；')}\n原文：${r.原文}\n${r.stage.id} 现在：${r.stage.阶段}`);
      break;
    }
    case 'audit': case '台账自检': {
      const AU = await import('./audit.mjs'); const sub = pos[0] || '';
      if(sub==='expert-once') {
        const {reviewExpertOnce}=await import('./selfcheck-cycle.mjs');
        const b=await reviewExpertOnce(pos[1]);
        console.log(b.id+' '+b.对象+' '+b.证据.length+' 条问题 '+b.状态+(b.错误?' '+b.错误:''));
        if(b.状态==='待重试')process.exitCode=1;
        break;
      }
      if (sub === 'cycle') { const { runScope }=await import('./selfcheck-cycle.mjs'); await runScope(pos[1],{retry:pos[2],action:pos[3]}); break; }
      if (sub === 'list' || sub === '列表') { console.log(AU.auditListText(opt.p ? P() : null)); break; }
      if (sub === 'show' || sub === '看') { if (!pos[1]) throw new Error('hub audit show A001'); console.log(AU.auditText(pos[1])); break; }
      if (sub === 'status' || sub === '到点') { const p = P(); const d = AU.auditDue(p); console.log(d.due ? AU.auditDueText(p, d) : `还没到点：${d.上次 ? `上次自检 ${d.上次} 之后` : '这段时间'}登记了 ${d.版本} 个版本（每 ${d.每.版本} 个查一次）、收尾 ${d.包} 个包（每 ${d.每.包} 个）。想现在查也行：hub audit -p "${p.root}"`); break; }
      if (sub === 'run' || sub === '跑') {
        const p = P(); const r = await AU.runAudit(p, { by: opt.by || AU.AUTO_BY, auto: !!opt.自动 });
        if (r.跳过) console.log(`没跑：${r.跳过}`);
        else if (r.失败) { console.log(`✗ 台账自检没做成：${r.失败}（记在自检文件夹的 运行.jsonl）`); process.exitCode = 1; }
        else console.log(`台账自检 ${r.导入.id} 记下了（${r.导入.结论}）：痛点 ${r.导入.规矩.filter(x => x.痛点).length} 个，等用户在看板「台账自检」里看。`);
        break;
      }
      if (sub === 'triage' || sub === '清理') { const r = AU.triagePain(pos[1], pos[2], { by: needBy(opt), 授权: opt.用户同意, 说明: opt.说明, 验证: opt.验证, 问题: opt.问题 }); console.log(`${String(pos[1]).toUpperCase()}：${r.处理.状态}（${r.处理.处理人}）`); break; }
      if (sub === 'mark' || sub === '认') { const by = needBy(opt); const r = AU.markPain(pos[1], pos[2], by); console.log(`${String(pos[1]).toUpperCase()}：${r.痛点状态}`); break; }
      if (!sub) { console.log(AU.auditTask(P())); break; }
      throw new Error('hub audit -p 项目（出台账自检单，交给审核端） | run -p 项目（一步做完：出单、调审核端、导入；看板「台账自检」里填了审核端入口才能用） | status -p 项目（到点没） | list [-p 项目] | show A001 | mark A001-4 认|不认|待看 --by 用户 | triage A001-4 认|不认 --说明 … --验证 … --用户同意 "明确委托原话" --by 真实处理人；导入：hub audit-import --文件 … --审核人 … --模型 … --会话 … -p 项目 --by 你');
    }
    case 'audit-import': case '台账自检导入': {
      const by = needBy(opt); const p = P(); const AU = await import('./audit.mjs');
      const f = opt.文件 || opt.file; const text = f ? fs.readFileSync(f, 'utf8') : fs.readFileSync(0, 'utf8');
      const r = AU.auditImport(p, { text, 审核人: opt.审核人 || '', 模型: opt.模型 || '', 会话: opt.会话 || '', 缺项记看不出: !!opt.缺项记看不出, by });
      const pains = r.规矩.filter(x => x.痛点);
      out(opt, r, `台账自检 ${r.id} 记下了（${r.结论}）：没守 ${r.规矩.filter(x => x.执行度 === '没守').length} 条、看不出 ${r.规矩.filter(x => x.执行度 === '看不出').length} 条；痛点 ${pains.length} 个${pains.length ? `（${pains.map(x => `${r.id}-${x.n}`).join('、')}，等用户在看板「台账自检」里认不认）` : ''}${r.回顾.length ? `；回顾旧痛点 ${r.回顾.map(o => `${o.痛点} ${o.结论}`).join('、')}` : ''}。\n只是收集证据：别据此改项目、改规矩。`);
      break;
    }
    case 'dispatch': case '派活': {
      const by = needBy(opt); const p = P(); await roundGuard(p, by, '派活'); const HQ = await import('./hq.mjs');
      const r = HQ.dispatch(p, pos[0], { 给: opt.给 || '', 同意: opt.用户同意 || '', 依据: opt.依据 || '', 资源: opt.资源 || '', 模型: opt.模型 || '', 思考: opt.思考 || '', 临时执行: !!opt.临时执行, by });
      rollup(p); warnAll(r.warnings); console.log(r.text);
      break;
    }
    case 'rework': case '返工': {
      const by = needBy(opt); const p = P(); const HQ = await import('./hq.mjs');
      const r = HQ.rework(p, pos[0], { 整体:!!opt.整体,目标版:opt.目标版,关系:opt.关系,依据:opt.依据,停改:!!opt.停改,范围:opt.范围,判法:opt.判法,同意: opt.用户同意 || '', by });
      rollup(p); console.log(r.text);
      break;
    }
    case 'route': case '调度记录': {
      const p = P(); const R = await import('./routing.mjs'); const sub = pos[0] || 'list'; const id = pos[1];
      if (sub === 'list' || sub === 'show') { const v = R.routingView(p); out(opt, v, R.routingText(v, sub === 'show' ? id : '')); break; }
      if (sub === 'note') { const r = R.routingNote(p, id, opt.内容, needBy(opt), opt.类型 || '理由补充'); out(opt, r, `${r.调度} 补充已记 ${r.id}`); break; }
      if (sub === 'reflect') { const r = R.routingLesson(p, id, { 情境: opt.情境, 建议: opt.建议, 证据: splitList(opt.证据), 归因: opt.归因 || '未定' }, needBy(opt)); out(opt, r, `${r.id} 调度经验候选已记（待验证）`); break; }
      if (sub === 'state') { const r = R.routingLessonState(p, id, opt.状态, opt.说明, needBy(opt)); out(opt, r, `${r.id}：${r.状态}`); break; }
      if (sub === 'hints') { console.log(R.routingHints(p, opt.情境 || '') || '没有匹配的调度经验'); break; }
      throw new Error('hub route list | show <T编号/W编号> | note <T编号> --内容 … | reflect <T编号> --情境 … --建议 … --证据 <事件编号> | hints --情境 …');
    }
    case 'hq': case '中台': {
      const sub = pos[0] || 'brief';
      if (sub === '交班') {
        const R = await import('./hq-rounds.mjs');
        const c = (opt.轮数 != null || opt.开始写 != null || opt.宽限 != null) ? R.setRoundConfig({ 轮数: opt.轮数, 开始写: opt.开始写, 宽限: opt.宽限 }, { 原话: opt.原话 }, needBy(opt)) : R.roundConfig();
        out(opt, c, `中台交班：和用户说到第 ${c.开始写} 轮起草交班卡，第 ${c.轮数} 轮交班${c.宽限 ? `；再过 ${c.宽限} 轮还没交班，拦下拆包和派活` : '；到点没交班马上拦下拆包和派活'}（本机设置「中台交班」）`);
        break;
      }
      const p = P(); const HQ = await import('./hq.mjs');
      if (sub === 'on' || sub === '登记') { const by = needBy(opt); const r = HQ.hqOn(p, by, opt.名字 || '', opt.默认执行 || ''); console.log(`${r.who} 登记为这个项目的中台${r.old && r.old !== r.who ? `（原来是 ${r.old}）` : ''}。先读 ${path.join(S.TOOL_DIR, 'PROTOCOL-中台.md')}，再 hub hq -p "${p.root}"`); break; }
      if (sub === 'off' || sub === '下线') { const by = needBy(opt); const r = HQ.hqOff(p, by); console.log(r.old ? `${r.old} 不再是中台` : '这个项目没有登记中台'); break; }
      if (sub === '放权' || sub === '收回') throw new Error('逐步放权已停用；中台默认可拆包、选专家、派活和返工，收尾需用户同意');
      if (sub === 'brief' || sub === '状态') { const R = await import('./hq-rounds.mjs'); const line = R.roundNotice(p, await hqRoundsNow(p), { always: true }); console.log((line ? line + '\n\n' : '') + HQ.hqBrief(p)); break; }
      throw new Error('hub hq [brief] | on --by 名字 | off | 交班 --轮数 10 --开始写 8  -p 项目');
    }
    case 'final': case '终版': {
      const p = P(); const F = await import('./final.mjs');
      const sub = pos[0];
      if (sub === 'plan' || sub === '方案') {
        const r = F.finalPlan(p, { to: opt.到 || '', by: opt.by || '' });
        const not = r.工程.filter(x => !x.定稿).map(x => x.线 || '未归线');
        out(opt, r, `打包方案初稿：${r.file}\n包放在：${r.包}\n进包的工程：${r.工程.filter(x => x.工程).length} 个${not.length ? `；${not.join('、')} 还没定稿（方案里标了，问用户）` : ''}\n按 PROTOCOL-收尾.md「打包终版」看格式、文件、引用改方案，给用户确认后再打包。`);
        break;
      }
      if (sub === 'check' || sub === '检查') {
        const r = F.finalCheck(p, pos.slice(1).join(' ') || opt.包 || '', { 找: splitList(opt.找 || '') });
        out(opt, r, [`检查包：${r.包}（工程 ${r.工程.length} 个）`, ...r.工程.map(x => `- ${x.文件}：${x.跳过 ? `没查（${x.跳过}）` : x.指向.length ? '还写着原位置的路径' : '没有指向原位置的路径'}`),
          r.问题.length ? `要处理：\n${r.问题.map(x => '  - ' + x).join('\n')}\n（AE 按相对位置能找回的以打开为准；C4D / Blender 写死的路径换台电脑就会断）` : '没发现指向原位置的路径。',
          '最后还要在软件里从包里打开每个工程看一眼：工具查不到压缩存放的工程、字体和插件。'].join('\n'));
        break;
      }
      throw new Error('hub final plan -p 项目 [--到 <包文件夹>]  |  hub final check <包文件夹> -p 项目 [--找 <文件夹>]');
    }
    case 'render': case '渲染': {
      const p = P();
      const r = renderDirFor(p, pos[0], { 名: opt.名 || pos.slice(1).join(' '), create: true });
      noteRenderDir(p, r.相对, { 工程: r.工程, by: opt.by || '' });
      warnAll(r.提醒);
      out(opt, r, `渲染输出放这里（已建好）：\n${r.绝对}\n（项目里：${r.相对}）\n把它填进渲染设置的输出位置：AE 渲染队列的输出到、C4D 渲染设置的保存路径（Octane 多通道的路径也一起改）、Blender 的输出；序列帧、多通道每次一个子文件夹（--名 起名）。已经登记进版本卡的渲染别覆盖。`);
      break;
    }
    case 'next': case '进度': {
      const by = needBy(opt); const p = P(); const id = String(pos[0] || '').toUpperCase();
      if (!id) throw new Error('hub next <工作包或需求编号> --下一步 "…" [--做到 "…"] [--续接 _hub/脚本/…/续接.md] -p 项目 --by 你');
      const r = writeProgress(p, id, { 做到: opt.做到 || '', 下一步: opt.下一步 || pos.slice(1).join(' '), 续接: opt.续接 || '' }, by);
      rollup(p); warnAll(r.warnings);
      const line = id.startsWith('W') ? handoffLine(p, id) : `接班：${p.root} 需求 ${id}（先读 ${path.join(S.TOOL_DIR, 'PROTOCOL.md')}，再 hub brief ${id} -p "${p.root}"）`;
      out(opt, { id, line }, `${id} 进度已更新（轻交班，只留最新这条）。接班的人 hub brief ${id} 就能看到。\n要换会话时把这一行发给新会话：\n${line}`);
      break;
    }
    case 'takeover': case '接班': {

      const by = needBy(opt); const p = P(); const R = await import('./hq-rounds.mjs'); const HQ = await import('./hq.mjs');
      const can = R.canAutoHq(p); const name = S.readProjectCard(p).fields.名称 || p.name;
      const lastH = S.listCards(p, { type: 'H' }).filter(h => /中台交班/.test(h.fields.标题 || '')).pop();
      const handed = lastH ? `\n## 上一任中台的交班卡 ${lastH.id}\n${['做到', '下一步', '坑'].map(k => [k, getSection(lastH.body, k).trim()]).filter(([, v]) => v).map(([k, v]) => `**${k}**：${v}`).join('\n')}\n` : '';
      if (!can.ok) {
        console.log(`「${name}」还没有登记中台。这次按普通项目接班，具体的活照 ${path.join(S.TOOL_DIR, 'PROTOCOL.md')} 做。${handed}`);
        console.log('\n' + brief(p, '', {})); break;
      }
      const r = HQ.hqOn(p, by); const c = R.roundConfig();
      console.log(`你是「${name}」的中台${r.old && r.old !== r.who ? `（接 ${r.old} 的班）` : ''}。拆包、专家、派活、返工可直接做；工作包收尾须用户同意。\n先读 ${path.join(S.TOOL_DIR, 'PROTOCOL-中台.md')}。每轮回复先跑 hub hq -p "${p.root}"（第一行是第几轮）；和用户说到第 ${c.开始写} 轮起草交班卡，第 ${c.轮数} 轮交班。${handed}`);
      console.log('\n' + HQ.hqBrief(p)); break;
    }
    case 'handoff': {
      const by = needBy(opt); const p = P(); const wid = pos[0] && /^W\d+$/.test(pos[0]) ? pos[0] : '';
      const hqName = String(S.readProjectCard(p).fields.中台 || '').trim();

      if (!wid && hqName && hqName.toLowerCase() === String(by).trim().toLowerCase()) {
        if (!opt.做到 || !opt.下一步) throw new Error('交班至少写 --做到 和 --下一步（中台交班还要写清：在跑的包和会话、等用户定的事）');
        const c = S.createCard(p, 'H', { fields: { 标题: '中台交班', 线: '', 工作包: '', 执行人: by, 在改文件: opt.在改文件 || [] }, sections: { 做到: opt.做到, 下一步: opt.下一步, 坑: opt.坑 || '' }, by });
        const HQ = await import('./hq.mjs'); HQ.editProject(p, (f, log) => { f.中台交班 = now(); log(`${by} 中台交班：${c.id}`); });
        rollup(p); const name = S.readProjectCard(p).fields.名称 || p.name;
        out(opt, { id: c.id }, `${c.id} 中台交班卡已写。现在告诉用户：\n「这一轮到这里，请开个新会话，说：接班 ${name}」\n新会话会跑 hub takeover -p "${p.root}" --by 它的名字，读到这张交班卡。这个会话别再接新活。`);
        break;
      }
      const w = wid ? S.readCard(p, wid) : null;
      const line = w ? w.fields.线 : (opt.线 ? S.resolveLine(p, opt.线) : '');
      if (!opt.做到 || !opt.下一步) throw new Error('交班至少写 --做到 和 --下一步');
      const c = S.createCard(p, 'H', { fields: { 标题: `${wid || line || '项目'} 交班`, 线: line, 工作包: wid, 执行人: by, 在改文件: opt.在改文件 || [] }, sections: { 做到: opt.做到, 下一步: opt.下一步, 坑: opt.坑 || '' }, by });
      rollup(p);
      out(opt, { id: c.id, line: wid ? handoffLine(p, wid) : '' }, `${c.id} 交班卡已写。\n把这一行发给新会话：\n${wid ? handoffLine(p, wid) : `接班：${p.root}${line ? ' 执行线 ' + line : ''}（先读 ${path.join(S.TOOL_DIR, 'PROTOCOL.md')}）`}`);
      break;
    }
    case 'shot': {
      if (pos.length > 1 || (pos.length && opt.线 !== undefined)) throw new Error('用法：hub shot [sc08 | --线 L03] [-p 项目] [--json]');
      const p = P();
      const cards = S.listCards(p);
      const Shot = await import('./shot.mjs');
      const index = Shot.indexShots(cards);
      if (opt.线 !== undefined) {
        const id = S.resolveLine(p, opt.线);
        const line = index.lines.find(item => item.id === id);
        if (!line) throw new Error(`没有执行线 ${opt.线}`);
        const view = Shot.shotLine(index, line);
        out(opt, view, [`${view.id} ${view.标题}｜服务镜头：${view.镜头.join('、') || '未登记'}`,
          ...view.版本.map(v => `${v.id} ${v.标题}（${v.状态}）｜镜头：${v.镜头.join('、') || '未登记'}`)].join('\n'));
      } else if (!pos.length) {
        const rows = Shot.shotSummaries(index);
        out(opt, rows, rows.map(row => `${row.镜头}｜${row.需求数} 条需求，${row.未闭环} 条未闭环｜执行线 ${row.执行线.join('、') || '未归线'}`).join('\n') || '还没有登记镜头。');
      } else {
        const [shot] = Shot.shotIds(pos[0]);
        if (!shot) throw new Error('请输入镜头编号');
        const { readShotView } = await import('./shot-view.mjs');
        const view = readShotView(p, shot, cards, index);
        out(opt, view, Shot.formatShot(view));
      }
      break;
    }
    case 'brief': {
      const p = P();

      if (!opt['no-scan']) { try { if (opt.scan || sinceLastScan(p) >= 60000) scanProject(p, { by: '扫描' }); rollup(p); } catch (e) { console.log(`（扫描出错，跳过：${e.message}）`); } }
      console.log(brief(p, pos[0] || '', { full: !!opt.full }));
      break;
    }
    case 'scan': {
      const ps = opt.all ? S.listProjects({ includeSample: false }).projects.map(x => S.projectAt(x.root)) : [P()];
      for (const p of ps) {
        const r = scanProject(p, { by: opt.by || '扫描' }); rollup(p);
        out(opt, r, r.基线 ? `${p.name}：建了基线（${r.数量} 个文件）${r.提示.length ? '｜' + r.提示.join('；') : ''}` : `${p.name}：新增 ${r.新增.length}，改动 ${r.改动.length}，消失 ${r.消失.length}；补录卡 ${r.卡.join('、') || '无'}；快照 ${r.快照.length}${r.收件箱.length ? `；收件箱登记 ${r.收件箱.join('、')}` : ''}${r.渲染 ? `；agent 的渲染输出 ${r.渲染.map(x => `${x.文件夹} ${x.个} 个`).join('、')}（不出补录卡，登记版本时 --小样 指过去）` : ''}${r.提示.length ? '\n' + r.提示.map(x => '⚠ ' + x).join('\n') : ''}`);
      }
      break;
    }
    case 'rollup': { const p = P(); rollup(p); console.log('已汇总'); break; }
    case 'doctor': {
      const p = P(); const r = doctor(p);
      out(opt, r, r.length ? r.map(x => `${x.级别 === '问题' ? '✗' : '·'} ${x.内容}`).join('\n') : '体检通过，没发现问题');
      break;
    }
    case 'checkpoint': {
      const by = needBy(opt); const p = P(); const f = pos[0]; if (!f) throw new Error('hub checkpoint <工程相对路径>');
      const r = checkpoint(p, f.replace(/\\/g, '/'), by);
      if (!r.ok) throw new Error(r.why); console.log(`已备份到 ${r.rel}`);
      break;
    }
    case 'restore': {
      const by = needBy(opt); const p = P(); const r = restoreVersion(p, pos[0], by, opt.文件 ? String(opt.文件).replace(/\\/g, '/') : null);
      refreshIndex(p, r.restored); rollup(p); console.log(`已恢复：${r.restored.join('、')}\n恢复前的文件已备份：${r.backups.join('、') || '无'}`);
      break;
    }
    case 'fold': case '收起': {
      const p = P(); const plan = foldPlan(p);
      if (!opt.apply) {
        const L = [];
        for (const g of plan.groups) L.push(`${g.线 || '未归线'}｜${g.工程.join('、')}｜收起 ${g.版本.map(x => `${x.id}(${x.状态})`).join('、')}｜留 ${g.留.join('、')}`);
        for (const k of plan.kept) L.push(`留着 ${k.id}：${k.why}`);
        if (plan.reqs.length) L.push(`版本你已经认可过、可以一起标完成的需求：${plan.reqs.map(r => `${r.id}(随${r.随})`).join('、')}`);
        out(opt, plan, L.length ? `${L.join('\n')}\n\n用户确认后：在看板「等你处理 → 收起历史版本」里点，或 hub fold --apply [--需求] -p 项目 --by 用户` : '没有要收的历史版本');
        break;
      }
      const by = needBy(opt);
      const r = foldApply(p, { versions: plan.groups.flatMap(g => g.版本.map(x => x.id)), reqs: opt.需求 ? plan.reqs.map(x => x.id) : [] }, by);
      rollup(p); warnAll(r.warns);
      out(opt, r, `收起 ${r.versions.length} 个历史版本（过版）${r.reqs.length ? `；${r.reqs.length} 条需求标完成` : ''}`);
      break;
    }
    case 'tidy': {
      const p = P();
      if (opt.撤销) { const r = tidyUndo(p); refreshIndex(p, r.back); console.log(`已撤回 ${r.back.length} 个文件到原位`); break; }
      const plan = tidyPlan(p);
      if (!plan.length) { console.log('没发现同名多版本的工程备份'); break; }
      if (!opt.执行) {
        console.log('下面每组留最新的一个在原位，其余收进 _hub/历史/整理/（不删除，可 --撤销）：');
        for (const g of plan) { console.log(`留：${g.保留}`); for (const x of g.收走) console.log(`   收走：${x.rel}（${fmtSize(x.size)}，${x.mtime}）`); }
        console.log('确认后：hub tidy -p 项目 --执行 --by 用户');
        break;
      }
      const by = needBy(opt); const r = tidyApply(p, plan, by);
      refreshIndex(p, r.moved.flatMap(m => [m.from, m.to])); rollup(p);
      console.log(`收走 ${r.moved.length} 个文件到 _hub/历史/整理/；撤销：hub tidy -p 项目 --撤销`);
      break;
    }
    case 'timeline': {
      const p = P();
      if (pos[0] === 'capture') {
        const { captureTimeline } = await import('./timeline-ae.mjs');
        const summary = await captureTimeline(p, { delivery: opt.交付合成 });
        out(opt, summary, `已读取 ${summary.aep}（${summary.compositions} 个合成，${summary.layers} 层）`);
      } else {
        if (pos[0]) throw new Error('用法：hub timeline [capture] -p 项目 [--json]');
        const { timelineData } = await import('./timeline.mjs');
        const data = timelineData(p);
        out(opt, data, data.needComp ? [data.reason, ...data.candidates.map(row => `${row.aep} · ${row.name} · ${row.reason}`)].join('\n')
          : `${data.project} · ${data.comp.name} · ${data.comp.duration} 秒 · ${data.tracks.length} 层`);
      }
      break;
    }
    case 'ae-diff': {
      const by = needBy(opt); const p = P();
      if (!opt.文件) throw new Error('要写明是哪个工程：--文件 03_工程/片头.aep');
      const r = aeReconcile(p, String(opt.文件).replace(/\\/g, '/'), pos[0], by, { mode: opt.收工 ? '收工' : '开工' });
      rollup(p);
      console.log(r.baseline ? '第一次对账：已存基线' : opt.收工 ? '已存收工摘要' : r.facts.length ? `发现未登记的改动 → ${r.card}\n${r.facts.map(f => '- ' + f).join('\n')}` : '和上次一致，没有未登记的改动');
      const q = r.渲染 || { 待渲: [], 已渲: [] }; const fmtQ = x => `合成「${x.合成}」→ ${x.路径}${x.状态 ? `（${x.状态}）` : ''}`;
      if (q.待渲.length) console.log(`⚠ 渲染队列里有 ${q.待渲.length} 项输出不在工程旁的 render\\ 里（PROTOCOL 底线 4），渲染前改到 ${q.应在}\\ 下：\n${q.待渲.slice(0, 8).map(x => '- ' + fmtQ(x)).join('\n')}`);
      for (const w of looseWarnings({ ae: r.素材 }, `${opt.文件} `)) console.log(`⚠ ${w}`);
      if (q.已渲.length) console.log(`提醒：渲染队列里已渲完的 ${q.已渲.length} 项输出在 render\\ 外面（比如 ${fmtQ(q.已渲[0])}）。是这次渲的就挪进 ${q.应在}\\（hub move）再登记；用户指定过的位置就不用管`);
      break;
    }
    case 'occupy': {
      const by = needBy(opt);
      try {
        const r = occupy(pos[0], by, { project: opt.p || '', note: opt.note || '', force: !!opt.force, mode: opt.方式, file: opt.文件, directory: opt.目录 });
        const sw = r.mode === 'bridge' ? pos[0].toUpperCase() : 'Spine';
        const label = r.mode === 'cli' ? 'Spine 后台命令行' : r.mode === 'editor' ? 'Spine 编辑器' : r.mode === 'bridge' ? sw + '（经桥）' : pos[0];
        out(opt, r, label + ' 已由 ' + by + ' 登记（' + r.since + '）' + (r.target ? '\n目标：' + r.target : '') +
          (r.mode === 'bridge' ? '\n脚本先后由桥的队列排，不用等别人释放。调用桥时署上自己：--caller 或 AEB_CALLER。' : '') +
          (r.others?.length ? '\n同时经桥在用：' + r.others.join('、') : '') +
          (r.id ? '\n锁号：' + r.id + '\n释放：hub release ' + sw + ' --by "' + by + '"' + (r.mode === 'cli' ? ' --锁 ' + r.id : '') : ''));
      }
      catch (e) { if (e.code === 'OCCUPIED') { console.error(e.message); process.exitCode = 2; return; } throw e; }
      break;
    }
    case 'release': {
      const by = needBy(opt);
      if (opt.文件 || opt.目录 || (opt.方式 && !['editor','编辑器'].includes(opt.方式) && !opt.锁)) throw new Error('释放后台占用请用 --锁 <锁号>，hub who 可查');
      console.log(release(pos[0], by, { id: opt.锁, force: !!opt.force }) ? pos[0] + ' 已释放' : pos[0] + ' 本来就没人占'); break;
    }
    case 'who': {
      const w = whoUses();
      out(opt, w, Object.keys(w).length ? Object.entries(w).map(([k, v]) => {
        const label = v.mode === 'cli' ? 'Spine 后台命令行' : v.mode === 'bridge' ? k.split('/')[0] + '（经桥）' : k === 'Spine' ? 'Spine 编辑器' : k;
        return label + '：' + v.by + '（' + [v.since, v.project, v.target, v.id && '锁号 ' + v.id, v.stale && '超过 2 小时，可能已结束'].filter(Boolean).join('，') + '）';
      }).join('\n') : '没有软件被占用'); break;
    }
    case 'fb': case '项目反馈': {

      const FB = await import('./feedback.mjs');
      const sub = pos[0] || 'list'; const p = P(); const arg = pos.slice(1);
      const by = () => needBy(opt);
      const txt = v => (v == null ? undefined : String(v).replace(/\\n/g, '\n'));
      if(sub==='link'){FB.linkEntry(p,arg[0],arg[1],arg[2],opt.影响,opt.经由,by());console.log(arg[0]+'#'+arg[1]+' → '+arg[2]);break;}
      if (sub === 'list' || /^F\d+$/i.test(sub)) {
        const rid = /^F\d+$/i.test(sub) ? sub : arg[0];
        if (!rid) {
          const o = FB.fbOverview(p);
          if (!o.rounds.length) { out(opt, o, `还没有${FB.FB_NAME}。记第一条：hub fb add --文字 "…" -p "${p.name}" --by 你的名字（会自动开第 1 轮）`); break; }
          const L = o.rounds.map(r => `- ${r.id} ${r.标题}｜${String(r.开始 || '').slice(5, 16)} 起｜原话 ${r.原话} 条${r.新原话 ? `（${r.新原话} 条没整理）` : ''}｜待办 待做 ${r.待办.待做} · 改好了 ${r.待办.改好了} · 完成 ${r.待办.完成} · 不做 ${r.待办.不做}｜${r.状态}`);
          const open = o.rounds.flatMap(r => r.没完成);
          out(opt, o, [`${FB.FB_NAME}：${o.rounds.length} 轮，当前 ${o.当前}`, ...L, ...(open.length ? ['', '没完成的：', ...open.map(t => `- ${t.id} ${t.状态}｜${t.文字}`)] : [])].join('\n'));
          break;
        }
        const v = FB.fbRoundView(p, rid);
        const L = [`# ${v.id} ${v.标题}｜${v.状态}｜${String(v.开始 || '').slice(0, 16)} 起`, ''];
        if (v.说明) L.push(`说明：${v.说明}`, '');
        L.push('## 原话');
        for (const e of v.原话) {
          if (e.撤回) { L.push(`原话 ${e.n}（已撤回）`); continue; }
          L.push(`原话 ${e.n}｜${[e.时间, e.渠道, e.谁].filter(Boolean).join('｜')}${e.新 ? '｜还没整理' : ''}${e.by && e.by !== '用户' ? `（${e.by} 代记）` : ''}`);
          for(const x of e.去向||[]) L.push('  影响：'+[x.经由,x.包,x.影响].filter(Boolean).join(' → '));
          if (e.文字) L.push(e.文字.split('\n').map(x => `> ${x}`).join('\n'));
          for (const a of e.附件) L.push(`  ${a.kind}：${path.join(p.root, a.rel)}${a.有 ? `（${fmtSize(a.size)}）` : '（找不到）'}`);
          if ((e.链接 || []).length) L.push(`  链接：${e.链接.join(' ')}`);
        }
        L.push('', '## 待办');
        if (!v.待办.length) L.push('（还没有）');
        for (const t of v.待办) L.push(`- ${t.id}｜${t.状态}｜${t.文字}${t.出处.length ? `（出处：原话 ${t.出处.join('、')}）` : ''}${t.关系 ? `｜${t.关系.类} ${t.关系.对象}` : ''}${t.被.length ? `｜${t.被.map(x => `被 ${x.id} ${x.类}`).join('、')}` : ''}${t.建议 ? `｜用户的修改建议：${t.建议}` : ''}${(t.版本 || []).length ? `｜${t.版本.join('、')}` : ''}${t.需求 ? `｜→ ${t.需求}` : ''}`);
        out(opt, v, L.join('\n')); break;
      }
      if (sub === 'add' || sub === '记') {
        let 文字 = txt(opt.文字) || '';
        if (opt.文字文件) 文字 = [文字, fs.readFileSync(String(opt.文字文件), 'utf8')].filter(Boolean).join('\n');
        const r = FB.addEntry(p, { 轮: opt.轮 || '', 文字, 渠道: opt.渠道 || '', 谁: opt.谁 || '', 链接: opt.链接 || [], files: arg.map(f => path.resolve(f)), 新一轮: !!opt.新一轮, 标题: opt.标题 || '', by: by() });
        out(opt, r, `记进 ${r.id} 原话 ${r.n}${r.附件.length ? `，附件 ${r.附件.length} 个（复制进 _hub\\项目反馈\\${r.id}\\，原文件没动）` : ''}${r.链接.length ? `，链接 ${r.链接.length} 个` : ''}。只记原话；用户让你整理时再 hub fb plan。`);
        break;
      }
      if (sub === 'new') {
        const r = FB.newRound(p, { 标题: opt.标题 || '', by: by() });
        console.log(r.existed ? `${r.card.id} 还是空的，没另开；直接往里记就行` : `开了新一轮 ${r.card.id}（${r.card.fields.标题}）。以后记的原话都进这一轮`); break;
      }
      if (sub === 'plan' || sub === 'todo') {
        const rid = arg[0]; if (!rid) throw new Error(`要写轮的编号：hub fb ${sub} F003 …`);
        let items; let warns = [];
        if (sub === 'plan') { if (!opt.文件) throw new Error('要写清单文件：hub fb plan F003 --文件 清单.md（每行「- 要改什么 | 出处 1,3 | 推翻 F002-3」）'); ({ items, warns } = FB.parsePlan(fs.readFileSync(String(opt.文件), 'utf8'))); if (!items.length) throw new Error('清单里没认出待办：每行以「- 」开头'); }
        else { const t = arg.slice(1).join(' ') || txt(opt.文字); if (!t) throw new Error('要写待办：hub fb todo F003 "要改什么" [--出处 1,3] [--关系 推翻:F002-3]'); items = [{ 文字: t, 出处: opt.出处 || '', 关系: opt.关系 || '' }]; }
        const ids = FB.addTodos(p, rid, items, by(), { 整理完: sub === 'plan' || !!opt.整理完 });
        warnAll(warns); rollup(p);
        console.log(`${rid} 加了 ${ids.length} 条待办：${ids.join('、')}${sub === 'plan' ? '（这一轮到目前的原话都算整理过了）' : ''}\n请用户在看板「${FB.FB_NAME}」里看、写修改建议。`);
        break;
      }
      if (sub === 'planned') { FB.markPlanned(p, arg[0], by()); console.log(`${arg[0]} 标为已整理`); break; }
      if (sub === 'edit') {
        const patch = {}; for (const k of ['文字', '出处', '关系', '建议']) if (opt[k] != null) patch[k] = txt(opt[k]);
        const ch = FB.editTodo(p, arg[0], patch, by()); console.log(ch.length ? `${arg[0]} 改了：${ch.join('、')}` : '没有变化'); break;
      }
      if (sub === 'done' || sub === 'set') {
        const b = by(); const st = sub === 'done' ? (b === '用户' ? '完成' : '改好了') : arg[1];
        const r = FB.setTodoState(p, arg[0], st, b, { 版本: opt.版本 || [], 说明: txt(opt.说明) || '' });
        rollup(p); console.log(`${arg[0]}：${r.old} → ${r.状态}${st === '改好了' ? '。等用户在看板上看、勾完成' : ''}`); break;
      }
      if (sub === 'show') {
        const id = arg[0]; if (!id) throw new Error('要写编号：hub fb show F003-2（一条）或 hub fb show F003（这一轮待做的全部）');
        console.log(/-\d+$/.test(id) ? FB.todoHandoff(p, id) : FB.roundHandoff(p, id)); break;
      }
      if (sub === 'req') { const c = FB.todoToRequirement(p, arg[0], by(), { 线: opt.线 || '' }); rollup(p); console.log(`${arg[0]} 转成需求 ${c.id}`); break; }
      if (sub === 'move') { const r = FB.moveEntry(p, arg[0], arg[1], arg[2], by()); console.log(`${arg[0]} 原话 ${arg[1]} 挪到 ${r.to} 原话 ${r.n}`); break; }
      if (sub === 'withdraw') { FB.withdrawEntry(p, arg[0], arg[1], by(), { back: !!opt.恢复 }); console.log(`${arg[0]} 原话 ${arg[1]} ${opt.恢复 ? '恢复了' : '撤回了（文件还在，能 --恢复）'}`); break; }
      if (sub === 'summary' || sub === '统计') {
        const st = FB.fbStats(p); const f = path.join(p.hub, '收尾', '项目反馈统计.md');
        ensureDir(path.dirname(f)); fs.writeFileSync(f, st.text + '\n', 'utf8');
        out(opt, st, `${st.text}\n\n（存进了 ${f}。需求偏移总结写进 _hub\\收尾\\项目反馈总结.md，见 PROTOCOL-收尾.md）`); break;
      }
      throw new Error(`hub fb 后面可以写：list [F003] / add / new / plan / todo / edit / done / set / show / req / move / withdraw / summary`);
    }
    case 'intake': {
      const I = await import('./intake.mjs');
      const sub = pos[0] && !/^J\d+$/.test(pos[0]) ? pos[0] : 'list';
      const jid = (pos.find(x => /^J\d+$/.test(x)) || '').toUpperCase();
      const A = await import('./intake-auto.mjs');
      if (sub === 'sweep') { console.log(JSON.stringify(await A.sweepIntake())); break; }
      const p = P();
      if (sub === 'auto') { console.log(JSON.stringify(A.autoState(p, jid), null, 2)); break; }
      if (sub === 'run') { console.log(JSON.stringify(await A.runIntake(p, jid, {projectOnly:true}), null, 2)); break; }
      if (sub === 'answer') throw new Error('到货问答流程已停用；请核对到货方案后运行 hub intake check，冲突在交活回复说明');
      const needJ = () => { if (!jid) throw new Error(`要写到货编号：hub intake ${sub} J003 -p 项目`); return jid; };
      if (sub === 'list') {
        const d = I.detectIntake(p, { wait: true, by: opt.by || '工具' }); const st = I.intakeStatus(p);
        const lines = [`临时存储区：${st.区}${st.有区 ? '' : '（还没有这个文件夹）'}`];
        if (d.新批.length) lines.push(`新编成一批：${d.新批.join('、')}`);
        if (st.未编批.length) lines.push(`还在拷贝/刚放进来（等它不再变化再编批）：${st.未编批.join('、')}`);
        for (const x of st.待处理) lines.push(`- ${x.id}｜${x.状态}｜${x.标题}`);
        if (!st.待处理.length && !st.未编批.length) lines.push('空的，没有要整理的');
        out(opt, { ...st, 新批: d.新批 }, lines.join('\n')); break;
      }
      if (sub === 'sort' || sub === '整理') {

        const by = needBy(opt);
        const d = I.detectIntake(p, { wait: true, by }); const st = I.intakeStatus(p);
        const lines = [`临时存储区：${st.区}${d.新批.length ? `；新编批 ${d.新批.join('、')}` : ''}`];
        if (st.未编批.length) lines.push(`还在拷贝（不再变化后再跑一次）：${st.未编批.join('、')}`);
        const res = []; let anyFail = false;

        const toLib = !!opt.素材库;
        for (const x of (jid ? st.待处理.filter(y => y.id === jid) : st.待处理)) {
          try {
            if (toLib) S.updateCard(p, x.id, { fields: { 来源: '第三方' }, note: '整理为素材：进通用素材库' }, by);
            const planned = fs.existsSync(I.planFileOf(p, x.id)) && !toLib ? null : I.draftPlan(p, x.id, by, { redo: toLib });
            const r = I.checkAndApply(p, x.id, by, { allowKeep: true });
            res.push({ id: x.id, ok: !!r.ok, ...(planned ? { 方案: planned.方案 } : {}), 问题: r.问题 || [], 结果: r.applied?.结果 || '' });
            if (r.ok) { const keep = (r.rows || []).filter(y => y.动作 === '留下'); lines.push(`✓ ${x.id} ${x.标题}：${r.applied.结果}`, ...keep.map(y => `  留下 ${y.文件}${y.说明 ? '｜' + y.说明 : ''}`)); }
            else { anyFail = true; lines.push(`✗ ${x.id} ${x.标题} 没入库（方案 ${I.planFileOf(p, x.id)}，改完 hub intake check ${x.id} -p "${p.name}" --by ${by}）：`, ...(r.问题 || []).map(q => `  ✗ ${q}`), ...(r.已执行 || []).map(e => `  已处理：${e.文件} → ${e.到 || e.动作}`)); }
          } catch (e) { anyFail = true; res.push({ id: x.id, ok: false, 问题: [e.message] }); lines.push(`✗ ${x.id} ${x.标题}：${e.message}`); }
        }
        if (!res.length && !st.未编批.length) lines.push('没有要整理的');
        if (res.some(x => x.ok)) rollup(p);
        out(opt, { 新批: d.新批, 未编批: st.未编批, 批: res }, lines.join('\n'));
        if (anyFail) process.exitCode = 1; break;
      }
      if (sub === 'add' || sub === '加') {

        const by = needBy(opt); const srcs = pos.slice(1).filter(x => !/^J\d+$/.test(x));
        const r = I.addToIntake(p, srcs, { by, 来源: opt.来源 || '', 提供方: opt.提供方 || '', 说明: opt.说明 || '' });
        rollup(p);
        out(opt, r, `已复制进临时存储区，编成一批 ${r.id}：${r.条目.join('、')}（原来的文件没动）\n接着：hub intake sort ${r.id} -p "${p.name}" --by ${by} 出方案并入库（要先改方案就 plan → 改 → check）。有冲突时停下并在交活回复说明；入库后，再从项目里的新位置引用（别引用临时存储区里的）。`);
        break;
      }
      if (sub === 'info') {
        const by = needBy(opt); const f = {}; if (opt.来源 != null) f.来源 = opt.来源; if (opt.提供方 != null) f.提供方 = opt.提供方;
        const before = S.readCard(p, needJ()).fields;
        const r = S.updateCard(p, jid, { fields: f, sections: opt.说明 ? { 说明: opt.说明 } : {} }, by); warnAll(r.warnings); console.log(`${jid} 已记下`);
        if (f.来源 !== undefined && f.来源 !== before.来源 && fs.existsSync(I.planFileOf(p, jid)) && I.sourceMatters(p, before.来源, f.来源)) console.log(`⚠ 来源改了，存放规则不同：重出方案 hub intake plan ${jid} -p "${p.name}" --by 你 --重来`);
        break;
      }
      if (sub === 'plan') {
        const r = I.draftPlan(p, needJ(), needBy(opt), { redo: !!opt.重来 });
        out(opt, r, [`方案初稿：${r.方案}（${r.rows.length} 行）`, ...r.rows.map(x => `#${x.n} ${x.动作} ${x.文件}${x.放到 ? ' → ' + x.放到 : ''}${x.标记 ? '｜' + x.标记 : ''}${x.说明 ? '｜' + x.说明 : ''}`), ...r.问题.map(x => `✗ ${x}`), ...r.提醒.map(x => `⚠ ${x}`), `按项目实际情况改完方案文件后：hub intake check ${jid} -p "${p.name}" --by 你`].join('\n'));
        break;
      }
      if (sub === 'check') {
        const r = I.checkAndApply(p, needJ(), needBy(opt));
        if (r.applied || r.已执行?.length) rollup(p);
        out(opt, r, r.ok ? r.applied.结果 : [`${jid} 入库未完成。请把问题写进交活回复：`, ...r.问题.map(x => `✗ ${x}`),
          ...(r.已执行 || []).map(x => `已处理：${x.文件} → ${x.到 || x.动作}`),
          ...(r.已执行?.length ? [`核对已处理项。需要撤回时按到货规程执行 hub intake undo ${jid}。`] : [])].join('\n'));
        if (!r.ok) process.exitCode = 1; break;
      }
      if (sub === 'apply') {
        const by = needBy(opt); const edits = String(opt.跳过 || '').split(/[,，\s]+/).filter(Boolean).map(n => ({ n: +n, on: false }));
        const r = I.applyPlan(p, needJ(), by, edits); rollup(p); console.log(r.结果); break;
      }
      if (sub === 'undo') { const r = I.undoPlan(p, needJ(), needBy(opt)); rollup(p); console.log(`放回 ${r.moved.length} 项到 ${r.回到}${r.skipped.length ? `；没动：${r.skipped.join('、')}` : ''}`); break; }
      throw new Error(`hub intake 没有「${sub}」：list / sort / add / info / plan / check / apply / undo`);
    }
    case 'issue': {
      const sub = pos[0];
      if (sub === 'list') { const is = listIssues(); out(opt, is.map(i => i.fields), is.map(i => `${i.id}｜${i.fields.状态}｜${i.fields.标题}｜${i.fields.报告人}${i.fields.认领 ? '｜认领：' + i.fields.认领 : ''}`).join('\n') || '没有问题卡'); break; }
      const by = needBy(opt);
      if (sub === 'claim') { updateIssue(pos[1], { 状态: '在修', 认领: by }, by); console.log(`${pos[1]} 已认领`); break; }
      if (sub === 'fix') { updateIssue(pos[1], { 状态: '已修', 验证: opt.验证, note: opt.note }, by); console.log(`${pos[1]} 标为已修`); break; }
      if (sub === 'wontfix') { updateIssue(pos[1], { 状态: '不修', note: opt.note }, by); console.log(`${pos[1]} 标为不修`); break; }
      const id = newIssue(pos.join(' '), by, { project: opt.p || '' }); console.log(`已登记 ${id}`);
      break;
    }
    case 'move': {
      const by = needBy(opt); const p = P(); const { moveOne } = await import('./move.mjs');
      if (pos.length < 2) throw new Error('hub move <从> <到> -p 项目 --by 你（项目里的相对路径）');
      const r = moveOne(p, pos[0], pos[1], { by }); rollup(p);
      console.log(`已搬：${r.从} → ${r.到}（${r.方式}，${r.文件数} 个文件）${r.卡 && r.卡.length ? `\n台账跟着改了：${r.卡.join('、')}` : ''}\n工程里写死的路径（AE 素材、C4D 贴图、渲染输出）要在软件里重新链接；hub refs <工程> --找 <旧位置完整路径> 查一下`);
      break;
    }
    case 'refs': {
      const { scanFileRefs } = await import('./refs.mjs');
      if (!pos[0] || !opt.找) throw new Error('hub refs <工程文件> --找 <文件夹完整路径>[,<文件夹>]');
      let file = pos.join(' '); if (!path.isAbsolute(file)) { try { file = path.join(P().root, ...file.split(/[\\/]/)); } catch { file = path.resolve(file); } }
      const r = scanFileRefs(file, splitList(opt.找));
      out(opt, r, r.跳过 ? `没查：${r.跳过}` : r.结果.length ? r.结果.map(x => `指向 ${x.根}：${x.次数} 处\n${x.例子.map(e => '  ' + e).join('\n')}`).join('\n') : '没找到指向这些文件夹的路径（压缩存放的工程可能查不到，打开软件看一眼最稳）');
      break;
    }
    case 'migrate': {
      const M = await import('./migrate.mjs'); const p = P();
      const sub = pos[0] && !/^M\d+$/i.test(pos[0]) ? pos[0] : 'list';
      const mid = String(pos.find(x => /^M\d+$/i.test(x)) || '').toUpperCase();
      const needM = () => { if (!mid) throw new Error(`要写迁移编号：hub migrate ${sub} M001 -p 项目`); return mid; };
      if (sub === 'list') { const ms = M.listMigrations(p); out(opt, ms, ms.map(m => `${m.id}｜${m.状态}｜${m.来源.join('；')}｜${m.创建}`).join('\n') || '这个项目还没有迁移'); break; }
      if (sub === 'new') {
        const by = needBy(opt); const r = M.newMigration(p, pos.slice(1), { 说明: opt.说明 || '', by });
        const cnt = k => r.rows.filter(x => x.动作 === k).length;
        out(opt, r, [`${r.id} 盘点完了：${r.条目} 项。盘点：${r.盘点}；方案初稿：${r.方案}（搬 ${cnt('搬')}、复制 ${cnt('复制')}、不动 ${cnt('不动')}）`, ...r.rows.map(x => `#${x.n} ${x.动作} ${x.从}${x.到 ? ' → ' + x.到 : ''}${x.标记 ? '｜' + x.标记 : ''}${x.说明 ? '｜' + x.说明 : ''}`), `按项目实际情况改完方案后：hub migrate check ${r.id} -p "${p.name}" --by 你`].join('\n'));
        break;
      }
      if (sub === 'check') {
        const r = M.checkMigration(p, needM(), needBy(opt));
        out(opt, r, r.ok ? `${mid} 方案通过检查，状态：待确认。请用户在看板「迁入 / 整理工程」里逐条看过后点确认（你不要自己执行）。` : [`${mid} 方案有问题，改完再 check：`, ...r.问题.map(x => `✗ ${x}`)].join('\n'));
        if (!r.ok) process.exitCode = 1; break;
      }
      if (sub === 'apply') { const by = needBy(opt); const edits = String(opt.跳过 || '').split(/[,，\s]+/).filter(Boolean).map(n => ({ n: +n, on: false })); const r = M.applyMigration(p, needM(), by, edits); rollup(p); console.log(`搬了 ${r.done.length} 项${r.失败 ? `；停在 ${r.失败}` : ''}。下一步：hub migrate refs ${mid} -p "${p.name}"`); break; }
      if (sub === 'undo') { const r = M.undoMigration(p, needM(), needBy(opt)); rollup(p); console.log(`搬回 ${r.搬回.length} 项${r.没动.length ? `；没动：${r.没动.join('、')}` : ''}`); break; }
      if (sub === 'refs') {
        const r = M.migrationRefs(p, needM());
        out(opt, r, r.干净 ? `查了 ${r.查了} 个工程文件，没有指向旧位置的路径了。可以告诉用户在看板上点「完成」。` : [`查了 ${r.查了} 个工程文件，这些还指向旧位置（在软件里重新链接，改之前先 hub checkpoint）：`, ...r.结果.map(x => x.跳过 ? `- ${x.文件}：没查（${x.跳过}）` : `- ${x.文件}：${x.指向.map(t => `${t.次数} 处指向 ${t.根}，比如 ${t.例子[0]}`).join('；')}`)].join('\n'));
        break;
      }
      if (sub === 'done') { M.finishMigration(p, needM(), needBy(opt)); console.log(`${mid} 已完成`); break; }
      if (sub === 'seal') { const r = M.sealSource(p, needM(), (+pos.find(x => /^\d+$/.test(x)) || 1) - 1, needBy(opt)); console.log(`旧目录已改名为 ${r.改名为}（里面放了一页说明，什么都没删）`); break; }
      throw new Error(`hub migrate 没有「${sub}」：new / check / apply / undo / refs / done / seal / list`);
    }
    case 'maint': {
      const f = process.env.HUB_MAINT_FILE || path.join(S.TOOL_DIR, '.local', '维护状态.json');
      const cur = (() => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } })();
      if (!pos[0] || pos[0] === 'status') { console.log(cur && cur.状态 === '维护中' ? `维护中：${cur.by}，从 ${cur.开始} 开始${cur.说明 ? '（' + cur.说明 + '）' : ''}` : '空闲'); break; }
      const by = needBy(opt);
      if (pos[0] === 'on') { fs.writeFileSync(f, JSON.stringify({ 状态: '维护中', by, 开始: now(), 时间戳: Date.now(), 说明: opt.说明 || '' }, null, 2) + '\n', 'utf8'); console.log('已标「维护中」：装完记得 hub maint off'); break; }
      if (pos[0] === 'off') { fs.writeFileSync(f, JSON.stringify({ 状态: '空闲', by, 结束: now(), 时间戳: Date.now() }, null, 2) + '\n', 'utf8'); console.log('已标「空闲」'); break; }
      throw new Error('hub maint on / off / status');
    }
    case 'selftest': {
      const r = spawnSync(process.execPath, [path.join(S.TOOL_DIR, 'test', 'selftest.mjs')], { stdio: 'inherit' });
      process.exitCode = r.status ?? 1; break;
    }
    case 'save-version': { const by = needBy(opt); console.log(`已存档：${saveVersion(pos.join(' ') || '存档', by)}`); break; }
    case 'versions': { console.log(listVersions().map(v => `${v.id}｜${v.by || ''}｜${v.说明 || ''}`).join('\n') || '还没有存档'); break; }
    case 'rollback': { const by = opt.by || '用户'; const r = rollback(pos[0], by); console.log(`已回到 ${r.to}（回退前的状态存为 ${r.before}）。请重新打开看板。`); break; }
    case 'serve': { const { startServer } = await import('../server.mjs'); await startServer({ open: !!opt.open }); break; }
    default: throw new Error(`没有命令「${cmd}」。hub help 看全部`);
  }
  if (['audit-import','台账自检导入','dispatch','rework','review-import','review-run'].includes(cmd) || (['exp','经验'].includes(cmd) && pos.length && pos[0]!=='list') || (cmd==='route' && ['note','lesson','state'].includes(pos[0])) || (['audit','台账自检'].includes(cmd) && pos[0]==='run')) {
    const { wake }=await import('./selfcheck-cycle.mjs');
    if (['exp','经验'].includes(cmd)) wake('专家自检');
    else if (cmd.startsWith('audit') || ['台账自检导入','台账自检'].includes(cmd)) wake('台账自检');
    else wake('调配专家');
  }

  if (NUDGE_CMDS.has(cmd) && opt.by && !opt.json) { try { const m = handoffNudge(P(), String(opt.by)); if (m) console.log('\n' + m); } catch {} }

  if (opt.by && !opt.json && !['hq', '中台', 'takeover', '接班', 'handoff'].includes(cmd)) {
    try { const p = P(); const hq = String(S.readProjectCard(p).fields.中台 || '').trim().toLowerCase();
      if (hq && hq === String(opt.by).trim().toLowerCase()) { const R = await import('./hq-rounds.mjs'); const m = R.roundNotice(p, await hqRoundsNow(p)); if (m) console.log('\n' + m); } } catch {}
  }

  if ((NUDGE_CMDS.has(cmd) || AUDIT_KICK_CMDS.has(cmd)) && opt.by && !opt.json) {
    try {
      const p = P(); const AU = await import('./audit.mjs'); const st = AU.auditSettings();
      if (st.自动 && st.审核端) {
        const viaBoard = await boardRpc('auditKick', { root: p.root });
        const r = viaBoard || AU.auditKick(p);
        if (r && r.状态 === '已叫') console.log('\n⏰ 台账自检到点：已经在后台叫审核端查了（结果在看板「台账自检」）。你接着干活，不用管。');
      } else if (['new', 'done'].includes(cmd) && !isUser(opt.by) && !S.readProjectCard(p).fields.中台) { const d = AU.auditDue(p); if (d.due) console.log('\n⏰ ' + AU.auditDueText(p, d)); }
    } catch {}
  }
}
const AUDIT_KICK_CMDS = new Set(['review-import', 'review-run', '速审', 'dispatch', 'rework', 'fb']);

async function hqRoundsNow(p) {
  const R = await import('./hq-rounds.mjs');
  const viaBoard = await boardRpc('hqRounds', { root: p.root });
  return viaBoard && viaBoard.中台 ? viaBoard : R.hqRounds(p);
}

async function roundGuard(p, by, what) {
  let hq = ''; try { hq = String(S.readProjectCard(p).fields.中台 || '').trim().toLowerCase(); } catch {}
  if (!hq || hq !== String(by).trim().toLowerCase()) return;
  const R = await import('./hq-rounds.mjs'); const r = await hqRoundsNow(p);
  if (R.overLimit(r, by)) throw new Error(`中台第 ${r.轮}/${r.轮数} 轮，早过了交班轮数：${what}先停。写交班：hub handoff --做到 "…" --下一步 "…" -p … --by ${by}，然后请用户开新会话说「接班」。`);
}
function boardRpc(op, args) {
  return new Promise(resolve => {
    try {
      const body = JSON.stringify({ op, args });
      const r = http.request({ host: '127.0.0.1', port: S.config().端口, path: '/api/rpc', method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }, timeout: 1500 }, res => {
        let b = ''; res.setEncoding('utf8'); res.on('data', c => { b += c; }); res.on('end', () => { try { const j = JSON.parse(b); resolve(j.ok ? j.data : null); } catch { resolve(null); } });
      });
      r.on('error', () => resolve(null)); r.on('timeout', () => { r.destroy(); resolve(null); }); r.end(body);
    } catch { resolve(null); }
  });
}
const NUDGE_CMDS = new Set(['new', 'set', 'note', 'propose', 'pack', 'claim', 'done', 'check', '检查', 'exp', '经验', 'ae-diff', 'checkpoint', 'restore', 'line', 'line-edit']);

main().catch(e => { console.error(`✗ ${e.message}`); process.exitCode = validatingVersion ? 65 : 1; });
