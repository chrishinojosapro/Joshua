package com.chris.joshua;

import android.Manifest;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Bundle;
import android.view.View;
import android.view.WindowManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;

// Joshua's Smart Display, full screen on the Portal Go. The page lives on GitHub Pages; Joshua's brain is on this Portal.
public class MainActivity extends Activity {
    static final String HOME = "https://chrishinojosapro.github.io/Joshua/";
    WebView web;
    final android.os.Handler keeper = new android.os.Handler();
    // Every minute, ask Termux to check that Joshua's server is running (~/joshua/ensure.sh restarts it if Android closed it).
    final Runnable keepAlive = new Runnable() { public void run() {
        try {
            Intent i = new Intent("com.termux.RUN_COMMAND");
            i.setClassName("com.termux", "com.termux.app.RunCommandService");
            i.putExtra("com.termux.RUN_COMMAND_PATH", "/data/data/com.termux/files/home/joshua/ensure.sh");
            i.putExtra("com.termux.RUN_COMMAND_BACKGROUND", true);
            if (android.os.Build.VERSION.SDK_INT >= 26) startForegroundService(i); else startService(i);
        } catch (Exception e) { android.util.Log.w("Joshua", "keep-alive: " + e); }
        keeper.postDelayed(this, 60000);
    } };
    PermissionRequest pending;
    String[] pendingRes;

    public class Native {
        @JavascriptInterface public boolean isApp() { return true; }
        @JavascriptInterface public String version() { return "1.1"; }
        @JavascriptInterface public void reload() { runOnUiThread(new Runnable() { public void run() { web.loadUrl(fresh()); } }); }
    }

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        WebView.setWebContentsDebuggingEnabled(true); // lets the Mac inspect the page over USB
        web = new WebView(this);
        web.setBackgroundColor(Color.rgb(3, 4, 8));
        WebSettings s = web.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setDatabaseEnabled(true);
        s.setMediaPlaybackRequiresUserGesture(false);
        s.setCacheMode(WebSettings.LOAD_DEFAULT);
        s.setUserAgentString(s.getUserAgentString() + " JoshuaPortal/1.1");
        web.addJavascriptInterface(new Native(), "JoshuaNative");
        web.setWebViewClient(new WebViewClient() {
            @Override public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest r) {
                Uri u = r.getUrl();
                String h = u.getHost() == null ? "" : u.getHost();
                if (h.equals("chrishinojosapro.github.io") || h.endsWith(".trycloudflare.com")) return false;
                try { startActivity(new Intent(Intent.ACTION_VIEW, u)); } catch (Exception e) { }
                return true;
            }
            @Override public void onReceivedError(WebView v, int code, String desc, String url) {
                v.loadData("<body style='background:#030408;color:#cbd5e1;font:20px sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0'><div style='text-align:center'>Joshua can't reach the internet right now.<br><br><button onclick='JoshuaNative.reload()' style='font-size:20px;padding:12px 28px;border-radius:14px;border:0;background:#4f46e5;color:#fff'>Try again</button></div></body>", "text/html", "utf-8");
            }
        });
        web.setWebChromeClient(new WebChromeClient() {
            @Override public void onPermissionRequest(final PermissionRequest r) {
                runOnUiThread(new Runnable() { public void run() {
                    String h = r.getOrigin().getHost();
                    if (h == null || !(h.equals("chrishinojosapro.github.io") || h.endsWith(".trycloudflare.com"))) { r.deny(); return; }
                    java.util.ArrayList<String> want = new java.util.ArrayList<String>();
                    java.util.ArrayList<String> perms = new java.util.ArrayList<String>();
                    for (String res : r.getResources()) {
                        if (PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(res)) { want.add(res); perms.add(Manifest.permission.RECORD_AUDIO); }
                        else { r.deny(); return; }
                    }
                    java.util.ArrayList<String> missing = new java.util.ArrayList<String>();
                    for (String p : perms) if (checkSelfPermission(p) != PackageManager.PERMISSION_GRANTED) missing.add(p);
                    if (missing.isEmpty()) { r.grant(want.toArray(new String[0])); return; }
                    pending = r; pendingRes = want.toArray(new String[0]);
                    requestPermissions(missing.toArray(new String[0]), 1);
                } });
            }
        });
        setContentView(web);
        hideBars();
        if (b == null) web.loadUrl(fresh()); else web.restoreState(b);
    }

    @Override public void onRequestPermissionsResult(int code, String[] p, int[] res) {
        if (pending == null) return;
        boolean ok = res.length > 0;
        for (int x : res) if (x != PackageManager.PERMISSION_GRANTED) ok = false;
        if (ok) pending.grant(pendingRes); else pending.deny();
        pending = null;
    }

    // GitHub Pages caches the page for a few minutes: always ask for the newest one
    static String fresh() { return HOME + "?app=" + System.currentTimeMillis(); }

    void hideBars() {
        getWindow().getDecorView().setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY | View.SYSTEM_UI_FLAG_FULLSCREEN
            | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION | View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    }
    @Override public void onWindowFocusChanged(boolean f) { super.onWindowFocusChanged(f); if (f) hideBars(); }
    @Override protected void onSaveInstanceState(Bundle b) { super.onSaveInstanceState(b); web.saveState(b); }
    @Override protected void onResume() { super.onResume(); web.onResume(); keeper.removeCallbacks(keepAlive); keeper.post(keepAlive); }
    @Override protected void onPause() { web.onPause(); super.onPause(); }
    @Override public void onBackPressed() { if (web.canGoBack()) web.goBack(); }
}
