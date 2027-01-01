package com.nekishorig.gaihelper;

import android.animation.Animator;
import android.animation.AnimatorListenerAdapter;
import android.animation.ValueAnimator;
import android.content.Context;
import android.content.res.AssetManager;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Outline;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.Typeface;
import android.os.Handler;
import android.os.Looper;
import android.text.Layout;
import android.text.StaticLayout;
import android.text.TextPaint;
import android.util.LruCache;
import android.view.GestureDetector;
import android.view.MotionEvent;
import android.view.ScaleGestureDetector;
import android.view.View;
import android.view.ViewOutlineProvider;
import android.view.animation.AccelerateDecelerateInterpolator;
import android.widget.OverScroller;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Полностью нативная карта (Android View + Canvas): рисует офлайн-тайлы из APK-ассетов
 * (Сургут + 250 км), поддерживает панорамирование, щипок, инерцию, двойной тап,
 * кнопки зума/локации, маркер GPS, масштабную линейку и подписи в стиле страницы.
 */
public class NativeMapView extends View {

    public interface Listener {
        void onStateChanged(double lat, double lon, float zoom, boolean panned, boolean zoomed);

        void onLocateRequested();

        void onError(String message);
    }

    private static class TileRange {
        int xMin, xMax, yMin, yMax;
    }

    private static class TileSet {
        String assetTemplate;
        String hdAssetTemplate;
        final HashMap<Integer, TileRange> ranges = new HashMap<>();
    }

    private static class RemoteSource {
        final String urlTemplate;
        final boolean restyle;

        RemoteSource(String urlTemplate, boolean restyle) {
            this.urlTemplate = urlTemplate;
            this.restyle = restyle;
        }
    }

    private static final float BUTTON_SIZE = 36f;
    private static final float BUTTON_GAP = 4f;
    private static final float EDGE = 8f;

    private final float density;
    private final AssetManager assets;
    private Listener listener;

    // ---- Метаданные карты ----
    private boolean hasCoverage = false;
    private double covNorth = 64.168107, covSouth = 58.813742, covWest = 67.5, covEast = 78.75;
    private int minZoom = 8, maxZoom = 17, defaultZoom = 11;
    private int tileSize = 256;
    private int overviewZoom = 8;
    private int overviewWidth = 2048, overviewHeight = 2048;
    private String overviewAsset = "public/assets/map/surgut-250km-googlelike@2x.webp";
    private String overviewHdAsset = null;
    private final List<TileSet> tileSets = new ArrayList<>();
    private final HashMap<String, String> tilePaths = new HashMap<>();
    private final HashMap<String, String> hdTilePaths = new HashMap<>();
    private final HashMap<Integer, int[]> levelBounds = new HashMap<>();
    private boolean remoteTilesEnabled = false;
    private String remoteTileUrlTemplate = "";
    private final List<RemoteSource> remoteSources = new ArrayList<>();
    private int remoteMinZoom = 11;
    private int remoteMaxZoom = 17;
    // Пакет детальных тайлов региона из map-region/ на GitHub (manifest.json + tiles)
    private String regionManifestUrl = "";
    private String regionManifestFallbackUrl = "";
    private volatile boolean regionLoaded = false;
    private volatile String regionTileTemplate = "";
    private volatile int regionMinZoom = 11;
    private volatile int regionMaxZoom = 17;
    private volatile HashMap<Integer, TileRange> regionRanges = new HashMap<>();
    private volatile long regionManifestRetryAt = 0L;
    private final HashMap<String, Long> remoteRetryAfter = new HashMap<>();
    private File remoteTileDir = null;
    // Ограничение дискового кэша удалённых тайлов: как в SW (6000 файлов), плюс лимит по объёму.
    private static final int REMOTE_TILE_CACHE_MAX_FILES = 6000;
    private static final long REMOTE_TILE_CACHE_MAX_BYTES = 300L * 1024L * 1024L;
    private static final int REMOTE_TILE_TRIM_INTERVAL = 64;
    private static final long LOCAL_TILE_FAILURE_RETRY_MS = 8000L;
    private static final long REMOTE_TILE_FAILURE_RETRY_MS = 5000L;
    // Google-подобная палитра для удалённых тайлов: OSM Carto (tile.openstreetmap.de)
    // перекрашивается на устройстве в палитру локальных тайлов OpenFreeMap Bright,
    // чтобы карта выглядела единообразно на всех зумах, включая удалённые тайлы.
    private static final int[] REMOTE_STYLE_SRC = {
            0xF2EFE9, 0xAAD3DF, 0xADD19E, 0xC9E1BF, 0xCDEBB0, 0xC8FACC, 0xC8D7AB, 0xAEDFA3,
            0xE0DFDF, 0xDDDDDD, 0xEBDBE8, 0xFFD6D1, 0xF2DAD9, 0xD9D0C9, 0xB8B8B8,
            0xE892A2, 0xDC2A67, 0xF9B29C, 0xC84E2F, 0xFCD6A4, 0xA06B00, 0xF7FABF, 0x707D05, 0x8F8F8F,
            0xBBBBBB, 0xF0CA00, 0xFFFFFF, 0x999999, 0xAAAAAA, 0x787878, 0x666666, 0x444444,
            0x222222, 0x000000, 0x777777, 0x8D618B, 0x845283, 0xA37DA1, 0x888888,
            0xFF5555, 0xD40000, 0xAC39AC
    };
    private static final int[] REMOTE_STYLE_DST = {
            0xF6F5F5, 0x90DAEE, 0xC9EFD7, 0xD6F0E2, 0xC9EFD7, 0xC9EFD7, 0xC9EFD7, 0xC9EFD7,
            0xF4F1EC, 0xF4F1EC, 0xF4F1EC, 0xF4F1EC, 0xF4F1EC, 0xE9E7E2, 0xDFDDD8,
            0xFCD68A, 0xD9C58F, 0xFDE293, 0xD9C58F, 0xFFFFFF, 0xD4DDE5, 0xFFFFFF, 0xD4DDE5, 0xD4DDE5,
            0xD4DDE5, 0xFDE293, 0xFFFFFF, 0xC9C4BB, 0xC9C4BB, 0x80868B, 0x5F6368, 0x5F6368,
            0x202124, 0x202124, 0x5F6368, 0xB9B4AB, 0xB9B4AB, 0xB9B4AB, 0xC9C4BB,
            0xE0A0A0, 0xC96B6B, 0xB9A0C9
    };
    private static final double REMOTE_STYLE_RADIUS2 = 120.0 * 120.0;
    private final Object remoteTileCacheLock = new Object();
    private int remoteTileWritesUntilTrim = 1;

    // ---- Состояние вида ----
    private volatile double lat = 61.25;
    private volatile double lon = 73.43;
    private volatile float zoom = 11f;
    private float offsetX = 0f; // CSS px: смещение полного вьюпорта относительно видимого view
    private float offsetY = 0f;
    private volatile float viewportW = 0f; // CSS px
    private volatile float viewportH = 0f;
    private boolean roundCorners = true;
    // Какие углы обрезанного view совпадают с углами HTML-рамки #mapWrap:
    // только их скругляем, чтобы при прокрутке карта не вылезала за рамку.
    private boolean cornerTopLeft = true;
    private boolean cornerTopRight = true;
    private boolean cornerBottomRight = true;
    private boolean cornerBottomLeft = true;
    private final Path outlinePath = new Path();
    private final RectF outlineRect = new RectF();

    // ---- UI-состояние ----
    private double markerLat = Double.NaN;
    private double markerLon = Double.NaN;
    private boolean dark = false;
    private String scaleMTemplate = "{value} м";
    private String scaleKmTemplate = "{value} км";
    private String zoomLabelTemplate = "z{z} • {mpp} м/пкс";
    private String overlayWaiting = "";
    private String overlayOutside = "";
    private String overlayOffscreen = "";
    private String overlayUnavailable = "";
    private String overlayOverride = "";

    // ---- Ресурсы и кэш тайлов ----
    private final LruCache<String, Bitmap> tileCache;
    private final Set<String> pendingTiles = new HashSet<>();
    // Временный бан на повторную загрузку битого/недоступного тайла (а не навсегда).
    private final HashMap<String, Long> failedTileRetryAfter = new HashMap<>();
    // Локальные ассеты декодируются отдельным пулом, чтобы сетевые загрузки
    // не занимали потоки и не тормозили офлайн-тайлы.
    private final ExecutorService tileExecutor;
    private final ExecutorService remoteExecutor;
    private final Handler mainHandler;
    private Bitmap overviewBitmap = null;
    private boolean overviewRequested = false;
    private boolean overviewFailed = false;
    private boolean destroyed = false;

    // ---- Жесты ----
    private final GestureDetector gestureDetector;
    private final ScaleGestureDetector scaleDetector;
    private final OverScroller scroller;
    private boolean scaling = false;
    private boolean scaleJustEnded = false;
    private boolean gestureHadMove = false;
    private boolean flingActive = false;
    private int flingLastX = 0;
    private int flingLastY = 0;
    private long lastPrefetchAt = 0L;
    private int activeButton = -1;
    private float activeButtonDownX = 0f;
    private float activeButtonDownY = 0f;
    private ValueAnimator viewAnimator = null;
    private ValueAnimator zoomAnimator = null;
    private ValueAnimator markerAnimator = null;

    // ---- Кисти ----
    private final Paint tilePaint = new Paint(Paint.FILTER_BITMAP_FLAG | Paint.DITHER_FLAG);
    private final Paint bgPaint = new Paint();
    private final Paint cardPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint borderPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint iconPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint linePaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint markerPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final TextPaint overlayTextPaint = new TextPaint(Paint.ANTI_ALIAS_FLAG);
    private final Typeface boldTypeface = Typeface.create("sans-serif", Typeface.BOLD);
    private final Typeface mediumTypeface = Typeface.create("sans-serif-medium", Typeface.NORMAL);
    private final RectF tmpRect = new RectF();
    private final RectF tileDst = new RectF();
    private final Rect tileSrc = new Rect();

