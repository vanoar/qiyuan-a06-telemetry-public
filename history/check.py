"""Cross-check the offline adapter with the server on synthetic data. Python 3.11+ and Node."""
import json
from pathlib import Path
import runpy
import sqlite3
import subprocess
import tempfile
import zipfile

from prepare import adapter, prepare, server, root

trips = runpy.run_path(str(server / "trips.py"))
observations = runpy.run_path(str(server / "observations.py"))
core = runpy.run_path(str(server / "core.py"))
db = sqlite3.connect(":memory:")
db.row_factory = sqlite3.Row
db.executescript("""
CREATE TABLE samples(id INTEGER PRIMARY KEY,device,sample_id,captured,metrics,raw,hash);
CREATE TABLE messages(device,sample_id,kind,observed);
""")
obs = observations["Observations"]()
samples, markers = [], []
base = 1717200000
for i, (minutes, km, soc) in enumerate([
        (0,0,45),(5,2,42),(10,4,40),(11,4,40),(22,4,40),(27,8,36),(30,8,39),
        (40,8,46),(55,8,52),(60,11,49),(65,12,48),(97,13,47),(103,15,44)]):
    sid, stamp = str(i+1), base + minutes*60
    fields = {
        "ID_DRIVE_TOTAL_MILE_VALUE": (1000+km)*10, "ID_DRIVE_REEV_TOTAL_MILE_VALUE": [2000,8000+km*10],
        "soc.soc": str(soc), "fuel_left_percent": 50, "mileage.dtedisplay": 122, "fuel_left_dte": 350,
        "ID_ENERGY_VEHICLE_CNSE_STATUS": [10+i,0,i]+[0]*9+[640]+[0]*11,
        "ID_ENERGY_VEHICLE_FUEL_STATUS": [i,0,0]+[0]*9+[35]+[0]*15,
        "ID_DRIVE_ENGINE_RUN_STATUS": [0,5,i%3]+[0]*11+[63,0,2]+[0]*7,
        "ID_OTHER_TANK_TURN_SWITCH": [1,0,0,0,0,0,0,1]+[0]*37, "ID_DRIVE_SPEED_VALUE": 2,
        "ID_LIGHT_BREAK_STATUS": [1,1,1], "warn.warningidx": i%2, "led.mil": 1,
        "ID_ENERGY_BCU_STATUS": [0]*11+[i%4]+[0]*18,
    }
    signals = []
    for key, v in fields.items():
        src = dict(source="property", area=0) if key.startswith("ID_") else dict(
            source="meter", topic=observations["CHANNEL"].get(key,"0x8001"))
        signals.append(dict(src,key=key,status="ok",value=v))
    sample = dict(sample_id=sid,signals=signals,captured_at=trips["datetime"].fromtimestamp(
        stamp,trips["timezone"].utc).isoformat())
    raw = json.dumps(sample)
    metrics = json.dumps(core["metrics"](sample))
    db.execute("INSERT INTO samples VALUES(?,?,?,?,?,?,?)",(i+1,"test",sid,stamp,metrics,raw,sid))
    obs.add(db.execute("SELECT * FROM samples WHERE id=?",(i+1,)).fetchone())
    samples.append([sid,stamp*1000,json.dumps(fields),i+1,raw])
    if i in (3,9):
        kind = "parked" if i==3 else "vehicle_off"
        markers.append([kind,sid,stamp*1000])
        db.execute("INSERT INTO messages VALUES(?,?,?,?)",("test",sid,kind,stamp))

def query(sql,args):
    return db.execute(sql,args).fetchall()

