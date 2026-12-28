export const FORMAT_VERSION = 11;
export const PRODUCTION_DONE = '制作完成';

export const TYPES = {
  R: {
    name: '需求', dir: '卡',
    fields: ['标题', '线', '状态', '执行人', '来源', '上级', '镜头', '对象'],
    sections: ['说明', '进度'],
    statuses: ['待做', '在做', '待审', PRODUCTION_DONE, '完成', '作废'],
    defaultStatus: '待做',
  },
  V: {
    name: '版本', dir: '卡',
    fields: ['标题', '线', '状态', '执行人', '基于', '解决', '软件', '工具', '文件', '存档', '小样', '预览', '阶段', '备选'],
    sections: ['画面', '改动', '遗留'],
    statuses: ['待审', '当前', '定稿', '过版', '废弃'],
    defaultStatus: '待审',
  },
  D: {
    name: '决定', dir: '卡',
    fields: ['标题', '线', '状态'],
    sections: ['内容'],
    statuses: ['有效', '撤销'],
    defaultStatus: '有效',
  },
  W: {
    name: '工作包', dir: '卡',
    fields: ['标题', '线', '状态', '接手', '范围', '输入', '画面级别', '依赖', '派给', '先定方向'],
    sections: ['要做', '不许碰', '完成标准', '进度'],
    statuses: ['待接', '进行中', PRODUCTION_DONE, '完成', '关闭'],
    defaultStatus: '待接',
  },
  H: {
    name: '交班', dir: '卡',
    fields: ['标题', '线', '工作包', '执行人', '在改文件'],
    sections: ['做到', '下一步', '坑'],
    statuses: [],
    defaultStatus: '',
  },
  C: {
    name: '补录', dir: '卡',
    fields: ['标题', '线', '状态', '来源', '文件', '提醒'],
    sections: ['事实'],
    statuses: ['未确认', '已确认', '已归入', '忽略'],
    defaultStatus: '未确认',
  },
  J: {
    name: '到货', dir: '卡',
    fields: ['标题', '状态', '来源', '提供方', '到货', '文件数', '大小', '去向'],
    sections: ['说明', '方案', '结果'],
    statuses: ['待整理', '待确认', '已整理', '已撤销'],
    defaultStatus: '待整理',
  },

  F: {
    name: '项目反馈', dir: '卡',
    fields: ['标题', '状态', '开始', '最后'],
    sections: ['说明'],
    statuses: ['空', '待整理', '已整理', '全部完成'],
    defaultStatus: '空',
  },
  A: {
    name: '素材', dir: '卡',
    fields: ['标题', '线', '状态', '路径'],
    sections: ['说明'],
    statuses: ['可用', '停用'],
    defaultStatus: '可用',
  },
};

export const LINE_STATUSES = ['进行中', '暂停', '完成'];

export const ZONE = '_临时存储';
export const INTAKE_SOURCES = ['甲方', '内部', '交接', '第三方', '参考'];
export const INTAKE_SOURCE_LABEL = { 第三方: '第三方素材' };
export const OPEN_J = ['待整理', '待确认'];

export const PROJECT_STATUSES = ['进行中', '已完成', '已归档'];
export const PROJECT_STATUS_NOTE = { 进行中: '正在做', 已完成: '做完了，还没整理打包', 已归档: '整理打包完了，只留着查' };
export function normProjectStatus(s, dflt = '进行中') {
  const t = String(s || '').trim();
  if (PROJECT_STATUSES.includes(t)) return t;
  if (/^(完成|做完|结束|结项)$/.test(t)) return '已完成';
  if (/^(归档|打包|已打包|存档)$/.test(t)) return '已归档';
  if (/^(在做|正在做|进行|进行中|暂停)$/.test(t)) return '进行中';
  return dflt;
}

export const EXP_KINDS = ['好用', '坑', '流程'];
export const EXP_KIND_NOTE = { 好用: '管用的做法、窍门', 坑: '踩过的坑、要注意的地方', 流程: '以后还会照着做的几步' };
export const COMMON_TAIL = ['创建', '更新', '用户改过'];
export const LIST_FIELDS = new Set(['解决', '软件', '工具', '文件', '存档', '小样', '范围', '输入', '在改文件', '用户改过', '路径', '上游', '去向', '技能', '归因', '依赖', '放权', '放权建议', '镜头']);

export const PATH_LIST_FIELDS = new Set(['文件', '存档', '小样', '在改文件', '输入']);

export const FB_TODO = ['待做', '改好了', PRODUCTION_DONE, '完成', '不做'];
export const FB_USER_ONLY = ['完成', '不做'];

