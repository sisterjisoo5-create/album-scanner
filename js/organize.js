/* organize.js — 사진첩 정리: EXIF 로컬 분류 (서버 전송 없음) */
export async function readPhotoMeta(file){
  const meta={takenAt:null,gps:null,folder:'날짜 미상',screenshot:false};
  const name=(file.name||'').toLowerCase();
  if(/screenshot|스크린샷|screen_shot|capture|영수증|receipt/.test(name)) meta.screenshot=true;
  try{
    const buf=await file.slice(0,Math.min(file.size,512*1024)).arrayBuffer();
    const v=new DataView(buf);
    if(v.byteLength>4&&v.getUint16(0)===0xffd8){
      let off=2;
      while(off+4<v.byteLength){
        const marker=v.getUint16(off); if((marker&0xff00)!==0xff00) break;
        const len=v.getUint16(off+2); if(len<2) break;
        if(marker===0xffe1&&off+10<v.byteLength&&String.fromCharCode(...new Uint8Array(buf,off+4,4))==='Exif'){
          parseTiff(v,off+10,meta); break;
        }
        off+=2+len;
      }
    }
  }catch(e){}
  if(!meta.takenAt&&file.lastModified&&!meta.screenshot){
    // EXIF 없을 때만 파일 수정일 보조 사용 (스크린샷 제외)
    const d=new Date(file.lastModified);
    if(d.getFullYear()>1990&&d.getTime()<Date.now()+86400000) meta.takenAt=d;
  }
  if(meta.screenshot) meta.folder='스크린샷·영수증';
  else if(meta.takenAt){
    const d=meta.takenAt;
    meta.folder=`${String(d.getFullYear()).slice(2)}.${String(d.getMonth()+1).padStart(2,'0')}${meta.gps?' 여행':''}`;
  }
  return meta;
}
function parseTiff(v,base,meta){
  const le=v.getUint16(base)===0x4949;
  const u16=o=>v.getUint16(base+o,le),u32=o=>v.getUint32(base+o,le);
  const typeSize={1:1,2:1,3:2,4:4,5:8,7:1,9:4,10:8};
  function val(off,type,count){
    const size=(typeSize[type]||1)*count;
    const p=size<=4?base+off+8:base+u32(off+8);
    if(type===2){let s='';for(let i=0;i<count&&p+i<v.byteLength;i++){const c=v.getUint8(p+i);if(!c)break;s+=String.fromCharCode(c);}return s;}
    if(type===3)return v.getUint16(p,le);
    if(type===4)return v.getUint32(p,le);
    if(type===5){const a=[];for(let i=0;i<count;i++){const n=v.getUint32(p+i*8,le),d=v.getUint32(p+i*8+4,le);a.push(d?n/d:0);}return a;}
    return null;
  }
  function scan(ifdOff,depth){
    if(!ifdOff||depth>3||base+ifdOff+2>v.byteLength)return;
    const n=u16(ifdOff);
    for(let i=0;i<n;i++){
      const off=ifdOff+2+i*12; if(base+off+12>v.byteLength)break;
      const tag=u16(off),type=u16(off+2),count=u32(off+4);
      const value=val(off,type,count);
      if((tag===0x9003||tag===0x9004||tag===0x0132)&&typeof value==='string'){
        const m=value.match(/(\d{4}):(\d{2}):(\d{2})[ ](\d{2}):(\d{2}):(\d{2})/);
        if(m&&!meta.takenAt)meta.takenAt=new Date(+m[1],+m[2]-1,+m[3],+m[4],+m[5],+m[6]);
      }
      if(tag===0x8769||tag===0x8825)scan(value,depth+1);
      if(tag===0x0002&&Array.isArray(value))meta._lat=value[0]+value[1]/60+value[2]/3600;
      if(tag===0x0004&&Array.isArray(value))meta._lon=value[0]+value[1]/60+value[2]/3600;
    }
  }
  scan(u32(4),0);
  if(meta._lat&&meta._lon)meta.gps={lat:meta._lat,lon:meta._lon};
  delete meta._lat;delete meta._lon;
}
export async function fileHash(file){
  try{
    if(crypto?.subtle){const h=await crypto.subtle.digest('SHA-256',await file.arrayBuffer());
      return [...new Uint8Array(h)].map(b=>b.toString(16).padStart(2,'0')).join('');}
  }catch(e){}
  return `${file.name}:${file.size}:${file.lastModified}`;
}
export function fmtBytes(b){
  if(b>=1024**3)return (b/1024**3).toFixed(2)+'GB';
  if(b>=1024**2)return (b/1024**2).toFixed(b>=100*1024**2?0:1)+'MB';
  return Math.max(1,Math.round(b/1024))+'KB';
}