    public NativeMapView(Context context) {
        super(context);
        assets = context.getAssets();
        density = context.getResources().getDisplayMetrics().density;

        setWillNotDraw(false);
        setClickable(true);
        setFocusable(true);
        setClipToOutline(true);
        setOutlineProvider(new ViewOutlineProvider() {
            @Override
            public void getOutline(View view, Outline outline) {
                int w = view.getWidth();
                int h = view.getHeight();
                if (w <= 0 || h <= 0) return;
                if (!cornerTopLeft && !cornerTopRight && !cornerBottomRight && !cornerBottomLeft) {
                    outline.setRect(0, 0, w, h);
                    return;
                }
                float r = Math.min(12f * density, Math.min(w, h) / 2f);
                float tl = cornerTopLeft ? r : 0f;
                float tr = cornerTopRight ? r : 0f;
                float br = cornerBottomRight ? r : 0f;
                float bl = cornerBottomLeft ? r : 0f;
                outlineRect.set(0f, 0f, w, h);
                outlinePath.reset();
                float[] radii = {tl, tl, tr, tr, br, br, bl, bl};
                outlinePath.addRoundRect(outlineRect, radii, Path.Direction.CW);
                outline.setConvexPath(outlinePath);
            }
        });
        setContentDescription("Карта: Сургут и район +250 км");

        int maxKb = (int) Math.min(48L * 1024L, Math.max(8L * 1024L, Runtime.getRuntime().maxMemory() / 1024L / 6L));
        tileCache = new LruCache<String, Bitmap>(maxKb) {
            @Override
            protected int sizeOf(String key, Bitmap value) {
                return Math.max(1, value.getByteCount() / 1024);
            }
        };
        tileExecutor = Executors.newFixedThreadPool(2, r -> {
            Thread t = new Thread(r, "NativeMapTiles");
            t.setDaemon(true);
            return t;
        });
        remoteExecutor = Executors.newFixedThreadPool(4, r -> {
            Thread t = new Thread(r, "NativeMapRemoteTiles");
            t.setDaemon(true);
            return t;
        });
        mainHandler = new Handler(Looper.getMainLooper());

        cardPaint.setStyle(Paint.Style.FILL);
        borderPaint.setStyle(Paint.Style.STROKE);
        borderPaint.setStrokeWidth(1f);
        textPaint.setTypeface(boldTypeface);
        textPaint.setTextSize(10f);
        iconPaint.setStyle(Paint.Style.STROKE);
        iconPaint.setStrokeWidth(2f);
        iconPaint.setStrokeCap(Paint.Cap.ROUND);
        iconPaint.setStrokeJoin(Paint.Join.ROUND);
        linePaint.setStyle(Paint.Style.STROKE);
        linePaint.setStrokeWidth(2f);
        linePaint.setStrokeCap(Paint.Cap.BUTT);
        markerPaint.setStyle(Paint.Style.FILL);
        overlayTextPaint.setTextSize(11f);
        overlayTextPaint.setTypeface(mediumTypeface);

        scaleDetector = new ScaleGestureDetector(context, new ScaleListener());
        scaleDetector.setQuickScaleEnabled(false);
        gestureDetector = new GestureDetector(context, new GestureListener());
        scroller = new OverScroller(context);
    }

    public void setListener(Listener listener) {
        this.listener = listener;
    }

    // ------------------------------------------------------------------
    // Конфигурация из map-meta.json (передаётся из JS)
    // ------------------------------------------------------------------
    public void configure(JSONObject meta) throws JSONException {
        JSONObject cov = meta.optJSONObject("coverage");
        if (cov == null) throw new JSONException("coverage missing");
        double n = cov.getDouble("north_lat");
        double s = cov.getDouble("south_lat");
        double w = cov.getDouble("west_lon");
        double e = cov.getDouble("east_lon");
        if (!(e > w) || !(n > s)) throw new JSONException("coverage invalid");
        covNorth = n;
        covSouth = s;
        covWest = w;
        covEast = e;
        hasCoverage = true;

        JSONObject scale = meta.optJSONObject("scale");
        if (scale != null) overviewZoom = scale.optInt("zoom", 8);
        overviewWidth = meta.optInt("width_px", 2048);
        overviewHeight = meta.optInt("height_px", 2048);
        String file = meta.optString("file", "surgut-250km-googlelike@2x.webp");
        if (file == null || file.isEmpty()) file = "surgut-250km-googlelike@2x.webp";
        overviewAsset = toAssetPath("assets/map/" + file);
        String hdFile = meta.optString("file_2x", "");
        if (hdFile == null || hdFile.isEmpty()) {
            int dot = file.lastIndexOf('.');
            hdFile = (dot > 0 ? file.substring(0, dot) : file) + "@2x.webp";
        }
        String hdCandidate = toAssetPath("assets/map/" + hdFile);
        overviewHdAsset = assetFileExists(hdCandidate) ? hdCandidate : null;

        JSONObject tiles = meta.optJSONObject("tiles");
        tileSets.clear();
        tilePaths.clear();
        hdTilePaths.clear();
        levelBounds.clear();
        remoteTilesEnabled = false;
        remoteTileUrlTemplate = "";
        remoteSources.clear();
        remoteMinZoom = 11;
        remoteMaxZoom = 17;
        regionManifestUrl = "";
        regionManifestFallbackUrl = "";
        regionLoaded = false;
        regionTileTemplate = "";
        regionMinZoom = 11;
        regionMaxZoom = 17;
        regionRanges = new HashMap<>();
        regionManifestRetryAt = 0L;
        remoteRetryAfter.clear();
        failedTileRetryAfter.clear();
        if (tiles != null) {
            minZoom = Math.max(1, tiles.optInt("min_zoom", 8));
            maxZoom = Math.max(minZoom, Math.min(20, tiles.optInt("max_zoom", 17)));
            defaultZoom = Math.max(minZoom, Math.min(maxZoom, tiles.optInt("default_zoom", 11)));
            tileSize = Math.max(64, tiles.optInt("tile_size_px", 256));
            JSONObject remote = tiles.optJSONObject("remote");
            if (remote != null && remote.optBoolean("enabled", true)) {
                JSONArray remoteUrls = remote.optJSONArray("urls");
                if (remoteUrls != null) {
                    for (int i = 0; i < remoteUrls.length(); i++) {
                        Object item = remoteUrls.opt(i);
                        if (item instanceof String) {
                            String u = ((String) item).trim();
                            if (!u.isEmpty()) remoteSources.add(new RemoteSource(u, true));
                        } else if (item instanceof JSONObject) {
                            JSONObject obj = (JSONObject) item;
                            String u = obj.optString("url", "").trim();
                            boolean restyle = obj.optBoolean("restyle", true)
                                    && obj.optBoolean("restyled_on_device", true);
                            if (!u.isEmpty()) remoteSources.add(new RemoteSource(u, restyle));
                        }
                    }
                }
                if (remoteSources.isEmpty()) {
                    String remoteUrl = remote.optString("url", "").trim();
                    if (!remoteUrl.isEmpty()) {
                        remoteSources.add(new RemoteSource(remoteUrl, remote.optBoolean("restyled_on_device", true)));
                    }
                }
                if (!remoteSources.isEmpty()) {
                    remoteTilesEnabled = true;
                    remoteTileUrlTemplate = remoteSources.get(0).urlTemplate;
                    remoteMinZoom = Math.max(minZoom, remote.optInt("min_zoom", 11));
                    // Разрешаем overscale-уровни (до z19) для чёткости на плотных экранах вне локальных @2x-тайлов.
                    remoteMaxZoom = Math.min(19, Math.max(remoteMinZoom, remote.optInt("max_zoom", maxZoom) + 2));
                }
            }
            JSONObject regionRemote = tiles.optJSONObject("remote_region");
            if (regionRemote != null && regionRemote.optBoolean("enabled", true)) {
                String manifest = regionRemote.optString("manifest_url", "");
                if (manifest != null && !manifest.isEmpty()) {
                    regionManifestUrl = manifest;
                    JSONArray fb = regionRemote.optJSONArray("fallback_manifest_urls");
                    if (fb != null && fb.length() > 0) {
                        regionManifestFallbackUrl = fb.optString(0, "");
                    }
                    loadRegionManifestAsync();
                }
            }
            JSONArray sets = tiles.optJSONArray("offline_sets");
            if (sets != null) {
                for (int i = 0; i < sets.length(); i++) {
                    JSONObject setObj = sets.optJSONObject(i);
                    if (setObj == null) continue;
                    String path = setObj.optString("path", "");
                    if (path == null || path.isEmpty()) continue;
                    TileSet ts = new TileSet();
                    ts.assetTemplate = toAssetPath(path);
                    String hdPath = setObj.optString("path_2x", "");
                    if (hdPath != null && !hdPath.isEmpty()) {
                        String candidate = toAssetPath(hdPath);
                        if (assetDirExists(candidate)) ts.hdAssetTemplate = candidate;
                    }
                    if (ts.hdAssetTemplate == null) {
                        String candidate = deriveHdTemplate(ts.assetTemplate);
                        if (candidate != null && assetDirExists(candidate)) ts.hdAssetTemplate = candidate;
                    }
                    JSONObject ranges = setObj.optJSONObject("ranges");
                    if (ranges != null) {
                        Iterator<String> keys = ranges.keys();
                        while (keys.hasNext()) {
                            String key = keys.next();
                            JSONObject range = ranges.optJSONObject(key);
                            if (range == null) continue;
                            try {
                                int z = Integer.parseInt(key);
                                TileRange tr = new TileRange();
                                tr.xMin = range.optInt("xMin");
                                tr.xMax = range.optInt("xMax");
                                tr.yMin = range.optInt("yMin");
                                tr.yMax = range.optInt("yMax");
                                if (tr.xMax >= tr.xMin && tr.yMax >= tr.yMin) ts.ranges.put(z, tr);
                            } catch (NumberFormatException ignored) {
                            }
                        }
                    }
                    if (!ts.ranges.isEmpty()) tileSets.add(ts);
                }
            }
        }
        buildTilePaths();
        zoom = clampZoom(zoom);
        clampCurrentCenter();
        invalidate();
    }

    private static String resolveRelativeUrl(String baseUrl, String relative) {
        try {
            return new URL(new URL(baseUrl), relative).toString();
        } catch (Exception e) {
            return relative;
        }
    }

    private JSONObject fetchRegionManifestJson(String urlStr) {
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(5000);
            conn.setReadTimeout(6000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "GaiHelper/1.0 (Android; map-region manifest)");
            conn.setRequestProperty("Accept", "application/json");
            if (conn.getResponseCode() != 200) return null;
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[4096];
                int n;
                int total = 0;
                while ((n = in.read(buf)) > 0) {
                    total += n;
                    if (total > 1024 * 1024) return null;
                    bos.write(buf, 0, n);
                }
                return new JSONObject(new String(bos.toByteArray(), java.nio.charset.StandardCharsets.UTF_8));
            }
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private void loadRegionManifestAsync() {
        final String primary = regionManifestUrl;
        final String fallback = regionManifestFallbackUrl;
        if (primary == null || primary.isEmpty()) return;
        remoteExecutor.execute(() -> {
            if (destroyed) return;
            String used = primary;
            JSONObject manifest = fetchRegionManifestJson(primary);
            if (manifest == null && fallback != null && !fallback.isEmpty()) {
                used = fallback;
                manifest = fetchRegionManifestJson(fallback);
            }
            if (manifest == null || destroyed) {
                regionManifestRetryAt = System.currentTimeMillis() + 60000L;
                return;
            }
            try {
                JSONArray tilesArr = manifest.optJSONArray("tiles");
                String tmpl = (tilesArr != null && tilesArr.length() > 0) ? tilesArr.optString(0, "") : manifest.optString("tile", "");
                if (tmpl == null || tmpl.isEmpty()) return;
                JSONObject rangesObj = manifest.optJSONObject("ranges");
                if (rangesObj == null) return;
                HashMap<Integer, TileRange> ranges = new HashMap<>();
                int minZ = 99, maxZ = 0;
                Iterator<String> keys = rangesObj.keys();
                while (keys.hasNext()) {
                    String key = keys.next();
                    JSONObject range = rangesObj.optJSONObject(key);
                    if (range == null) continue;
                    try {
                        int z = Integer.parseInt(key);
                        TileRange tr = new TileRange();
                        tr.xMin = range.optInt("xMin");
                        tr.xMax = range.optInt("xMax");
                        tr.yMin = range.optInt("yMin");
                        tr.yMax = range.optInt("yMax");
                        if (tr.xMax >= tr.xMin && tr.yMax >= tr.yMin) {
                            ranges.put(z, tr);
                            if (z < minZ) minZ = z;
                            if (z > maxZ) maxZ = z;
                        }
                    } catch (NumberFormatException ignored) {
                    }
                }
                if (ranges.isEmpty()) return;
                int declaredMin = manifest.optInt("min_zoom", minZ);
                int declaredMax = manifest.optInt("max_zoom", maxZ);
                regionTileTemplate = resolveRelativeUrl(used, tmpl);
                regionMinZoom = Math.max(minZoom, declaredMin);
                regionMaxZoom = Math.min(maxZoom, Math.max(regionMinZoom, declaredMax));
                regionRanges = ranges;
                regionLoaded = true;
                mainHandler.post(() -> {
                    if (!destroyed) invalidate();
                });
            } catch (Exception ignored) {
            }
        });
    }

