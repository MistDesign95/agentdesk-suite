export async function rpc(op, args = {}) {
  const r = await fetch('/api/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ op, args }) });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || '出错了');
  return j.data;
}
export function fileUrl(root, rel) { return `/file?root=${encodeURIComponent(root)}&rel=${encodeURIComponent(rel)}`; }
export async function upload(root, line, file) {
  const r = await fetch(`/api/upload?root=${encodeURIComponent(root)}&line=${encodeURIComponent(line || '')}&name=${encodeURIComponent(file.name)}`, { method: 'POST', body: file });
  const j = await r.json();
  if (!j.ok) throw new Error(j.error || '上传失败');
  return j.data;
}
export async function copyText(text) {
  try { await navigator.clipboard.writeText(text); return true; }
  catch {
    const ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
    document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand('copy'); } catch {}
    ta.remove(); return ok;
  }
}
export const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};
