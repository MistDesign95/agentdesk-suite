const dialog = document.querySelector('#screenshot');
const find = name => dialog.querySelector(`[data-shot-${name}]`);
const canvas = dialog.querySelector('canvas');
const context = canvas.getContext('2d');
const modes = [...dialog.querySelectorAll('[data-shot-mode]')];
const inks = [...dialog.querySelectorAll('[data-shot-ink]')];
const text = find('text');
const color = find('color');
let edit;
let redraw;

export function openScreenshot(saveFile) {
  edit = { saveFile, image: null, mode: 'box', marks: [], drag: null, selecting: false, region: null, selection: null, loading: false, saving: false };
  canvas.width = canvas.height = 1;
  text.value = '';
  setInk(inks[0].dataset.shotInk);
  updateControls();
  setStatus('');
  dialog.showModal();
}

export async function openClippedShot(saveFile, blob) {
  openScreenshot(saveFile);
  const session = edit;
  try {
    session.image = await decodeImage(blob);
  } catch (error) { setStatus(error.message, true); return; }
  if (!stillOpen(session)) return;
  finishSelection(null);
  setStatus(`${canvas.width} × ${canvas.height} px · 可直接标注，回车加入消息`);
  find('add').focus();
}

function setStatus(message, error = false) {
  const status = find('status');
  status.textContent = message;
  status.toggleAttribute('data-error', error);
}

function updateControls() {
  const { image, mode, marks, loading, saving, selecting, selection } = edit;
  const busy = loading || saving;
  find('paste').hidden = Boolean(image);
  find('stage').hidden = !image;
  find('markup').hidden = !image || selecting;
  find('capture').disabled = find('pick').disabled = busy;
  find('undo').disabled = busy || marks.length === 0;
  find('full').hidden = find('apply').hidden = !selecting;
  find('full').disabled = busy;
  find('apply').disabled = busy || !selection;
  find('adjust').hidden = !image || selecting;
  find('adjust').disabled = busy;
  find('add').hidden = selecting;
  find('add').disabled = busy || !image;
  find('close').disabled = saving;
  color.disabled = text.disabled = busy;
  text.hidden = mode !== 'text';
  for (const button of inks) button.disabled = busy;
  for (const button of modes) {
    button.disabled = busy;
    button.setAttribute('aria-pressed', String(button.dataset.shotMode === mode));
  }
}

function stillOpen(session) {
  return dialog.open && edit === session;
}

function setInk(ink) {
  color.value = ink;
  for (const button of inks) button.setAttribute('aria-pressed', String(button.dataset.shotInk === ink));
}

function copyFrame(source, width, height) {
  const image = document.createElement('canvas');
  const scale = Math.min(1, 8192 / Math.max(width, height), Math.sqrt(36_000_000 / (width * height)));
  image.width = Math.max(1, Math.floor(width * scale));
  image.height = Math.max(1, Math.floor(height * scale));
  image.getContext('2d').drawImage(source, 0, 0, image.width, image.height);
  return image;
}

async function captureFrame() {
  if (!navigator.mediaDevices?.getDisplayMedia) throw new Error('此浏览器无法直接截图，请粘贴或选择图片。');
  let stream;
  let timer;
  const video = document.createElement('video');
  video.muted = true;
  video.playsInline = true;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: false });
    video.srcObject = stream;
    await Promise.race([video.play(), new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Screen capture timed out')), 5000);
    })]);
    if (!video.videoWidth || !video.videoHeight) throw new Error('No screen frame');
    return copyFrame(video, video.videoWidth, video.videoHeight);
  } catch (error) {
    if (error.name === 'NotAllowedError') throw new Error('未获得屏幕访问权限。可重试、粘贴或选择图片。');
    throw new Error('没有截到画面。请重试、粘贴或选择图片。');
  } finally {
    clearTimeout(timer);
    stream?.getTracks().forEach(track => track.stop());
    video.srcObject = null;
  }
}

async function decodeImage(file) {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    return copyFrame(bitmap, bitmap.width, bitmap.height);
  } catch {
    throw new Error('无法打开这张图片。请尝试 PNG 或 JPEG 格式。');
  } finally {
    bitmap?.close();
  }
}

async function loadImage(readImage, message) {
  const session = edit;
  if (session.loading || session.saving) return;
  session.loading = true;
  updateControls();
  setStatus(message);
  try {
    const image = await readImage();
    if (!stillOpen(session)) return;
    session.image = image;
    session.marks = [];
    session.region = null;
    startSelection();
  } catch (error) {
    if (stillOpen(session)) setStatus(error.message, true);
  } finally {
    session.loading = false;
    if (stillOpen(session)) updateControls();
  }
}

function viewArea() {
  return (!edit.selecting && edit.region) || { x: 0, y: 0, width: edit.image.width, height: edit.image.height };
}

function refreshCanvas() {
  const { width, height } = viewArea();
  canvas.width = width;
  canvas.height = height;
  canvas.style.setProperty('--shot-width', `${width}px`);
  canvas.style.setProperty('--shot-ratio', width / height);
  render();
  updateControls();
}