    private String toAssetPath(String raw) {
        String p = raw == null ? "" : raw.trim();
        while (p.startsWith("./")) p = p.substring(2);
        p = p.replace('\\', '/');
        if (p.startsWith("/")) p = p.substring(1);
        if (!p.startsWith("public/")) p = "public/" + p;
        return p;
    }

    /**
     * Шаблон чётких @2x-тайлов (512px WebP) для Android: tiles/... -> tiles@2x/... .webp.
     * Если каталог tiles@2x в ассетах отсутствует, возвращает null (используются обычные тайлы).
     */
    private String deriveHdTemplate(String baseTemplate) {
        if (baseTemplate == null) return null;
        int idx = baseTemplate.indexOf("/tiles/");
        if (idx < 0) return null;
        String hd = baseTemplate.substring(0, idx) + "/tiles@2x/"
                + baseTemplate.substring(idx + "/tiles/".length());
        int dot = hd.lastIndexOf('.');
        int slash = hd.lastIndexOf('/');
        if (dot > slash) hd = hd.substring(0, dot) + ".webp";
        return hd;
    }

    private boolean assetDirExists(String template) {
        int brace = template.indexOf("{z}");
        if (brace < 0) return false;
        String dir = template.substring(0, brace);
        while (dir.endsWith("/")) dir = dir.substring(0, dir.length() - 1);
        try {
            String[] list = assets.list(dir);
            return list != null && list.length > 0;
        } catch (Exception e) {
            return false;
        }
    }

    private boolean assetFileExists(String path) {
        if (path == null || path.isEmpty()) return false;
        try (InputStream in = assets.open(path)) {
            return true;
        } catch (Exception e) {
            return false;
        }
    }

    private void buildTilePaths() {
        for (TileSet ts : tileSets) {
            for (Map.Entry<Integer, TileRange> entry : ts.ranges.entrySet()) {
                int z = entry.getKey();
                TileRange r = entry.getValue();
                for (int x = r.xMin; x <= r.xMax; x++) {
                    for (int y = r.yMin; y <= r.yMax; y++) {
                        String path = ts.assetTemplate
                                .replace("{z}", String.valueOf(z))
                                .replace("{x}", String.valueOf(x))
                                .replace("{y}", String.valueOf(y));
                        String key = tileKey(z, x, y);
                        tilePaths.put(key, path);
                        if (ts.hdAssetTemplate != null) {
                            hdTilePaths.put(key, ts.hdAssetTemplate
                                    .replace("{z}", String.valueOf(z))
                                    .replace("{x}", String.valueOf(x))
                                    .replace("{y}", String.valueOf(y)));
                        }
                    }
                }
                int[] bounds = levelBounds.get(z);
                if (bounds == null) {
                    levelBounds.put(z, new int[]{r.xMin, r.yMin, r.xMax, r.yMax});
                } else {
                    bounds[0] = Math.min(bounds[0], r.xMin);
                    bounds[1] = Math.min(bounds[1], r.yMin);
                    bounds[2] = Math.max(bounds[2], r.xMax);
                    bounds[3] = Math.max(bounds[3], r.yMax);
                }
            }
        }
    }

    private String tileKey(int z, int x, int y) {
        return z + "/" + x + "/" + y;
    }

    // ------------------------------------------------------------------
    // Состояние из JS
    // ------------------------------------------------------------------
    public void applyUiState(JSONObject data) {
        if (data == null) return;
        JSONObject strings = data.optJSONObject("strings");
        if (strings != null) {
            scaleMTemplate = strings.optString("scaleM", scaleMTemplate);
            scaleKmTemplate = strings.optString("scaleKm", scaleKmTemplate);
            zoomLabelTemplate = strings.optString("zoomLabel", zoomLabelTemplate);
            overlayWaiting = strings.optString("overlayWaiting", overlayWaiting);
            overlayOutside = strings.optString("overlayOutside", overlayOutside);
            overlayOffscreen = strings.optString("overlayMarkerOffscreen", overlayOffscreen);
            overlayUnavailable = strings.optString("overlayUnavailable", overlayUnavailable);
        }
        overlayOverride = data.isNull("overlayOverride") ? "" : data.optString("overlayOverride", "");
        dark = data.optBoolean("dark", false);

        if (data.has("marker") && !data.isNull("marker")) {
            JSONObject marker = data.optJSONObject("marker");
            if (marker != null) {
                double mla = marker.optDouble("lat", Double.NaN);
                double mlo = marker.optDouble("lon", Double.NaN);
                if (isFinite(mla) && isFinite(mlo)) {
                    setMarkerTarget(mla, mlo);
                } else {
                    cancelMarkerAnimator();
                    markerLat = Double.NaN;
                    markerLon = Double.NaN;
                }
            }
        } else {
            cancelMarkerAnimator();
            markerLat = Double.NaN;
            markerLon = Double.NaN;
        }
        invalidate();
    }

    private void cancelMarkerAnimator() {
        if (markerAnimator != null) {
            ValueAnimator a = markerAnimator;
            markerAnimator = null;
            a.cancel();
        }
    }

    private void setMarkerTarget(final double mla, final double mlo) {
        if (!isFinite(mla) || !isFinite(mlo)) {
            cancelMarkerAnimator();
            markerLat = Double.NaN;
            markerLon = Double.NaN;
            return;
        }
        if (!isFinite(markerLat) || !isFinite(markerLon)) {
            cancelMarkerAnimator();
            markerLat = mla;
            markerLon = mlo;
            return;
        }
        if (Math.abs(mla - markerLat) < 1e-9 && Math.abs(mlo - markerLon) < 1e-9) return;
        final double sLat = markerLat;
        final double sLon = markerLon;
        cancelMarkerAnimator();
        if (Math.abs(mla - sLat) > 2.0 || Math.abs(mlo - sLon) > 2.0) {
            markerLat = mla;
            markerLon = mlo;
            return;
        }
        final ValueAnimator anim = ValueAnimator.ofFloat(0f, 1f);
        anim.setDuration(350L);
        anim.setInterpolator(new AccelerateDecelerateInterpolator());
        anim.addUpdateListener(a -> {
            if (markerAnimator != anim) return;
            float t = (float) a.getAnimatedValue();
            markerLat = sLat + (mla - sLat) * t;
            markerLon = sLon + (mlo - sLon) * t;
            invalidate();
        });
        anim.addListener(new AnimatorListenerAdapter() {
            @Override
            public void onAnimationEnd(Animator animation) {
                if (markerAnimator != animation) return;
                markerAnimator = null;
                markerLat = mla;
                markerLon = mlo;
                invalidate();
            }
        });
        markerAnimator = anim;
        anim.start();
    }

    public void setViewFromJs(JSONObject data) {
        if (data == null) return;
        double nlat = data.has("lat") ? data.optDouble("lat", lat) : lat;
        double nlon = data.has("lon") ? data.optDouble("lon", lon) : lon;
        Float nzoom = (data.has("zoom") && !data.isNull("zoom")) ? (float) data.optDouble("zoom", zoom) : null;
        boolean animate = data.optBoolean("animate", false);
        setViewInternal(nlat, nlon, nzoom, animate, true);
    }

    public void setViewFromJson(JSONObject data, boolean animate, boolean report) {
        if (data == null) return;
        double nlat = data.has("lat") ? data.optDouble("lat", lat) : lat;
        double nlon = data.has("lon") ? data.optDouble("lon", lon) : lon;
        Float nzoom = (data.has("zoom") && !data.isNull("zoom")) ? (float) data.optDouble("zoom", zoom) : null;
        setViewInternal(nlat, nlon, nzoom, animate, report);
    }

    public double getLat() {
        return lat;
    }

    public double getLon() {
        return lon;
    }

    public float getZoom() {
        return zoom;
    }

    public void setCornerFrame(boolean topFrame, boolean rightFrame, boolean bottomFrame, boolean leftFrame) {
        boolean tl = topFrame && leftFrame;
        boolean tr = topFrame && rightFrame;
        boolean br = bottomFrame && rightFrame;
        boolean bl = bottomFrame && leftFrame;
        if (tl != cornerTopLeft || tr != cornerTopRight || br != cornerBottomRight || bl != cornerBottomLeft) {
            cornerTopLeft = tl;
            cornerTopRight = tr;
            cornerBottomRight = br;
            cornerBottomLeft = bl;
            invalidateOutline();
        }
    }

    public void setViewport(float offX, float offY, float vpW, float vpH, boolean round) {
        boolean changed = Float.compare(offsetX, offX) != 0
                || Float.compare(offsetY, offY) != 0
                || Float.compare(viewportW, vpW) != 0
                || Float.compare(viewportH, vpH) != 0
                || roundCorners != round;
        offsetX = offX;
        offsetY = offY;
        viewportW = vpW;
        viewportH = vpH;
        if (roundCorners != round) {
            roundCorners = round;
            invalidateOutline();
        }
        if (changed) {
            if (viewportW > 0f && viewportH > 0f) clampCurrentCenter();
            invalidate();
        }
    }

    public void cancelAnimations() {
        cancelAnimators();
        if (flingActive) {
            scroller.abortAnimation();
            flingActive = false;
        }
    }

    // ------------------------------------------------------------------
    // Математика Web Mercator
    // ------------------------------------------------------------------
    private double worldSize(float z) {
        return tileSize * Math.pow(2.0, z);
    }

    private double lonToX(double lonValue, float z) {
        return ((lonValue + 180.0) / 360.0) * worldSize(z);
    }

