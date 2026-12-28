import { packStage } from './hq.mjs';
import { indexShots, shotDetail, shotSummaries } from './shot.mjs';
import { listCards } from './store.mjs';
import { splitList } from './util.mjs';

export function readShotView(project, shot, cards = listCards(project), index = indexShots(cards), { unassigned = false, showUnassigned = false } = {}) {
  if (!shot && !unassigned) {
    const rows = shotSummaries(index);
    if (showUnassigned) {
      const loose = shotDetail(index, '', { unassigned: true });
      if (loose.执行线.length) rows.push({ 镜头: '', 执行线: loose.执行线.map(line => line.id), 未标镜头: true });
    }
    return rows;
  }
  if (!unassigned && !index.allShots.includes(shot)) throw new Error(`没有镜头 ${shot}，用 hub shot 查看已登记的镜头`);
  const view = shotDetail(index, shot, { unassigned });
  const requirements = [...view.主需求, ...view.执行线.flatMap(line => line.需求)];
  const reqIds = new Set(requirements.map(req => req.id));
  const versionIds = new Set(view.执行线.flatMap(line => line.关联版本).map(version => version.id));
  const packIds = new Set(index.versions.filter(version => versionIds.has(version.id)).map(version => version.fields.工作包).filter(Boolean));
  const packs = cards.filter(card => card.type === 'W' && ['待接', '进行中'].includes(card.fields.状态));
  const pending = packs.filter(pack => packIds.has(pack.id) || splitList(pack.fields.范围).some(id => reqIds.has(id)))
    .map(pack => packStage(project, pack, cards)).filter(stage => stage.谁 === '你')
    .map(stage => ({ id: stage.id, 说明: `${stage.版本 ? stage.版本 + '｜' : ''}${stage.阶段}` }));
  const workScopes = new Set(packs.flatMap(pack => splitList(pack.fields.范围)));
  for (const req of requirements) {
    if (req.状态 === '待审' && !workScopes.has(req.id)) pending.push({ id: req.id, 说明: `${req.标题}｜需求待审` });
  }
  return { ...view, 等用户判: pending };
}
