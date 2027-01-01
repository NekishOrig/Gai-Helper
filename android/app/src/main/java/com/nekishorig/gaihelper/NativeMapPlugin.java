package com.nekishorig.gaihelper;

import android.view.View;
import android.view.ViewGroup;
import android.webkit.WebView;

import androidx.appcompat.app.AppCompatActivity;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import org.json.JSONObject;

/**
 * Capacitor-плагин нативной карты. Создаёт NativeMapView поверх WebView
 * в границах HTML-контейнера #mapViewport и управляет его состоянием.
 *
 * Методы Capacitor выполняются в фоновом потоке CapacitorPlugins, поэтому
 * все операции с View и LayoutParams переключаются на главный поток.
 */
@CapacitorPlugin(name = "NativeMap")
public class NativeMapPlugin extends Plugin implements NativeMapView.Listener {

    private NativeMapView mapView = null;
    private ViewGroup mapParent = null;
    private WebView mapWebView = null;
    private float density = 1f;
    private boolean destroyed = false;
    private boolean scrollListenerBound = false;
    // Последняя геометрия карты в координатах документа. Нужна, чтобы двигать
    // нативную View синхронно со скроллом WebView без задержки JS-моста.
    private boolean hasScrollSnapshot = false;
    private float snapshotDocTop = 0f;
    private float snapshotVpLeft = 0f;
    private float snapshotVpWidth = 0f;
    private float snapshotVpHeight = 0f;
    private float snapshotClipLeft = 0f;
    private float snapshotClipTop = 0f;
    private float snapshotClipRight = 0f;
    private float snapshotClipBottom = 0f;

    private void runOnUi(Runnable action) {
        AppCompatActivity activity = getActivity();
        if (activity == null || activity.isFinishing() || activity.isDestroyed()) return;
        activity.runOnUiThread(action);
    }

    @PluginMethod
    public void mount(final PluginCall call) {
        runOnUi(() -> doMount(call));
    }

