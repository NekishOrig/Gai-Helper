package com.nekishorig.gaihelper;

import android.app.Activity;
import android.app.Dialog;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.ColorDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Message;
import android.provider.Settings;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.core.content.FileProvider;
import androidx.core.graphics.Insets;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;
import androidx.core.view.WindowInsetsControllerCompat;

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
    private Dialog inAppDialog;
    private WebView inAppWebView;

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

    /**
     * Downloads the APK into cache without opening the installer.
     * Used for automatic background download; installation is confirmed by the user later.
     */
    @PluginMethod
    public void download(PluginCall call) {
        String rawUrl = call.getString("url", "");
        String fileName = call.getString("fileName", "Pamyatka-GAI.apk");
        if (rawUrl == null || !rawUrl.startsWith("https://")) {
            call.reject("Only https URLs are allowed");
            return;
        }
        final String safeName = cacheFileName(rawUrl, fileName);
        if (!downloading.compareAndSet(false, true)) {
            call.reject("Download already in progress");
            return;
        }
        final String url = rawUrl;
        final Context appCtx = getContext().getApplicationContext();
        new Thread(() -> {
            try {
                File dir = new File(appCtx.getCacheDir(), "updates");
                if (!dir.exists() && !dir.mkdirs()) {
                    throw new Exception("Cannot create updates directory");
                }
                File apk = new File(dir, safeName);
                boolean cached = apk.exists() && apk.length() >= 100 * 1024;
                if (!cached) {
                    downloadFile(url, apk, appCtx);
                }
                JSObject ret = status("downloaded", apk);
                ret.put("cached", cached);
                ret.put("size", apk.length());
                resolveOnUi(call, ret);
            } catch (Exception e) {
                rejectOnUi(call, e.getMessage() == null ? "Download failed" : e.getMessage());
            } finally {
                downloading.set(false);
            }
        }, "GaiUpdateDownload").start();
    }

    /**
     * Opens the Android package installer for an APK previously saved by download().
     */
    @PluginMethod
    public void install(PluginCall call) {
        String rawUrl = call.getString("url", "");
        String fileName = call.getString("fileName", "Pamyatka-GAI.apk");
        if (rawUrl == null || !rawUrl.startsWith("https://")) {
            call.reject("Only https URLs are allowed");
            return;
        }
        final String safeName = cacheFileName(rawUrl, fileName);
        final Context appCtx = getContext().getApplicationContext();
        final File apk = new File(new File(appCtx.getCacheDir(), "updates"), safeName);
        if (!apk.exists() || apk.length() < 100 * 1024) {
            resolveOnUi(call, status("not_downloaded", null));
            return;
        }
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
                    resolveOnUi(call, status("permission_required", apk));
                });
            } else {
                resolveOnUi(call, status("permission_required", apk));
            }
            return;
        }
        if (activity == null) {
            resolveOnUi(call, status("unsupported", apk));
            return;
        }
        Uri uri = FileProvider.getUriForFile(
                appCtx,
                appCtx.getPackageName() + ".fileprovider",
                apk
        );
        activity.runOnUiThread(() -> {
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW);
                intent.setDataAndType(uri, "application/vnd.android.package-archive");
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
                activity.startActivity(intent);
                resolveOnUi(call, status("installer_opened", apk));
            } catch (Exception e) {
                rejectOnUi(call, "Cannot open installer: " + e.getMessage());
            }
        });
    }

    private String cacheFileName(String rawUrl, String fileName) {
        String name = fileName == null ? "Pamyatka-GAI.apk" : fileName;
        if (!name.toLowerCase().endsWith(".apk")) {
            name = "Pamyatka-GAI.apk";
        }
        return name.replaceAll("[^A-Za-z0-9._-]", "_")
                .replaceAll("\\.apk$", "") + "-" + Integer.toHexString(rawUrl.hashCode()) + ".apk";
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

    /**
     * Opens an official web page inside a built-in WebView overlay without leaving the app.
     * Used for the NSIS OSAGO check: the site forbids iframe embedding and shows a captcha,
     * so the user interacts with the real page manually inside this WebView.
     */
    @PluginMethod
    public void openInApp(PluginCall call) {
        String rawUrl = call.getString("url", "");
        if (rawUrl == null || !rawUrl.startsWith("https://")) {
            call.reject("Only https URLs are allowed");
            return;
        }
        String title = call.getString("title", "НСИС");
        String backLabel = call.getString("backLabel", "← Назад");
        String externalLabel = call.getString("externalLabel", "");
        Activity activity = getActivity();
        if (activity == null) {
            call.reject("Activity is not available");
            return;
        }
        final String pageTitle = title == null ? "НСИС" : title;
        final String closeLabel = backLabel == null ? "← Назад" : backLabel;
        final String externalButton = externalLabel == null ? "" : externalLabel;
        activity.runOnUiThread(() -> {
            try {
                showInAppBrowser(activity, rawUrl, pageTitle, closeLabel, externalButton);
                JSObject ret = new JSObject();
                ret.put("opened", true);
                call.resolve(ret);
            } catch (Exception e) {
                call.reject("Cannot open in-app browser: " + e.getMessage());
            }
        });
    }

    private void closeInAppBrowser() {
        Dialog dialog = inAppDialog;
        inAppDialog = null;
        inAppWebView = null;
        if (dialog != null) {
            try {
                if (dialog.isShowing()) dialog.dismiss();
            } catch (Exception ignored) { /* already detached */ }
        }
    }

    private int dp(Context ctx, int value) {
        return (int) TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, value, ctx.getResources().getDisplayMetrics());
    }

    // NSIS 301-redirects some paths (e.g. /error-old-browser) to http://; keep them on https.
    private static String upgradeNsisUrl(String url) {
        if (url == null) return null;
        if (url.startsWith("http://nsis.ru/")) {
            return "https://nsis.ru/" + url.substring("http://nsis.ru/".length());
        }
        if (url.startsWith("http://www.nsis.ru/")) {
            return "https://www.nsis.ru/" + url.substring("http://www.nsis.ru/".length());
        }
        return url;
    }

    private void showInAppBrowser(Activity activity, String url, String title, String backLabel, String externalLabel) {
        closeInAppBrowser();

        final Dialog dialog = new Dialog(activity, android.R.style.Theme_DeviceDefault_Light_NoActionBar);
        dialog.setCancelable(true);
        dialog.setCanceledOnTouchOutside(false);

        LinearLayout root = new LinearLayout(activity);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setBackgroundColor(Color.parseColor("#1E3A8A"));
        root.setLayoutParams(new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        LinearLayout bar = new LinearLayout(activity);
        bar.setOrientation(LinearLayout.HORIZONTAL);
        bar.setBackgroundColor(Color.parseColor("#1E3A8A"));
        bar.setGravity(Gravity.CENTER_VERTICAL);
        bar.setPadding(dp(activity, 6), 0, dp(activity, 12), 0);
        bar.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(activity, 52)));

        TextView back = new TextView(activity);
        back.setText(backLabel);
        back.setTextColor(Color.WHITE);
        back.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
        back.setTypeface(null, Typeface.BOLD);
        back.setPadding(dp(activity, 12), dp(activity, 10), dp(activity, 12), dp(activity, 10));
        back.setOnClickListener(v -> dialog.dismiss());
        bar.addView(back, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));

        TextView titleView = new TextView(activity);
        titleView.setText(title);
        titleView.setTextColor(Color.parseColor("#BFDBFE"));
        titleView.setTextSize(TypedValue.COMPLEX_UNIT_SP, 13);
        titleView.setSingleLine(true);
        titleView.setEllipsize(TextUtils.TruncateAt.END);
        LinearLayout.LayoutParams titleLp = new LinearLayout.LayoutParams(
                0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f);
        titleLp.leftMargin = dp(activity, 4);
        bar.addView(titleView, titleLp);

        if (externalLabel != null && !externalLabel.isEmpty()) {
            TextView external = new TextView(activity);
            external.setText(externalLabel);
            external.setTextColor(Color.parseColor("#BFDBFE"));
            external.setTextSize(TypedValue.COMPLEX_UNIT_SP, 12);
            external.setPadding(dp(activity, 10), dp(activity, 10), dp(activity, 10), dp(activity, 10));
            external.setOnClickListener(v -> {
                WebView activeView = inAppWebView;
                String current = activeView != null ? activeView.getUrl() : null;
                String target = (current != null
                        && (current.startsWith("https://") || current.startsWith("http://")))
                        ? current : url;
                try {
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(target));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    activity.startActivity(intent);
                } catch (Exception ignored) { /* user can still use the in-app page */ }
            });
            bar.addView(external, new LinearLayout.LayoutParams(
                    LinearLayout.LayoutParams.WRAP_CONTENT, LinearLayout.LayoutParams.WRAP_CONTENT));
        }
        root.addView(bar);

        final ProgressBar progress = new ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setProgress(0);
        progress.setVisibility(View.GONE);
        root.addView(progress, new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, dp(activity, 3)));

        final WebView webView = new WebView(activity);
        webView.setLayoutParams(new LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT, 0, 1f));
        webView.setBackgroundColor(Color.WHITE);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setLoadWithOverviewMode(true);
        settings.setUseWideViewPort(true);
        settings.setSupportZoom(true);
        settings.setBuiltInZoomControls(true);
        settings.setDisplayZoomControls(false);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);
        // NSIS redirects WebViews it detects as old to /error-old-browser (which
        // 301s to http:// and fails with ERR_CLEARTEXT_NOT_PERMITTED). Report a
        // modern Chrome UA so the real OSAGO check page opens in-app.
        settings.setUserAgentString("Mozilla/5.0 (Linux; Android 14; SM-S928B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36");

        CookieManager cookieManager = CookieManager.getInstance();
        cookieManager.setAcceptCookie(true);
        cookieManager.setAcceptThirdPartyCookies(webView, true);

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri uri = request == null ? null : request.getUrl();
                String targetUrl = uri == null ? "" : uri.toString();
                String fixed = upgradeNsisUrl(targetUrl);
                if (!fixed.equals(targetUrl)) {
                    view.loadUrl(fixed);
                    return true;
                }
                String scheme = uri == null ? "" : uri.getScheme();
                // Keep web navigation inside the embedded window; ignore non-web schemes.
                return !("http".equalsIgnoreCase(scheme) || "https".equalsIgnoreCase(scheme));
            }

            @Override
            @SuppressWarnings("deprecation")
            public boolean shouldOverrideUrlLoading(WebView view, String targetUrl) {
                String fixed = upgradeNsisUrl(targetUrl);
                if (fixed != null && !fixed.equals(targetUrl)) {
                    view.loadUrl(fixed);
                    return true;
                }
                return !(targetUrl != null
                        && (targetUrl.startsWith("http://") || targetUrl.startsWith("https://")));
            }

            @Override
            public void onPageStarted(WebView view, String pageUrl, Bitmap favicon) {
                progress.setVisibility(View.VISIBLE);
            }

            @Override
            public void onPageFinished(WebView view, String pageUrl) {
                progress.setVisibility(View.GONE);
            }

            @Override
            public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
                // The WebView shows its own network error page; keep the overlay usable for retry.
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progress.setProgress(newProgress);
                progress.setVisibility(newProgress >= 100 ? View.GONE : View.VISIBLE);
            }

            @Override
            public boolean onCreateWindow(WebView view, boolean isDialog, boolean isUserGesture, Message resultMsg) {
                // Open target="_blank" links from the NSIS page in the same embedded WebView.
                final WebView popup = new WebView(activity);
                popup.setWebViewClient(new WebViewClient() {
                    @Override
                    public boolean shouldOverrideUrlLoading(WebView v, WebResourceRequest request) {
                        Uri uri = request == null ? null : request.getUrl();
                        String targetUrl = uri == null ? "" : uri.toString();
                        if (targetUrl.startsWith("http://") || targetUrl.startsWith("https://")) {
                            webView.loadUrl(upgradeNsisUrl(targetUrl));
                        }
                        v.destroy();
                        return true;
                    }

                    @Override
                    @SuppressWarnings("deprecation")
                    public boolean shouldOverrideUrlLoading(WebView v, String targetUrl) {
                        if (targetUrl != null
                                && (targetUrl.startsWith("http://") || targetUrl.startsWith("https://"))) {
                            webView.loadUrl(upgradeNsisUrl(targetUrl));
                        }
                        v.destroy();
                        return true;
                    }
                });
                WebView.WebViewTransport transport = (WebView.WebViewTransport) resultMsg.obj;
                transport.setWebView(popup);
                resultMsg.sendToTarget();
                return true;
            }
        });

        root.addView(webView);
        dialog.setContentView(root);

        Window window = dialog.getWindow();
        if (window != null) {
            WindowCompat.setDecorFitsSystemWindows(window, false);
            window.setBackgroundDrawable(new ColorDrawable(Color.WHITE));
            window.setSoftInputMode(WindowManager.LayoutParams.SOFT_INPUT_ADJUST_RESIZE);
            window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
            WindowInsetsControllerCompat controller = WindowCompat.getInsetsController(window, window.getDecorView());
            if (controller != null) {
                controller.setAppearanceLightStatusBars(false);
                controller.setAppearanceLightNavigationBars(false);
            }
        }
        ViewCompat.setOnApplyWindowInsetsListener(root, (v, insets) -> {
            // Include IME insets so the captcha/input fields stay visible above the keyboard.
            Insets bars = insets.getInsets(
                    WindowInsetsCompat.Type.systemBars() | WindowInsetsCompat.Type.ime());
            v.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            return WindowInsetsCompat.CONSUMED;
        });

        dialog.setOnDismissListener(d -> {
            try { webView.stopLoading(); } catch (Exception ignored) { /* ignore */ }
            try { webView.loadUrl("about:blank"); } catch (Exception ignored) { /* ignore */ }
            try { webView.destroy(); } catch (Exception ignored) { /* ignore */ }
            if (inAppDialog == dialog) {
                inAppDialog = null;
                inAppWebView = null;
            }
        });

        inAppDialog = dialog;
        inAppWebView = webView;
        dialog.show();
        if (window != null) {
            window.setLayout(WindowManager.LayoutParams.MATCH_PARENT, WindowManager.LayoutParams.MATCH_PARENT);
        }
        ViewCompat.requestApplyInsets(root);
        webView.loadUrl(url);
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
