import React, { useEffect, useState } from 'react';
import { rpc } from './api.js';
import { Glyph, VGlyph, RGlyph, Icon } from './glyphs.jsx';

const K = ({ children }) => <kbd>{children}</kbd>;

function Row({ g, t, children }) {
  return <div className="hrow"><span className="hg">{g}</span><span className="ht">{t}</span><span className="hd">{children}</span></div>;
}

const SECTIONS = [
  ['start', '先看这里'],
  ['board', '看板上的东西'],
  ['agent', '和 agent 配合'],
  ['fb', '项目反馈待办'],
  ['review', '审阅和批注'],
  ['shots', '按镜头'],
  ['look', '外观和速度'],
];

export function Help({ onClose, theme, setTheme }) {
  const [tab, setTab] = useState('start');
  const [msg, setMsg] = useState('');
  useEffect(() => { const k = e => { if (e.key === 'Escape') onClose(); }; window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k); }, [onClose]);
  const openFull = async () => { try { await rpc('toolDoc', { name: '使用说明.md' }); } catch (e) { setMsg(e.message); } };

  let body = null;
  if (tab === 'start') body = <>
    <h3>视觉工作室是做什么的</h3>
    <p>你和几个 agent 做同一个项目时，事情都记在这一本账上：要做什么（需求）、做出了什么（版本）、定下了什么（决定）、谁在做哪一块。新开的对话不用你再从头讲，agent 读这本账就接得上。</p>
    <h3>平常的一轮</h3>
    <ol className="hsteps">
      <li>在看板上建一条需求，或者直接跟 agent 说。</li>
      <li>右上「更多 → 复制指令」，或者卡片右上角的复制按钮，把那句话粘给 agent。</li>
      <li>agent 做完会登记成版本，出现在那条线的右边。</li>
      <li>你点开看、双击放大批注，满意了在右边详情里「设为定稿」。</li>
    </ol>
    <p>按镜头查看当前版本，在线内展开其他版本回看历史。点版本打开审阅器，可查原件和对照版本。把最新一版设为当前或定稿时，与它关联的待审需求会随之验收。</p>
    <p className="hnote">看不懂的按钮，鼠标停一下就有说明。项目文件夹里的工程、素材、渲染，台账只记录，不会替你删。</p>
  </>;
  if (tab === 'board') body = <>
    <h3>一条横带 = 一条执行线</h3>
    <p>执行线是一件要做成的东西：某个镜头、某个交付物，或者一个环节（动画、材质、特效）。每条线从左到右是：需求和决定 → 工作包 → 版本链（按「基于哪一版」往右排）。</p>
    <h3>卡片</h3>
    <div className="hlist">
      <Row g={<RGlyph s="待做" />} t="需求">要做的事。<RGlyph s="在做" /> 在做、<RGlyph s="待审" /> 做完等你看、<RGlyph s="完成" /> 完成</Row>
      <Row g={<VGlyph s="当前" />} t="版本">做出来的一版。<VGlyph s="待审" /> 等你看、<VGlyph s="当前" /> 当前、<VGlyph s="定稿" /> 定稿、<VGlyph s="过版" /> 被新版替下</Row>
      <Row g={<Glyph type="D" />} t="决定">定下不再改的事，比如色板、字体、时长</Row>
      <Row g={<Glyph type="W" s="进行中" />} t="工作包">交给一个 agent 会话的一块活，卡上有「接班口令」</Row>
      <Row g={<Glyph type="C" />} t="工程改动">工具自己发现、还没人登记的改动（你手改了工程、另存了文件），在每条线底部单独一栏。一张张点「知道了 / 忽略」，或点栏头「全部知道了」一次处理；红边「要注意」的不在一键里，要单独看。栏头能收起</Row>
    </div>
    <h3>颜色</h3>
    <div className="hcolors">
      <span><i style={{ background: 'var(--amber)' }} />等你看</span>
      <span><i style={{ background: 'var(--aqua)' }} />当前、在做</span>
      <span><i style={{ background: 'var(--green)' }} />定稿</span>
      <span><i style={{ background: 'var(--red)' }} />提醒、废弃</span>
    </div>
    <h3>顶上两行</h3>
    <div className="hlist">
      <Row g={<Icon n="chat" size={13} />} t="项目反馈待办">甲方的反馈按轮记下原话，整理成待办，你勾完成。数字 = 还没完成的；黄点 = 有 agent 改好了等你看</Row>
      <Row g={<Icon n="bulb" size={13} />} t="更多 → 经验与收尾">查阅既有经验，或在项目收尾时把经过验证的做法写进 skill</Row>
      <Row g={<Icon n="bulb" size={13} />} t="跨项目总结">左下角：几个同类项目（比如三四个三维项目）放进一个主题，一起提炼这一类项目通用的 skill；做完新的同类项目加进来再总结一轮</Row>
      <Row g={<Icon n="flag" size={13} />} t="台账自检">左下角：规矩守没守、有没有用（不看活）。台账每有一定量的新记录到点一次（间隔、「自动唤醒」开关在这页上面改）；开了自动，工具自己在后台叫 DSH 查。DSH 只收集证据、指出可能的痛点；你点认 / 不认，认了的拿去改规矩或工具</Row>
      <Row g={<Icon n="bot" size={13} />} t="专家">左下角：专家档案（用哪个 agent、适合什么活、技能、软件、规矩）。中台派活前先匹配，记录选择理由，接班带派活时的档案版本。本项目登记中台可匹配专家、按需建立试用档案；改共享档案仍须你同意。试用 / 在用 / 停用只有你能点，效果按档案版本汇总</Row>
      <Row g={<span className="occdemo" />} t="软件">AE、C4D 等现在谁在用。agent 动手前会先占用；点一下可以收回</Row>
    </div>
    <h3>项目分类</h3>
    <p>项目名旁的「进行中 ▾」：进行中 / 已完成 / 已归档，只是分类，文件不动。移到已完成、已归档前会再问你一次；移错了点顶上提示条的「回到…」，或者状态菜单最下面「改过的记录」里点「回到」，左边项目上也有「移回进行中」。</p>
  </>;
  if (tab === 'agent') body = <>
    <h3>把事情交给 agent</h3>
    <div className="hlist">
      <Row g={<Icon n="copy" size={13} />} t="更多 → 复制指令">右上角的整段话：继续做、交班、整理备份、打包终版、项目收尾……粘给任意 agent</Row>
      <Row g={<Icon n="copy" size={13} />} t="指向一张卡">每张卡右上角、线名旁的复制按钮：一句「去看这张卡」的话，粘过去再说要它做什么</Row>
      <Row g={<Glyph type="W" s="进行中" />} t="接班口令">工作包卡上的按钮。会话太长要换新对话时，把它粘给新会话</Row>
    </div>
    <h3>agent 会自己做的</h3>
    <ul className="hul">
      <li>出版本、渲完一段、回接完一次时，留下「下一步」。点工作包或需求，右边的「进度」里能看到。</li>
      <li>渲染一律放在对应工程旁的 <code>render</code> 文件夹里，你没说渲到哪也一样。</li>
      <li>你给的新素材（下载里的、聊天里发的、别的项目里的），先复制进临时存储区整理，自检通过后，agent 放好素材并引用。交活时会说明卡住的素材。</li>
    </ul>
    <h3>只有你能定的</h3>
    <p>定稿、废弃、工作包收尾、确认迁移方案、项目分类、skill 写成什么、项目反馈待办勾完成或不做。agent 只能提建议，会在对应位置亮一个琥珀色的点。</p>
  </>;
  if (tab === 'fb') body = <>
    <h3>甲方的反馈都往一个地方贴</h3>
    <p>顶上「反馈待办」（<Icon n="chat" size={12} />）。聊天文字整段粘、<K>Ctrl</K> + <K>V</K> 贴截图、视频和文档拖进来或点「加文件」、云文档贴链接，点「记下」（<K>Ctrl</K> + <K>Enter</K>）就是一条原话。附件复制进项目，原文件不动。和右上「更多 → 报告问题」（工具出毛病用的）不是一回事。</p>
    <h3>按轮分开</h3>
    <ul className="hul">
      <li>甲方新的一波反馈，<b>先点「开新一轮」</b>再贴。不会自动分轮；记错了轮，原话上「挪到…」。</li>
      <li>左边一轮一行，只看选中的那一轮，旧的不会越拉越长。</li>
    </ul>
    <h3>待办</h3>
    <ul className="hul">
      <li>「复制『整理成待办』」粘给 agent：它整理成一条条待办，标出重复提的、推翻以前的、细化以前的。也能自己「加一条」，双击文字能改。</li>
      <li>虚线框里写<b>给 agent 的修改建议</b>；「复制交接」把这一条连同原话、截图路径、你的建议一起复制，粘给 agent 就能开工。</li>
      <li>agent 改完只标「改好了」（黄色），<b>勾完成只有你</b>。不改了点「不做」；改动大的点「转需求」。</li>
      <li>收尾时「更多 → 复制指令 → 项目反馈总结」：最初要什么、最后成了什么、哪几轮转了方向。</li>
    </ul>
  </>;
  if (tab === 'review') body = <>
    <h3>打开审阅器</h3>
    <p>双击版本卡（或点右边详情里的预览图）。滚轮缩放，拖动平移，双击在「适合窗口」和 100% 之间切换。</p>
    <h3>视频逐帧</h3>
    <div className="hkeys">
      <span><K>←</K><K>→</K> 或 <K>,</K><K>.</K></span><span>上一帧 / 下一帧（按住按钮连续走）</span>
      <span><K>Shift</K> + <K>←</K><K>→</K></span><span>十帧</span>
      <span><K>Home</K><K>End</K></span><span>第一帧 / 最后一帧</span>
      <span><K>空格</K></span><span>播放 / 暂停</span>
      <span>帧号框</span><span>输帧号或时间码（<code>4:12</code>），回车跳过去</span>
    </div>
    <p className="hnote">帧率用视频文件自己的；帧号从 0 开始，和 AE 一致。</p>
    <h3>批注</h3>
    <div className="hkeys">
      <span><K>R</K><K>O</K><K>A</K><K>P</K></span><span>框、圈、箭头、画笔（框和圈按住 Shift 画正的）</span>
      <span><K>[</K><K>]</K></span><span>线变细 / 变粗</span>
      <span><K>Ctrl</K> + <K>Z</K></span><span>撤销上一笔</span>
    </div>
    <p>写一句话，点「保存批注」：截图下方会加一条说明，记下帧号和坐标，默认建成需求交给 agent。</p>
  </>;
  if (tab === 'shots') body = <>
    <h3>镜头与执行线</h3>
    <p>左边选镜头，中间查看它的待处理需求、执行线和关联版本。点需求打开卡片，点版本进入审阅，在线内展开「相关历史版本」可回看旧版本。</p>
    <h3>登记版本</h3>
    <p>让 agent 登记你交回的文件，或把文件放在项目的 <code>_hub\收件箱</code>。</p>
  </>;
  if (tab === 'look') body = <>
    <h3>外观</h3>
    <div className="hlook">
      <span className="seg" role="radiogroup" aria-label="外观">{[['dark', '黑'], ['light', '白']].map(([t, k]) => <button key={t} role="radio" aria-checked={theme === t} className={theme === t ? 'on' : ''} onClick={() => setTheme(t)}><Icon n={t === 'light' ? 'sun' : 'moon'} size={13} />{k}</button>)}</span>
      <span className="hnote">左下角也能换。只记在这台电脑上。</span>
    </div>
    <h3>速度</h3>
    <ul className="hul">
      <li>打开项目时先把台账画出来，再在后台把项目文件夹扫一遍；扫到没登记的改动会自己冒出来。</li>
      <li>「刷新」= 马上扫一遍。渲染序列很多的项目扫得慢一点，但不挡你操作。</li>
    </ul>
  </>;

  return (
    <div className="modalbg" onClick={onClose}>
      <div className="help" role="dialog" aria-modal="true" aria-label="使用说明" onClick={e => e.stopPropagation()}>
        <nav className="hnav" aria-label="说明目录">
          <div className="htitle">使用说明</div>
          {SECTIONS.map(([k, t]) => <button key={k} className={tab === k ? 'on' : ''} aria-current={tab === k ? 'page' : undefined} onClick={() => setTab(k)}>{t}</button>)}
          <div className="hfoot">
            <button className="linkish" onClick={openFull} title="工具文件夹里的 使用说明.md"><Icon n="open" size={13} />打开完整说明</button>
            {msg && <p className="ferr">{msg}</p>}
          </div>
        </nav>
        <div className="hbody">
          <button className="icon hclose" onClick={onClose} aria-label="关闭"><Icon n="close" size={16} /></button>
          <h2>{SECTIONS.find(x => x[0] === tab)[1]}</h2>
          {body}
        </div>
      </div>
    </div>
  );
}
