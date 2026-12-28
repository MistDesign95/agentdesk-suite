const COLORS = [['#FF0000', '红'], ['#FF8000', '橙'], ['#FFFF00', '黄'], ['#00FF00', '绿'], ['#00FFFF', '青'], ['#0040FF', '蓝'], ['#FF00FF', '品红'], ['#FFFFFF', '白'], ['#000000', '黑']];
const WIDTHS = [['细', 1], ['中', 1.75], ['粗', 3]];
const TOOLS = [['hand', '移动', 'H'], ['rect', '框', 'R'], ['ellipse', '圈', 'O'], ['arrow', '箭头', 'A'], ['pen', '画笔', 'P']];
const FPS_LIST = [23.976, 24, 25, 29.97, 30, 50, 59.94, 60];
const STD_FPS = [12, 15, 23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 120];
const FONT = '"Microsoft YaHei UI","Microsoft YaHei","Noto Sans CJK SC",sans-serif';
const ls = { get: (k, d) => { try { const v = localStorage.getItem(k); return v == null ? d : v; } catch { return d; } }, set: (k, v) => { try { localStorage.setItem(k, String(v)); } catch { } } };
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const h = (tag, attrs = {}, html) => { const e = document.createElement(tag); for (const [k, v] of Object.entries(attrs)) { if (v == null || v === false) continue; if (k.startsWith('on')) e[k] = v; else e.setAttribute(k, v === true ? '' : v); } if (html != null) e.innerHTML = html; return e; };
const SVGNS = 'http://www.w3.org/2000/svg';

export function haloOf(c) {
  const m = /^#?([0-9a-f]{6})$/i.exec(c || ''); if (!m) return '#000000';
  const n = parseInt(m[1], 16); const ch = v => { v /= 255; return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4; };
  return 0.2126 * ch(n >> 16) + 0.7152 * ch((n >> 8) & 255) + 0.0722 * ch(n & 255) > 0.3 ? '#000000' : '#FFFFFF';
}
export function timecode(frame, fps) {
  const f = Math.max(0, Math.round(frame || 0)), base = Math.round(fps) || 25, p = n => String(n).padStart(2, '0'), s = Math.floor(f / base);
  return `${p(Math.floor(s / 3600))}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}:${p(f % base)}`;
}
const guessFps = spec => { const m = String(spec || '').match(/(\d+(?:\.\d+)?)\s*(?:fps|帧)/i); const v = m ? +m[1] : 25; return v > 0 && v < 240 ? v : 25; };
const snapFps = f => { let best = null; for (const s of STD_FPS) if (Math.abs(f - s) / s < 0.01 && (!best || Math.abs(f - s) < Math.abs(f - best))) best = s; return best ?? Math.round(f * 1000) / 1000; };

export function shapeGeom(s, k = 1) {
  const w = (+s.粗细 || 4) * k, P = v => Math.round(v * k * 10) / 10;
  if (s.类型 === '框') return { w, d: `M${P(s.x)} ${P(s.y)}H${P(s.x + s.w)}V${P(s.y + s.h)}H${P(s.x)}Z` };
  if (s.类型 === '圈') { const rx = P(s.w / 2), ry = P(s.h / 2), cx = P(s.x + s.w / 2), cy = P(s.y + s.h / 2); return { w, d: `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z` }; }
  if (s.类型 === '画笔') return { w, d: (s.点 || []).map((q, i) => `${i ? 'L' : 'M'}${P(q[0])} ${P(q[1])}`).join('') || 'M0 0' };
  if (s.类型 === '箭头') {
    const x1 = P(s.x1), y1 = P(s.y1), x2 = P(s.x2), y2 = P(s.y2), a = Math.atan2(y2 - y1, x2 - x1);
    const L = Math.min(Math.max(w * 4.5, 14 * k), Math.hypot(x2 - x1, y2 - y1) * 0.6);
    return { w, d: `M${x1} ${y1}L${x2 - Math.cos(a) * L * 0.6} ${y2 - Math.sin(a) * L * 0.6}`, head: [[x2, y2], [x2 - L * Math.cos(a - 0.45), y2 - L * Math.sin(a - 0.45)], [x2 - L * Math.cos(a + 0.45), y2 - L * Math.sin(a + 0.45)]] };
  }
  return { w, d: 'M0 0' };
}
const haloW = w => w + Math.max(2, w * 0.6);
function shapeSvg(s) {
  const o = shapeGeom(s), c = s.颜色 || COLORS[0][0], hc = haloOf(c), pts = o.head && o.head.map(q => q.join(',')).join(' ');
  return `<g fill="none" stroke-linecap="round" stroke-linejoin="round"><path d="${o.d}" stroke="${hc}" stroke-width="${haloW(o.w)}"/>${pts ? `<polygon points="${pts}" fill="${hc}" stroke="${hc}" stroke-width="${haloW(o.w) - o.w}"/>` : ''}<path d="${o.d}" stroke="${c}" stroke-width="${o.w}"/>${pts ? `<polygon points="${pts}" fill="${c}"/>` : ''}</g>`;
}
function drawShapes(g, shapes, k) {
  g.lineCap = 'round'; g.lineJoin = 'round';
  for (const s of shapes) {
    const o = shapeGeom(s, k), c = s.颜色 || COLORS[0][0], hc = haloOf(c), hw = haloW(o.w), path = new Path2D(o.d);
    const head = () => { const p = new Path2D(); o.head.forEach((q, i) => (i ? p.lineTo(q[0], q[1]) : p.moveTo(q[0], q[1]))); p.closePath(); return p; };
    g.strokeStyle = hc; g.lineWidth = hw; g.stroke(path);
    if (o.head) { const p = head(); g.fillStyle = hc; g.fill(p); g.lineWidth = hw - o.w; g.stroke(p); }
    g.strokeStyle = c; g.lineWidth = o.w; g.stroke(path);
    if (o.head) { g.fillStyle = c; g.fill(head()); }
  }
}
function wrapLines(g, t, maxW) {
  const out = [];
  for (const para of String(t).split(/\r?\n/)) { let cur = ''; for (const ch of para) { if (cur && g.measureText(cur + ch).width > maxW) { out.push(cur); cur = ch.trim() ? ch : ''; } else cur += ch; } out.push(cur); }
  while (out.length > 1 && !out[out.length - 1]) out.pop();
  return out;
}

