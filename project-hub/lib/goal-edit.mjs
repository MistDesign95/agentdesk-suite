import {changeGoals,setGoal,resolveChange,lineOf} from './goal-state.mjs';
import {readCard} from './store.mjs';
import {preparePictures} from './goal-images.mjs';

export function editGoal(p,{id,rev,line='',text,why,pictures,appendPicture,decision,fingerprint,by='用户',quote=''}) {
  return changeGoals(p,d=>{
    if(d.目标.length!==rev)throw Error('目标已更新，请重读当前目标后再操作');
    const card=id?readCard(p,id):null;
    const editing=!card||decision==='改变目标';
    let lineName='',images;
    if(editing&&line){
      if(!/^L\d+$/.test(line))throw Error('请选择本项目的执行线');
      const l=readCard(p,line);if(l.type!=='L'||(card&&lineOf(card)!==line))throw Error('该要求不属于所选执行线');
      lineName=l.fields.名称;
    }
    if(editing&&(pictures!==undefined||appendPicture)){
      const g=d.目标.at(-1),scope=line?g?.执行线目标?.[line]:g;
      images=preparePictures(p,appendPicture?[...(scope?.配图||[]),appendPicture]:pictures);
    }
    const args={rev,line,lineName,text,why,pictures:images?.refs,decision,fingerprint,by,quote};
    const result=card?resolveChange(d,card,args):setGoal(d,args);
    images?.store();return result;
  });
}