    private void doMount(PluginCall call) {
        if (destroyed) {
            call.reject("Native map is destroyed");
            return;
        }
        JSONObject data = call.getData();
        try {
            if (mapView == null) {
                WebView webView = getBridge().getWebView();
                if (webView == null) {
                    call.reject("WebView is not available");
                    return;
                }
                ViewGroup parent = (ViewGroup) webView.getParent();
                if (parent == null) {
                    call.reject("WebView parent is not available");
                    return;
                }
                JSONObject meta = data.optJSONObject("meta");
                if (meta == null) {
                    call.reject("Map metadata is missing");
                    return;
                }
                density = getContext().getResources().getDisplayMetrics().density;
                NativeMapView view = new NativeMapView(getContext());
                view.setListener(this);
                view.configure(meta);
                view.applyUiState(data);
                JSONObject viewState = data.optJSONObject("view");
                if (viewState != null) view.setViewFromJson(viewState, false, false);
                ViewGroup.MarginLayoutParams lp = new ViewGroup.MarginLayoutParams(1, 1);
                parent.addView(view, lp);
                view.setVisibility(View.GONE);
                mapView = view;
                mapParent = parent;
                mapWebView = webView;
                if (!scrollListenerBound) {
                    scrollListenerBound = true;
                    webView.setOnScrollChangeListener((v, scrollX, scrollY, oldScrollX, oldScrollY) -> {
                        if (destroyed || !hasScrollSnapshot || mapView == null) return;
                        applyScrollSnapshot();
                    });
                }
            } else {
                JSONObject meta = data.optJSONObject("meta");
                if (meta != null) mapView.configure(meta);
                mapView.applyUiState(data);
                JSONObject viewState = data.optJSONObject("view");
                if (viewState != null) mapView.setViewFromJson(viewState, false, false);
            }
            call.resolve();
        } catch (Exception e) {
            call.reject("Native map mount failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void setBounds(final PluginCall call) {
        runOnUi(() -> doSetBounds(call));
    }

    private void doSetBounds(PluginCall call) {
        if (mapView == null || mapParent == null) {
            call.resolve();
            return;
        }
        try {
            JSONObject data = call.getData();
            if (data.has("pageVisible") && data.has("docTop")) {
                boolean pageVisible = data.optBoolean("pageVisible", false);
                if (!pageVisible) {
                    hasScrollSnapshot = false;
                    mapView.setVisibility(View.GONE);
                    call.resolve();
                    return;
                }
                snapshotDocTop = (float) data.optDouble("docTop", 0);
                snapshotVpLeft = (float) data.optDouble("vpLeft", 0);
                snapshotVpWidth = (float) data.optDouble("vpWidth", 0);
                snapshotVpHeight = (float) data.optDouble("vpHeight", 0);
                snapshotClipLeft = (float) data.optDouble("clipLeft", 0);
                snapshotClipTop = (float) data.optDouble("clipTop", 0);
                snapshotClipRight = (float) data.optDouble("clipRight", 0);
                snapshotClipBottom = (float) data.optDouble("clipBottom", 0);
                hasScrollSnapshot = true;
                applyScrollSnapshot();
                call.resolve();
                return;
            }
            hasScrollSnapshot = false;
            boolean visible = data.optBoolean("visible", false);
            if (!visible) {
                mapView.setVisibility(View.GONE);
                call.resolve();
                return;
            }
            float x = (float) data.optDouble("x", 0);
            float y = (float) data.optDouble("y", 0);
            float w = (float) data.optDouble("width", 0);
            float h = (float) data.optDouble("height", 0);
            float offX = (float) data.optDouble("offsetX", 0);
            float offY = (float) data.optDouble("offsetY", 0);
            float vpW = (float) data.optDouble("viewportW", 0);
            float vpH = (float) data.optDouble("viewportH", 0);
            applyBoundsRect(x, y, w, h, offX, offY, vpW, vpH);
            call.resolve();
        } catch (Exception e) {
            call.reject("Native map bounds failed: " + e.getMessage());
        }
    }

    // Пересчитывает видимую рамку карты по актуальному скроллу WebView.
    // Вызывается на каждом onScrollChanged, поэтому карта не отстаёт от страницы.
    private void applyScrollSnapshot() {
        if (mapView == null || mapParent == null) return;
        float d = density > 0f ? density : 1f;
        float liveScrollCss = (mapWebView != null ? mapWebView.getScrollY() / d : 0f);
        if (mapWebView != null) {
            // Не даём overscroll-значениям увести карту за пределы страницы.
            // getContentHeight() возвращает высоту контента в CSS-пикселях; переводим в пиксели View через density.
            int contentHeightPx = (int) (mapWebView.getContentHeight() * d);
            int maxScrollPx = Math.max(0, contentHeightPx - mapWebView.getHeight());
            liveScrollCss = Math.max(0f, Math.min(maxScrollPx / d, liveScrollCss));
        }
        float vpTop = snapshotDocTop - liveScrollCss;
        float vpLeft = snapshotVpLeft;
        float vpRight = vpLeft + snapshotVpWidth;
        float vpBottom = vpTop + snapshotVpHeight;
        float left = Math.max(vpLeft, snapshotClipLeft);
        float top = Math.max(vpTop, snapshotClipTop);
        float right = Math.min(vpRight, snapshotClipRight);
        float bottom = Math.min(vpBottom, snapshotClipBottom);
        if (right - left < 2f || bottom - top < 2f) {
            if (mapView.getVisibility() != View.GONE) mapView.setVisibility(View.GONE);
            return;
        }
        applyBoundsRect(left, top, right - left, bottom - top,
                vpLeft - left, vpTop - top, snapshotVpWidth, snapshotVpHeight);
    }

    private void applyBoundsRect(float x, float y, float w, float h,
                                 float offX, float offY, float vpW, float vpH) {
        if (mapView == null || mapParent == null) return;
        if (w < 1f || h < 1f || vpW < 1f || vpH < 1f) {
            mapView.setVisibility(View.GONE);
            return;
        }
        // Координаты из JS заданы относительно окна WebView. Если WebView
        // смещён внутри родителя (insets/edge-to-edge), добавляем это смещение,
        // иначе карта уезжает относительно своей рамки #mapWrap.
        int baseLeft = 0;
        int baseTop = 0;
        if (mapWebView != null) {
            int[] parentLoc = new int[2];
            int[] webLoc = new int[2];
            mapParent.getLocationInWindow(parentLoc);
            mapWebView.getLocationInWindow(webLoc);
            baseLeft = webLoc[0] - parentLoc[0];
            baseTop = webLoc[1] - parentLoc[1];
        }
        int left = baseLeft + Math.round(x * density);
        int top = baseTop + Math.round(y * density);
        int width = Math.max(1, Math.round(w * density));
        int height = Math.max(1, Math.round(h * density));
        ViewGroup.LayoutParams existing = mapView.getLayoutParams();
        if (existing instanceof ViewGroup.MarginLayoutParams) {
            ViewGroup.MarginLayoutParams mlp = (ViewGroup.MarginLayoutParams) existing;
            boolean changed = mlp.leftMargin != left || mlp.topMargin != top
                    || mlp.width != width || mlp.height != height;
            if (changed) {
                mlp.leftMargin = left;
                mlp.topMargin = top;
                mlp.width = width;
                mlp.height = height;
                mapView.setLayoutParams(mlp);
            }
        } else {
            ViewGroup.MarginLayoutParams mlp = new ViewGroup.MarginLayoutParams(width, height);
            mlp.leftMargin = left;
            mlp.topMargin = top;
            mapView.setLayoutParams(mlp);
        }

        boolean topFrame = Math.abs(offY) < 0.6f;
        boolean leftFrame = Math.abs(offX) < 0.6f;
        // локальная координата правого/нижнего края view = original + offset,
        // поэтому совпадение с краем полного вьюпорта: h - offY == vpH, w - offX == vpW
        boolean bottomFrame = Math.abs(h - offY - vpH) < 0.6f;
        boolean rightFrame = Math.abs(w - offX - vpW) < 0.6f;
        boolean round = topFrame && leftFrame && bottomFrame && rightFrame;
        mapView.setCornerFrame(topFrame, rightFrame, bottomFrame, leftFrame);
        mapView.setViewport(offX, offY, vpW, vpH, round);
        if (mapView.getVisibility() != View.VISIBLE) {
            mapView.setVisibility(View.VISIBLE);
            mapView.bringToFront();
        }
    }

    @PluginMethod
    public void setState(final PluginCall call) {
        runOnUi(() -> {
            if (mapView == null) {
                call.resolve();
                return;
            }
            try {
                mapView.applyUiState(call.getData());
                call.resolve();
            } catch (Exception e) {
                call.reject("Native map state failed: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void setView(final PluginCall call) {
        runOnUi(() -> {
            if (mapView == null) {
                call.resolve();
                return;
            }
            try {
                mapView.setViewFromJs(call.getData());
                call.resolve();
            } catch (Exception e) {
                call.reject("Native map view failed: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void clearTileCache(final PluginCall call) {
        try {
            NativeMapView.clearDiskTileCache(getContext());
            runOnUi(() -> {
                if (mapView != null) mapView.clearTileCache();
            });
            call.resolve();
        } catch (Exception e) {
            call.reject("Native map tile cache clear failed: " + e.getMessage());
        }
    }

    @PluginMethod
    public void unmount(final PluginCall call) {
        runOnUi(() -> {
            if (mapView != null) {
                mapView.cancelAnimations();
                mapView.setVisibility(View.GONE);
            }
            call.resolve();
        });
    }

    @Override
    public void onStateChanged(double lat, double lon, float zoom, boolean panned, boolean zoomed) {
        JSObject data = new JSObject();
        data.put("lat", lat);
        data.put("lon", lon);
        data.put("zoom", zoom);
        data.put("pan", panned);
        data.put("zoomed", zoomed);
        notifyListeners("state", data);
    }

    @Override
    public void onLocateRequested() {
        notifyListeners("locate", new JSObject());
    }

    @Override
    public void onError(String message) {
        JSObject data = new JSObject();
        data.put("message", message);
        notifyListeners("error", data);
    }

    @Override
    protected void handleOnPause() {
        if (mapView != null) mapView.cancelAnimations();
        super.handleOnPause();
    }

    @Override
    protected void handleOnDestroy() {
        destroyed = true;
        if (mapView != null) {
            if (mapView.getParent() instanceof ViewGroup) {
                ((ViewGroup) mapView.getParent()).removeView(mapView);
            }
            mapView.setListener(null);
            mapView.destroy();
            mapView = null;
        }
        mapParent = null;
        mapWebView = null;
        hasScrollSnapshot = false;
        super.handleOnDestroy();
    }
}
