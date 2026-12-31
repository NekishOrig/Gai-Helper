package com.gai.app;

import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;

import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Native helper for in-app updates from GitHub Releases.
 * Downloads the APK into cache and opens the Android package installer.
 */
@CapacitorPlugin(name = "AppUpdate")
public class AppUpdatePlugin extends Plugin {

    private final AtomicBoolean downloading = new AtomicBoolean(false);

    @PluginMethod
    public void getInfo(PluginCall call) {
        try {
            Context ctx = getContext();
            PackageManager pm = ctx.getPackageManager();
            PackageInfo info = pm.getPackageInfo(ctx.getPackageName(), 0);
            JSObject ret = new JSObject();
            ret.put("versionName", info.versionName == null ? "" : info.versionName);
            ret.put("versionCode", Build.VERSION.SDK_INT >= 28 ? info.getLongVersionCode() : info.versionCode);
            ret.put("platform", "android");
            ret.put("packageName", ctx.getPackageName());
            call.resolve(ret);
        } catch (Exception e) {
            call.reject("Cannot read app info: " + e.getMessage());
        }
    }

    @PluginMethod
    public void downloadAndInstall(PluginCall call) {
        String rawUrl = call.getString("url", "");
        String fileName = call.getString("fileName", "Pamyatka-GAI.apk");
        if (rawUrl == null || !rawUrl.startsWith("https://")) {
            call.reject("Only https URLs are allowed");
            return;
        }
        if (fileName == null || !fileName.toLowerCase().endsWith(".apk")) {
            fileName = "Pamyatka-GAI.apk";
        }
        final String safeName = fileName.replaceAll("[^A-Za-z0-9._-]", "_")
                .replaceAll("\\.apk$", "") + "-" + Integer.toHexString(rawUrl.hashCode()) + ".apk";
        if (!downloading.compareAndSet(false, true)) {
            call.reject("Download already in progress");
            return;
        }

        final String url = rawUrl;
        final Context appCtx = getContext().getApplicationContext();
        new Thread(() -> {
            File apk = null;
            try {
                File dir = new File(appCtx.getCacheDir(), "updates");
                if (!dir.exists() && !dir.mkdirs()) {
                    throw new Exception("Cannot create updates directory");
                }
                apk = new File(dir, safeName);
                if (!apk.exists() || apk.length() < 100 * 1024) {
                    downloadFile(url, apk, appCtx);
                }

                final File readyApk = apk;
                Activity activity = getActivity();
                if (Build.VERSION.SDK_INT >= 26 && !appCtx.getPackageManager().canRequestPackageInstalls()) {
                    if (activity != null) {
                        activity.runOnUiThread(() -> {
                            try {
                                Intent settingsIntent = new Intent(
                                        Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                                        Uri.parse("package:" + appCtx.getPackageName())
                                );
                                settingsIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                                activity.startActivity(settingsIntent);
                            } catch (Exception ignored) {
                                // User can still grant access manually in system settings.
                            }
                            resolveOnUi(call, status("permission_required", readyApk));
                        });
                    } else {
                        resolveOnUi(call, status("permission_required", readyApk));
                    }
                    return;
                }

                if (activity == null) {
                    resolveOnUi(call, status("unsupported", readyApk));
                    return;
                }

                Uri uri = FileProvider.getUriForFile(
                        appCtx,
                        appCtx.getPackageName() + ".fileprovider",
                        readyApk
                );
                activity.runOnUiThread(() -> {
                    try {
                        Intent intent = new Intent(Intent.ACTION_VIEW);
                        intent.setDataAndType(uri, "application/vnd.android.package-archive");
                        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        activity.startActivity(intent);
                        resolveOnUi(call, status("installer_opened", readyApk));
                    } catch (Exception e) {
                        rejectOnUi(call, "Cannot open installer: " + e.getMessage());
                    }
                });
            } catch (Exception e) {
                rejectOnUi(call, e.getMessage() == null ? "Download failed" : e.getMessage());
            } finally {
                downloading.set(false);
            }
        }, "GaiUpdateDownload").start();
    }

    @PluginMethod
    public void openUrl(PluginCall call) {
        String rawUrl = call.getString("url", "");
        if (rawUrl == null || !(rawUrl.startsWith("https://") || rawUrl.startsWith("http://"))) {
            call.reject("Invalid URL");
            return;
        }
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity is not available");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(rawUrl));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                activity.startActivity(intent);
                JSObject ret = new JSObject();
                ret.put("opened", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Cannot open URL: " + e.getMessage());
            }
        });
    }

    private void downloadFile(String url, File outFile, Context appCtx) throws Exception {
        HttpURLConnection conn = null;
        InputStream in = null;
        FileOutputStream out = null;
        File part = new File(outFile.getAbsolutePath() + ".part");
        try {
            conn = (HttpURLConnection) new URL(url).openConnection();
            conn.setConnectTimeout(20000);
            conn.setReadTimeout(60000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "GaiHelper-Android");
            conn.setRequestProperty("Accept", "application/octet-stream");
            conn.connect();
            int code = conn.getResponseCode();
            if (code / 100 != 2) {
                throw new Exception("HTTP " + code);
            }
            long total = Build.VERSION.SDK_INT >= 24 ? conn.getContentLengthLong() : conn.getContentLength();
            in = conn.getInputStream();
            out = new FileOutputStream(part);
            byte[] buf = new byte[16384];
            long loaded = 0;
            long lastNotify = 0;
            int n;
            while ((n = in.read(buf)) > 0) {
                out.write(buf, 0, n);
                loaded += n;
                long now = System.currentTimeMillis();
                if (now - lastNotify >= 150) {
                    lastNotify = now;
                    notifyProgress(loaded, total);
                }
            }
            out.flush();
            out.close();
            out = null;
            if (part.length() < 100 * 1024) {
                throw new Exception("Downloaded file is too small");
            }
            if (outFile.exists() && !outFile.delete()) {
                throw new Exception("Cannot replace cached APK");
            }
            if (!part.renameTo(outFile)) {
                throw new Exception("Cannot save APK");
            }
            notifyProgress(outFile.length(), outFile.length());
        } finally {
            try { if (out != null) out.close(); } catch (Exception ignored) {}
            try { if (in != null) in.close(); } catch (Exception ignored) {}
            if (conn != null) conn.disconnect();
            if (part.exists() && outFile != null && !outFile.exists()) {
                try { part.delete(); } catch (Exception ignored) {}
            }
        }
    }

    private void notifyProgress(long loaded, long total) {
        JSObject data = new JSObject();
        data.put("loaded", loaded);
        data.put("total", total);
        data.put("percent", total > 0 ? Math.min(100, Math.round(loaded * 100.0 / total)) : -1);
        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(() -> notifyListeners("downloadProgress", data));
        }
    }

    private JSObject status(String status, File file) {
        JSObject ret = new JSObject();
        ret.put("status", status);
        if (file != null) ret.put("filePath", file.getAbsolutePath());
        return ret;
    }

    private void resolveOnUi(PluginCall call, JSObject data) {
        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(() -> call.resolve(data));
        } else {
            call.resolve(data);
        }
    }

    private void rejectOnUi(PluginCall call, String message) {
        Activity activity = getActivity();
        if (activity != null) {
            activity.runOnUiThread(() -> call.reject(message));
        } else {
            call.reject(message);
        }
    }
}