function compose(el, nat, shapes, label, note) {
  const k = Math.min(1, 2560 / nat.w), cw = Math.round(nat.w * k), ch = Math.round(nat.h * k);
  const fs = Math.max(18, Math.min(40, Math.round(cw / 64))), lh = Math.round(fs * 1.5), pad = Math.round(fs * 0.8);
  const cv = document.createElement('canvas'); let g = cv.getContext('2d');
  g.font = `600 ${fs}px ${FONT}`; const head = wrapLines(g, label, cw - pad * 2);
  g.font = `400 ${fs}px ${FONT}`; let body = note ? wrapLines(g, note, cw - pad * 2) : [];
  if (body.length > 16) body = [...body.slice(0, 15), '……（全文见批注记录）'];
  const ph = pad * 2 + lh * (head.length + body.length) + (body.length ? Math.round(fs * 0.4) : 0);
  cv.width = cw; cv.height = ch + ph; g = cv.getContext('2d');
  g.drawImage(el, 0, 0, cw, ch); drawShapes(g, shapes, k);
  g.fillStyle = '#101010'; g.fillRect(0, ch, cw, ph); g.fillStyle = '#FFD400'; g.fillRect(0, ch, cw, Math.max(2, Math.round(fs / 8)));
  g.textBaseline = 'top'; let y = ch + pad;
  g.font = `600 ${fs}px ${FONT}`; g.fillStyle = '#FFD400'; for (const l of head) { g.fillText(l, pad, y + (lh - fs) / 2); y += lh; }
  if (body.length) y += Math.round(fs * 0.4);
  g.font = `400 ${fs}px ${FONT}`; g.fillStyle = '#FFFFFF'; for (const l of body) { g.fillText(l, pad, y + (lh - fs) / 2); y += lh; }
  return cv.toDataURL('image/jpeg', 0.9);
}
function simplify(pts, eps) {
  if (pts.length < 3) return pts;
  const keep = new Uint8Array(pts.length); keep[0] = keep[pts.length - 1] = 1; const st = [[0, pts.length - 1]];
  while (st.length) {
    const [a, b] = st.pop(), [ax, ay] = pts[a], [bx, by] = pts[b], dx = bx - ax, dy = by - ay, L = Math.hypot(dx, dy); let md = 0, mi = -1;
    for (let i = a + 1; i < b; i++) { const [x, y] = pts[i]; const d = L < 1e-6 ? Math.hypot(x - ax, y - ay) : Math.abs(dy * x - dx * y + bx * ay - by * ax) / L; if (d > md) { md = d; mi = i; } }
    if (md > eps) { keep[mi] = 1; st.push([a, mi], [mi, b]); }
  }
  return pts.filter((_, i) => keep[i]);
}
const loadImg = src => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('读不了截图')); i.src = src; });
const ICON = {
  hand: '<path d="M5.5 8V3.8a1 1 0 0 1 2 0V7m0-3.7V2.8a1 1 0 0 1 2 0V7m0-3.2a1 1 0 0 1 2 0V8m0-2.2a1 1 0 0 1 2 0v3.4c0 2.9-2 4.8-4.6 4.8-1.9 0-3-.9-4-2.4L2.7 9.3a1 1 0 0 1 1.6-1.2l1.2 1.4"/>',
  rect: '<rect x="2.5" y="3.5" width="11" height="9" rx=".5"/>', ellipse: '<ellipse cx="8" cy="8" rx="5.8" ry="4.6"/>', arrow: '<path d="M3 13 13 3M7 3h6v6"/>',
  pen: '<path d="M2.5 12.5c1.6-3.4 3.2-.2 4.6-2.6 1.3-2.2 2.4-6.1 4.4-6.8 1.4-.5 2.4.5 2 1.8"/>',
};
const icon = n => `<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICON[n]}</svg>`;

function hubSource({ g, id, hubUrl, api }) {
  const base = res => hubUrl(g, `${id}/${res}`);
  const fileUrl = rel => base('file') + '&rel=' + encodeURIComponent(rel);
  return {
    id, fileUrl, kind: 'hub',
    async load() {
      const R = (await api(base('review'))).review;
      return { title: R.title, meta: [R.status, R.line, R.shots].filter(Boolean).join(' · '), spec: R.spec, media: R.media,
        annotations: R.annotations.map(a => ({ ...a, img: fileUrl(a.图) })) };
    },
    videoInfo: rel => api(base('videoinfo') + '&rel=' + encodeURIComponent(rel)).then(j => j.info || null),
    local: (rel, how) => api(base(how) + '&rel=' + encodeURIComponent(rel), { method: 'POST', body: '{}' }),
    toggle: '同时建成需求（agent 会按需求去改）',
    note: v => `标记按原始像素记下坐标${v ? '，连同帧号和时间码' : ''}；写的话印在截图下方加出来的一条里，不压画面。截图存在台账 _hub\\批注\\。`,
    async save({ dataUrl, meta, flag }) {
      const a = (await api(base('annotations'), { method: 'POST', body: JSON.stringify({ dataUrl, meta, makeReq: flag }) })).annotation;
      return `已存为批注 ${a.id}${a.需求 ? `，并建成需求 ${a.需求}` : ''}`;
    },
    async remove(a) { const j = await api(base('annotations/' + a.id), { method: 'DELETE' }); return `已删除批注 ${a.id}${j.result?.作废需求 ? `，需求 ${j.result.作废需求} 已作废` : ''}`; },
    empty: `${id} 卡里没有可看的图片或视频（小样、文件两栏里都没有）`,
  };
}

