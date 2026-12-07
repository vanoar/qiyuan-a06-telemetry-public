package __APP_PACKAGE__;

import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import org.json.JSONArray;
import org.json.JSONObject;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.time.Instant;
import java.util.concurrent.*;
import java.util.zip.*;

/** One writer shared by the service and the offline viewer. Never queues network sends. */
final class HistoryStore extends SQLiteOpenHelper {
    private static HistoryStore instance;
    private static final ExecutorService worker = new ThreadPoolExecutor(1,1,30,TimeUnit.SECONDS,
        new ArrayBlockingQueue<>(32), new ThreadPoolExecutor.AbortPolicy());
    private static volatile boolean missed;

    static synchronized HistoryStore get(Context c) {
        if(instance==null) instance=new HistoryStore(c.getApplicationContext());
        return instance;
    }
    private HistoryStore(Context c) { super(c,"local-history.db",null,1); }
    @Override public void onConfigure(SQLiteDatabase db) { db.setForeignKeyConstraintsEnabled(true);scalar(db,"PRAGMA secure_delete=ON"); }
    @Override public void onCreate(SQLiteDatabase db) {
        db.execSQL("CREATE TABLE settings(days INTEGER NOT NULL,geo INTEGER NOT NULL)");
        db.execSQL("INSERT INTO settings VALUES(30,0)");
        db.execSQL("CREATE TABLE samples(id INTEGER PRIMARY KEY AUTOINCREMENT,sid TEXT UNIQUE NOT NULL,t INTEGER NOT NULL,raw BLOB NOT NULL,summary TEXT NOT NULL,fix TEXT,fixTime INTEGER)");
        db.execSQL("CREATE INDEX captured ON samples(t,id)");
        db.execSQL("CREATE INDEX position ON samples(fixTime,id)");
        db.execSQL("CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT,t INTEGER NOT NULL,kind TEXT NOT NULL,sid TEXT REFERENCES samples(sid) ON DELETE SET NULL,seconds INTEGER,report TEXT)");
        db.execSQL("CREATE INDEX observed ON events(t)");
        db.execSQL("CREATE INDEX linked ON events(sid)");
    }
    @Override public void onUpgrade(SQLiteDatabase db,int old,int version) {
        throw new IllegalStateException("Unsupported history schema");
    }
    // Capture the sample and report before the uploader adds its own authentication fields.
    static void save(Context c,JSONObject event) {
        try {
            HistoryStore store=get(c);
            JSONObject sample=event.optJSONObject("sample"), report=event.optJSONObject("startup_diagnostics");
            String kind=event.getString("event_kind"), at=event.getString("observed_at");
            int interval=event.getInt("interval_seconds");
            worker.execute(()->{
                try { store.insert(sample,report,kind,at,interval); }
                catch(Exception failure) { missed=true; }
            });
        } catch(Exception failure) { missed=true; }
    }
    private static byte[] zip(String text) throws IOException {
        ByteArrayOutputStream out=new ByteArrayOutputStream();
        try(GZIPOutputStream gz=new GZIPOutputStream(out)){gz.write(text.getBytes(StandardCharsets.UTF_8));}
        return out.toByteArray();
    }
    private static String unpack(byte[] bytes) throws IOException {
        try(InputStream gz=new GZIPInputStream(new ByteArrayInputStream(bytes))){
            ByteArrayOutputStream out=new ByteArrayOutputStream();
            byte[] buf=new byte[8192];int n;
            while((n=gz.read(buf))!=-1) out.write(buf,0,n);
            return out.toString("UTF-8");
        }
    }
    private static int scalar(SQLiteDatabase db,String sql){
        try(Cursor c=db.rawQuery(sql,null)){c.moveToFirst();return c.getInt(0);}
    }
    private static long prune(SQLiteDatabase db) {
        long cutoff=System.currentTimeMillis()-86400000L*scalar(db,"SELECT days FROM settings");
        String[] args={Long.toString(cutoff)};
        db.execSQL("DELETE FROM events WHERE t<?",args);
        db.execSQL("DELETE FROM samples WHERE t<?",args);
        db.execSQL("UPDATE samples SET fix=NULL,fixTime=NULL WHERE fixTime<?",new Object[]{cutoff});
        return cutoff;
    }
    private static boolean validFix(JSONObject f) {
        if(f==null||f.optBoolean("mock")||f.optLong("time")<=0)return false;
        double accuracy=f.optDouble("accuracy_m");
        return Math.abs(f.optDouble("latitude"))<=90 && Math.abs(f.optDouble("longitude"))<=180
            && accuracy>=0 && accuracy<=100000;
    }
    private void insert(JSONObject sample,JSONObject report,String kind,String at,int interval)throws Exception {
        SQLiteDatabase db=getWritableDatabase();
        db.beginTransaction();
        try {
            long now=Instant.parse(at).toEpochMilli(), cutoff=prune(db);
            String sid=null;
            if(sample!=null&&"vehicle_off".equals(kind)){
                // An old service snapshot must not reappear after clearing the history.
                try(Cursor c=db.rawQuery("SELECT sid FROM samples WHERE sid=?",new String[]{sample.getString("sample_id")})){
                    if(c.moveToFirst())sid=c.getString(0);
                }
            } else if(sample!=null){
                long t=Instant.parse(sample.getString("captured_at")).toEpochMilli();
                if(t>=cutoff){
                    sid=sample.getString("sample_id");
                    // Never mutate the object shared with HTTPS. Separate fixes permit immediate GPS erasure.
                    JSONObject copy=new JSONObject(sample.toString());
                    JSONObject loc=copy.optJSONObject("location");
                    copy.remove("location");
                    JSONObject fix=loc==null?null:loc.optJSONObject("fix");
                    if(scalar(db,"SELECT geo FROM settings")==0||!validFix(fix)||fix.optLong("time")<cutoff)fix=null;
                    JSONArray list=copy.optJSONArray("signals");
                    JSONObject summary=new JSONObject();
                    for(int i=0;list!=null&&i<list.length();i++){
                        JSONObject s=list.optJSONObject(i);
                        if(s==null||!"ok".equals(s.optString("status")))continue;
                        String key=s.optString("key"),source=s.optString("source");
                        if(!HistoryFields.accept(source,key,s.optString("topic"),s.optInt("area",-1)))continue;
                        if(!summary.has(key))summary.put(key,s.opt("value"));
                    }
                    db.execSQL("INSERT OR IGNORE INTO samples(sid,t,raw,summary,fix,fixTime) VALUES(?,?,?,?,?,?)",
                        new Object[]{sid,t,zip(copy.toString()),summary.toString(),fix==null?null:fix.toString(),
                            fix==null?null:Math.min(now,fix.getLong("time"))});
                }
            }
            if(now>=cutoff)db.execSQL("INSERT INTO events(t,kind,sid,seconds,report) VALUES(?,?,?,?,?)",
                new Object[]{now,kind,sid,interval,report==null?null:report.toString()});
            db.setTransactionSuccessful();
        } finally { db.endTransaction(); }
    }
    // A fixed vocabulary, bound arguments and bounded pages keep raw SQL out of the WebView.
    String query(String action,String json)throws Exception {
        return worker.submit(()->read(action,new JSONObject(json))).get(15,TimeUnit.SECONDS);
    }
    private String read(String action,JSONObject args)throws Exception {
        SQLiteDatabase db=getWritableDatabase();
        if(action.equals("settings")||action.equals("configure")||action.equals("clear")){
            db.beginTransaction();
            try{
                if(action.equals("configure")){
                    int days=args.getInt("days");
                    if(days<1||days>3650)throw new IllegalArgumentException();
                    boolean geo=args.getBoolean("geo");
                    db.execSQL("UPDATE settings SET days=?,geo=?",new Object[]{days,geo?1:0});
                    if(!geo)db.execSQL("UPDATE samples SET fix=NULL,fixTime=NULL WHERE fixTime IS NOT NULL");
                }
                if(action.equals("clear")){
                    db.delete("events",null,null);db.delete("samples",null,null);missed=false;
                }
                prune(db);
                db.setTransactionSuccessful();
            } finally {db.endTransaction();}
            return new JSONObject().put("days",scalar(db,"SELECT days FROM settings"))
                .put("geo",scalar(db,"SELECT geo FROM settings")!=0).put("missed",missed)
                .put("count",scalar(db,"SELECT count(*) FROM samples")).toString();
        }
        String before=Long.toString(args.optLong("before",Long.MAX_VALUE));
        String from=Long.toString(args.optLong("from",0)), until=Long.toString(args.optLong("until",Long.MAX_VALUE));
        String sql;String[] bind={};
        switch(action){
        case "latest":sql="SELECT sid,t,summary FROM samples ORDER BY id DESC LIMIT 1";break;
        case "location":sql="SELECT fix,t FROM samples WHERE fixTime IS NOT NULL ORDER BY fixTime DESC,id DESC LIMIT 1";break;
        case "events":case "diagnostics":
            sql="SELECT id,t,kind,sid,seconds,"+(action.equals("events")?"NULL":"report")+
                " FROM events WHERE id<?"+(action.equals("events")?"":" AND report IS NOT NULL")+" ORDER BY id DESC LIMIT 10";
            bind=new String[]{before};break;
        case "prior":sql="SELECT sid,t,summary FROM samples WHERE t<? ORDER BY t DESC,id DESC LIMIT 1";bind=new String[]{from};break;
        case "markers":sql="SELECT kind,sid,t FROM events WHERE t>=? AND t<? AND kind IN ('parked','vehicle_off') ORDER BY t";
            bind=new String[]{from,until};break;
        case "summary":
            sql="SELECT sid,t,summary,id FROM samples WHERE t>=? AND t<? AND (t,id)>(?,?) ORDER BY t,id LIMIT 128";
            bind=new String[]{from,until,Long.toString(args.optLong("time",-1)),Long.toString(args.optLong("id",0))};break;
        case "series":
            // Two ordered passes over the covering index. No SQLite window functions required.
            bind=new String[]{from,until};
            String where=" FROM samples WHERE t>=? AND t<?";
            int n;
            try(Cursor c=db.rawQuery("SELECT count(*)"+where,bind)){c.moveToFirst();n=c.getInt(0);}
            JSONArray ids=new JSONArray();
            try(Cursor c=db.rawQuery("SELECT id,t,sid"+where+" ORDER BY t,id",bind)){
                for(int i=0;i<Math.min(n,800);i++){
                    int pos=n<=800?i:(int)((i*(n-1L)+798)/799);
                    if(c.moveToPosition(pos))ids.put(new JSONArray().put(c.getLong(0)).put(c.getLong(1)).put(c.getString(2)));
                }
            }
            return new JSONObject().put("total",n).put("ids",ids).toString();
        case "batch":
            JSONArray idsPage=args.getJSONArray("ids");
            if(idsPage.length()<1||idsPage.length()>12)throw new IllegalArgumentException();
            bind=new String[idsPage.length()];
            for(int i=0;i<bind.length;i++)bind[i]=Long.toString(idsPage.getLong(i));
            sql="SELECT raw,NULL FROM samples WHERE id IN ("+String.join(",",java.util.Collections.nCopies(bind.length,"?"))+") ORDER BY t,id";break;
        case "sample":sql="SELECT raw,fix FROM samples WHERE sid=?";bind=new String[]{args.getString("sid")};break;
        default:throw new IllegalArgumentException();
        }
        JSONArray rows=new JSONArray();
        try(Cursor c=db.rawQuery(sql,bind)){
            while(c.moveToNext()){
                if(action.equals("sample")||action.equals("batch")){
                    String raw=unpack(c.getBlob(0));
                    if(!c.isNull(1))raw=raw.substring(0,raw.length()-1)+",\"location\":{\"fix\":"+c.getString(1)+"}}";
                    rows.put(raw);continue;
                }
                JSONArray row=new JSONArray();
                for(int i=0;i<c.getColumnCount();i++){
                    if(c.isNull(i))row.put(JSONObject.NULL);
                    else if(c.getType(i)==Cursor.FIELD_TYPE_INTEGER)row.put(c.getLong(i));
                    else row.put(c.getString(i));
                }
                rows.put(row);
            }
        }
        return rows.toString();
    }
}
