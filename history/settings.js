(()=>{
 const el=id=>document.getElementById(id);
 let policy,pending;
 function cancel(){pending=null;el('confirmPolicy').hidden=true;}
 function apply(action,args){
  cancel();
  try{
   policy=LocalHistory.ask(action,args);
   el('days').value=policy.days;el('geo').checked=policy.geo;
   el('policy').textContent='Хранение · '+policy.days+' дн.';
   el('storageStatus').textContent=(action==='configure'?'Сохранено. ':action==='clear'?'История очищена. ':'')+
    (policy.missed?'Некоторые записи пропущены. Проверь свободное место. ':
    policy.count?'':'Пока нет снимков. Включи автоопрос в настройках приложения и дождись первого замера.');
   el('storageStatus').hidden=!el('storageStatus').textContent;
   document.querySelector('.location').hidden=!policy.geo;
   if(action!=='settings'){
    clearView();guard(refresh);
   }
  }catch(e){el('storageStatus').hidden=false;el('storageStatus').textContent=e.message;}
 }
 function confirmChange(message,callback){
  pending=callback;el('consequence').textContent=message;el('confirmPolicy').hidden=false;
 }
 el('closeViewer').onclick=()=>HistoryPort.close();
 el('policy').onclick=()=>{
  cancel();el('retention').hidden=!el('retention').hidden;
  el('policy').setAttribute('aria-expanded',String(!el('retention').hidden));
 };
 el('days').oninput=el('geo').onchange=el('reject').onclick=cancel;
 el('approve').onclick=()=>pending?.();
 el('erase').onclick=()=>confirmChange('Удалить все местные снимки, точки, события и отчёты? Данные на сервере останутся.',()=>apply('clear'));
 el('savePolicy').onclick=()=>{
  if(!el('days').reportValidity()||!policy)return;
  const days=Number(el('days').value),geo=el('geo').checked,warnings=[];
  if(days<policy.days)warnings.push('Удалятся записи старше '+days+' дн.');
  if(!geo&&policy.geo)warnings.push('Удалятся все сохранённые координаты.');
  const save=()=>apply('configure',{days,geo});
  if(warnings.length)confirmChange(warnings.join(' '),save);else save();
 };
 apply('settings');
})();
