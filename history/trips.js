// Same calendar, distance checks and counter semantics as server/qiyuan/trips.py.
function bounds(day,period){
 const date=new Date(day+'T00:00:00Z'), iso=t=>new Date(t).toISOString().slice(0,10);
 if(period==='week')date.setUTCDate(date.getUTCDate()-(date.getUTCDay()+6)%7);
 if(period==='month')date.setUTCDate(1);
 if(period==='year')date.setUTCMonth(0,1);
 const first=+date;
 if(period==='year')date.setUTCFullYear(date.getUTCFullYear()+1);
 else if(period==='month')date.setUTCMonth(date.getUTCMonth()+1);
 else date.setUTCDate(date.getUTCDate()+(period==='week'?7:1));
 return {from:first-config.offset,until:+date-config.offset,
   labels:{start:iso(first),end:iso(+date-86400000),previous:iso(first-86400000),following:iso(+date)}};
}
const round=n=>Math.round(n*10)/10;
function distance(a,b,key='odometer_km'){
 const x=a[key],y=b[key];
 return Number.isFinite(x)&&Number.isFinite(y)&&y>=x&&x>=0?round(y-x):null;
}
function mileage(a,b){
 const km=distance(a,b);
 let ev=distance(a,b,'ev_lifetime_km'),ice=distance(a,b,'ice_lifetime_km');
 if(km==null||ev==null||ice==null||Math.abs(ev+ice-km)>.21||(km>0&&!ev&&!ice))ev=ice=null;
 return {km,ev,ice};
}
function fills(rows,key,kind){
 const found=[];
 let start,peak;
 function finish(){
  if(peak&&peak[key]-start[key]>=5)found.push({kind,start:start.time,end:peak.time,
   before:start[key],after:peak[key],sample_id:peak.sample_id});
 }
 for(const row of rows){
  const v=row[key];
  if(!Number.isFinite(v)||v<0||v>100||!Number.isFinite(row.odometer_km)){
   finish();start=peak=null;continue;
  }
  if(start){
   const km=distance(start,row),elapsed=row.time-peak.time;
   if(km!=null&&km<=(elapsed>=1200&&peak===start?10:.5)&&v>=peak[key]&&elapsed>0){
    if(v>peak[key])peak=row;
    else if(peak===start)start=peak=row;
    continue;
   }
   finish();
  }
  start=peak=row;
 }
 finish();return found;
}
function consumption(a,b){
 const out={};
 for(const [key,name,rate,size,max] of [
   ['ID_ENERGY_VEHICLE_FUEL_STATUS','fuel','liters',28,500],
   ['ID_ENERGY_VEHICLE_CNSE_STATUS','energy','kwh',24,1000]]){
  const x=a[key],y=b[key],energy=name==='energy';
  const nonempty=v=>Array.isArray(v)&&v.some(n=>Number.isFinite(n)&&n>0);
  const valid=v=>nonempty(v)&&v.length===size&&[v[0],v[2]].every(n=>
    Number.isInteger(n)&&n>=0&&n<4294967294&&![65535,16777215,2147483647].includes(n));
  if(nonempty(y)&&Number.isInteger(y[12])&&y[12]>=0&&y[12]<=max)out[rate]=(y[12]-(energy?500:0))/10;
  if(!valid(x)||!valid(y))continue;
  const drive=y[0]-x[0],aux=y[2]-x[2];
  if(aux<0||(!energy&&drive<0)||(energy&&!y[0]&&x[0]>0))continue;
  out[name+'_delta']=(drive+aux)/10;
  if(energy){out.drive_kwh=drive/10;out.aux_kwh=aux/10;}
 }
 return out;
}
function trips(rows,markers,prior){
 const points=rows.filter(r=>Number.isFinite(r.odometer_km)),trips=[];
 const parked=new Set(),off=[];
 for(const [kind,id,t] of markers)if(kind==='parked')parked.add(id);else off.push(t/1000);
 const isParked=r=>parked.has(r.sample_id);
 function stopped(a,b){
  let lo=0,hi=off.length;
  while(lo<hi){const m=(lo+hi)>>1;if(off[m]<=a.time)lo=m+1;else hi=m;}
  return lo<off.length&&off[lo]<=b.time;
 }
 let start=null,last=null,broken=false;
 function finish(){
  if(start===null)return;
  const a=points[start],b=points[last];
  let park=isParked(b);
  for(let i=last+1;!park&&i<points.length;i++){
   const p=points[i];
   if(p.time-b.time>=600||p.odometer_km!==b.odometer_km||stopped(b,p))break;
   park=isParked(p);
  }
  trips.push({start:a.time,end:b.time,first_id:a.sample_id,last_id:b.sample_id,count:last-start+1,
    parked:park,soc:[a.soc_pct,b.soc_pct],fuel:[a.fuel_pct,b.fuel_pct],...mileage(a,b),...consumption(a,b)});
  start=last=null;
 }
 for(let i=1;i<points.length;i++){
  const a=points[i-1],b=points[i],dt=b.time-a.time,km=distance(a,b);
  if(km==null||km>Math.max(0,dt)*260/3600+.3||(dt<=0&&km>0)){broken=true;finish();continue;}
  if(dt>1200||stopped(a,b)){finish();continue;}
  if(!km)continue;
  if(last!==null&&a.time-points[last].time>=(points.slice(last,i).some(isParked)?600:1200))finish();
  if(start===null)start=i-1;
  last=i;
 }
 finish();
 const total=points.length>1&&!broken?mileage(points[0],points.at(-1)):{km:null,ev:null,ice:null};
 total.unassigned=total.km===null?null:round(Math.max(0,total.km-round(trips.reduce((n,t)=>n+t.km,0))));
 const levels=prior&&rows.length?[prior,...rows]:rows;
 return {total,count:rows.length,broken,trips:trips.reverse(),first:points[0]?.time??null,last:points.at(-1)?.time??null,
  fills:[...fills(levels,'soc_pct','charge'),...fills(levels,'fuel_pct','fuel')].sort((a,b)=>b.end-a.end)};
}