    private double latToY(double latValue, float z) {
        double clamped = Math.max(-85.05112878, Math.min(85.05112878, latValue));
        double rad = Math.toRadians(clamped);
        double yNorm = (1.0 - Math.log(Math.tan(rad) + 1.0 / Math.cos(rad)) / Math.PI) / 2.0;
        return yNorm * worldSize(z);
    }

    private double xToLon(double x, float z) {
        return (x / worldSize(z)) * 360.0 - 180.0;
    }

    private double yToLat(double y, float z) {
        double n = Math.PI - (2.0 * Math.PI * y) / worldSize(z);
        return Math.toDegrees(Math.atan(Math.sinh(n)));
    }

    private float clampZoom(float z) {
        if (Float.isNaN(z) || Float.isInfinite(z)) return defaultZoom;
        return Math.max(minZoom, Math.min(maxZoom, z));
    }

    private boolean isFinite(double v) {
        return !Double.isNaN(v) && !Double.isInfinite(v);
    }

    private boolean isInsideCoverage(double la, double lo) {
        return hasCoverage && isFinite(la) && isFinite(lo)
                && la <= covNorth && la >= covSouth && lo >= covWest && lo <= covEast;
    }

    private double[] clampCenter(double nlat, double nlon, float z) {
        if (!isFinite(nlat)) nlat = lat;
        if (!isFinite(nlon)) nlon = lon;
        if (!hasCoverage) return new double[]{nlat, nlon};
        double westX = lonToX(covWest, z);
        double eastX = lonToX(covEast, z);
        double northY = latToY(covNorth, z);
        double southY = latToY(covSouth, z);
        double cx = lonToX(nlon, z);
        double cy = latToY(nlat, z);
        float w = viewportW;
        float h = viewportH;
        if (w > 0f) {
            if (eastX - westX <= w) cx = (westX + eastX) / 2.0;
            else cx = Math.min(eastX - w / 2.0, Math.max(westX + w / 2.0, cx));
        } else {
            cx = Math.min(eastX, Math.max(westX, cx));
        }
        if (h > 0f) {
            if (southY - northY <= h) cy = (northY + southY) / 2.0;
            else cy = Math.min(southY - h / 2.0, Math.max(northY + h / 2.0, cy));
        } else {
            cy = Math.min(southY, Math.max(northY, cy));
        }
        return new double[]{yToLat(cy, z), xToLon(cx, z)};
    }

    private void clampCurrentCenter() {
        double[] c = clampCenter(lat, lon, zoom);
        lat = c[0];
        lon = c[1];
    }

    // ------------------------------------------------------------------
    // Программное изменение вида / анимации
    // ------------------------------------------------------------------
    private void cancelAnimators() {
        if (viewAnimator != null) {
            ValueAnimator a = viewAnimator;
            viewAnimator = null;
            a.cancel();
        }
        if (zoomAnimator != null) {
            ValueAnimator a = zoomAnimator;
            zoomAnimator = null;
            a.cancel();
        }
    }

    private void setViewInternal(double nlat, double nlon, Float nzoom, boolean animate, boolean report) {
        cancelAnimators();
        float endZoom = nzoom != null ? clampZoom(nzoom) : zoom;
        if (!isFinite(nlat) || !isFinite(nlon)) {
            nlat = lat;
            nlon = lon;
        }
        double[] endCenter = clampCenter(nlat, nlon, endZoom);
        final double eLat = endCenter[0], eLon = endCenter[1];
        final float eZoom = endZoom;
        if (!animate || getWidth() == 0) {
            zoom = eZoom;
            lat = eLat;
            lon = eLon;
            invalidate();
            if (report) dispatchState(false, false);
            return;
        }
        final double sLat = lat, sLon = lon;
        final float sZoom = zoom;
        if (Math.abs(sLat - eLat) < 1e-9 && Math.abs(sLon - eLon) < 1e-9 && Math.abs(sZoom - eZoom) < 1e-4f) {
            invalidate();
            if (report) dispatchState(false, false);
            return;
        }
        viewAnimator = ValueAnimator.ofFloat(0f, 1f);
        viewAnimator.setDuration(350L);
        viewAnimator.setInterpolator(new AccelerateDecelerateInterpolator());
        viewAnimator.addUpdateListener(a -> {
            float t = (float) a.getAnimatedValue();
            zoom = clampZoom(sZoom + (eZoom - sZoom) * t);
            double la = sLat + (eLat - sLat) * t;
            double lo = sLon + (eLon - sLon) * t;
            double[] c = clampCenter(la, lo, zoom);
            lat = c[0];
            lon = c[1];
            invalidate();
        });
        viewAnimator.addListener(new AnimatorListenerAdapter() {
            @Override
            public void onAnimationEnd(Animator animation) {
                if (viewAnimator != animation) return;
                viewAnimator = null;
                zoom = eZoom;
                lat = eLat;
                lon = eLon;
                invalidate();
                if (report) dispatchState(false, false);
            }
        });
        viewAnimator.start();
    }

    private void applyZoomAround(float nz, float focusVx, float focusVy, double anchorLat, double anchorLon) {
        double nx = lonToX(anchorLon, nz) - (focusVx - viewportW / 2f);
        double ny = latToY(anchorLat, nz) - (focusVy - viewportH / 2f);
        double[] c = clampCenter(yToLat(ny, nz), xToLon(nx, nz), nz);
        zoom = nz;
        lat = c[0];
        lon = c[1];
    }

    private void animateZoomTo(float target, float focusVx, float focusVy, final boolean panned, final boolean zoomed) {
        cancelAnimators();
        final float endZoom = clampZoom(target);
        if (Math.abs(endZoom - zoom) < 0.0005f) {
            dispatchState(panned, zoomed);
            return;
        }
        final float startZoom = zoom;
        double anchorLon = xToLon(lonToX(lon, startZoom) + (focusVx - viewportW / 2f), startZoom);
        double anchorLat = yToLat(latToY(lat, startZoom) + (focusVy - viewportH / 2f), startZoom);
        final double aLat = anchorLat, aLon = anchorLon;
        zoomAnimator = ValueAnimator.ofFloat(0f, 1f);
        zoomAnimator.setDuration(180L);
        zoomAnimator.setInterpolator(new AccelerateDecelerateInterpolator());
        zoomAnimator.addUpdateListener(a -> {
            float t = (float) a.getAnimatedValue();
            float z = clampZoom(startZoom + (endZoom - startZoom) * t);
            applyZoomAround(z, focusVx, focusVy, aLat, aLon);
            invalidate();
        });
        zoomAnimator.addListener(new AnimatorListenerAdapter() {
            @Override
            public void onAnimationEnd(Animator animation) {
                if (zoomAnimator != animation) return;
                zoomAnimator = null;
                applyZoomAround(endZoom, focusVx, focusVy, aLat, aLon);
                invalidate();
                dispatchState(panned, zoomed);
            }
        });
        zoomAnimator.start();
    }

    private boolean panBy(float dxCss, float dyCss) {
        if (!hasCoverage) return false;
        double oldLat = lat, oldLon = lon;
        double cx = lonToX(lon, zoom) - dxCss;
        double cy = latToY(lat, zoom) - dyCss;
        double[] c = clampCenter(yToLat(cy, zoom), xToLon(cx, zoom), zoom);
        lat = c[0];
        lon = c[1];
        invalidate();
        return Math.abs(lat - oldLat) > 1e-12 || Math.abs(lon - oldLon) > 1e-12;
    }

    private void dispatchState(boolean panned, boolean zoomed) {
        if (listener != null) listener.onStateChanged(lat, lon, zoom, panned, zoomed);
    }

    // ------------------------------------------------------------------
    // Кэш и загрузка тайлов
    // ------------------------------------------------------------------
    private Bitmap decodeAsset(String path) {
        return decodeAsset(path, 0);
    }

    private Bitmap decodeAsset(String path, int inSampleSize) {
        BitmapFactory.Options opts = null;
        if (inSampleSize > 1) {
            opts = new BitmapFactory.Options();
            opts.inSampleSize = inSampleSize;
        }
        try (InputStream in = assets.open(path)) {
            try {
                return BitmapFactory.decodeStream(in, null, opts);
            } catch (OutOfMemoryError oom) {
                return null;
            }
        } catch (Exception e) {
            return null;
        }
    }

    private boolean isTileFailed(String path) {
        if (path == null) return true;
        Long until = failedTileRetryAfter.get(path);
        if (until == null) return false;
        if (System.currentTimeMillis() >= until) {
            failedTileRetryAfter.remove(path);
            return false;
        }
        return true;
    }

    private void markTileFailed(String path) {
        if (path != null) {
            failedTileRetryAfter.put(path, System.currentTimeMillis() + LOCAL_TILE_FAILURE_RETRY_MS);
        }
    }

    /**
     * Встроенный тайл считается недоступным, если оба его варианта (PNG и @2x WebP)
     * отсутствуют или не декодируются. В этом случае разрешаем сетевой фолбэк,
     * чтобы не оставлять дырку на карте навсегда.
     */
    private boolean isBundledUnavailable(int level, int x, int y) {
        String key = tileKey(level, x, y);
        String basePath = tilePaths.get(key);
        String hdPath = hdTilePaths.get(key);
        boolean baseOk = basePath != null && !isTileFailed(basePath);
        boolean hdOk = hdPath != null && !isTileFailed(hdPath);
        return !baseOk && !hdOk;
    }

    private void requestTile(final String path) {
        if (path == null || pendingTiles.contains(path) || isTileFailed(path)) return;
        pendingTiles.add(path);
        tileExecutor.execute(() -> {
            final Bitmap bmp = decodeAsset(path);
            mainHandler.post(() -> {
                pendingTiles.remove(path);
                if (destroyed) {
                    if (bmp != null) bmp.recycle();
                    return;
                }
                if (bmp != null) {
                    failedTileRetryAfter.remove(path);
                    tileCache.put(path, bmp);
                } else {
                    markTileFailed(path);
                }
                invalidate();
            });
        });
    }

    private Bitmap getTileBitmap(String path) {
        if (path == null || isTileFailed(path)) return null;
        Bitmap bmp = tileCache.get(path);
        if (bmp != null) return bmp;
        requestTile(path);
        return null;
    }

    /**
     * Возвращает самый чёткий доступный тайл: @2x (512px) если он уже загружен,
     * иначе сразу рисует обычный 256px тайл и параллельно догружает @2x.
     */
    private Bitmap resolveTileBitmap(int level, int x, int y) {
        String key = tileKey(level, x, y);
        String hdPath = hdTilePaths.get(key);
        if (hdPath != null) {
            if (!isTileFailed(hdPath)) {
                Bitmap hd = tileCache.get(hdPath);
                if (hd != null) return hd;
                requestTile(hdPath);
            }
        }
        return getTileBitmap(tilePaths.get(key));
    }

