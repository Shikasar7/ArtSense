import {inflateSync,crc32} from 'node:zlib'
import {createHash} from 'node:crypto'

// Conservative lossless comparison for the non-interlaced 8-bit PNGs saved
// by Studio and Comfy. Unsupported formats retain their original byte identity.
export function pixelKey(png){
 try{
  if(png.length<57||png.subarray(0,8).toString('hex')!=='89504e470d0a1a0a')return null
  let w,h,bpp,end=false
  const parts=[],profiles=[]
  for(let off=8,n=0;off+12<=png.length&&n++<4096;){
   const len=png.readUInt32BE(off),start=off+8,stop=start+len
   if(stop+4>png.length)return null
   const kind=png.toString('latin1',off+4,start)
   if(crc32(png.subarray(off+4,stop))!==png.readUInt32BE(stop))return null
   if(n===1&&kind!=='IHDR')return null
   if(kind==='IHDR'){
    if(n!==1||len!==13||png[start+8]!==8||png[start+10]||png[start+11]||png[start+12])return null
    w=png.readUInt32BE(start);h=png.readUInt32BE(start+4)
    bpp=png[start+9]===2?3:png[start+9]===6?4:0
    if(!bpp||!w||!h||w>32768||h>32768||w*h>16777216)return null
   }else if(kind==='IDAT')parts.push(png.subarray(start,stop))
   else if(kind==='IEND'){end=!len&&stop+4===png.length;break}
   else if(['sRGB','iCCP','gAMA','cHRM','cICP','eXIf'].includes(kind))profiles.push(png.subarray(off,stop+4))
   else if(!['tEXt','zTXt','iTXt','pHYs','tIME','sBIT','bKGD'].includes(kind))return null
   off=stop+4
  }
  if(!end||!parts.length)return null
  const stride=w*bpp+1,size=h*stride,raw=inflateSync(Buffer.concat(parts),{maxOutputLength:size})
  if(raw.length!==size)return null
  const hash=createHash('sha256').update('rgba:'+w+'x'+h+';')
  for(const p of profiles)hash.update(p)
  const row=Buffer.alloc(w*4,255)
  for(let y=0;y<size;y+=stride){
   const filter=raw[y]
   if(filter>4)return null
   for(let i=y+1;i<y+stride;i++){
    const a=i>y+bpp?raw[i-bpp]:0,b=y?raw[i-stride]:0,c=y&&i>y+bpp?raw[i-stride-bpp]:0
    let pred=0
    if(filter===1)pred=a
    if(filter===2)pred=b
    if(filter===3)pred=(a+b)>>1
    if(filter===4){
     const x=Math.abs(b-c),z=Math.abs(a-c),d=Math.abs(a+b-2*c)
     pred=x<=z&&x<=d?a:z<=d?b:c
    }
    raw[i]+=pred
   }
   if(bpp===4)hash.update(raw.subarray(y+1,y+stride))
   else{
    for(let i=y+1,j=0;j<row.length;i+=3,j+=4){row[j]=raw[i];row[j+1]=raw[i+1];row[j+2]=raw[i+2]}
    hash.update(row)
   }
  }
  return hash.digest('hex')
 }catch{return null}
}
