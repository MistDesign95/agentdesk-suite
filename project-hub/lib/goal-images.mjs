import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const prefix='_hub/目标配图/';
const maxBytes=12*1024*1024;
function extension(b) {
  if(b.length>=24 && b.subarray(0,8).equals(Buffer.from([137,80,78,71,13,10,26,10]))&&b.toString('ascii',12,16)==='IHDR')return 'png';
  if(b.length>=4 && b[0]===255&&b[1]===216&&b[2]===255)return 'jpg';
  if(['GIF87a','GIF89a'].includes(b.toString('ascii',0,6)))return 'gif';
  if(b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')return 'webp';
  throw Error('请使用 PNG、JPEG、WebP 或 GIF 图片');
}
function digest(b){return crypto.createHash('sha256').update(b).digest('hex');}
export function preparePictures(p,pictures) {
  if(!Array.isArray(pictures)||pictures.length>12)throw Error('每个目标最多 12 张参考图');
  const additions=new Map();
  const refs=pictures.map(pic=>{
    const caption=String(pic?.图注||'').trim(),name=String(pic?.名称||'参考图').trim();
    if(caption.length>600||name.length>255)throw Error('图注最多 600 字，文件名最多 255 字');
    let rel=pic?.路径;
    if(pic?.data){
      const m=/^data:image\/(?:png|jpeg|webp|gif);base64,([a-zA-Z0-9+/=]+)$/.exec(pic.data);
      if(!m||m[1].length>Math.ceil(maxBytes/3)*4)throw Error('图片格式无效或超过 12 MB');
      const buf=Buffer.from(m[1],'base64');if(buf.length>maxBytes)throw Error('单图超过 12 MB');
      rel=prefix+digest(buf)+'.'+extension(buf);additions.set(rel,buf);
    }
    if(typeof rel!=='string'||!/^_hub\/目标配图\/[0-9a-f]{64}\.(png|jpg|webp|gif)$/.test(rel)||(!additions.has(rel)&&!fs.existsSync(path.join(p.root,rel))))throw Error('目标参考图缺失，请重新选择图片');
    return {路径:rel,名称:name,图注:caption};
  });
  return {refs,store(){
    for(const [rel,buf] of additions){
      const file=path.join(p.root,rel);
      if(fs.existsSync(file)&&digest(fs.readFileSync(file))===digest(buf))continue;
      fs.mkdirSync(path.dirname(file),{recursive:true});
      const temp=file+'.'+crypto.randomUUID()+'.tmp';
      try{fs.writeFileSync(temp,buf,{flag:'wx'});fs.renameSync(temp,file);}
      finally{if(fs.existsSync(temp))fs.unlinkSync(temp);}
    }
  }};
}
export function readGoalImageFile(file) {
  const size=fs.statSync(file).size;if(size>maxBytes)throw Error('单图超过 12 MB');
  const buf=fs.readFileSync(file),ext=extension(buf);
  return {名称:path.basename(file),图注:'',data:'data:image/'+(ext==='jpg'?'jpeg':ext)+';base64,'+buf.toString('base64')};
}