    private void requestOverview() {
        if (overviewBitmap != null || overviewRequested || overviewFailed || overviewAsset == null) return;
        overviewRequested = true;
        final String hdPath = overviewHdAsset;
        final String basePath = overviewAsset;
        tileExecutor.execute(() -> {
            // Обзор используется как подложка на всех зумах: держим его компактным (2048px, ~16 МБ),
            // чтобы не расходовать 64 МБ на @2x 4096px.
            Bitmap bmp = hdPath != null ? decodeAsset(hdPath, 2) : null;
            if (bmp == null) bmp = decodeAsset(basePath);
            final Bitmap result = bmp;
            mainHandler.post(() -> {
                overviewRequested = false;
                if (destroyed) {
                    if (result != null) result.recycle();
                    return;
                }
                if (result != null) {
                    overviewBitmap = result;
                } else {
                    overviewFailed = true;
                }
                invalidate();
            });
        });
    }

    // ------------------------------------------------------------------
    // Отрисовка
    // ------------------------------------------------------------------
    private boolean drawOverview(Canvas canvas) {
        if (overviewBitmap == null) {
            requestOverview();
            return false;
        }
        double scale = Math.pow(2.0, zoom - overviewZoom);
        double leftWorld = lonToX(covWest, zoom);
        double topWorld = latToY(covNorth, zoom);
        double centerX = lonToX(lon, zoom);
        double centerY = latToY(lat, zoom);
        float left = (float) (leftWorld - centerX + viewportW / 2.0);
        float top = (float) (topWorld - centerY + viewportH / 2.0);
        float w = (float) (overviewWidth * scale);
        float h = (float) (overviewHeight * scale);
        if (w <= 0f || h <= 0f) return false;
        // Рисуем только видимую часть обзора: на больших зумах это защищает от
        // гигантского масштабирования битмапа (и от пустого кадра, пока грузятся тайлы).
        float visL = Math.max(0f, left);
        float visT = Math.max(0f, top);
        float visR = Math.min(viewportW, left + w);
        float visB = Math.min(viewportH, top + h);
        if (visR <= visL || visB <= visT) return true;
        int bw = overviewBitmap.getWidth();
        int bh = overviewBitmap.getHeight();
        if (bw <= 0 || bh <= 0) return false;
        double sx0d = (visL - left) / w * bw;
        double sx1d = (visR - left) / w * bw;
        double sy0d = (visT - top) / h * bh;
        double sy1d = (visB - top) / h * bh;
        int sx0 = Math.max(0, Math.min(bw - 1, (int) Math.floor(sx0d)));
        int sy0 = Math.max(0, Math.min(bh - 1, (int) Math.floor(sy0d)));
        int sx1 = Math.max(sx0 + 1, Math.min(bw, (int) Math.ceil(sx1d)));
        int sy1 = Math.max(sy0 + 1, Math.min(bh, (int) Math.ceil(sy1d)));
        if (sx1 <= sx0 || sy1 <= sy0) return true;
        double scaleX = (double) w / bw;
        double scaleY = (double) h / bh;
        tileSrc.set(sx0, sy0, sx1, sy1);
        tileDst.set(
                (float) (left + sx0 * scaleX),
                (float) (top + sy0 * scaleY),
                (float) (left + sx1 * scaleX),
                (float) (top + sy1 * scaleY));
        canvas.drawBitmap(overviewBitmap, tileSrc, tileDst, tilePaint);
        return true;
    }

    private Bitmap getCachedTileBitmap(int level, int x, int y) {
        String key = tileKey(level, x, y);
        String hdPath = hdTilePaths.get(key);
        if (hdPath != null) {
            Bitmap hd = tileCache.get(hdPath);
            if (hd != null) return hd;
        }
        String path = tilePaths.get(key);
        return path != null ? tileCache.get(path) : null;
    }

    private boolean hasRequestableTile(int level, int x, int y) {
        String key = tileKey(level, x, y);
        String hdPath = hdTilePaths.get(key);
        if (hdPath != null && !isTileFailed(hdPath)) return true;
        String path = tilePaths.get(key);
        return path != null && !isTileFailed(path);
    }

    private int remoteOverscale() {
        if (density > 2.5f) return 2;
        if (density > 1.25f) return 1;
        return 0;
    }

    private int currentTargetLevel() {
        int base;
        if (zoom < 10.5f) {
            base = 10;
        } else {
            // Округляем вверх: при дробном зуме тайл чуть уменьшается, но остаётся
            // резким (как у Google/2ГИС), а не растягивается в «мыло».
            base = Math.min(maxZoom, Math.max(11, (int) Math.ceil(zoom - 0.0001f)));
        }
        // На плотных экранах берём дополнительные уровни (overscale) — даже выше
        // maxZoom, чтобы удалённые тайлы вне Сургута не растягивались. Для локальных
        // тайлов Сургута drawBestTiles сам подберёт @2x/z17.
        if (zoom >= 9.5f) {
            return Math.min(maxZoom + 2, base + remoteOverscale());
        }
        return base;
    }

    /**
     * Нужен ли ещё удалённый тайл текущему виду. Устаревшие запросы (после зума/пана)
     * пропускаются, чтобы не занимать сетевые потоки и не копить очередь.
     * Проверяем только попадание в текущую область просмотра (с запасом) и допустимый
     * диапазон уровней — без строгого равенства уровню зума, иначе при анимации зума
     * запросы бесконечно отменяются/перезапрашиваются и загрузка "зависает".
     */
    private boolean isRemoteStillWanted(int level, int x, int y) {
        if (!isAnyRemoteEligible(level, x, y)) return false;
        int target = currentTargetLevel();
        int ref = Math.min(target, maxZoom);
        if (Math.abs(level - target) > 2 && Math.abs(level - ref) > 2 && !isRegionEligible(level, x, y)) return false;
        float vw = viewportW, vh = viewportH;
        if (vw <= 0f || vh <= 0f) return true;
        double scale = Math.pow(2.0, zoom - level);
        double cx = lonToX(lon, level);
        double cy = latToY(lat, level);
        double halfW = vw / (2.0 * scale);
        double halfH = vh / (2.0 * scale);
        int minX = (int) Math.floor((cx - halfW) / tileSize) - 1;
        int maxX = (int) Math.floor((cx + halfW) / tileSize) + 1;
        int minY = (int) Math.floor((cy - halfH) / tileSize) - 1;
        int maxY = (int) Math.floor((cy + halfH) / tileSize) + 1;
        return x >= minX && x <= maxX && y >= minY && y <= maxY;
    }

    private boolean isRemoteEligible(int level, int x, int y) {
        if (!remoteTilesEnabled || level < remoteMinZoom || level > remoteMaxZoom) return false;
        int n = 1 << level;
        return x >= 0 && y >= 0 && x < n && y < n;
    }

    private boolean isRegionEligible(int level, int x, int y) {
        if (!regionLoaded) return false;
        if (level < regionMinZoom || level > regionMaxZoom) return false;
        int n = 1 << level;
        if (x < 0 || y < 0 || x >= n || y >= n) return false;
        TileRange tr = regionRanges.get(level);
        return tr != null && x >= tr.xMin && x <= tr.xMax && y >= tr.yMin && y <= tr.yMax;
    }

    private boolean isAnyRemoteEligible(int level, int x, int y) {
        return isRegionEligible(level, x, y) || isRemoteEligible(level, x, y);
    }

    private String regionTileUrl(int level, int x, int y) {
        String tmpl = regionTileTemplate;
        if (tmpl == null || tmpl.isEmpty()) return "";
        return tmpl.replace("{z}", String.valueOf(level))
                .replace("{x}", String.valueOf(x))
                .replace("{y}", String.valueOf(y));
    }

    private String remoteTileKey(int level, int x, int y) {
        return "remote:" + level + "/" + x + "/" + y;
    }

    /** Очищает кэш тайлов в памяти (вызывать на главном потоке). */
    public void clearTileCache() {
        tileCache.evictAll();
        remoteRetryAfter.clear();
        failedTileRetryAfter.clear();
        invalidate();
    }

    /** Удаляет дисковый кэш тайлов карты (текущий и legacy-каталоги). */
    public static void clearDiskTileCache(android.content.Context context) {
        if (context == null) return;
        File filesDir = context.getFilesDir();
        if (filesDir == null) return;
        deleteRecursive(new File(filesDir, "map-tiles-v5"));
        deleteRecursive(new File(filesDir, "map-tiles-v4"));
        deleteRecursive(new File(filesDir, "map-tiles-v3"));
    }

    private static void deleteRecursive(File target) {
        if (target == null || !target.exists()) return;
        if (target.isDirectory()) {
            File[] children = target.listFiles();
            if (children != null) {
                for (File child : children) deleteRecursive(child);
            }
        }
        target.delete();
    }

    private File remoteTileFile(int level, int x, int y) {
        File base = remoteTileDir;
        if (base == null) {
            base = new File(getContext().getFilesDir(), "map-tiles-v5");
            remoteTileDir = base;
        }
        return new File(new File(new File(base, String.valueOf(level)), String.valueOf(x)), y + ".png");
    }

    /**
     * Перекрашивает цвет OSM Carto в Google-подобную палитру: обратно-взвешенная
     * интерполяция по опорным цветам (p=8). Точные цвета палитры заменяются точно,
     * сглаженные края и подписи получают смесь целевых цветов.
     */
    private static int restyleRemoteRgb(int rgb, HashMap<Integer, Integer> memo) {
        Integer cached = memo.get(rgb);
        if (cached != null) return cached;
        int r = (rgb >> 16) & 0xFF, g = (rgb >> 8) & 0xFF, b = rgb & 0xFF;
        double numR = 0.0, numG = 0.0, numB = 0.0, den = 0.0;
        double bestDist = Double.MAX_VALUE;
        int bestRgb = rgb;
        for (int i = 0; i < REMOTE_STYLE_SRC.length; i++) {
            int s = REMOTE_STYLE_SRC[i];
            int dr = r - ((s >> 16) & 0xFF);
            int dg = g - ((s >> 8) & 0xFF);
            int db = b - (s & 0xFF);
            int d2 = dr * dr + dg * dg + db * db;
            if (d2 == 0) {
                int exact = REMOTE_STYLE_DST[i];
                memo.put(rgb, exact);
                return exact;
            }
            if (d2 < bestDist) {
                bestDist = d2;
                bestRgb = REMOTE_STYLE_DST[i];
            }
            if (d2 > REMOTE_STYLE_RADIUS2) continue;
            double inv = 1.0 / d2;
            double w = inv * inv * inv * inv;
            int t = REMOTE_STYLE_DST[i];
            numR += w * ((t >> 16) & 0xFF);
            numG += w * ((t >> 8) & 0xFF);
            numB += w * (t & 0xFF);
            den += w;
        }
        int out;
        if (den <= 0.0) {
            out = bestRgb;
        } else {
            int nr = (int) Math.round(numR / den);
            int ng = (int) Math.round(numG / den);
            int nb = (int) Math.round(numB / den);
            nr = Math.max(0, Math.min(255, nr));
            ng = Math.max(0, Math.min(255, ng));
            nb = Math.max(0, Math.min(255, nb));
            out = (nr << 16) | (ng << 8) | nb;
        }
        memo.put(rgb, out);
        return out;
    }