function chatSource({ g, api, files, msgId, uploadFile }) {
  const media = files.filter(f => /^(image|video)\//.test(f.mime)).map(f => ({ rel: String(f.n), name: f.name, video: f.mime.startsWith('video/'), size: f.size, file: f }));
  const HEAD = /^(?:>M\d+\s+)?\[F\d+\]\s*批注 F(\d+)(?:\s+第 (\d+) 帧 (\d\d:\d\d:\d\d:\d\d)(?: @[\d.]+fps)?)?(?:\s*·\s*\d+×\d+)?(?:：|:)?\s*/;
  const toAnn = m => { const h = HEAD.exec(m.text) || []; return { id: m.id, n: m.n, img: m.files?.[0] ? `/f/${m.files[0]}` : '', 媒体: h[1] || '', 帧: h[2] ?? '', 时间码: h[3] || '', 文字: m.text.replace(HEAD, '').trim(), 说明: m.text }; };
  return {
    id: media[0] ? 'F' + media[0].rel : '', kind: 'chat', fileUrl: rel => `/f/${rel}`,
    async load() {
      const lists = await Promise.all(media.map(x => api(`/api/groups/${g.id}/files/F${x.rel}/annotations`).then(j => j.annotations).catch(() => [])));
      const seen = new Set(), anns = [];
      for (const m of lists.flat().sort((a, b) => a.n - b.n)) if (!seen.has(m.n)) { seen.add(m.n); anns.push(toAnn(m)); }
      return { title: media.length > 1 ? `${media.length} 个文件` : media[0]?.name || '', meta: msgId ? `来自 ${msgId}` : '', spec: '', media, annotations: anns };
    },
    videoInfo: rel => api(`/api/files/${rel}/videoinfo`).then(j => j.info || null),
    local: (rel, how) => api(`/api/files/${rel}/${how}`, { method: 'POST', body: '{}' }),
    toggle: null,
    note: v => `保存后，带标记的截图会作为你的消息发回本群（引用原消息，写明${v ? '帧号、时间码和' : ''}画面尺寸）；话里写 @名字 就是派活给它。`,
    async save({ dataUrl, meta, text }) {

      const bin = atob(dataUrl.slice(dataUrl.indexOf(',') + 1)), bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      const blob = new Blob([bytes], { type: 'image/jpeg' });
      const file = new File([blob], `批注-F${meta.媒体}${meta.帧 !== '' ? `-第${meta.帧}帧` : ''}.jpg`, { type: 'image/jpeg' });
      const saved = await uploadFile(file, g);
      const where = meta.帧 !== '' ? ` 第 ${meta.帧} 帧 ${meta.时间码} @${meta.fps}fps` : '';
      const body = `${msgId ? '>' + msgId + ' ' : ''}[${saved.id}] 批注 F${meta.媒体}${where} · ${meta.尺寸[0]}×${meta.尺寸[1]}${text ? '：' + text : ''}`;
      const j = await api(`/api/groups/${g.id}/messages`, { method: 'POST', body: JSON.stringify({ text: body }) });
      return `已发到群里（${j.msg?.id || '新消息'}）${j.tasks?.length ? `，派给了 ${j.tasks.length} 位` : ''}`;
    },
    async remove(a) { await api(`/api/messages/${a.id}/recall`, { method: 'POST', body: '{}' }); return `已撤回批注消息 ${a.id}`; },
    empty: '这条消息里没有图片或视频',
  };
}

export async function openReview(ctx) {
  const { g, api, toast } = ctx;
  const SRC = ctx.chat ? chatSource({ g, api, uploadFile: ctx.uploadFile, ...ctx.chat }) : hubSource(ctx);
  const id = SRC.id;
  let R;
  try { R = await SRC.load(); } catch (e) { toast(/not found/.test(e.message) ? '审阅器要重启 agent desk 后才能用' : '打不开审阅器：' + e.message); return; }
  if (!R.media.length) { toast(SRC.empty); return; }
  const fileUrl = SRC.fileUrl;

  const S = {
    cur: (R.media.find(m => m.rel === String(ctx.chat?.start)) || R.media.find(m => m.video) || R.media[0]).rel,
    nat: null, view: { k: 1, x: 0, y: 0 }, tool: 'hand',
    color: (c => COLORS.some(x => x[0] === c) ? c : COLORS[0][0])(ls.get('hub.ann.color', COLORS[0][0])),
    lwi: (i => i >= 0 && i < WIDTHS.length ? i : 1)(+ls.get('hub.ann.width', 1)),
    shapes: [], draft: null, items: R.annotations, showing: null, hover: null, playing: false, frame: 0, dur: 0,
    vinfo: null, manualFps: null, measuredFps: null, busy: false, confirmDel: null, muted: true, makeReq: true, off: 0, target: null,
  };
  const savedFpsKey = `desk.fpsm.${g.project}`;
  const fps = () => S.manualFps || S.vinfo?.fps || S.measuredFps || +ls.get(savedFpsKey, 0) || guessFps(R.spec);
  const fpsFrom = () => S.manualFps ? '手选' : S.vinfo?.fps ? '视频' : S.measuredFps ? '播放时测出' : +ls.get(savedFpsKey, 0) ? '上次选的' : '项目规格';
  const curMedia = () => R.media.find(m => m.rel === S.cur);
  const isVideo = () => !S.showing && !!curMedia()?.video;
  const total = () => S.vinfo?.frames && fps() === S.vinfo.fps ? S.vinfo.frames : Math.max(1, Math.round(S.dur * fps()));
  const lw = () => Math.round((S.nat ? Math.max(2, S.nat.w / 480) : 3) * WIDTHS[S.lwi][1] * 10) / 10;

  const LOADING = '正在读取…（一直停在这里多半是浏览器放不了这种编码，点右上角「本机打开」）';

  const root = h('div', { class: 'rv', role: 'dialog', 'aria-label': `审阅 ${id}` });
  root.innerHTML = `
    <header class="rv-bar"><b class="rv-id">${esc(id)}</b><span class="rv-title">${esc(R.title)}</span><span class="rv-meta">${esc(R.meta)}</span>
      <select class="rv-media" aria-label="选择文件" ${R.media.length > 1 ? '' : 'hidden'}>${R.media.map(m => `<option value="${esc(m.rel)}">${esc(m.name)}</option>`).join('')}</select>
      <span class="rv-showing" hidden></span><span class="rv-sp"></span>
      <span class="rv-zoom"><button data-a="fit" title="适合窗口（F）">适合</button><button data-a="actual" title="原始大小（1）">100%</button></span>
      <span class="rv-local"><button data-a="open" title="用本机默认程序打开这个源文件（浏览器放不了的编码就用它）">本机打开</button><button data-a="reveal" title="在资源管理器里打开所在目录并选中这个文件">打开目录</button></span>
      ${SRC.kind === 'chat' && ctx.preview ? '<button data-a="info" title="文件信息、用本机程序打开、在资源管理器中定位">文件信息</button>' : ''}<button class="rv-x" data-a="close" title="关闭（Esc）" aria-label="关闭">✕</button></header>
    <div class="rv-tools" role="toolbar" aria-label="标注工具">
      <span class="rv-grp">${TOOLS.map(([t, n, k]) => `<button data-tool="${t}" title="${n}（${k}）${t === 'rect' || t === 'ellipse' ? '，按住 Shift 画正的' : ''}">${icon(t)}${n}</button>`).join('')}</span>
      <span class="rv-grp rv-colors">${COLORS.map(([c, n]) => `<button class="sw" data-color="${c}" style="--c:${c};--h:${haloOf(c)}" title="${n}" aria-label="颜色：${n}"></button>`).join('')}</span>
      <span class="rv-grp">${WIDTHS.map(([n, m], i) => `<button class="lw" data-lw="${i}" title="${n}（[ ] 切换）"><i style="height:${Math.round(2 + m * 2.2)}px"></i>${n}</button>`).join('')}</span>
      <span class="rv-grp"><button data-a="undo" title="撤销上一笔（Ctrl+Z）">撤销</button><button data-a="clear" title="清掉这次画的所有标记">清空</button></span>
      <span class="rv-cur" aria-live="polite"></span></div>
    <div class="rv-body">
      <div class="rv-stage"><div class="rv-content"></div><div class="rv-loading"></div></div>
      <aside class="rv-side">
        <div class="rv-note"><div class="rv-h">这一处要改什么</div>
          <textarea rows="4" placeholder="请填写批注内容"></textarea>
          ${SRC.toggle ? `<label class="rv-tog"><input type="checkbox" checked> ${esc(SRC.toggle)}</label>` : ''}
          <div class="rv-btns"><button class="btn primary" data-a="save">保存批注</button><button class="btn" data-a="savecopy">保存并复制截图</button></div>
          <p class="rv-fnote"></p></div>
        <div class="rv-h rv-count"></div><div class="rv-list"></div>
      </aside></div>
    <footer class="rv-foot"></footer>`;
  const $ = s => root.querySelector(s);
  const stage = $('.rv-stage'), content = $('.rv-content');
  document.body.append(root);
  document.body.classList.add('rv-open');

  let vid = null, svg = null;
  const setView = v => { S.view = v; content.style.transform = `translate(${v.x}px, ${v.y}px) scale(${v.k})`; content.classList.toggle('pixel', v.k >= 2); $('[data-a="actual"]').textContent = Math.round(v.k * 100) + '%'; };
  const fit = () => { if (!S.nat) return; const r = stage.getBoundingClientRect(), k = Math.min((r.width - 40) / S.nat.w, (r.height - 40) / S.nat.h, 4); setView({ k, x: (r.width - S.nat.w * k) / 2, y: (r.height - S.nat.h * k) / 2 }); };
  const actual = (cx, cy) => { if (!S.nat) return; const r = stage.getBoundingClientRect(), v = S.view, px = cx ?? r.width / 2, py = cy ?? r.height / 2; setView({ k: 1, x: px - (px - v.x) / v.k, y: py - (py - v.y) / v.k }); };
  const drawSvg = () => { if (svg) svg.innerHTML = [...S.shapes, ...(S.draft ? [S.draft] : [])].map(shapeSvg).join(''); renderCur(); };
  function loadMedia() {
    S.nat = null; S.shapes = []; S.draft = null; S.frame = 0; S.playing = false; S.vinfo = null; S.manualFps = null; S.measuredFps = null; S.dur = 0;
    content.innerHTML = ''; content.style.visibility = 'hidden'; $('.rv-loading').hidden = false; $('.rv-loading').textContent = LOADING; vid = null; svg = null;
    const src = S.showing ? S.showing.img : fileUrl(S.cur);
    const onLoaded = (w, hgt) => {
      S.nat = { w, h: hgt }; content.style.width = w + 'px'; content.style.height = hgt + 'px'; content.style.visibility = 'visible'; $('.rv-loading').hidden = true;
      if (!S.showing) { svg = document.createElementNS(SVGNS, 'svg'); svg.setAttribute('class', 'rv-shapes'); svg.setAttribute('viewBox', `0 0 ${w} ${hgt}`); svg.setAttribute('width', w); svg.setAttribute('height', hgt); content.append(svg); }
      requestAnimationFrame(fit); renderFoot();
    };
    if (isVideo()) {
      vid = h('video', { class: 'rv-media-el', src, playsinline: true, preload: 'auto' }); vid.muted = S.muted;
      vid.onerror = () => { $('.rv-loading').textContent = '浏览器播放不了这种编码。点右上角「本机打开」用本机程序看，或「打开目录」找到它。'; };
      vid.onloadedmetadata = () => { S.dur = vid.duration || 0; onLoaded(vid.videoWidth, vid.videoHeight); calibrate(); };

      vid.onplay = () => { S.playing = true; renderTime(); loop(); };
      vid.onpause = () => { S.playing = false; if (S.target == null) S.frame = Math.min(total() - 1, Math.floor(vid.currentTime * fps() + 1e-3)); renderTime(); };
      content.append(vid);
      const want = S.cur; SRC.videoInfo(S.cur).then(info => { if (want === S.cur && !S.showing) { S.vinfo = info; renderFoot(); } }).catch(() => { });
    } else {
      const img = h('img', { class: 'rv-media-el', src, alt: '', draggable: 'false' });
      img.onload = () => onLoaded(img.naturalWidth, img.naturalHeight);
      content.append(img);
    }
    renderHead(); renderFoot(); renderSide();
  }

  const frameOf = mt => Math.max(0, Math.min(total() - 1, Math.round((mt - S.off) * fps())));
  function calibrate() {
    S.off = 0; if (!vid?.requestVideoFrameCallback) return;
    vid.requestVideoFrameCallback((_, md) => { if (md && Math.abs(md.mediaTime) < 0.5 && vid.currentTime < 0.5 / fps()) S.off = md.mediaTime; });
    try { vid.currentTime = 0; } catch { }
  }
  let last = null; const gaps = [];
  function loop() {
    if (!vid) return;
    const tick = (_, md) => {
      if (!vid) return;
      S.frame = md ? frameOf(md.mediaTime) : Math.min(total() - 1, Math.floor(vid.currentTime * fps() + 1e-3));
      if (md && !S.vinfo && !S.measuredFps) {
        if (last && md.presentedFrames === last.presentedFrames + 1) { const d = md.mediaTime - last.mediaTime; if (d > 0.002 && d < 0.2) gaps.push(d); }
        last = md;
        if (gaps.length >= 24) { const m = Math.min(...gaps), near = gaps.filter(x => x < m * 1.5), f = snapFps(near.length / near.reduce((a, b) => a + b, 0)); if (f >= 10 && f <= 120) S.measuredFps = f; }
      }
      renderTime();
      if (!vid.paused) vid.requestVideoFrameCallback ? vid.requestVideoFrameCallback(tick) : requestAnimationFrame(() => tick());
    };
    vid.requestVideoFrameCallback ? vid.requestVideoFrameCallback(tick) : requestAnimationFrame(() => tick());
  }
  const seekFrame = f => new Promise(resolve => {
    if (!vid || !Number.isFinite(vid.duration) || !(fps() > 0)) return resolve();
    const t = Math.max(0, Math.min(total() - 1, Math.round(+f || 0)));
    S.target = t; vid.pause();
    let shown = null, seeked = false, ended = false, timer = 0, hnd = 0;
    const finish = () => { if (ended) return; ended = true; clearTimeout(timer); if (S.target === t) { S.target = null; S.frame = shown ?? t; renderTime(); } else if (hnd && vid?.cancelVideoFrameCallback) try { vid.cancelVideoFrameCallback(hnd); } catch { } resolve(); };
    const watch = () => { hnd = vid.requestVideoFrameCallback((_, md) => { shown = frameOf(md.mediaTime); if (ended) { if (S.target == null && S.frame === t && shown !== t) { S.frame = shown; renderTime(); } return; } if (seeked) finish(); else watch(); }); };
    if (vid.requestVideoFrameCallback) watch();
    const done = () => { vid.removeEventListener('seeked', done); seeked = true; if (!vid.requestVideoFrameCallback || shown === t) finish(); else timer = setTimeout(finish, 250); };
    vid.addEventListener('seeked', done);
    vid.currentTime = Math.min((t + 0.5) / fps(), Math.max(0, vid.duration - 0.001));
  });
  const step = n => seekFrame((S.target ?? S.frame) + n);
  let holdT = null;
  const stopHold = () => { if (holdT) { clearTimeout(holdT.t); clearInterval(holdT.i); holdT = null; } };
  const hold = (btn, n) => {
    btn.onpointerdown = e => { if (e.button !== 0) return; e.preventDefault(); stopHold(); step(n); const x = { t: 0, i: 0 }; x.t = setTimeout(() => { x.i = setInterval(() => step(n), 70); }, 380); holdT = x; };
    btn.onpointerup = btn.onpointerleave = btn.onpointercancel = stopHold;
    btn.onclick = e => { if (e.detail === 0) step(n); };
  };
  const jumpTo = s => {
    const t = String(s || '').trim(); if (!t) return;
    if (t.includes(':')) { const p = t.split(':').map(x => +x || 0); while (p.length < 4) p.unshift(0); const [hh, mm, ss, ff] = p.slice(-4); seekFrame(((hh * 60 + mm) * 60 + ss) * (Math.round(fps()) || 25) + ff); }
    else seekFrame(+t);
  };
  const togglePlay = () => { if (vid) vid.paused ? vid.play() : vid.pause(); };

  function renderHead() {
    const sh = $('.rv-showing'); sh.hidden = !S.showing;
    if (S.showing) { sh.innerHTML = `正在看批注 ${esc(S.showing.id)} <button class="btn small" data-a="back">回到画面</button>`; }
    $('.rv-media').hidden = R.media.length < 2 || !!S.showing; $('.rv-media').value = S.cur;
    if (SRC.kind === 'chat') { $('.rv-id').textContent = S.showing ? S.showing.id : 'F' + S.cur; $('.rv-title').textContent = S.showing ? '批注' : (curMedia()?.name || ''); }
    $('.rv-tools').hidden = !!S.showing; $('.rv-note').hidden = !!S.showing;
    root.querySelectorAll('[data-tool]').forEach(b => b.classList.toggle('on', b.dataset.tool === S.tool));
    root.querySelectorAll('[data-color]').forEach(b => b.classList.toggle('on', b.dataset.color === S.color));
    root.querySelectorAll('[data-lw]').forEach(b => { b.classList.toggle('on', +b.dataset.lw === S.lwi); b.querySelector('i').style.background = S.color; b.querySelector('i').style.outlineColor = haloOf(S.color); });
    stage.className = 'rv-stage tool-' + (S.showing ? 'hand' : S.tool);
    renderCur();
  }
  function renderCur() {
    const cname = (COLORS.find(x => x[0] === S.color) || COLORS[0])[1];
    $('.rv-cur').textContent = (S.tool !== 'hand' ? `${cname} · ${WIDTHS[S.lwi][0]}` : '') + (S.shapes.length ? ` · 这次画了 ${S.shapes.length} 笔` : '');
    root.querySelector('[data-a="undo"]').disabled = !S.shapes.length; root.querySelector('[data-a="clear"]').disabled = !S.shapes.length;
  }
  function renderFoot() {
    const f = $('.rv-foot');
    if (!isVideo()) { f.innerHTML = `<span class="rv-tc">${S.showing ? `批注截图 ${esc(S.showing.id)}` : '图片'}</span><span class="rv-sp"></span><span class="rv-coord"></span>`; renderCoord(); return; }
    const fp = fps(), opts = [...new Set([fp, ...(S.vinfo ? [S.vinfo.fps] : []), ...FPS_LIST])].sort((a, b) => a - b);
    const tip = S.vinfo ? `从视频文件里读到：${S.vinfo.fps} fps，共 ${S.vinfo.frames} 帧${S.vinfo.可变帧率 ? '。这是可变帧率的视频，逐帧可能不准' : ''}${S.manualFps && S.manualFps !== S.vinfo.fps ? `。你现在手选了 ${S.manualFps}，和视频不一致，帧号会对不上` : ''}` : `视频文件里读不到帧率，现在用的是${fpsFrom()}的 ${fp} fps；播放一下会自动测出来，不对就在这里选`;
    f.innerHTML = `<span class="rv-step">
        <button data-a="first" title="第一帧（Home）">⏮</button><button data-hold="-10" title="往回 10 帧（Shift+←，按住连续退）">−10</button>
        <button data-hold="-1" title="上一帧（← 或 ,；按住连续退）">◀ 上一帧</button>
        <button class="rv-play" data-a="play" title="播放/暂停（空格）">${S.playing ? '❚❚' : '▶'}</button>
        <button data-hold="1" title="下一帧（→ 或 .；按住连续进）">下一帧 ▶</button><button data-hold="10" title="往前 10 帧（Shift+→，按住连续进）">+10</button>
        <button data-a="last" title="最后一帧（End）">⏭</button></span>
      <input class="rv-scrub" type="range" min="0" step="1" aria-label="时间轴">
      <span class="rv-tc"><b class="rv-tcv"></b> 第 <input class="rv-fnum" inputmode="numeric" title="输帧号（或时间码 00:00:04:12）回车跳过去" aria-label="跳到第几帧"> / <span class="rv-tot"></span> 帧</span>
      <select class="rv-fps ${S.manualFps && S.vinfo && S.manualFps !== S.vinfo.fps ? 'warn' : ''}" title="${esc(tip)}" aria-label="帧率">${opts.map(o => `<option value="${o}" ${o === fp ? 'selected' : ''}>${o} fps${o === fp && fpsFrom() !== '手选' ? `（${fpsFrom()}）` : S.vinfo && o === S.vinfo.fps ? '（视频）' : ''}</option>`).join('')}</select>
      <button data-a="mute">${S.muted ? '静音' : '有声'}</button><span class="rv-sp"></span><span class="rv-coord"></span>`;
    f.querySelectorAll('[data-hold]').forEach(b => hold(b, +b.dataset.hold));
    const sc = f.querySelector('.rv-scrub'); sc.oninput = () => seekFrame(+sc.value);
    const fn = f.querySelector('.rv-fnum');
    fn.onfocus = () => { fn.dataset.editing = '1'; fn.select(); };
    fn.onblur = () => { delete fn.dataset.editing; renderTime(); };
    fn.oninput = () => { fn.value = fn.value.replace(/[^\d:]/g, ''); };
    fn.onkeydown = e => { if (e.key === 'Enter') { jumpTo(fn.value); fn.blur(); } else if (e.key === 'Escape') fn.blur(); else if (e.key === 'ArrowUp' || e.key === 'ArrowDown') { e.preventDefault(); const n = Math.max(0, Math.min(total() - 1, (+fn.value || 0) + (e.key === 'ArrowUp' ? 1 : -1))); fn.value = n; seekFrame(n); } };
    f.querySelector('.rv-fps').onchange = e => { const v = +e.target.value; S.manualFps = S.vinfo && v === S.vinfo.fps ? null : v; if (!S.vinfo) ls.set(savedFpsKey, v); renderFoot(); };
    renderTime(); renderCoord();
  }
  function renderTime() {
    if (!isVideo()) return;
    const f = $('.rv-foot'), tot = total();
    const sc = f.querySelector('.rv-scrub'); if (sc) { sc.max = tot - 1; sc.value = Math.min(S.frame, tot - 1); }
    const tv = f.querySelector('.rv-tcv'); if (tv) tv.textContent = timecode(S.frame, fps());
    const fn = f.querySelector('.rv-fnum'); if (fn && !fn.dataset.editing) fn.value = S.frame;
    const t = f.querySelector('.rv-tot'); if (t) t.textContent = tot - 1;
    const p = f.querySelector('.rv-play'); if (p) p.textContent = S.playing ? '❚❚' : '▶';
  }
  function renderCoord() { const c = $('.rv-coord'); if (c) c.textContent = (S.nat ? `${S.nat.w}×${S.nat.h}` : '') + (S.hover ? `　鼠标 x ${Math.round(S.hover.x)}，y ${Math.round(S.hover.y)}` : ''); }
  function renderSide() {
    $('.rv-fnote').textContent = SRC.note(isVideo());
    $('.rv-count').textContent = `批注（${S.items.length}）`;
    const list = $('.rv-list'); list.innerHTML = S.items.length ? '' : '<div class="rv-empty">还没有批注</div>';
    for (const a of [...S.items].reverse()) {
      const it = h('div', { class: 'rv-item' + (S.showing?.id === a.id ? ' on' : '') });
      it.innerHTML = `<button class="rv-thumb" title="查看"><img src="${esc(a.img)}" alt="" loading="lazy"></button>
        <div class="rv-info"><div class="rv-row"><b>${esc(a.id)}</b>${a.帧 !== '' && a.帧 != null ? `<span>第 ${esc(a.帧)} 帧 · ${esc(a.时间码)}</span>` : ''}${a.需求 ? `<span class="rv-req">${esc(a.需求)}</span>` : ''}</div>
        <div class="rv-text">${esc(a.文字 || '（没写文字）')}</div>
        <div class="rv-acts"><button class="btn small" data-c="img">复制截图</button><button class="btn small" data-c="txt">复制文字</button><button class="btn small ${S.confirmDel === a.id ? 'danger' : ''}" data-c="del">${S.confirmDel === a.id ? '再点一次删除' : '删除'}</button></div></div>`;
      it.querySelector('.rv-thumb').onclick = () => { S.showing = a; loadMedia(); };
      it.querySelector('[data-c="img"]').onclick = () => copyImage(a);
      it.querySelector('[data-c="txt"]').onclick = async () => { await navigator.clipboard.writeText(a.说明 || ''); toast(`批注 ${a.id} 的文字已复制（含帧号、坐标、截图路径）`); };
      it.querySelector('[data-c="del"]').onclick = () => del(a);
      list.append(it);
    }
  }

  async function reload() { try { R = await SRC.load(); S.items = R.annotations; } catch { } renderSide(); }
  async function save(andCopy) {
    if (!S.nat || S.busy) return;
    const text = $('.rv-note textarea').value.trim();
    if (!S.shapes.length && !text) { toast('先画个标记，或写一句话'); return; }
    S.busy = true;
    try {
      if (vid && !vid.paused) vid.pause();
      const el = vid || content.querySelector('img');
      const v = !!vid, fp = fps();
      const label = `${SRC.kind === 'chat' ? 'F' + S.cur + ' ' + (curMedia()?.name || '') : id + ' ' + (R.title || '')}${v ? ` · 第 ${S.frame} 帧 ${timecode(S.frame, fp)} @${fp}fps` : ''} · ${S.nat.w}×${S.nat.h}`;
      const dataUrl = compose(el, S.nat, S.shapes, label, text);
      const meta = { 媒体: S.cur, 帧: v ? S.frame : '', 时间码: v ? timecode(S.frame, fp) : '', fps: v ? fp : '', 尺寸: [S.nat.w, S.nat.h], 图形: S.shapes, 文字: text };
      const said = await SRC.save({ dataUrl, meta, text, flag: !!$('.rv-tog input')?.checked });
      S.shapes = []; $('.rv-note textarea').value = ''; drawSvg();
      await reload();
      if (andCopy && S.items.length) await copyImage(S.items[S.items.length - 1]);
      toast(said + (andCopy ? '；截图已复制' : ''));
      ctx.onChanged?.();
    } catch (e) { toast(/not found/.test(e.message) ? '存批注要重启 agent desk 后才能用' : e.message); } finally { S.busy = false; }
  }
  async function copyImage(a) {
    try {
      const img = await loadImg(a.img); const cv = document.createElement('canvas'); cv.width = img.naturalWidth; cv.height = img.naturalHeight; cv.getContext('2d').drawImage(img, 0, 0);
      const blob = await new Promise(r => cv.toBlob(r, 'image/png')); await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      toast(`批注 ${a.id} 的截图已复制，可以直接粘进对话`);
    } catch (e) { toast(`复制图片没成功（${e.message}），可以用「复制文字」，里面有截图路径`); }
  }
  async function del(a) {
    if (S.confirmDel !== a.id) { S.confirmDel = a.id; renderSide(); setTimeout(() => { if (S.confirmDel === a.id) { S.confirmDel = null; renderSide(); } }, 3000); return; }
    try {
      const said = await SRC.remove(a);
      S.confirmDel = null; if (S.showing?.id === a.id) { S.showing = null; loadMedia(); }
      await reload(); toast(said); ctx.onChanged?.();
    } catch (e) { toast(e.message); }
  }

  const toNative = e => { const r = stage.getBoundingClientRect(), v = S.view; return { x: (e.clientX - r.left - v.x) / v.k, y: (e.clientY - r.top - v.y) / v.k }; };
  stage.addEventListener('wheel', e => {
    e.preventDefault(); const r = stage.getBoundingClientRect(), cx = e.clientX - r.left, cy = e.clientY - r.top, v = S.view;
    const k = Math.min(16, Math.max(0.05, v.k * Math.exp(-e.deltaY * 0.0015))); setView({ k, x: cx - (cx - v.x) * (k / v.k), y: cy - (cy - v.y) * (k / v.k) });
  }, { passive: false });
  let spaceDown = false;
  stage.onpointerdown = e => {
    if (e.button === 1 || S.tool === 'hand' || spaceDown || S.showing) {
      const sx = e.clientX, sy = e.clientY, v0 = S.view;
      const mv = ev => setView({ ...v0, x: v0.x + ev.clientX - sx, y: v0.y + ev.clientY - sy });
      const up = () => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); };
      addEventListener('pointermove', mv); addEventListener('pointerup', up); return;
    }
    if (e.button !== 0 || !S.nat) return;
    if (vid && !vid.paused) vid.pause();
    const a = toNative(e), look = { 颜色: S.color, 粗细: lw() };
    const finish = (mv, up) => { removeEventListener('pointermove', mv); removeEventListener('pointerup', up); S.draft = null; };
    if (S.tool === 'pen') {
      const pts = [[a.x, a.y]], minD = 1.5 / S.view.k;
      const mv = ev => { const b = toNative(ev), l = pts[pts.length - 1]; if (Math.hypot(b.x - l[0], b.y - l[1]) >= minD) { pts.push([b.x, b.y]); S.draft = { 类型: '画笔', 点: pts, ...look }; drawSvg(); } };
      const up = () => {
        finish(mv, up); const xs = pts.map(q => q[0]), ys = pts.map(q => q[1]);
        if (Math.max(...xs) - Math.min(...xs) + Math.max(...ys) - Math.min(...ys) >= 4) S.shapes.push({ 类型: '画笔', 点: simplify(pts, Math.max(0.5, look.粗细 * 0.12)).map(q => [Math.round(q[0] * 10) / 10, Math.round(q[1] * 10) / 10]), ...look });
        drawSvg();
      };
      addEventListener('pointermove', mv); addEventListener('pointerup', up); return;
    }
    const mk = (b, sq) => {
      if (S.tool === 'arrow') return { 类型: '箭头', x1: a.x, y1: a.y, x2: b.x, y2: b.y, ...look };
      let dx = b.x - a.x, dy = b.y - a.y;
      if (sq) { const d = Math.max(Math.abs(dx), Math.abs(dy)); dx = Math.sign(dx || 1) * d; dy = Math.sign(dy || 1) * d; }
      return { 类型: S.tool === 'ellipse' ? '圈' : '框', x: Math.min(a.x, a.x + dx), y: Math.min(a.y, a.y + dy), w: Math.abs(dx), h: Math.abs(dy), ...look };
    };
    const mv = ev => { S.draft = mk(toNative(ev), ev.shiftKey); drawSvg(); };
    const up = ev => { finish(mv, up); const s = mk(toNative(ev), ev.shiftKey); if (s.类型 === '箭头' ? Math.hypot(s.x2 - s.x1, s.y2 - s.y1) > 6 : s.w > 3 && s.h > 3) S.shapes.push(s); drawSvg(); };
    addEventListener('pointermove', mv); addEventListener('pointerup', up);
  };
  stage.onpointermove = e => { if (!S.nat) return; const p = toNative(e); S.hover = p.x >= 0 && p.y >= 0 && p.x <= S.nat.w && p.y <= S.nat.h ? p : null; renderCoord(); };
  stage.onpointerleave = () => { S.hover = null; renderCoord(); };
  stage.ondblclick = e => { if (S.tool !== 'hand' && !S.showing) return; const r = stage.getBoundingClientRect(); Math.abs(S.view.k - 1) < 0.01 ? fit() : actual(e.clientX - r.left, e.clientY - r.top); };

  root.addEventListener('click', e => {
    const t = e.target.closest('[data-tool],[data-color],[data-lw],[data-a]'); if (!t) return;
    if (t.dataset.tool) { S.tool = t.dataset.tool; renderHead(); }
    else if (t.dataset.color) { S.color = t.dataset.color; ls.set('hub.ann.color', S.color); renderHead(); }
    else if (t.dataset.lw) { S.lwi = +t.dataset.lw; ls.set('hub.ann.width', S.lwi); renderHead(); }
    else ({
      fit, actual: () => actual(), close, undo: () => { S.shapes.pop(); drawSvg(); }, clear: () => { S.shapes = []; drawSvg(); },
      save: () => save(false), savecopy: () => save(true), back: backToFrame, play: togglePlay, first: () => seekFrame(0), last: () => seekFrame(total() - 1),
      info: () => { const m = curMedia(); close(); if (m?.file) ctx.preview?.(m.file); },

      open: () => SRC.local(S.cur, 'open').then(() => toast('已用本机程序打开：' + (curMedia()?.name || ''))).catch(err => toast(err.message)),
      reveal: () => SRC.local(S.cur, 'reveal').then(() => toast('已在资源管理器里选中')).catch(err => toast(err.message)),
      mute: () => { S.muted = !S.muted; if (vid) vid.muted = S.muted; t.textContent = S.muted ? '静音' : '有声'; },
    })[t.dataset.a]?.();
  });
  $('.rv-media').onchange = e => { S.cur = e.target.value; loadMedia(); };
  function backToFrame() { const a = S.showing; S.showing = null; if (a?.媒体 && R.media.some(m => m.rel === a.媒体)) S.cur = a.媒体; loadMedia(); if (a && a.帧 !== '' && a.帧 != null) setTimeout(() => seekFrame(+a.帧), 500); }

  const onKey = e => {
    if (e.target.closest?.('textarea, input, select')) { if (e.key === 'Escape') e.target.blur(); return; }
    const v = isVideo();
    if (e.key === 'Escape') { e.stopPropagation(); if (S.draft) { S.draft = null; drawSvg(); } else if (S.showing) backToFrame(); else close(); }
    else if (e.key === ' ') { e.preventDefault(); if (v) togglePlay(); else spaceDown = true; }
    else if ((e.key === 'ArrowRight' || e.key === '.') && v) { e.preventDefault(); step(e.shiftKey ? 10 : 1); }
    else if ((e.key === 'ArrowLeft' || e.key === ',') && v) { e.preventDefault(); step(e.shiftKey ? -10 : -1); }
    else if (e.key === 'Home' && v) { e.preventDefault(); seekFrame(0); }
    else if (e.key === 'End' && v) { e.preventDefault(); seekFrame(total() - 1); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'z') { e.preventDefault(); S.shapes.pop(); drawSvg(); }
    else if (e.ctrlKey || e.metaKey || e.altKey) return;
    else if (S.showing) return;
    else if ('hv'.includes(e.key.toLowerCase())) { S.tool = 'hand'; renderHead(); }
    else if ('rm'.includes(e.key.toLowerCase())) { S.tool = 'rect'; renderHead(); }
    else if ('oe'.includes(e.key.toLowerCase())) { S.tool = 'ellipse'; renderHead(); }
    else if (e.key.toLowerCase() === 'a') { S.tool = 'arrow'; renderHead(); }
    else if ('pb'.includes(e.key.toLowerCase())) { S.tool = 'pen'; renderHead(); }
    else if (e.key === '[') { S.lwi = Math.max(0, S.lwi - 1); ls.set('hub.ann.width', S.lwi); renderHead(); }
    else if (e.key === ']') { S.lwi = Math.min(WIDTHS.length - 1, S.lwi + 1); ls.set('hub.ann.width', S.lwi); renderHead(); }
    else if (e.key === 'f') fit();
    else if (e.key === '1') actual();
  };
  const onKeyUp = e => { if (e.key === ' ') spaceDown = false; };
  const onResize = () => fit();
  addEventListener('keydown', onKey, true); addEventListener('keyup', onKeyUp); addEventListener('resize', onResize); addEventListener('pointerup', stopHold);
  function close() {
    stopHold(); removeEventListener('keydown', onKey, true); removeEventListener('keyup', onKeyUp); removeEventListener('resize', onResize); removeEventListener('pointerup', stopHold);
    if (vid) { try { vid.pause(); vid.removeAttribute('src'); vid.load(); } catch { } }
    vid = null; root.remove(); document.body.classList.remove('rv-open');
  }

  if (ctx.startAnnotation) { const a = S.items.find(x => x.id === ctx.startAnnotation); if (a) S.showing = a; }
  loadMedia();
  return { close };
}