export const FB_REL = ['重复', '推翻', '细化'];
export const FB_CHANNELS = ['微信', '飞书', '钉钉', 'QQ', '邮件', '电话', '会议', '云文档', '其他'];
export const FB_TID = /^(F\d{3,})-(\d+)$/;

export const SCORE_FIELDS = ['质量', '贴合'];
export const SCORE_NOTE = { 质量: '在它要做的方向上，活干得怎么样（只看执行，不管方向后来还要不要）', 贴合: '和当时的要求对不对得上（要求模糊时给程度）' };
export const ATTRIBUTIONS = ['执行没做好', '理解偏了', '要求没说清', '我改主意了', '甲方推翻', '技术限制'];
export const ATTR_EXECUTOR = ['执行没做好', '理解偏了'];
const ATTR_ALIAS = { 执行: '执行没做好', 没做好: '执行没做好', 理解: '理解偏了', 偏了: '理解偏了', 没说清: '要求没说清', 要求: '要求没说清', 改主意: '我改主意了', 用户改主意: '我改主意了', 甲方: '甲方推翻', 推翻: '甲方推翻', 技术: '技术限制' };
export const USER_ONLY_FIELDS = { V: ['质量', '贴合', '归因', '归因说明'] };

export function normLabel(k, v) {
  if (SCORE_FIELDS.includes(k)) {
    const s = String(Array.isArray(v) ? v[0] ?? '' : v ?? '').trim().replace(/分$/, '');
    if (s === '' || s === '0') return { value: '' };
    return /^[1-5]$/.test(s) ? { value: s } : { error: `「${k}」打 1–5 分（${SCORE_NOTE[k]}）；清空写 ${k}=` };
  }
  if (k === '归因') {
    const xs = (Array.isArray(v) ? v : String(v ?? '').split(/[,，、;；]/)).map(x => String(x).trim()).filter(Boolean).map(x => ATTR_ALIAS[x] || x);
    const bad = xs.filter(x => !ATTRIBUTIONS.includes(x));
    return bad.length ? { error: `归因只能是：${ATTRIBUTIONS.join(' / ')}（可多选；${bad.join('、')} 不认识）` } : { value: [...new Set(xs)] };
  }
  return { value: v };
}

export const JUDGES = ['脚本', '审核', '自查', '你', '甲方'];
export const JUDGE_NOTE = { 脚本: '跑命令、在软件里回读，结果不靠人看', 审核: '另开一个没参与执行的会话来看（hub review）', 自查: '执行人自己看，只给低风险的项', 你: '只有用户能判：好不好看、方向对不对', 甲方: '按版本中已登记的甲方原话和明确范围判定' };
const JUDGE_ALIAS = { 用户: '你', 用户看: '你', 人看: '你', 独立审核: '审核', 审: '审核', 自检: '自查', 自己看: '自查', 执行人: '自查', 程序: '脚本', 命令: '脚本', 工具: '脚本', 跑脚本: '脚本' };
export function normJudge(s) { const t = String(s || '').trim(); return JUDGES.includes(t) ? t : JUDGE_ALIAS[t] || ''; }

export function parseCriteria(text) {
  let lines = String(text || '').replace(/\r/g, '').split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 1) { const parts = lines[0].split(/[;；]/).map(x => x.trim()).filter(Boolean); if (parts.length > 1 && parts.every(x => /[｜|]/.test(x))) lines = parts; }
  return lines.map((l, i) => {
    let t = l.replace(/^[-*·•]\s*/, '').replace(/^\[[ xX]?\]\s*/, '').replace(/^\d+\s*[.、)）．]\s*/, '').trim();
    let 判 = '', 怎么 = '';

    for (let k = 0; k < t.length; k++) {
      if (t[k] !== '｜' && t[k] !== '|') continue;
      const m = t.slice(k + 1).trim().match(/^([^：:\s]+)\s*(?:[：:]\s*([\s\S]*))?$/);
      const j = m ? normJudge(m[1]) : '';
      if (j) { 判 = j; 怎么 = (m[2] || '').trim(); t = t.slice(0, k).trim(); break; }
    }
    return { n: i + 1, 要求: t, 判, 怎么 };
  }).filter(x => x.要求);
}
export function fmtCriterion(x) { return `${x.n}. ${x.要求}${x.判 ? `｜${x.判}${x.怎么 ? '：' + x.怎么 : ''}` : ''}`; }