    private static Bitmap restyleRemoteTile(Bitmap src) {
        if (src == null) return null;
        int w = src.getWidth();
        int h = src.getHeight();
        if (w <= 0 || h <= 0) return src;
        int[] px = new int[w * h];
        src.getPixels(px, 0, w, 0, 0, w, h);
        HashMap<Integer, Integer> memo = new HashMap<>(4096);
        for (int i = 0; i < px.length; i++) {
            int color = px[i];
            int mapped = restyleRemoteRgb(color & 0x00FFFFFF, memo);
            px[i] = (color & 0xFF000000) | mapped;
        }
        Bitmap out = Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888);
        out.setPixels(px, 0, w, 0, 0, w, h);
        return out;
    }

    private boolean hasRequestableRemote(int level, int x, int y) {
        if (!isAnyRemoteEligible(level, x, y)) return false;
        Long retryAfter = remoteRetryAfter.get(remoteTileKey(level, x, y));
        return retryAfter == null || System.currentTimeMillis() >= retryAfter;
    }

    private Bitmap getCachedRemoteBitmap(int level, int x, int y) {
        return tileCache.get(remoteTileKey(level, x, y));
    }

    private Bitmap resolveRemoteBitmap(int level, int x, int y) {
        String key = remoteTileKey(level, x, y);
        Bitmap cached = tileCache.get(key);
        if (cached != null) return cached;
        if (!hasRequestableRemote(level, x, y)) return null;
        requestRemoteTile(level, x, y);
        return null;
    }

    private void requestRemoteTile(final int level, final int x, final int y) {
        final String key = remoteTileKey(level, x, y);
        if (pendingTiles.contains(key) || !isAnyRemoteEligible(level, x, y)) return;
        if (!hasRequestableRemote(level, x, y)) return;
        pendingTiles.add(key);
        final File file = remoteTileFile(level, x, y);
        final boolean regionEligible = isRegionEligible(level, x, y);
        final List<RemoteSource> legacySources = new ArrayList<>(remoteSources);
        remoteExecutor.execute(() -> {
            Bitmap bmp = null;
            boolean skipped = false;
            if (file.exists() && file.length() > 0) {
                bmp = BitmapFactory.decodeFile(file.getAbsolutePath());
                if (bmp != null) {
                    // Продлеваем жизнь часто используемого тайла в дисковом кэше.
                    file.setLastModified(System.currentTimeMillis());
                } else {
                    file.delete();
                }
            }
            if (bmp == null) {
                if (!isRemoteStillWanted(level, x, y)) {
                    skipped = true;
                } else {
                    byte[] data = null;
                    boolean needRestyle = true;
                    if (regionEligible) {
                        String ru = regionTileUrl(level, x, y);
                        if (!ru.isEmpty()) {
                            data = downloadTileUrl(ru);
                            if (data != null && data.length > 0) needRestyle = false;
                        }
                    }
                    if (data == null) {
                        for (RemoteSource src : legacySources) {
                            String u = src.urlTemplate
                                    .replace("{z}", String.valueOf(level))
                                    .replace("{x}", String.valueOf(x))
                                    .replace("{y}", String.valueOf(y));
                            byte[] d = downloadTileUrl(u);
                            if (d != null && d.length > 0) {
                                data = d;
                                needRestyle = src.restyle;
                                break;
                            }
                        }
                    }
                    if (data != null && data.length > 0) {
                        Bitmap raw = BitmapFactory.decodeByteArray(data, 0, data.length);
                        if (raw != null) {
                            // Тайлы map-region уже в Google-подобной палитре — не перекрашиваем.
                            // OSM Carto (tile.openstreetmap.de) перекрашиваем на устройстве.
                            Bitmap styled = needRestyle ? restyleRemoteTile(raw) : raw;
                            if (styled != null && styled != raw) raw.recycle();
                            bmp = styled != null ? styled : raw;
                            try {
                                File parent = file.getParentFile();
                                if (parent != null) parent.mkdirs();
                                File tmp = new File(file.getAbsolutePath() + ".part");
                                try (FileOutputStream out = new FileOutputStream(tmp)) {
                                    bmp.compress(Bitmap.CompressFormat.PNG, 100, out);
                                }
                                if (!tmp.renameTo(file)) {
                                    if (file.exists()) file.delete();
                                    if (!tmp.renameTo(file)) tmp.delete();
                                }
                                maybeTrimRemoteTileCache();
                            } catch (Exception ignored) {
                                // decode from memory even if disk write failed
                            }
                        }
                    }
                }
            }
            final Bitmap result = bmp;
            final boolean wasSkipped = skipped;
            mainHandler.post(() -> {
                pendingTiles.remove(key);
                if (destroyed) {
                    if (result != null) result.recycle();
                    return;
                }
                if (wasSkipped) {
                    // Запрос устарел (зум/пан изменились) — не штрафуем тайл таймаутом.
                    // Не вызываем invalidate(), иначе при анимации зума получится цикл
                    // запрос->skip->invalidate->запрос и карта будет грузиться очень медленно.
                    return;
                }
                if (result != null) {
                    remoteRetryAfter.remove(key);
                    tileCache.put(key, result);
                } else {
                    long delay = REMOTE_TILE_FAILURE_RETRY_MS;
                    remoteRetryAfter.put(key, System.currentTimeMillis() + delay);
                    mainHandler.postDelayed(() -> {
                        if (!destroyed) invalidate();
                    }, delay);
                }
                invalidate();
            });
        });
    }

    private void maybeTrimRemoteTileCache() {
        synchronized (remoteTileCacheLock) {
            if (--remoteTileWritesUntilTrim > 0) return;
            remoteTileWritesUntilTrim = REMOTE_TILE_TRIM_INTERVAL;
            File base = remoteTileDir;
            if (base == null || !base.isDirectory()) return;
            List<File> files = new ArrayList<>();
            collectRemoteTileFiles(base, files);
            int count = files.size();
            long totalBytes = 0L;
            for (File f : files) totalBytes += f.length();
            if (count <= REMOTE_TILE_CACHE_MAX_FILES && totalBytes <= REMOTE_TILE_CACHE_MAX_BYTES) return;
            files.sort((a, b) -> Long.compare(a.lastModified(), b.lastModified()));
            for (File f : files) {
                if (count <= REMOTE_TILE_CACHE_MAX_FILES && totalBytes <= REMOTE_TILE_CACHE_MAX_BYTES) break;
                long len = f.length();
                if (f.delete()) {
                    count--;
                    totalBytes -= len;
                }
            }
        }
    }

    private void collectRemoteTileFiles(File dir, List<File> out) {
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File child : children) {
            if (child.isDirectory()) {
                collectRemoteTileFiles(child, out);
            } else if (child.getName().endsWith(".png")) {
                out.add(child);
            }
        }
    }

    private byte[] downloadTileUrl(String urlStr) {
        if (urlStr == null || urlStr.isEmpty()) return null;
        // Проверку сети намеренно не делаем: ConnectivityManager/navigator.onLine
        // часто ошибочно сообщают «нет сети» (VPN, Private DNS, captive portal),
        // а реальная попытка запроса с таймаутами надёжнее. Ошибка просто вернёт null.
        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setConnectTimeout(6000);
            conn.setReadTimeout(8000);
            conn.setInstanceFollowRedirects(true);
            conn.setRequestProperty("User-Agent", "GaiHelper/1.0 (Android; offline map tile cache)");
            conn.setRequestProperty("Accept", "image/webp,image/png,image/*;q=0.8,*/*;q=0.5");
            if (conn.getResponseCode() != 200) return null;
            // OSM tile policy blocks return HTTP 200 + image/png with x-blocked header.
            String blocked = conn.getHeaderField("x-blocked");
            if (blocked != null && !blocked.isEmpty()) return null;
            String contentType = conn.getContentType();
            if (contentType == null || !contentType.toLowerCase(Locale.US).startsWith("image/")) return null;
            try (InputStream in = conn.getInputStream()) {
                ByteArrayOutputStream bos = new ByteArrayOutputStream();
                byte[] buf = new byte[8192];
                int n;
                int total = 0;
                while ((n = in.read(buf)) > 0) {
                    total += n;
                    if (total > 2 * 1024 * 1024) return null;
                    bos.write(buf, 0, n);
                }
                return bos.toByteArray();
            }
        } catch (Exception e) {
            return null;
        } finally {
            if (conn != null) conn.disconnect();
        }
    }

    private byte[] downloadRemoteTile(int level, int x, int y) {
        if (!remoteTilesEnabled || remoteTileUrlTemplate.isEmpty()) return null;
        String urlStr = remoteTileUrlTemplate
                .replace("{z}", String.valueOf(level))
                .replace("{x}", String.valueOf(x))
                .replace("{y}", String.valueOf(y));
        return downloadTileUrl(urlStr);
    }

    /**
     * Рисует тайлы целевого уровня, а для каждого из них берёт самый чёткий
     * доступный тайл-предок (если детального тайла нет в офлайн-наборе или он
     * ещё не загрузился). Так вместо растянутого z10 подставляется z16/z15/...,
     * а загрузка запрашивается только для самого детального существующего уровня.
     */
    private boolean drawBestTiles(Canvas canvas, int targetLevel) {
        int drawn = 0;
        double scale = Math.pow(2.0, zoom - targetLevel);
        double cx = lonToX(lon, targetLevel);
        double cy = latToY(lat, targetLevel);
        double halfW = viewportW / (2.0 * scale);
        double halfH = viewportH / (2.0 * scale);
        int minX = (int) Math.floor((cx - halfW) / tileSize);
        int maxX = (int) Math.floor((cx + halfW) / tileSize);
        int minY = (int) Math.floor((cy - halfH) / tileSize);
        int maxY = (int) Math.floor((cy + halfH) / tileSize);
        float tileCss = (float) (tileSize * scale);
        // Не уходим глубже 8 уровней: иначе 256px тайл-предок даст < 1 px на суб-тайл.
        // При overscale выше maxZoom отталкиваемся от maxZoom, чтобы не потерять z10-фолбэк.
        int lowestLevel = Math.max(Math.max(1, minZoom), Math.min(maxZoom, targetLevel) - 8);
        int maxZoomAncestorShift = Math.max(0, targetLevel - maxZoom);
        for (int x = minX; x <= maxX; x++) {
            for (int y = minY; y <= maxY; y++) {
                boolean localDetailedAncestor = false;
                if (targetLevel > maxZoom) {
                    int bx = x >> maxZoomAncestorShift;
                    int by = y >> maxZoomAncestorShift;
                    String bkey = tileKey(maxZoom, bx, by);
                    localDetailedAncestor = tilePaths.containsKey(bkey) || hdTilePaths.containsKey(bkey);
                }
                Bitmap bmp = null;
                int usedLevel = -1, usedX = 0, usedY = 0;
                boolean bundledSlotUsed = false;
                boolean remoteSlotUsed = false;
                for (int level = targetLevel; level >= lowestLevel; level--) {
                    int delta = targetLevel - level;
                    int ax = x >> delta;
                    int ay = y >> delta;
                    String key = tileKey(level, ax, ay);
                    boolean bundledDefined = tilePaths.containsKey(key) || hdTilePaths.containsKey(key);
                    boolean bundled = bundledDefined && !isBundledUnavailable(level, ax, ay);
                    boolean remote = !bundled && isAnyRemoteEligible(level, ax, ay);
                    // Внутри детального локального покрытия (Сургут z17) не подменяем
                    // офлайн @2x-тайл удалённым overscale-тайлом более высокого уровня.
                    if (remote && level > maxZoom && localDetailedAncestor) remote = false;
                    if (!bundled && !remote) continue;
                    if (bundled) {
                        if (!bundledSlotUsed) {
                            bmp = resolveTileBitmap(level, ax, ay);
                            bundledSlotUsed = true;
                        } else {
                            bmp = getCachedTileBitmap(level, ax, ay);
                        }
                    } else {
                        if (!remoteSlotUsed) {
                            bmp = resolveRemoteBitmap(level, ax, ay);
                            // Если уровень недоступен/исчерпал попытки — пробуем более низкий
                            // (например z19 -> z18 -> ... -> map-region z12), а не сдаёмся сразу.
                            if (bmp != null || pendingTiles.contains(remoteTileKey(level, ax, ay))) {
                                remoteSlotUsed = true;
                            }
                        } else {
                            bmp = getCachedRemoteBitmap(level, ax, ay);
                        }
                    }
                    if (bmp != null) {
                        usedLevel = level;
                        usedX = ax;
                        usedY = ay;
                        break;
                    }
                }
                if (bmp == null) continue;
                int delta = targetLevel - usedLevel;
                int factor = 1 << delta;
                int bw = bmp.getWidth();
                int bh = bmp.getHeight();
                int subX = x - (usedX << delta);
                int subY = y - (usedY << delta);
                tileSrc.set(
                        subX * bw / factor,
                        subY * bh / factor,
                        (subX + 1) * bw / factor,
                        (subY + 1) * bh / factor);
                float left = (float) ((x * (double) tileSize - cx) * scale + viewportW / 2.0);
                float top = (float) ((y * (double) tileSize - cy) * scale + viewportH / 2.0);
                tileDst.set(left, top, left + tileCss, top + tileCss);
                canvas.drawBitmap(bmp, tileSrc, tileDst, tilePaint);
                drawn++;
            }
        }
        prefetchAround(targetLevel, minX, maxX, minY, maxY);
        return drawn > 0;
    }

    /** Заранее подгружает кольцо тайлов вокруг видимой области (плавный пан/зум). */
    private void prefetchAround(int targetLevel, int minX, int maxX, int minY, int maxY) {
        long now = System.currentTimeMillis();
        if (now - lastPrefetchAt < 450L) return;
        lastPrefetchAt = now;
        int n = 1 << targetLevel;
        int x0 = Math.max(0, minX - 1);
        int x1 = Math.min(n - 1, maxX + 1);
        int y0 = Math.max(0, minY - 1);
        int y1 = Math.min(n - 1, maxY + 1);
        for (int x = x0; x <= x1; x++) {
            for (int y = y0; y <= y1; y++) {
                if (x >= minX && x <= maxX && y >= minY && y <= maxY) continue;
                try {
                    if (hasRequestableTile(targetLevel, x, y)) {
                        resolveTileBitmap(targetLevel, x, y);
                    } else if (isAnyRemoteEligible(targetLevel, x, y)) {
                        resolveRemoteBitmap(targetLevel, x, y);
                    }
                } catch (Exception ignored) {
                }
            }
        }
    }

    private void drawMap(Canvas canvas) {
        if (!hasCoverage) return;
        // Обзорный слой z8 — только для малых зумов (z < 9). При z >= 9 под тайлами
        // его не рисуем, иначе при загрузке/зуме/пане он просвечивает и накладывается
        // на детальную карту. Если детальных тайлов ещё нет совсем — показываем обзор
        // как временную заглушку до первой отрисовки тайлов.
        if (zoom < 9f) {
            boolean overviewDrawn = drawOverview(canvas);
            if (!overviewDrawn) drawBestTiles(canvas, 10);
            return;
        }
        boolean anyTile = drawBestTiles(canvas, currentTargetLevel());
        if (!anyTile) drawOverview(canvas);
    }

    private boolean isMarkerOnScreen() {
        if (Double.isNaN(markerLat) || Double.isNaN(markerLon) || viewportW <= 0f || viewportH <= 0f) return false;
        double mx = lonToX(markerLon, zoom) - lonToX(lon, zoom) + viewportW / 2.0;
        double my = latToY(markerLat, zoom) - latToY(lat, zoom) + viewportH / 2.0;
        float margin = 14f;
        return mx >= -margin && mx <= viewportW + margin && my >= -margin && my <= viewportH + margin;
    }

    private void drawMarker(Canvas canvas) {
        if (Double.isNaN(markerLat) || Double.isNaN(markerLon)) return;
        if (!isInsideCoverage(markerLat, markerLon)) return;
        double mxD = lonToX(markerLon, zoom) - lonToX(lon, zoom) + viewportW / 2.0;
        double myD = latToY(markerLat, zoom) - latToY(lat, zoom) + viewportH / 2.0;
        float mx = (float) mxD;
        float my = (float) myD;
        float margin = 14f;
        if (mx < -margin || mx > viewportW + margin || my < -margin || my > viewportH + margin) return;

        // внешний пульсирующий ореол (статичный, чтобы не гонять перерисовку карты)
        markerPaint.setStyle(Paint.Style.FILL);
        markerPaint.setColor(Color.argb(90, 56, 189, 248));
        canvas.drawCircle(mx, my, 14f, markerPaint);
        // белая окантовка
        markerPaint.setColor(Color.WHITE);
        canvas.drawCircle(mx, my, 9f, markerPaint);
        // синяя точка
        markerPaint.setColor(dark ? Color.rgb(37, 99, 235) : Color.rgb(29, 78, 216));
        canvas.drawCircle(mx, my, 7f, markerPaint);
        // кольцо
        markerPaint.setStyle(Paint.Style.STROKE);
        markerPaint.setStrokeWidth(2f);
        markerPaint.setColor(Color.rgb(125, 211, 252));
        canvas.drawCircle(mx, my, 9.5f, markerPaint);
        markerPaint.setStyle(Paint.Style.FILL);
    }

    private String currentOverlayText() {
        if (overlayOverride != null && !overlayOverride.isEmpty()) return overlayOverride;
        if (!hasCoverage) return overlayUnavailable;
        if (Double.isNaN(markerLat) || Double.isNaN(markerLon)) return overlayWaiting;
        if (!isInsideCoverage(markerLat, markerLon)) return overlayOutside;
        if (!isMarkerOnScreen()) return overlayOffscreen;
        return "";
    }

    private void drawCard(Canvas canvas, float l, float t, float r, float b, float radius, float alpha) {
        if (r <= l || b <= t) return;
        tmpRect.set(l, t, r, b);
        cardPaint.setColor(colCardBg());
        cardPaint.setAlpha(Math.round(242 * alpha));
        canvas.drawRoundRect(tmpRect, radius, radius, cardPaint);

        borderPaint.setColor(colCardBorder());
        borderPaint.setAlpha(Math.round(255 * alpha));
        borderPaint.setStrokeWidth(1f);
        canvas.drawRoundRect(tmpRect, radius, radius, borderPaint);
    }

    private void drawOverlay(Canvas canvas) {
        String text = currentOverlayText();
        if (text == null || text.isEmpty()) return;
        float maxCardW = viewportW - 72f;
        if (maxCardW < 64f) return;
        overlayTextPaint.setTextSize(11f);
        overlayTextPaint.setTypeface(mediumTypeface);
        overlayTextPaint.setColor(colOverlayText());
        int avail = Math.max(32, (int) Math.floor(maxCardW - 20f));
        StaticLayout layout = StaticLayout.Builder
                .obtain(text, 0, text.length(), overlayTextPaint, avail)
                .setAlignment(Layout.Alignment.ALIGN_NORMAL)
                .setIncludePad(false)
                .setLineSpacing(0f, 1.22f)
                .build();
        float textW = 0f;
        for (int i = 0; i < layout.getLineCount(); i++) {
            textW = Math.max(textW, layout.getLineWidth(i));
        }
        float cardW = Math.min(maxCardW, textW + 20f);
        float cardH = layout.getHeight() + 12f;
        float left = EDGE, top = EDGE;
        drawCard(canvas, left, top, left + cardW, top + cardH, 8f, 1f);
        canvas.save();
        canvas.translate(left + 10f, top + 6f);
        layout.draw(canvas);
        canvas.restore();
    }

    private void getButtonRect(int index, RectF out) {
        float right = viewportW - EDGE;
        float top = EDGE + index * (BUTTON_SIZE + BUTTON_GAP);
        out.set(right - BUTTON_SIZE, top, right, top + BUTTON_SIZE);
    }

    private boolean isButtonDisabled(int index) {
        if (index == 0) return zoom >= maxZoom - 0.001f;
        if (index == 1) return zoom <= minZoom + 0.001f;
        return false;
    }

    private int hitButton(float vx, float vy) {
        for (int i = 0; i < 3; i++) {
            getButtonRect(i, tmpRect);
            if (tmpRect.contains(vx, vy)) return i;
        }
        return -1;
    }

    private void drawButtonIcon(Canvas canvas, int index, RectF r, boolean disabled) {
        float cx = r.centerX();
        float cy = r.centerY();
        float alpha = disabled ? 0.4f : 1f;
        int color = colAccent();
        iconPaint.setColor(Color.argb(Math.round(255 * alpha), Color.red(color), Color.green(color), Color.blue(color)));
        iconPaint.setStyle(Paint.Style.STROKE);
        iconPaint.setStrokeWidth(2f);
        if (index == 0 || index == 1) {
            canvas.drawLine(cx - 5f, cy, cx + 5f, cy, iconPaint);
            if (index == 0) canvas.drawLine(cx, cy - 5f, cx, cy + 5f, iconPaint);
        } else {
            // location-crosshairs
            canvas.drawCircle(cx, cy, 5.4f, iconPaint);
            canvas.drawLine(cx, cy - 9.5f, cx, cy - 6.6f, iconPaint);
            canvas.drawLine(cx, cy + 6.6f, cx, cy + 9.5f, iconPaint);
            canvas.drawLine(cx - 9.5f, cy, cx - 6.6f, cy, iconPaint);
            canvas.drawLine(cx + 6.6f, cy, cx + 9.5f, cy, iconPaint);
            iconPaint.setStyle(Paint.Style.FILL);
            canvas.drawCircle(cx, cy, 1.4f, iconPaint);
        }
        iconPaint.setStyle(Paint.Style.STROKE);
    }

    private String formatNumber(float value) {
        if (Math.abs(value - Math.rint(value)) < 0.001f) return String.valueOf((long) Math.rint(value));
        return String.format(Locale.US, "%.1f", value).replace('.', ',');
    }

    private void drawControls(Canvas canvas) {
        // Кнопки справа сверху
        for (int i = 0; i < 3; i++) {
            getButtonRect(i, tmpRect);
            boolean disabled = isButtonDisabled(i);
            float l = tmpRect.left, t = tmpRect.top, r = tmpRect.right, b = tmpRect.bottom;
            drawCard(canvas, l, t, r, b, 12f, disabled ? 0.4f : 1f);
            getButtonRect(i, tmpRect);
            drawButtonIcon(canvas, i, tmpRect, disabled);
        }

        textPaint.setTypeface(boldTypeface);
        textPaint.setTextSize(10f);
        textPaint.setColor(colAccent());
        Paint.FontMetrics fm = textPaint.getFontMetrics();
        float textH = fm.descent - fm.ascent;

        // Масштабная линейка слева снизу
        double mpp = 156543.03392 * Math.cos(Math.toRadians(lat)) / Math.pow(2.0, zoom);
        float[] nice = {1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000};
        float dist = 1f;
        for (float n : nice) {
            if (n / mpp <= 96.0) dist = n;
        }
        float px = (float) Math.max(18.0, Math.min(110.0, dist / mpp));
        String scaleText = dist >= 1000f
                ? scaleKmTemplate.replace("{value}", formatNumber(dist / 1000f))
                : scaleMTemplate.replace("{value}", formatNumber(dist));
        float scaleTextW = textPaint.measureText(scaleText);
        float innerW = Math.max(px, scaleTextW);
        float scaleW = innerW + 16f;
        float scaleH = 4f + 6f + 2f + textH + 4f;
        float sLeft = EDGE;
        float sBottom = viewportH - EDGE;
        float sTop = sBottom - scaleH;
        drawCard(canvas, sLeft, sTop, sLeft + scaleW, sBottom, 8f, 1f);
        float lineLeft = sLeft + 8f;
        float lineTop = sTop + 4f;
        linePaint.setColor(colAccent());
        canvas.drawLine(lineLeft, lineTop, lineLeft + px, lineTop, linePaint);
        canvas.drawLine(lineLeft, lineTop, lineLeft, lineTop + 6f, linePaint);
        canvas.drawLine(lineLeft + px, lineTop, lineLeft + px, lineTop + 6f, linePaint);
        float scaleBaseline = lineTop + 6f + 2f - fm.ascent;
        canvas.drawText(scaleText, lineLeft, scaleBaseline, textPaint);

        // Подпись зума/масштаба справа снизу
        String mppText = mpp < 10.0
                ? String.format(Locale.US, "%.2f", mpp).replace('.', ',')
                : String.valueOf(Math.round(mpp));
        String zoomText = zoomLabelTemplate
                .replace("{z}", String.valueOf(Math.round(zoom)))
                .replace("{mpp}", mppText);
        float zoomTextW = textPaint.measureText(zoomText);
        float zW = zoomTextW + 16f;
        float zH = textH + 8f;
        float zRight = viewportW - EDGE;
        float zBottom = viewportH - EDGE;
        float zLeft = zRight - zW;
        float zTop = zBottom - zH;
        drawCard(canvas, zLeft, zTop, zRight, zBottom, 8f, 1f);
        float zBaseline = zTop + 4f - fm.ascent;
        canvas.drawText(zoomText, zLeft + 8f, zBaseline, textPaint);
    }

    private int colCardBg() {
        return dark ? Color.argb(242, 15, 23, 42) : Color.argb(242, 255, 255, 255);
    }

    private int colCardBorder() {
        return dark ? Color.rgb(51, 65, 85) : Color.rgb(219, 234, 254);
    }

    private int colAccent() {
        return dark ? Color.rgb(125, 211, 252) : Color.rgb(29, 78, 216);
    }

    private int colOverlayText() {
        return dark ? Color.rgb(186, 230, 253) : Color.rgb(30, 58, 138);
    }

    private int colBackground() {
        return dark ? Color.rgb(2, 6, 23) : Color.rgb(239, 246, 255);
    }

    @Override
    protected void onDraw(Canvas canvas) {
        if (viewportW <= 0f || viewportH <= 0f) return;
        canvas.save();
        canvas.scale(density, density);
        canvas.translate(offsetX, offsetY);

        // Карта + маркер (обрезаем по границам вьюпорта)
        canvas.save();
        canvas.clipRect(0f, 0f, viewportW, viewportH);
        bgPaint.setColor(colBackground());
        canvas.drawRect(0f, 0f, viewportW, viewportH, bgPaint);
        drawMap(canvas);
        drawMarker(canvas);
        canvas.restore();

        drawOverlay(canvas);
        drawControls(canvas);
        canvas.restore();
    }

    // ------------------------------------------------------------------
    // Жесты и кнопки
    // ------------------------------------------------------------------
    private void activateButton(int index) {
        if (isButtonDisabled(index)) return;
        if (index == 0) {
            float target = (float) Math.floor(zoom + 0.0001f) + 1f;
            animateZoomTo(target, viewportW / 2f, viewportH / 2f, false, true);
        } else if (index == 1) {
            float target = (float) Math.ceil(zoom - 0.0001f) - 1f;
            animateZoomTo(target, viewportW / 2f, viewportH / 2f, false, true);
        } else {
            if (listener != null) listener.onLocateRequested();
        }
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
        if (!hasCoverage || viewportW <= 0f || viewportH <= 0f) return false;
        float localX = event.getX() / density;
        float localY = event.getY() / density;
        float vx = localX - offsetX;
        float vy = localY - offsetY;
        int action = event.getActionMasked();

        if (action == MotionEvent.ACTION_DOWN) {
            int btn = hitButton(vx, vy);
            activeButton = btn;
            if (btn >= 0) {
                activeButtonDownX = localX;
                activeButtonDownY = localY;
                return true;
            }
            cancelAnimators();
            if (flingActive) {
                scroller.abortAnimation();
                flingActive = false;
                dispatchState(true, false);
            }
            scaleJustEnded = false;
            gestureHadMove = false;
        } else if (activeButton >= 0) {
            if (action == MotionEvent.ACTION_UP) {
                int btn = activeButton;
                activeButton = -1;
                if (btn == hitButton(vx, vy) && Math.hypot(localX - activeButtonDownX, localY - activeButtonDownY) <= 24f) {
                    activateButton(btn);
                }
            } else if (action == MotionEvent.ACTION_CANCEL) {
                activeButton = -1;
            }
            return true;
        }

        scaleDetector.onTouchEvent(event);
        gestureDetector.onTouchEvent(event);

        if (action == MotionEvent.ACTION_UP || action == MotionEvent.ACTION_CANCEL) {
            if (!flingActive && !scaling && !scaleJustEnded && gestureHadMove) {
                dispatchState(true, false);
            }
            gestureHadMove = false;
            if (action == MotionEvent.ACTION_CANCEL) scaleJustEnded = false;
        }
        return true;
    }

    @Override
    public void computeScroll() {
        if (!flingActive) return;
        if (scroller.computeScrollOffset()) {
            int cx = scroller.getCurrX();
            int cy = scroller.getCurrY();
            float dx = (cx - flingLastX) / density;
            float dy = (cy - flingLastY) / density;
            flingLastX = cx;
            flingLastY = cy;
            if (dx != 0f || dy != 0f) {
                boolean moved = panBy(dx, dy);
                if (!moved) {
                    scroller.abortAnimation();
                    flingActive = false;
                    dispatchState(true, false);
                    return;
                }
            }
            postInvalidateOnAnimation();
        } else {
            flingActive = false;
            dispatchState(true, false);
        }
    }

    private class GestureListener extends GestureDetector.SimpleOnGestureListener {
        @Override
        public boolean onDown(MotionEvent e) {
            return true;
        }

        @Override
        public boolean onScroll(MotionEvent e1, MotionEvent e2, float distanceX, float distanceY) {
            if (scaling || scaleDetector.isInProgress()) return false;
            if (e2 != null && e2.getPointerCount() > 1) return false;
            gestureHadMove = true;
            panBy(-distanceX / density, -distanceY / density);
            return true;
        }

        @Override
        public boolean onFling(MotionEvent e1, MotionEvent e2, float velocityX, float velocityY) {
            if (scaling || scaleDetector.isInProgress()) return false;
            if (Math.hypot(velocityX, velocityY) < 180f) return false;
            cancelAnimators();
            scroller.fling(0, 0, Math.round(velocityX), Math.round(velocityY), -1000000, 1000000, -1000000, 1000000);
            flingLastX = 0;
            flingLastY = 0;
            flingActive = true;
            gestureHadMove = false;
            postInvalidateOnAnimation();
            return true;
        }

        @Override
        public boolean onDoubleTap(MotionEvent e) {
            float localX = e.getX() / density;
            float localY = e.getY() / density;
            float vx = localX - offsetX;
            float vy = localY - offsetY;
            float target = (float) Math.floor(zoom + 0.0001f) + 1f;
            animateZoomTo(target, vx, vy, true, true);
            return true;
        }
    }

    private class ScaleListener extends ScaleGestureDetector.SimpleOnScaleGestureListener {
        @Override
        public boolean onScaleBegin(ScaleGestureDetector detector) {
            cancelAnimators();
            if (flingActive) {
                scroller.abortAnimation();
                flingActive = false;
            }
            scaling = true;
            scaleJustEnded = false;
            return true;
        }

        @Override
        public boolean onScale(ScaleGestureDetector detector) {
            float factor = detector.getScaleFactor();
            if (!isFinite(factor) || factor <= 0f) return true;
            float oldZ = zoom;
            float newZ = clampZoom(oldZ + (float) (Math.log(factor) / Math.log(2.0)));
            if (Math.abs(newZ - oldZ) < 0.0001f) return true;
            float fx = detector.getFocusX() / density - offsetX;
            float fy = detector.getFocusY() / density - offsetY;
            double anchorLon = xToLon(lonToX(lon, oldZ) + (fx - viewportW / 2f), oldZ);
            double anchorLat = yToLat(latToY(lat, oldZ) + (fy - viewportH / 2f), oldZ);
            applyZoomAround(newZ, fx, fy, anchorLat, anchorLon);
            invalidate();
            return true;
        }

        @Override
        public void onScaleEnd(ScaleGestureDetector detector) {
            scaling = false;
            scaleJustEnded = true;
            dispatchState(true, true);
        }
    }

    // ------------------------------------------------------------------
    // Освобождение ресурсов
    // ------------------------------------------------------------------
    public void destroy() {
        destroyed = true;
        cancelAnimations();
        cancelMarkerAnimator();
        tileExecutor.shutdownNow();
        remoteExecutor.shutdownNow();
        mainHandler.removeCallbacksAndMessages(null);
        tileCache.evictAll();
        if (overviewBitmap != null) {
            overviewBitmap.recycle();
            overviewBitmap = null;
        }
        tilePaths.clear();
        hdTilePaths.clear();
        tileSets.clear();
        levelBounds.clear();
        remoteRetryAfter.clear();
        failedTileRetryAfter.clear();
    }
}
