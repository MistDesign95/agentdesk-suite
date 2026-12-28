/**
 * 探针：手动条目型服务（无公开取数通道）
 * 本探针不产生任何数字 —— 面板上的数字全部来自 data/manual/<id>.json。
 * 主动刷新时它返回 status='manual'，同时把已手填值原样带出，方便核对。
 */
import { readManual } from '../core.mjs';

export async function probe({ appCfg, provider }) {
  const manual = readManual(appCfg, provider.id);
  const meters = Object.entries(manual?.meters || {}).map(([key, m]) => ({
    key,
    label: m.label || key,
    percent: m.percent ?? null,
    percentBasis: m.percentBasis || (m.used != null && m.total ? 'used' : 'stock'),
    value: m.value ?? m.remaining ?? null,
    remaining: m.remaining ?? null,
    unit: m.unit ?? null,
    total: m.total ?? null,
    resetAt: m.resetAt ?? null,
    detail: m.detail ?? null,
    fromManual: true,
  }));
  return {
    status: 'manual',
    meters,
    watched: manual?.watched || {},
    note: manual
      ? `手动条目（更新于 ${manual.updatedAt}）`
      : '还没有手动条目 —— 用面板上的「手填」',
    source: 'manual',
  };
}
