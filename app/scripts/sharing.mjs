import fs from 'node:fs'
import path from 'node:path'
import {randomUUID} from 'node:crypto'
import {fileURLToPath} from 'node:url'
import {resolveDataDir} from '../service.js'
import {removeFileSync} from '../lib/fs-remove.mjs'

// Local operator control only. Never exposed as a chat action.
export function sharing(root,action='status'){
 if(!['status','on','off'].includes(action))throw Error('用法：node scripts/sharing.mjs status | on | off')
 const file=path.join(root,'studio-learning.json')
 const stat=fs.lstatSync(file,{throwIfNoEntry:false})
 if(stat&&(!stat.isFile()||stat.size>65536))throw Error('请检查本机共享配置文件')
 const config=stat?JSON.parse(fs.readFileSync(file,'utf8')):{}
 if(!config||typeof config!=='object'||Array.isArray(config))throw Error('配置应为对象，未覆盖')
 if(action!=='status'){
  config.shareTechnical=action==='on'
  const temp=file+'.'+randomUUID()+'.tmp'
  try{
   fs.writeFileSync(temp,JSON.stringify(config,null,2)+'\n',{flag:'wx',mode:0o600})
   fs.renameSync(temp,file)
  }finally{removeFileSync(temp,{force:true})}
 }
 return config.shareTechnical===undefined||config.shareTechnical===true
}
if(process.argv[1]&&path.resolve(process.argv[1])===fileURLToPath(import.meta.url)){
 const root=resolveDataDir()
 console.log('跨项目技术参数参考'+(sharing(root,process.argv[2])?'已开启':'已关闭')+'。新计划生效。')
}
