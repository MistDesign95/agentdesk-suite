import React from 'react';

const C = { 待审: 'var(--amber)', 当前: 'var(--aqua)', 定稿: 'var(--green)', 过版: 'var(--text-3)', 废弃: 'var(--red)' };

export function VGlyph({ s, size = 12 }) {
  const c = C[s] || 'var(--text-3)';
  const h = size / 2;
  if (s === '定稿') return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><rect x="2" y="2" width="8" height="8" fill={c} /></svg>;
  if (s === '待审') return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1 11 6 6 11 1 6Z" fill="none" stroke={c} strokeWidth="1.6" /><circle cx="6" cy="6" r="1.4" fill={c} /></svg>;
  if (s === '过版') return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><path d="M6 3 9 6 6 9 3 6Z" fill="none" stroke={c} strokeWidth="1.2" /></svg>;
  if (s === '废弃') return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1 11 6 6 11 1 6Z" fill="none" stroke={c} strokeWidth="1.4" /><path d="M3 9 9 3" stroke={c} strokeWidth="1.4" /></svg>;
  return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1 11 6 6 11 1 6Z" fill={c} /></svg>;
}

const RC = { 待做: 'var(--text-2)', 在做: 'var(--aqua)', 待审: 'var(--amber)', 完成: 'var(--text-3)', 作废: 'var(--red)' };
export function RGlyph({ s, size = 12 }) {
  const c = RC[s] || 'var(--text-2)';
  if (s === '在做') return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6" fill="none" stroke={c} strokeWidth="1.4" /><path d="M6 1.4A4.6 4.6 0 0 1 6 10.6Z" fill={c} /></svg>;
  if (s === '待审') return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6" fill="none" stroke={c} strokeWidth="1.6" /><circle cx="6" cy="6" r="1.6" fill={c} /></svg>;
  if (s === '完成') return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6" fill={c} /></svg>;
  if (s === '作废') return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6" fill="none" stroke={c} strokeWidth="1.4" /><path d="M2.8 9.2 9.2 2.8" stroke={c} strokeWidth="1.4" /></svg>;
  return <svg width={size} height={size} viewBox="0 0 12 12" aria-hidden="true"><circle cx="6" cy="6" r="4.6" fill="none" stroke={c} strokeWidth="1.4" /></svg>;
}

export function Glyph({ type, s, size }) {
  if (type === 'V') return <VGlyph s={s} size={size} />;
  if (type === 'R') return <RGlyph s={s} size={size} />;
  if (type === 'W') return <svg width={size || 12} height={size || 12} viewBox="0 0 12 12" aria-hidden="true"><rect x="1.5" y="3" width="9" height="6" rx="1" fill="none" stroke={s === '进行中' ? 'var(--aqua)' : 'var(--sand)'} strokeWidth="1.4" />{s === '进行中' && <rect x="1.5" y="3" width="4.5" height="6" fill="var(--aqua)" />}</svg>;
  if (type === 'D') return <svg width={size || 12} height={size || 12} viewBox="0 0 12 12" aria-hidden="true"><path d="M3 1.5h6v9L6 8.3 3 10.5Z" fill="var(--blue)" /></svg>;
  if (type === 'J') return <svg width={size || 12} height={size || 12} viewBox="0 0 12 12" aria-hidden="true"><path d="M1.5 4.5 6 2l4.5 2.5v4.5L6 11 1.5 9Z" fill="none" stroke={s === '待确认' ? 'var(--amber)' : 'var(--sand)'} strokeWidth="1.3" /><path d="M1.5 4.5 6 7l4.5-2.5M6 7v4" fill="none" stroke={s === '待确认' ? 'var(--amber)' : 'var(--sand)'} strokeWidth="1.1" /></svg>;
  if (type === 'C') return <svg width={size || 12} height={size || 12} viewBox="0 0 12 12" aria-hidden="true"><path d="M6 1.5 10.5 10H1.5Z" fill="none" stroke="var(--peach)" strokeWidth="1.4" /></svg>;
  return null;
}