function selectionStatus() {
  const area = edit.selection;
  setStatus(area ? `${area.width} × ${area.height} px · 拖动选区移动，拖动四角调整` : '在图片上拖动，框选要保留的区域。');
}

function startSelection() {
  edit.selecting = true;
  edit.selection = edit.region;
  edit.drag = null;
  refreshCanvas();
  selectionStatus();
}

function finishSelection(region) {
  edit.selecting = false;
  edit.region = region;
  edit.drag = null;
  refreshCanvas();
  setStatus(`${canvas.width} × ${canvas.height} px`);
}

function corners({ x, y, width, height }) {
  return [{ x, y }, { x: x + width, y }, { x: x + width, y: y + height }, { x, y: y + height }];
}

function selectionDrag(point) {
  const area = edit.selection;
  if (!area) return { anchor: point };
  const points = corners(area);
  const hit = 12 * canvas.width / canvas.getBoundingClientRect().width;
  const index = points.findIndex(p => Math.abs(p.x - point.x) <= hit && Math.abs(p.y - point.y) <= hit);
  if (index !== -1) return { anchor: points[(index + 2) % 4] };
  if (point.x > area.x && point.x < area.x + area.width && point.y > area.y && point.y < area.y + area.height) {
    return { from: area, offset: { x: point.x - area.x, y: point.y - area.y } };
  }
  return { anchor: point };
}

function selectionArea(drag, point) {
  if (drag.from) {
    const { width, height } = drag.from;
    const x = Math.max(0, Math.min(edit.image.width - width, Math.round(point.x - drag.offset.x)));
    const y = Math.max(0, Math.min(edit.image.height - height, Math.round(point.y - drag.offset.y)));
    return { x, y, width, height };
  }
  const { anchor } = drag;
  const x = Math.round(Math.min(point.x, anchor.x));
  const y = Math.round(Math.min(point.y, anchor.y));
  return { x, y, width: Math.round(Math.max(point.x, anchor.x)) - x, height: Math.round(Math.max(point.y, anchor.y)) - y };
}

function drawSelection() {
  const area = edit.drag?.area ?? edit.selection;
  context.save();
  context.fillStyle = 'rgba(15, 23, 42, .56)';
  context.beginPath();
  context.rect(0, 0, canvas.width, canvas.height);
  if (area) context.rect(area.x, area.y, area.width, area.height);
  context.fill('evenodd');
  if (area) {
    const unit = canvas.width / canvas.getBoundingClientRect().width;
    context.lineWidth = unit * 1.5;
    context.strokeStyle = '#7da5ff';
    context.strokeRect(area.x, area.y, area.width, area.height);
    context.fillStyle = '#ffffff';
    for (const p of corners(area)) context.fillRect(p.x - unit * 3, p.y - unit * 3, unit * 6, unit * 6);
  }
  context.restore();
}

function drawMark(mark) {
  const { mode, ink, start, end, unit } = mark;
  context.strokeStyle = '#17191d';
  context.lineJoin = 'round';
  context.lineCap = 'round';
  if (mode === 'text') {
    const size = Math.max(14, unit * 8);
    context.font = `700 ${size}px "Microsoft YaHei UI", "PingFang SC", sans-serif`;
    context.textBaseline = 'top';
    const area = mark.area;
    const maxWidth = Math.max(1, area.width - unit * 2);
    const width = Math.min(context.measureText(mark.label).width, maxWidth);
    const x = Math.max(area.x + unit, Math.min(start.x, area.x + area.width - width - unit));
    const y = Math.max(area.y, Math.min(start.y, area.y + area.height - size - unit));
    context.lineWidth = Math.max(2, unit);
    context.strokeText(mark.label, x, y, maxWidth);
    context.fillStyle = ink;
    context.fillText(mark.label, x, y, maxWidth);
    return;
  }
  context.beginPath();
  if (mode === 'box') {
    context.rect(start.x, start.y, end.x - start.x, end.y - start.y);
  } else if (mode === 'pen') {
    context.moveTo(start.x, start.y);
    for (const point of mark.points) context.lineTo(point.x, point.y);
  } else {
    const angle = Math.atan2(end.y - start.y, end.x - start.x);
    const head = Math.min(unit * 6, Math.hypot(end.x - start.x, end.y - start.y) * .45);
    context.moveTo(start.x, start.y);
    context.lineTo(end.x, end.y);
    context.moveTo(end.x - head * Math.cos(angle - .55), end.y - head * Math.sin(angle - .55));
    context.lineTo(end.x, end.y);
    context.lineTo(end.x - head * Math.cos(angle + .55), end.y - head * Math.sin(angle + .55));
  }
  context.lineWidth = unit * 2;
  context.stroke();
  context.lineWidth = unit * 1.25;
  context.strokeStyle = ink;
  context.stroke();
}