expected = [trips["report"](query,"test",trips["date"](2024,6,1),p) for p in ["day","week","month","year"]]
code = adapter() + """
const input=JSON.parse(require('fs').readFileSync(0,'utf8'));
global.HistoryPort={query(action,args){
 const rows=input.samples,p=JSON.parse(args);
 if(action==='summary')return JSON.stringify(rows.map(r=>r.slice(0,4)));
 if(action==='markers')return JSON.stringify(input.markers);
 if(action==='prior')return '[]';
 if(action==='series')return JSON.stringify({total:rows.length,ids:rows.map(r=>[r[3],r[1],r[0]])});
 if(action==='batch')return JSON.stringify(rows.filter(r=>p.ids.includes(r[3])).map(r=>r[4]));
 if(action==='sample')return JSON.stringify([rows.find(r=>r[0]===p.sid)[4]]);
 throw Error(action);
}};
(async()=>{
 const results=[];
 for(const period of ['day','week','month','year'])results.push(await LocalHistory.api('/api/trips',{period,day:'2024-06-01'}));
 const obs=await LocalHistory.api('/api/observations'), series=await LocalHistory.api('/api/series',{start:0,end:2e9});
 const sample=await LocalHistory.api('/api/samples/1');
 console.log(JSON.stringify([results,obs,series.rows.map(r=>r[3]),sample.sample_id]));
})();
"""
with tempfile.TemporaryDirectory() as tmp:
    stage=Path(tmp)
    prepare(stage,root/"assets")
    (stage/"check.js").write_text(code)
    result=subprocess.run(["node",stage/"check.js"],input=json.dumps(dict(samples=samples,markers=markers)),
                          capture_output=True,text=True)
    assert result.returncode==0,result.stderr
    actual,diagnostics,series,sid=json.loads(result.stdout)
    assert actual==expected,(actual[0],expected[0])
    assert sid=="1"
    for row,m in zip(db.execute("SELECT metrics FROM samples ORDER BY id"),series,strict=True):
        assert m=={k:json.loads(row[0])[k] for k in core["METRICS"]}
    reference=json.loads(json.dumps(obs.result()))
    for data in (reference,diagnostics):
        for k in ("codes","fields"):
            data[k].sort(key=lambda v:(v["key"],v["index"],v.get("value")))
    assert diagnostics==reference,(diagnostics,reference)
    html=(stage/"history-assets/history.html").read_text()
    assert 'fetch(' not in html and 'script src=' not in html and 'HistoryPort' in html
    assert 'HistoryPort' not in (root/'assets/dashboard.html').read_text()
    assert 'HistoryActivity' not in (root/'AndroidManifest.xml').read_text()
    print("OK: 4 calendars, trips, fills, counters, diagnostics, charts and sample detail")

for apk in (root/'build').glob('qiyuan-a06-telemetry*.apk'):
    if apk.name not in ['qiyuan-a06-telemetry'+flavor+suffix+'.apk'
                        for flavor in ('','-history') for suffix in ('','-unsigned')]:
        continue
    with zipfile.ZipFile(apk) as z:
        enabled='-history' in apk.name
        assert ('assets/history.html' in z.namelist())==enabled
        assert (b'HistoryActivity' in z.read('classes.dex'))==enabled
        assert (b'local-history.db' in z.read('classes.dex'))==enabled
        assert (b'openHistory' in z.read('assets/dashboard.html'))==enabled
        print("OK:",apk.name)

# Exercise the exact DDL and retention statements used by the Android helper.
import re
store=(root/"history/HistoryStore.java").read_text()
sql=re.findall(r'db\.execSQL\("([^"]+)"',store)
local=sqlite3.connect(":memory:")
local.execute("PRAGMA foreign_keys=ON")
for statement in sql:
    if statement.startswith(("CREATE ", "INSERT INTO settings")):
        local.execute(statement)
assert local.execute("SELECT * FROM settings").fetchone()==(30,0)
def statement(prefix):
    match,=[s for s in sql if s.startswith(prefix)]
    return match
for n in (99,100,101):
    local.execute(statement("INSERT OR IGNORE"),(str(n),n,b"sample","{}",'{}',n-1))
    local.execute(statement("INSERT INTO events"),(n,"periodic",str(n),300,None))
local.execute(statement("INSERT OR IGNORE"),("101",101,b"repeat","{}",None,None))
local.execute(statement("INSERT INTO events"),(103,"vehicle_off","99",300,None))
for prefix in ("DELETE FROM events","DELETE FROM samples","UPDATE samples SET fix=NULL,fixTime=NULL WHERE fixTime<?"):
    local.execute(statement(prefix),(100,))
assert local.execute("SELECT sid,fixTime FROM samples ORDER BY t").fetchall()==[("100",None),("101",100)]
assert local.execute("SELECT sid FROM events ORDER BY t").fetchall()==[("100",),("101",),(None,)]
local.execute(statement("UPDATE samples SET fix=NULL,fixTime=NULL WHERE fixTime IS NOT NULL"))
assert local.execute("SELECT count(*),count(fix) FROM samples").fetchone()==(2,0)
print("OK: SQLite defaults, deduplication, retention boundary, references, GPS erasure")