export function Icon({ n, size = 16 }) {
  const p = { width: size, height: size, viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.4, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true };
  switch (n) {
    case 'refresh': return <svg {...p}><path d="M13.5 8A5.5 5.5 0 1 1 11.9 4" /><path d="M12 1.5V4.3H9.2" /></svg>;
    case 'plus': return <svg {...p}><path d="M8 3v10M3 8h10" /></svg>;
    case 'copy': return <svg {...p}><rect x="5" y="5" width="8.5" height="8.5" rx="1.2" /><path d="M10.5 5V3.2c0-.6-.5-1.2-1.2-1.2H3.2C2.6 2 2 2.6 2 3.2v6.1c0 .7.6 1.2 1.2 1.2H5" /></svg>;
    case 'folder': return <svg {...p}><path d="M1.8 4.2c0-.7.5-1.2 1.2-1.2h3l1.5 1.6h5.5c.7 0 1.2.5 1.2 1.2v6.4c0 .7-.5 1.2-1.2 1.2H3c-.7 0-1.2-.5-1.2-1.2Z" /></svg>;
    case 'flag': return <svg {...p}><path d="M3 14V2.5M3 2.5h8.5l-1.7 3 1.7 3H3" /></svg>;
    case 'close': return <svg {...p}><path d="M4 4l8 8M12 4l-8 8" /></svg>;
    case 'chev': return <svg {...p}><path d="M5 6.5 8 9.5l3-3" /></svg>;
    case 'chevr': return <svg {...p}><path d="M6.5 5 9.5 8l-3 3" /></svg>;
    case 'fit': return <svg {...p}><path d="M2 5.5V2h3.5M14 5.5V2h-3.5M2 10.5V14h3.5M14 10.5V14h-3.5" /></svg>;
    case 'user': return <svg {...p}><circle cx="8" cy="5.5" r="2.6" /><path d="M2.8 14c.6-2.7 2.7-4.2 5.2-4.2s4.6 1.5 5.2 4.2" /></svg>;
    case 'bot': return <svg {...p}><rect x="2.5" y="5" width="11" height="8" rx="2" /><path d="M8 5V2.6M6 9h.01M10 9h.01" /></svg>;
    case 'open': return <svg {...p}><path d="M9 2.5h4.5V7M13.5 2.5 7.5 8.5M12 9.5v3c0 .6-.5 1-1 1H3.5c-.6 0-1-.4-1-1V5c0-.6.4-1 1-1h3" /></svg>;
    case 'undo': return <svg {...p}><path d="M5.5 4 2.5 7l3 3" /><path d="M2.5 7h7a4 4 0 0 1 0 8H7" /></svg>;
    case 'live': return <svg {...p}><path d="M1.5 8.5h3l1.6-4.5 3 8 1.6-3.5h3.8" /></svg>;
    case 'eye': return <svg {...p}><path d="M1.5 8S4 3.5 8 3.5 14.5 8 14.5 8 12 12.5 8 12.5 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="2" /></svg>;
    case 'more': return <svg {...p}><circle cx="3.5" cy="8" r=".6" /><circle cx="8" cy="8" r=".6" /><circle cx="12.5" cy="8" r=".6" /></svg>;
    case 'bulb': return <svg {...p}><path d="M6 12.6h4M6.6 14.4h2.8M8 1.8a4.2 4.2 0 0 0-2.5 7.6c.5.4.8.9.8 1.5v.3h3.4v-.3c0-.6.3-1.1.8-1.5A4.2 4.2 0 0 0 8 1.8Z" /></svg>;
    case 'pin': return <svg {...p}><path d="M9.5 2 14 6.5l-2 .8-2.6 2.6.3 2.8-1.2 1.2-2.6-2.6L3 14.2M6.1 9.4 3.5 6.8l1.2-1.2 2.8.3L10.1 3.3Z" /></svg>;
    case 'tidy': return <svg {...p}><rect x="2" y="2.5" width="5" height="4" rx=".8" /><rect x="9" y="2.5" width="5" height="4" rx=".8" /><rect x="2" y="9.5" width="5" height="4" rx=".8" /><path d="M9 11.5h5M11.5 9v5" /></svg>;
    case 'search': return <svg {...p}><circle cx="7" cy="7" r="4.3" /><path d="M10.2 10.2 14 14" /></svg>;
    case 'download': return <svg {...p}><path d="M8 2.5v8M4.8 7.6 8 10.8l3.2-3.2M2.5 13.5h11" /></svg>;
    case 'table': return <svg {...p}><rect x="2" y="2.5" width="12" height="11" rx="1.2" /><path d="M2 6h12M2 9.5h12M6 6v7.5" /></svg>;
    case 'canvas': return <svg {...p}><rect x="1.8" y="2.5" width="5.2" height="4.4" rx=".8" /><rect x="9" y="2.5" width="5.2" height="4.4" rx=".8" /><rect x="5.4" y="9.2" width="5.2" height="4.4" rx=".8" /><path d="M7 4.7h2M8 6.9v2.3" /></svg>;
    case 'help': return <svg {...p}><circle cx="8" cy="8" r="6.2" /><path d="M6.3 6.2a1.8 1.8 0 1 1 2.6 1.6c-.6.3-.9.7-.9 1.3v.4M8 11.6h.01" /></svg>;
    case 'sun': return <svg {...p}><circle cx="8" cy="8" r="2.8" /><path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M3.4 12.6l1.1-1.1M11.5 4.5l1.1-1.1" /></svg>;
    case 'moon': return <svg {...p}><path d="M13.2 9.6A5.6 5.6 0 0 1 6.4 2.8a5.6 5.6 0 1 0 6.8 6.8Z" /></svg>;
    case 'chat': return <svg {...p}><path d="M2.5 4c0-.8.6-1.5 1.5-1.5h8c.8 0 1.5.7 1.5 1.5v5.5c0 .8-.7 1.5-1.5 1.5H7l-3 2.5V11H4c-.9 0-1.5-.7-1.5-1.5Z" /><path d="M5.5 5.8h5M5.5 8h3" /></svg>;
    case 'play': return <svg {...p}><path d="M5 3.2v9.6L12.5 8Z" /></svg>;
    case 'file': return <svg {...p}><path d="M4 1.8h5l3 3v9c0 .4-.3.7-.7.7H4c-.4 0-.7-.3-.7-.7V2.5c0-.4.3-.7.7-.7Z" /><path d="M9 1.8v3h3" /></svg>;
    case 'link': return <svg {...p}><path d="M6.8 9.2a2.6 2.6 0 0 0 3.7 0l2.2-2.2a2.6 2.6 0 0 0-3.7-3.7l-.8.8M9.2 6.8a2.6 2.6 0 0 0-3.7 0L3.3 9a2.6 2.6 0 0 0 3.7 3.7l.8-.8" /></svg>;
    default: return null;
  }
}

export const LANE_COLORS = ['var(--aqua)', 'var(--lavender)', 'var(--peach)', 'var(--green)', 'var(--blue)', 'var(--pink)', 'var(--sand)', 'var(--amber)'];
export function laneColor(id) {
  if (id === '全局') return 'var(--blue)';
  if (id === '_' || !id) return 'var(--text-3)';
  const n = parseInt(String(id).replace(/\D/g, ''), 10) || 0;
  return LANE_COLORS[(n - 1 + LANE_COLORS.length) % LANE_COLORS.length];
}
