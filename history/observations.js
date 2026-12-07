// Summarize diagnostic codes incrementally, keeping only the preceding sample in memory.
async function observations(){
 const fields=new Map(),codes=new Map(),comparisons={};
 for(const k of ['ice0','ice1','ice2','same','slow','lights7','lights11'])comparisons[k]=[0,0];
 let previous=null,count=0,overflow=false;
 function pair(k,match){comparisons[k][0]+=Number(match);comparisons[k][1]++;}
 function integer(n){
  if(typeof n==='string'&&/^[0-9]{1,5}$/.test(n))n=Number(n);
  return Number.isInteger(n)&&n>=0&&n<65535?n:null;
 }
 await scan({},null,(row,s)=>{
  count++;
  const point=[row.time,row.sample_id];
  function add(key,index,value,allowed){
   const v=integer(value);
   if(v===null)return;
   if(config.packets[key]){
    if(allowed!==null&&v>=255)return;
    const id=key+':'+index;
    if(!fields.has(id))fields.set(id,{key,index,count:0,low:v,high:v,values:{}});
    const f=fields.get(id);
    f.count++;f.low=Math.min(f.low,v);f.high=Math.max(f.high,v);
    if(allowed===null)return;
    f.values[v]=(f.values[v]||0)+1;
    if(allowed.includes(v))return;
   }else if(!v||(key!=='warn.warningidx'&&v>=255))return;
   const id=[key,index,v].join(':');
   if(!codes.has(id)){
    if(codes.size>=2048){overflow=true;return;}
    codes.set(id,{key,index,topic:config.channels[key]||null,value:v,count:0,first:point,last:point});
   }
   const hit=codes.get(id);hit.count++;hit.last=point;
  }
  for(const k in config.channels)add(k,null,s[k]);
  const battery=s.ID_ENERGY_BCU_STATUS;
  if(battery?.length>=30&&integer(battery[11])<6)add('ID_ENERGY_BCU_STATUS',11,battery[11]);
  for(const [key,[size,indices]] of Object.entries(config.packets)){
   if(s[key]?.length===size)for(const [i,allowed] of Object.entries(indices))add(key,+i,s[key][i],allowed);
  }
  const engine=s.ID_DRIVE_ENGINE_RUN_STATUS,mode=engine?.length===24?integer(engine[2]):null;
  if(previous&&mode!==null&&mode<=2){
   const dt=row.time-previous.time,km=row.ice_lifetime_km-previous.ice_lifetime_km;
   if(row.ice_lifetime_km!=null&&previous.ice_lifetime_km!=null&&dt>0&&dt<=1200&&km>=0&&km<=dt*260/3600+.3)
    pair('ice'+mode,km>0);
  }
  previous=row;
  const c=s.ID_OTHER_TANK_TURN_SWITCH,lamps=s.ID_LIGHT_BREAK_STATUS,speed=s.ID_DRIVE_SPEED_VALUE;
  if(c?.length!==45)return;
  const wheels=c.slice(1,5).map(integer);
  if(wheels.every(v=>v!==null&&v<255))pair('same',new Set(wheels).size===1);
  if(integer(c[0])===1&&Number.isFinite(speed)&&speed>=0&&speed<=460)pair('slow',speed<=3);
  if(Array.isArray(lamps)&&lamps.length===3&&lamps.every(n=>n===lamps[0]&&(n===0||n===1)))
   for(const i of [7,11])if(integer(c[i])===1)pair('lights'+i,lamps[0]===1);
 });
 return {count,overflow,comparisons,fields:[...fields.values()],codes:[...codes.values()].sort((a,b)=>b.first[0]-a.first[0])};
}
