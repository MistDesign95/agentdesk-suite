// Locate animation blocks with the installed Spine runtime, without modifying it.
import fs from 'node:fs'
import {pathToFileURL} from 'node:url'
const core=process.env.SPINE_CORE_JS
if(!core)throw Error('Set SPINE_CORE_JS to the Spine Core 4.2 entry point')
const S=await import(pathToFileURL(core))
const loader={}
for(const kind of ['Region','Mesh','BoundingBox','Path','Point','Clipping']){
 loader['new'+kind+'Attachment']=(skin,name)=>Object.assign(new S[kind+'Attachment'](name),{updateRegion(){}})
}
const spans=[]
class Reader extends S.SkeletonBinary {
 readAnimation(input,name,data) {
  const start=input.index,clip=super.readAnimation(input,name,data)
  spans.push({name,start,end:input.index,duration:clip.duration})
  return clip
 }
}
const data=new Reader(loader).readSkeletonData(new Uint8Array(fs.readFileSync(process.argv[2])))
if(!data.version.startsWith('4.2.'))throw Error('Spine 4.2 only')
const sk=new S.Skeleton(data)
sk.updateWorldTransform(S.Physics.reset)
const pose=sk.bones.map(b=>[b.data.name,b.worldX,b.worldY,b.worldX+b.a*b.data.length,b.worldY+b.c*b.data.length])
console.log(JSON.stringify({spans,pose,fps:data.fps,images:data.imagesPath}))
