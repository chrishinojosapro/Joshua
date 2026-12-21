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
import java.io.File;
import org.json.JSONObject;
import org.vosk.Model;
import org.vosk.Recognizer;
import org.vosk.android.RecognitionListener;
import org.vosk.android.SpeechService;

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

    // ----- Vosk: offline speech recognition inside the app. It hears continuously and hands the page
    // each phrase the moment you stop talking (and what you're saying while you say it).
    Model voskModel; SpeechService speech; boolean voskLoading, voskWanted;
    File voskDir() { File d = getExternalFilesDir(null); return d == null ? null : new File(d, "vosk-model"); }
    boolean voskReady() { File d = voskDir(); return d != null && new File(d, "am/final.mdl").exists(); }
    void toPage(final String kind, final String text) {
        runOnUiThread(new Runnable() { public void run() {
            if (web != null) web.evaluateJavascript("window.onVosk&&window.onVosk(" + JSONObject.quote(kind) + "," + JSONObject.quote(text) + ")", null);
        } });
    }
    static String field(String json, String key) { try { return new JSONObject(json).optString(key, ""); } catch (Exception e) { return ""; } }
    final RecognitionListener heard = new RecognitionListener() {
        public void onPartialResult(String h) { String t = field(h, "partial"); if (t.length() > 0) toPage("partial", t); }
        public void onResult(String h) { String t = field(h, "text"); if (t.length() > 0) toPage("final", t); }
        public void onFinalResult(String h) { String t = field(h, "text"); if (t.length() > 0) toPage("final", t); }
        public void onError(Exception e) { toPage("error", String.valueOf(e)); voskStop(); keeper.postDelayed(new Runnable() { public void run() { if (voskWanted) voskStart(); } }, 3000); }
        public void onTimeout() { voskStop(); if (voskWanted) voskStart(); }
    };
    void voskStart() { // UI thread
        voskWanted = true;
        if (speech != null || voskLoading || !voskReady()) return;
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) { requestPermissions(new String[] { Manifest.permission.RECORD_AUDIO }, 2); return; }
        voskLoading = true;
        new Thread(new Runnable() { public void run() {
            try {
                if (voskModel == null) voskModel = new Model(voskDir().getAbsolutePath());
                final Recognizer r = new Recognizer(voskModel, 16000.0f);
                runOnUiThread(new Runnable() { public void run() {
                    try {
                        if (!voskWanted) { r.close(); return; }
                        speech = new SpeechService(r, 16000.0f);
                        speech.startListening(heard);
                        toPage("ready", "");
                    } catch (Exception e) { toPage("error", String.valueOf(e)); }
                    finally { voskLoading = false; }
                } });
            } catch (Throwable e) { voskLoading = false; toPage("error", String.valueOf(e)); }
        } }).start();
    }
    void voskStop() { if (speech != null) { try { speech.stop(); speech.shutdown(); } catch (Exception e) { } speech = null; } }

    public class Native {
        @JavascriptInterface public boolean isApp() { return true; }
        @JavascriptInterface public String version() { return "1.6"; }
        @JavascriptInterface public boolean hasVosk() { return voskReady(); }
        // the page tells the app when the next alarm rings; Android wakes the Portal and opens Joshua just before it
        @JavascriptInterface public void setNextAlarm(final double atMs) { runOnUiThread(new Runnable() { public void run() { scheduleWake((long) atMs); } }); }
        @JavascriptInterface public void alarmVolume(final boolean up) { runOnUiThread(new Runnable() { public void run() { loud(up); } }); }
        @JavascriptInterface public void voskStart() { runOnUiThread(new Runnable() { public void run() { MainActivity.this.voskStart(); } }); }
        @JavascriptInterface public void voskStop() { runOnUiThread(new Runnable() { public void run() { voskWanted = false; MainActivity.this.voskStop(); } }); }
        @JavascriptInterface public void reload() { runOnUiThread(new Runnable() { public void run() { web.loadUrl(fresh()); } }); }
    }

    // ----- Alarm clock: wake the Portal (screen on, Joshua in front) a little before an alarm rings.
    void scheduleWake(long atMs) {
        android.app.AlarmManager am = (android.app.AlarmManager) getSystemService(ALARM_SERVICE);
        Intent i = new Intent(this, MainActivity.class).putExtra("alarm", true)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_REORDER_TO_FRONT);
        android.app.PendingIntent pi = android.app.PendingIntent.getActivity(this, 7, i, android.app.PendingIntent.FLAG_UPDATE_CURRENT);
        am.cancel(pi);
        if (atMs > System.currentTimeMillis()) am.setAlarmClock(new android.app.AlarmManager.AlarmClockInfo(atMs, pi), pi);
    }
    void wakeUp() {
        if (android.os.Build.VERSION.SDK_INT >= 27) { setTurnScreenOn(true); setShowWhenLocked(true); }
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        try {
            android.os.PowerManager pm = (android.os.PowerManager) getSystemService(POWER_SERVICE);
            android.os.PowerManager.WakeLock wl = pm.newWakeLock(android.os.PowerManager.SCREEN_BRIGHT_WAKE_LOCK | android.os.PowerManager.ACQUIRE_CAUSES_WAKEUP, "joshua:alarm");
            wl.acquire(60000);
        } catch (Exception e) { }
    }
    @Override protected void onNewIntent(Intent i) { super.onNewIntent(i); if (i != null && i.getBooleanExtra("alarm", false)) wakeUp(); }
    // louder while an alarm rings, then back to where it was
    int volumeBefore = -1;
    void loud(boolean up) {
        android.media.AudioManager a = (android.media.AudioManager) getSystemService(AUDIO_SERVICE);
        try {
            if (up) {
                if (volumeBefore < 0) volumeBefore = a.getStreamVolume(android.media.AudioManager.STREAM_MUSIC);
                int max = a.getStreamMaxVolume(android.media.AudioManager.STREAM_MUSIC);
                a.setStreamVolume(android.media.AudioManager.STREAM_MUSIC, Math.max(volumeBefore, Math.round(max * 0.85f)), 0);
            } else if (volumeBefore >= 0) {
                a.setStreamVolume(android.media.AudioManager.STREAM_MUSIC, volumeBefore, 0);
                volumeBefore = -1;
            }
        } catch (Exception e) { }
    }

    @Override protected void onCreate(Bundle b) {
        super.onCreate(b);
        if (getIntent() != null && getIntent().getBooleanExtra("alarm", false)) wakeUp();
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
        s.setUserAgentString(s.getUserAgentString() + " JoshuaPortal/1.6");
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
        if (code == 2) { if (res.length > 0 && res[0] == PackageManager.PERMISSION_GRANTED) voskStart(); return; }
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
    @Override protected void onResume() { super.onResume(); web.onResume(); keeper.removeCallbacks(keepAlive); keeper.post(keepAlive); if (voskWanted) voskStart(); }
    @Override protected void onPause() { web.onPause(); voskStop(); super.onPause(); }
    @Override public void onBackPressed() { if (web.canGoBack()) web.goBack(); }
}