function render() {
  const { x, y } = viewArea();
  context.clearRect(0, 0, canvas.width, canvas.height);
  context.save();
  context.translate(-x, -y);
  context.drawImage(edit.image, 0, 0);
  edit.marks.forEach(drawMark);
  if (edit.selecting) drawSelection();
  else if (edit.drag) drawMark(edit.drag);
  context.restore();
}

function renderSoon() {
  if (redraw) return;
  redraw = requestAnimationFrame(() => {
    redraw = null;
    if (dialog.open && edit?.image) render();
  });
}

function imagePoint(event) {
  const { left, top, width, height } = canvas.getBoundingClientRect();
  const area = viewArea();
  return {
    x: area.x + Math.min(canvas.width, Math.max(0, (event.clientX - left) * canvas.width / width)),
    y: area.y + Math.min(canvas.height, Math.max(0, (event.clientY - top) * canvas.height / height)),
  };
}

find('capture').onclick = () => loadImage(captureFrame, '请在浏览器中选择要截取的内容。');
find('pick').onclick = () => find('file').click();
find('file').onchange = event => {
  const file = event.target.files[0];
  event.target.value = '';
  if (file) loadImage(() => decodeImage(file), '正在打开图片…');
};
dialog.addEventListener('paste', event => {
  const file = [...(event.clipboardData?.files || [])].find(item => item.type.startsWith('image/'));
  if (!file) return;
  event.preventDefault();
  loadImage(() => decodeImage(file), '正在打开截图…');
});
find('close').onclick = () => dialog.close();
find('adjust').onclick = startSelection;
find('full').onclick = () => finishSelection(null);
find('apply').onclick = () => finishSelection(edit.selection);
color.oninput = () => setInk(color.value);
for (const button of inks) button.onclick = () => setInk(button.dataset.shotInk);
dialog.addEventListener('cancel', event => { if (edit.saving) event.preventDefault(); });
dialog.addEventListener('close', () => {
  if (dialog.open) return;
  edit = null;
  canvas.width = canvas.height = 1;
});
for (const button of modes) {
  button.onclick = () => {
    edit.mode = button.dataset.shotMode;
    updateControls();
    if (edit.mode === 'text') text.focus();
  };
}
find('undo').onclick = () => {
  edit.marks.pop();
  render();
  updateControls();
};

canvas.addEventListener('pointerdown', event => {
  if (!edit?.image || edit.loading || edit.saving || edit.drag || event.button !== 0) return;
  const start = imagePoint(event);
  if (edit.selecting) {
    edit.drag = { ...selectionDrag(start), pointer: event.pointerId };
    canvas.setPointerCapture(event.pointerId);
    return;
  }
  const area = viewArea();
  const unit = Math.max(2, Math.min(area.width, area.height) / 170);
  const mark = { mode: edit.mode, ink: color.value, start, unit };
  if (mark.mode === 'text') {
    const label = text.value.trim();
    if (!label) { text.focus(); return; }
    edit.marks.push({ ...mark, label, area });
    text.value = '';
    render();
    updateControls();
    return;
  }
  edit.drag = { ...mark, end: start, points: edit.mode === 'pen' ? [] : undefined, pointer: event.pointerId };
  canvas.setPointerCapture(event.pointerId);
});
canvas.addEventListener('pointermove', event => {
  if (edit?.drag?.pointer !== event.pointerId) return;
  const point = imagePoint(event);
  if (edit.selecting) edit.drag.area = selectionArea(edit.drag, point);
  else {
    edit.drag.end = point;
    edit.drag.points?.push(point);
  }
  renderSoon();
});
canvas.addEventListener('pointerup', event => {
  if (edit?.drag?.pointer !== event.pointerId) return;
  const mark = edit.drag;
  const point = imagePoint(event);
  if (edit.selecting) {
    const area = selectionArea(mark, point);
    if (area.width >= 2 && area.height >= 2) edit.selection = area;
    selectionStatus();
  } else {
    mark.end = point;
    if (mark.points?.length || Math.hypot(point.x - mark.start.x, point.y - mark.start.y) >= 2) {
      mark.points?.push(point);
      edit.marks.push(mark);
    }
  }
  edit.drag = null;
  render();
  updateControls();
});
canvas.addEventListener('lostpointercapture', event => {
  if (edit?.drag?.pointer !== event.pointerId) return;
  edit.drag = null;
  render();
});

find('add').onclick = async () => {
  const session = edit;
  session.saving = true;
  session.drag = null;
  render();
  updateControls();
  setStatus('正在上传截图…');
  try {
    const blob = await new Promise(resolve => canvas.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('生成 PNG 失败，请重试或选择尺寸更小的图片。');
    const stamp = new Date().toISOString().slice(0, 19).replace(/:/g, '-') + 'Z';
    const insertAttachment = await session.saveFile(new File([blob], `截图-${stamp}.png`, { type: 'image/png' }));
    dialog.close();
    insertAttachment();
  } catch (error) {
    setStatus(error.message || '上传失败，请重试。', true);
  } finally {
    session.saving = false;
    if (stillOpen(session)) updateControls();
  }
};
