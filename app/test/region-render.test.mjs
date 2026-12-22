import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash} from 'node:crypto'
import {regionPixels,segmentRegion} from '../lib/region-render.mjs'
import {parsePngChunks} from '../lib/pngmeta.mjs'
import {grayPng} from '../lib/region-png.mjs'
const square=[[200,200],[800,200],[800,800],[200,800]]
const result={status:'ok',confidence:0.9,polygon:square,holes:[[[300,300],[400,300],[400,400],[300,400]]]}
test('normalized coordinates preserve proportions, inner holes and protected edges',()=>{
 const r=regionPixels(result,200,100)
 assert.equal(r.coverage,0.35)
 assert.equal(r.pixels[35*200+70],0)
 assert.equal(r.pixels[20*200+40],255)
 assert.equal(r.pixels[20*200+39],0)
})
test('fail closed for ambiguous, low confidence, wrong scale or invalid geometry',()=>{
 for(const override of [{status:'uncertain'},{confidence:0.2},{confidence:1.5},{polygon:[[0,0],[1,1],[0,1]]},{polygon:[[0,0],[1000,0],[1000,1000],[0,1000]]},{polygon:[[0,-20],[2,0],[3,9]]},{polygon:[[200,200],[800,800],[800,200],[200,800]]},{holes:[[[0,0],[100,0],[0,100]]]}])
 assert.throws(()=>regionPixels({...result,...override},200,100))
})
test('sends only a bounded re-encoded preview and instruction, rejects mismatched input before network',async()=>{
 const bytes=grayPng(1024,512,new Uint8Array(1024*512).fill(105))
 let calls=0
 const opts={bytes,width:1024,height:512,instruction:'把杯子变蓝',target:'cup',position:'',vision:{async evaluate({png,prompt}){
   calls++
   const chunks=parsePngChunks(png)
   assert.deepEqual(chunks.map(c=>c.type),['IHDR','IDAT','IEND'])
   assert.equal(chunks[0].data.readUInt32BE(0),768)
   assert(prompt.includes('把杯子变蓝'))
   return JSON.stringify(result)
 }}}
 await assert.rejects(segmentRegion({...opts,imageDigest:'bad'}))
 const r=await segmentRegion({...opts,imageDigest:createHash('sha256').update(bytes).digest('hex')})
 assert.equal(calls,1)
 assert(r.mask.length>0)
})
