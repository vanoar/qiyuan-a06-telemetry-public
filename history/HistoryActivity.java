package __APP_PACKAGE__;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;
import android.view.WindowManager;
import android.webkit.*;
import java.io.*;

public final class HistoryActivity extends Activity {
    private WebView viewer;
    public final class Port {
        @JavascriptInterface public void close(){runOnUiThread(HistoryActivity.this::finish);}
        @JavascriptInterface public String query(String action,String params){
            try { return HistoryStore.get(HistoryActivity.this).query(action,params); }
            catch(Exception e){return null;}
        }
    }
    @Override protected void onCreate(Bundle state){
        super.onCreate(state);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        viewer=new WebView(this);
        WebSettings s=viewer.getSettings();
        s.setBlockNetworkLoads(true);
        s.setAllowFileAccess(false);
        s.setAllowContentAccess(false);
        s.setGeolocationEnabled(false);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);
        s.setJavaScriptEnabled(true);
        viewer.addJavascriptInterface(new Port(),"HistoryPort");
        viewer.setWebViewClient(new WebViewClient(){
            @Override public boolean shouldOverrideUrlLoading(WebView view,WebResourceRequest request){
                android.net.Uri u=request.getUrl();
                if(request.hasGesture()&&request.isForMainFrame()&&"https".equals(u.getScheme())
                    &&"yandex.ru".equals(u.getAuthority())&&"/maps/".equals(u.getPath())){
                    try{startActivity(new Intent(Intent.ACTION_VIEW,u));}catch(RuntimeException ignored){}
                }
                return true;
            }
        });
        setContentView(viewer);
        try(InputStream stream=getAssets().open("history.html")){
            ByteArrayOutputStream html=new ByteArrayOutputStream();
            byte[] buf=new byte[8192];int n;
            while((n=stream.read(buf))!=-1)html.write(buf,0,n);
            viewer.loadDataWithBaseURL("https://history.invalid/",html.toString("UTF-8"),"text/html","UTF-8",null);
        }catch(IOException failure){finish();}
    }
    @Override protected void onDestroy(){
        if(viewer!=null){viewer.removeJavascriptInterface("HistoryPort");viewer.destroy();viewer=null;}
        super.onDestroy();
    }
}
