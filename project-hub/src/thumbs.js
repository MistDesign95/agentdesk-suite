import { rpc, fileUrl } from './api.js';

const failed = new Set();
let running = false;

export async function fillPreviews(data, onDone) {
  if (running || data.sample) return;
  const todo = data.cards.filter(c => c.type === 'V' && !c.fields.预览 && !failed.has(`${data.root}|${c.id}`) && media(c));
  if (!todo.length) return;
  running = true;
  try {
    for (const c of todo.slice(0, 6)) {
      const m = media(c);
      try {
        const url = m.video ? await contactSheet(fileUrl(data.root, m.video)) : await shrink(fileUrl(data.root, m.image));
        await rpc('preview', { root: data.root, id: c.id, dataUrl: url });
      } catch { failed.add(`${data.root}|${c.id}`); }
    }
    onDone && onDone();
  } finally { running = false; }
}

const A = v => (Array.isArray(v) ? v : v ? [v] : []);
function media(c) {
  const all = [...A(c.fields.小样), ...A(c.fields.文件)];
  const image = all.find(f => /\.(png|jpe?g|webp|gif|bmp)$/i.test(f));
  const video = all.find(f => /\.(mp4|m4v|mov|webm)$/i.test(f));
  return image || video ? { image, video } : null;
}

function shrink(src) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const s = Math.min(1, 512 / Math.max(img.naturalWidth, img.naturalHeight));
      const cv = document.createElement('canvas');
      cv.width = Math.max(1, Math.round(img.naturalWidth * s)); cv.height = Math.max(1, Math.round(img.naturalHeight * s));
      const g = cv.getContext('2d'); g.fillStyle = '#222'; g.fillRect(0, 0, cv.width, cv.height);
      g.drawImage(img, 0, 0, cv.width, cv.height);
      resolve(cv.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = () => reject(new Error('图片读不了'));
    img.src = src;
  });
}

function contactSheet(src) {
  return new Promise((resolve, reject) => {
    const v = document.createElement('video');
    v.muted = true; v.preload = 'auto'; v.playsInline = true; v.src = src;
    const timer = setTimeout(() => reject(new Error('视频超时')), 30000);
    v.onerror = () => { clearTimeout(timer); reject(new Error('这个视频格式看板放不了')); };
    v.onloadedmetadata = async () => {
      try {
        const n = 9, cols = 3, cw = 320, ch = Math.round(cw * (v.videoHeight / v.videoWidth || 9 / 16));
        const cv = document.createElement('canvas'); cv.width = cw * cols; cv.height = ch * Math.ceil(n / cols);
        const g = cv.getContext('2d'); g.fillStyle = '#111'; g.fillRect(0, 0, cv.width, cv.height);
        const dur = isFinite(v.duration) && v.duration > 0 ? v.duration : 1;
        for (let i = 0; i < n; i++) {
          await seek(v, dur * (i + 0.5) / n);
          g.drawImage(v, (i % cols) * cw, Math.floor(i / cols) * ch, cw, ch);
          g.fillStyle = 'rgba(0,0,0,.55)'; g.fillRect((i % cols) * cw + 6, Math.floor(i / cols) * ch + 6, 64, 20);
          g.fillStyle = '#fff'; g.font = '13px Bahnschrift, Arial'; g.fillText(`${(dur * (i + 0.5) / n).toFixed(1)}s`, (i % cols) * cw + 12, Math.floor(i / cols) * ch + 21);
        }
        clearTimeout(timer); resolve(cv.toDataURL('image/jpeg', 0.8));
      } catch (e) { clearTimeout(timer); reject(e); }
    };
  });
}
function seek(v, t) {
  return new Promise((resolve, reject) => {
    const to = setTimeout(() => reject(new Error('seek 超时')), 8000);
    v.onseeked = () => { clearTimeout(to); resolve(); };
    v.currentTime = Math.min(t, Math.max(0, v.duration - 0.05));
  });
}