export function normCriteria(text) {
  const items = parseCriteria(text);
  const miss = items.filter(x => !x.判).map(x => x.n);
  const warnings=miss.length ? [`完成标准第 ${miss.join('、')} 项没写谁判：每项末尾加「｜${JUDGES.join(' / ')}」（${JUDGES.map(j => j + '＝' + JUDGE_NOTE[j]).join('；')}）`] : [];
  for(const x of items) {
    const pairs=[[/选环/,/点距|点间距/,'原生选环和点间距'],[/闭合|闭环/,/粘边|压缝/,'闭合和接缝外观'],[/占幅|构图/,/材质颗粒|颗粒感/,'镜头占幅和材质颗粒']];
    for(const [a,b,label] of pairs) if(a.test(x.要求)&&b.test(x.要求)) warnings.push('第 '+x.n+' 项含两种判据：'+label+'，请分项写参考、观察部位和判法');
  }
  return {items,text:items.map(fmtCriterion).join('\n'),warnings};
}

export const CHECK_WAYS = ['脚本', '审核', '自查'];
export const VERDICTS = ['通过', '不通过', '无法判定'];
const VERDICT_ALIAS = { 过: '通过', 过了: '通过', 没问题: '通过', pass: '通过', ok: '通过', 不过: '不通过', 没过: '不通过', 有问题: '不通过', fail: '不通过', 判不了: '无法判定', 不确定: '无法判定', 拿不准: '无法判定', 无法判断: '无法判定', '?': '无法判定', '？': '无法判定' };
export function normVerdict(s) { const t = String(s || '').trim(); return VERDICTS.includes(t) ? t : VERDICT_ALIAS[t.toLowerCase()] || ''; }

export function wayMeets(way, judge) {
  if (judge === '你' || judge === '甲方') return false;
  if (judge === '脚本') return way === '脚本';
  if (judge === '审核') return way === '审核' || way === '脚本';
  return CHECK_WAYS.includes(way);
}

export const USER_ONLY = { V: ['定稿', '废弃'], R: ['作废'], D: ['撤销'], J: ['已整理', '已撤销'] };

export const USER = '用户';
export const isUser = by => String(by || '').trim() === USER;

export const ID_RE = /^([RVDWHCAJF])(\d{3,})$/;
export function typeOf(id) { const m = String(id).match(ID_RE); return m ? m[1] : (/^L\d+$/.test(id) ? 'L' : null); }
export function fmtId(letter, n) { return `${letter}${String(n).padStart(3, '0')}`; }

export function isSectionKey(type, key) { return !!TYPES[type] && TYPES[type].sections.includes(key); }

export const LIVE_V = ['待审', '当前', '定稿'];
export const DEAD_V = ['过版', '废弃'];
export const OPEN_R = ['待做', '在做', '待审'];
export const OPEN_W = ['待接', '进行中'];

export const VOID_STATUS = { V: ['废弃'], R: ['作废'], D: ['撤销'], C: ['忽略'], A: ['停用'] };
export const isVoid = c => (VOID_STATUS[c.type] || []).includes((c.fields || {}).状态);

export function cardVisible(c, { showDead = true, showDone = false, showVoid = false, superseded = null } = {}) {
  const s = (c.fields || {}).状态 || '';
  if (isVoid(c)) return !!showVoid;
  if (c.type === 'V') return showDead || (s !== '过版' && !(superseded && superseded.has(c.id)));
  if (c.type === 'R') return showDone || OPEN_R.includes(s);
  if (c.type === 'W') return showDone || OPEN_W.includes(s);
  if (c.type === 'C') return s === '未确认' || showDone;
  if (c.type === 'D' || c.type === 'A' || c.type === 'H') return true;
  return false;
}

export const SOFTWARE = ['AE', 'C4D', 'PS', 'Blender', 'Spine', 'PR'];
export const PROJECT_EXT = ['.aep', '.aepx', '.c4d', '.psd', '.psb', '.blend', '.spine', '.prproj', '.hip', '.hiplc', '.ma', '.mb', '.max', '.nk', '.drp'];
export const MEDIA_EXT = ['.mp4', '.mov', '.webm', '.avi', '.mkv', '.m4v', '.gif', '.png', '.jpg', '.jpeg', '.webp', '.exr', '.tif', '.tiff', '.tga', '.bmp', '.dpx', '.wav', '.mp3', '.aac'];
export const VIDEO_EXT = ['.mp4', '.mov', '.webm', '.m4v', '.mkv', '.avi'];
export const IMAGE_EXT = ['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'];

export function softwareOfExt(ext) {
  ext = String(ext).toLowerCase();
  if (ext.startsWith('.aep')) return 'AE';
  if (ext === '.c4d') return 'C4D';
  if (ext === '.psd' || ext === '.psb') return 'PS';
  if (ext === '.blend') return 'Blender';
  if (ext === '.spine') return 'Spine';
  if (ext === '.prproj') return 'PR';
  return '';
}
