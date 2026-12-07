'use strict';
const LocalHistory=(()=>{
 const config=/* HISTORY_CONFIG */{};
 const warnings=/* HISTORY_WARNINGS */{};
 function ask(action,args={}){
  const result=HistoryPort.query(action,JSON.stringify(args));
  if(result==null)throw Error('Локальная история недоступна. Проверь свободное место и повтори.');
  return JSON.parse(result);
 }
 function metrics(s){
  function valid(x,max){
   if(typeof x!=='number'&&(typeof x!=='string'||!x.trim()))return null;
   const n=Number(x);
   return Number.isFinite(n)&&n>=0&&n<=max?n:null;
  }
  const raw=valid(s.ID_DRIVE_TOTAL_MILE_VALUE,4294967293),a=s.ID_DRIVE_REEV_TOTAL_MILE_VALUE;
  const km=Number.isInteger(raw)?raw/10:null;
  let ice=null,ev=null;
  if(km!=null&&Array.isArray(a)&&a.length===2&&a.every(n=>Number.isInteger(n)&&n>=0&&n<4294967294)&&Math.abs((a[0]+a[1])/10-km)<=1){
   ice=a[0]/10;ev=a[1]/10;
  }
  function override(key,old){
   const n=valid(s['vehicle.drive.totalMileage'+key],9999999);
   return n!=null&&km!=null&&n<=km+1?n:old;
  }
  ice=override('Fuel',ice);ev=override('Electricity',ev);
  if(km&&ice===0&&ev===0)ice=ev=null;
  return {odometer_km:km,ice_lifetime_km:ice,ev_lifetime_km:ev,soc_pct:valid(s['soc.soc'],100),
   fuel_pct:valid(s.fuel_left_percent,100),ev_range_km:valid(s['mileage.dtedisplay'],65534),fuel_range_km:valid(s.fuel_left_dte,65534)};
 }
 function check(signal){
  if(signal?.aborted)throw new DOMException('Отменено','AbortError');
 }
 const pause=()=>new Promise(resolve=>setTimeout(resolve,0));
 function point(id,t,s){
  return {sample_id:id,time:t/1000,...metrics(s),ID_ENERGY_VEHICLE_FUEL_STATUS:s.ID_ENERGY_VEHICLE_FUEL_STATUS,
    ID_ENERGY_VEHICLE_CNSE_STATUS:s.ID_ENERGY_VEHICLE_CNSE_STATUS};
 }
 async function scan(range,signal,visit){
  let time=-1,id=0;
  for(;;){
   check(signal);
   const page=ask('summary',{...range,time,id});
   for(const [sid,t,json,key] of page){
    const s=JSON.parse(json);
    visit(point(sid,t,s),s);time=t;id=key;
   }
   if(page.length<128)return;
   await pause();
  }
 }
 /* TRIP_LOGIC */
 /* OBSERVATION_LOGIC */
 async function series(params,signal){
  const {ids,total}=ask('series',{from:Math.round(params.start*1000),until:Math.round(params.end*1000)+1});
  const fields=[],indexes=new Map(),rows=[];
  const scalar=v=>Number.isFinite(v)?Math.abs(v)<=1e16:typeof v==='string'&&v.length<=32&&/^-?\d+(\.\d+)?$/.test(v);
  for(let i=0;i<ids.length;i+=12){
   await pause();check(signal);
   const page=ask('batch',{ids:ids.slice(i,i+12).map(row=>row[0])});
   for(const json of page){
    const raw=JSON.parse(json),values={},s=Object.create(null);
    for(const {key,status,source,area,topic,value,group} of raw.signals||[]){
     if(status!=='ok'||typeof key!=='string'||key.length>128)continue;
     if((source==='property'&&area===0)||(source==='meter'&&topic==='0x8001')||source==='virtual')
      if(!(key in s))s[key]=value;
     if(!(source==='property'&&Number.isInteger(area))&&!(source==='meter'&&typeof topic==='string'&&topic.length<=12))continue;
     if(!scalar(value)&&!(Array.isArray(value)&&value.length<=64&&value.every(v=>v===null||scalar(v))))continue;
     const field=[source,key,source==='meter'?topic:area,typeof group==='string'&&group.length<24?group:'other'];
     const k=JSON.stringify(field);
     if(!indexes.has(k)){if(fields.length>=4096)continue;indexes.set(k,fields.length);fields.push(field);}
     const index=indexes.get(k);
     if(!(index in values))values[index]=value;
    }
    rows.push([Date.parse(raw.captured_at)/1000,raw.sample_id,values,metrics(s)]);
   }
  }
  return {fields,rows,total,sampled:total>800};
 }
 function events(p){
  return ask('events',p).map(([id,t,kind,sid,seconds])=>({id,observed:t/1000,received:t/1000,kind,sample_id:sid,metadata:{interval_seconds:seconds}}));
 }
 async function api(path,p={},signal){
  check(signal);
  if(path==='/api/devices')return ['Этот автомобиль'];
  if(path==='/api/warning-texts')return warnings;
  if(path==='/api/events')return events(p);
  if(path==='/api/latest'){
   const rec=ask('latest')[0],loc=ask('location')[0],fix=loc&&JSON.parse(loc[0]);
   return {event:events({})[0],sample:rec&&{sample_id:rec[0],captured_at:rec[1]/1000,metrics:metrics(JSON.parse(rec[2]))},
     location:fix&&{...fix,fix_time:fix.time/1000,received_at:loc[1]/1000}};
  }
  if(path==='/api/diagnostics'){
   const page=ask('diagnostics',p),unique=new Map();
   for(const [id,t,,,,json] of page){
    const report=JSON.parse(json);
    if(!unique.has(report.report_id))unique.set(report.report_id,{id,received_at:t/1000,report});
   }
   return {reports:[...unique.values()],next_before:page.length===10?page.at(-1)[0]:null};
  }
  if(path.startsWith('/api/samples/')){
   const raw=ask('sample',{sid:decodeURIComponent(path.slice(13))})[0];
   if(!raw)throw Error('Снимок уже удалён по сроку хранения.');
   return JSON.parse(raw);
  }
  if(path==='/api/series')return series(p,signal);
  if(path==='/api/observations')return observations();
  if(path==='/api/trips'){
   const {from,until,labels}=bounds(p.day,p.period),rows=[],prior=ask('prior',{from})[0];
   await scan({from,until},signal,r=>rows.push(r));
   return {...labels,...trips(rows,ask('markers',{from,until}),prior&&point(prior[0],prior[1],JSON.parse(prior[2])))};
  }
  throw Error('Неизвестный раздел истории');
 }
 return {api,ask};
})();
