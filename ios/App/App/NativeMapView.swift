import UIKit
import CoreGraphics
import ImageIO

private final class MapDataBox: @unchecked Sendable {
    var data: Data?
}

protocol NativeMapViewListener: AnyObject {
    func nativeMapStateChanged(lat: Double, lon: Double, zoom: Float, panned: Bool, zoomed: Bool)
    func nativeMapLocateRequested()
    func nativeMapError(_ message: String)
}

/**
 * Полностью нативная карта (iOS UIView + Core Graphics): рисует офлайн-тайлы из бандла
 * (public/assets/map, Сургут + 250 км), поддерживает панорамирование, щипок, инерцию,
 * двойной тап, кнопки зума/локации, маркер GPS, масштабную линейку и подписи в стиле страницы.
 *
 * Реализация повторяет поведение Android-класса NativeMapView.java.
 */
final class NativeMapView: UIView {

    private struct TileRange {
        var xMin: Int
        var xMax: Int
        var yMin: Int
        var yMax: Int
    }

    private struct TileSet {
        var template: String
        var hdTemplate: String?
        var ranges: [Int: TileRange]
    }

    private struct LevelBounds {
        var xMin: Int
        var yMin: Int
        var xMax: Int
        var yMax: Int
    }

    private enum MapError: LocalizedError {
        case message(String)

        var errorDescription: String? {
            switch self {
            case .message(let text):
                return text
            }
        }
    }

    private static let buttonSize: CGFloat = 36
    private static let buttonGap: CGFloat = 4
    private static let edge: CGFloat = 8

    weak var listener: NativeMapViewListener?

    // ---- Метаданные карты ----
    private var hasCoverage = false
    private var covNorth = 64.168107
    private var covSouth = 58.813742
    private var covWest = 67.5
    private var covEast = 78.75
    private var minZoom = 8
    private var maxZoom = 17
    private var defaultZoom = 11
    private var tileSize = 256
    private var overviewZoom = 8
    private var overviewWidth = 2048
    private var overviewHeight = 2048
    private var overviewAsset = "public/assets/map/surgut-250km-googlelike@2x.webp"
    private var tileSets: [TileSet] = []
    private var tilePaths: [String: String] = [:]
    private var hdTilePaths: [String: String] = [:]
    private var levelBounds: [Int: LevelBounds] = [:]
    private var remoteTilesEnabled = false
    private var remoteTileUrlTemplate = ""
    private var remoteSources: [(template: String, restyle: Bool)] = []
    private var remoteMinZoom = 11
    private var remoteMaxZoom = 17
    // Пакет детальных тайлов региона из map-region/ на GitHub
    private var regionManifestUrl = ""
    private var regionManifestFallbackUrl = ""
    private let regionLock = NSLock()
    private var regionLoaded = false
    private var regionTileTemplate = ""
    private var regionMinZoom = 11
    private var regionMaxZoom = 17
    private var regionRanges: [Int: TileRange] = [:]
    private var lastPrefetchTime: CFTimeInterval = 0
    private var remoteRetryAfter: [String: TimeInterval] = [:]
    private let remoteTileDir: URL = {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        return base.appendingPathComponent("GaiMapTilesV5", isDirectory: true)
    }()
    // Ограничение дискового кэша удалённых тайлов: как в SW (6000 файлов), плюс лимит по объёму.
    private static let remoteTileCacheMaxFiles = 6000
    private static let remoteTileCacheMaxBytes: Int64 = 300 * 1024 * 1024
    private static let remoteTileTrimInterval = 64
    // Google-подобная палитра для удалённых тайлов: OSM Carto (tile.openstreetmap.de)
    // перекрашивается на устройстве в палитру локальных тайлов OpenFreeMap Bright.
    private static let remoteStyleSrc: [Int] = [
        0xF2EFE9, 0xAAD3DF, 0xADD19E, 0xC9E1BF, 0xCDEBB0, 0xC8FACC, 0xC8D7AB, 0xAEDFA3,
        0xE0DFDF, 0xDDDDDD, 0xEBDBE8, 0xFFD6D1, 0xF2DAD9, 0xD9D0C9, 0xB8B8B8,
        0xE892A2, 0xDC2A67, 0xF9B29C, 0xC84E2F, 0xFCD6A4, 0xA06B00, 0xF7FABF, 0x707D05, 0x8F8F8F,
        0xBBBBBB, 0xF0CA00, 0xFFFFFF, 0x999999, 0xAAAAAA, 0x787878, 0x666666, 0x444444,
        0x222222, 0x000000, 0x777777, 0x8D618B, 0x845283, 0xA37DA1, 0x888888,
        0xFF5555, 0xD40000, 0xAC39AC
    ]
    private static let remoteStyleDst: [Int] = [
        0xF6F5F5, 0x90DAEE, 0xC9EFD7, 0xD6F0E2, 0xC9EFD7, 0xC9EFD7, 0xC9EFD7, 0xC9EFD7,
        0xF4F1EC, 0xF4F1EC, 0xF4F1EC, 0xF4F1EC, 0xF4F1EC, 0xE9E7E2, 0xDFDDD8,
        0xFCD68A, 0xD9C58F, 0xFDE293, 0xD9C58F, 0xFFFFFF, 0xD4DDE5, 0xFFFFFF, 0xD4DDE5, 0xD4DDE5,
        0xD4DDE5, 0xFDE293, 0xFFFFFF, 0xC9C4BB, 0xC9C4BB, 0x80868B, 0x5F6368, 0x5F6368,
        0x202124, 0x202124, 0x5F6368, 0xB9B4AB, 0xB9B4AB, 0xB9B4AB, 0xC9C4BB,
        0xE0A0A0, 0xC96B6B, 0xB9A0C9
    ]
    private static let remoteStyleRadius2 = 120.0 * 120.0
    private let remoteTileCacheLock = NSLock()
    private var remoteTileWritesUntilTrim = 1

    // ---- Состояние вида ----
    private var lat = 61.25
    private var lon = 73.43
    private var zoom: Float = 11
    private var offsetX: CGFloat = 0 // CSS pt: смещение полного вьюпорта относительно видимого view
    private var offsetY: CGFloat = 0
    private var viewportW: CGFloat = 0 // CSS pt
    private var viewportH: CGFloat = 0
    private var roundCorners = true

    // ---- UI-состояние ----
    private var markerLat = Double.nan
    private var markerLon = Double.nan
    private var dark = false
    private var scaleMTemplate = "{value} м"
    private var scaleKmTemplate = "{value} км"
    private var zoomLabelTemplate = "z{z} • {mpp} м/пкс"
    private var overlayWaiting = ""
    private var overlayOutside = ""
    private var overlayOffscreen = ""
    private var overlayUnavailable = ""
    private var overlayOverride = ""

    // ---- Ресурсы и кэш тайлов ----
    private let tileCache = NSCache<NSString, UIImage>()
    private var pendingTiles = Set<String>()
    // Временный бан на повторную загрузку битого/недоступного тайла (а не навсегда).
    private var failedTileRetryAfter: [String: TimeInterval] = [:]
    private let tileQueue = DispatchQueue(label: "NativeMapTiles", qos: .userInitiated, attributes: .concurrent)
    private var overviewImage: UIImage?
    private var overviewRequested = false
    private var overviewFailed = false
    private var destroyed = false

    // ---- Жесты ----
    private var activeTouches: [UITouch: CGPoint] = [:]
    private var lastPanPoint: CGPoint?
    private var tapStartPoint: CGPoint = .zero
    private var touchStartTime: CFTimeInterval = 0
    private var lastMoveTime: CFTimeInterval = 0
    private var velocityX: CGFloat = 0
    private var velocityY: CGFloat = 0
    private var tapMoved = false
    private var gestureHadMove = false
    private var scaling = false
    private var scaleJustEnded = false
    private var pinchLastDistance: CGFloat = 0
    private var activeButton = -1
    private var activeButtonDown: CGPoint = .zero
    private var lastTapTime: CFTimeInterval = 0
    private var lastTapPoint: CGPoint = .zero

    // ---- Инерция и анимации ----
    private var flingLink: CADisplayLink?
    private var flingVX: CGFloat = 0
    private var flingVY: CGFloat = 0
    private var flingLastTime: CFTimeInterval = 0

    private var viewAnimLink: CADisplayLink?
    private var viewAnimStartTime: CFTimeInterval = 0
    private var viewAnimStartLat = 0.0
    private var viewAnimStartLon = 0.0
    private var viewAnimStartZoom: Float = 0
    private var viewAnimEndLat = 0.0
    private var viewAnimEndLon = 0.0
    private var viewAnimEndZoom: Float = 0
    private var viewAnimReport = false

    private var zoomAnimLink: CADisplayLink?
    private var zoomAnimStartTime: CFTimeInterval = 0
    private var zoomAnimStartZoom: Float = 0
    private var zoomAnimEndZoom: Float = 0
    private var zoomAnimFocusX: CGFloat = 0
    private var zoomAnimFocusY: CGFloat = 0
    private var zoomAnimAnchorLat = 0.0
    private var zoomAnimAnchorLon = 0.0
    private var zoomAnimPanned = false
    private var zoomAnimZoomed = false

    private var markerAnimLink: CADisplayLink?
    private var markerAnimStartTime: CFTimeInterval = 0
    private var markerAnimStartLat = 0.0
    private var markerAnimStartLon = 0.0
    private var markerAnimEndLat = 0.0
    private var markerAnimEndLon = 0.0

    // ---- Шрифты ----
    private let boldFont = UIFont.systemFont(ofSize: 10, weight: .bold)
    private let mediumFont = UIFont.systemFont(ofSize: 11, weight: .medium)

    // ------------------------------------------------------------------
    // Инициализация
    // ------------------------------------------------------------------
    override init(frame: CGRect) {
        super.init(frame: frame)
        backgroundColor = .clear
        isOpaque = false
        isUserInteractionEnabled = true
        isMultipleTouchEnabled = true
        contentMode = .redraw
        accessibilityLabel = "Карта: Сургут и район +250 км"
        tileCache.totalCostLimit = 48 * 1024 * 1024
        tileCache.countLimit = 600
        layer.cornerRadius = 12
        layer.masksToBounds = true
        NotificationCenter.default.addObserver(
            self,
            selector: #selector(handleWillResignActive),
            name: UIApplication.willResignActiveNotification,
            object: nil
        )
    }

    required init?(coder: NSCoder) {
        fatalError("init(coder:) has not been implemented")
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        flingLink?.invalidate()
        viewAnimLink?.invalidate()
        zoomAnimLink?.invalidate()
        markerAnimLink?.invalidate()
    }

    @objc private func handleWillResignActive() {
        cancelAnimations()
    }

    // ------------------------------------------------------------------
    // Конфигурация из map-meta.json (передаётся из JS)
    // ------------------------------------------------------------------
    func configure(meta: [String: Any]) throws {
        guard let cov = meta["coverage"] as? [String: Any] else {
            throw MapError.message("coverage missing")
        }
        guard let n = Self.number(cov["north_lat"]),
              let s = Self.number(cov["south_lat"]),
              let w = Self.number(cov["west_lon"]),
              let e = Self.number(cov["east_lon"]) else {
            throw MapError.message("coverage invalid")
        }
        if !(e > w) || !(n > s) {
            throw MapError.message("coverage invalid")
        }
        covNorth = n
        covSouth = s
        covWest = w
        covEast = e
        hasCoverage = true

        if let scale = meta["scale"] as? [String: Any] {
            overviewZoom = Self.intValue(scale["zoom"]) ?? 8
        }
        overviewWidth = Self.intValue(meta["width_px"]) ?? 2048
        overviewHeight = Self.intValue(meta["height_px"]) ?? 2048
        var file = meta["file"] as? String ?? "surgut-250km-googlelike@2x.webp"
        if file.isEmpty { file = "surgut-250km-googlelike@2x.webp" }
        overviewAsset = toAssetPath("assets/map/" + file)
        if let hdFile = meta["file_2x"] as? String, !hdFile.isEmpty {
            let hdOverview = toAssetPath("assets/map/" + hdFile)
            if assetFileExists(hdOverview) { overviewAsset = hdOverview }
        }

        tileSets.removeAll()
        tilePaths.removeAll()
        hdTilePaths.removeAll()
        levelBounds.removeAll()
        remoteTilesEnabled = false
        remoteTileUrlTemplate = ""
        remoteSources.removeAll()
        remoteMinZoom = 11
        remoteMaxZoom = 17
        regionManifestUrl = ""
        regionManifestFallbackUrl = ""
        regionLock.lock()
        regionLoaded = false
        regionTileTemplate = ""
        regionMinZoom = 11
        regionMaxZoom = 17
        regionRanges.removeAll()
        regionLock.unlock()
        remoteRetryAfter.removeAll()
        failedTileRetryAfter.removeAll()

        if let tiles = meta["tiles"] as? [String: Any] {
            minZoom = max(1, Self.intValue(tiles["min_zoom"]) ?? 8)
            maxZoom = max(minZoom, min(20, Self.intValue(tiles["max_zoom"]) ?? 17))
            defaultZoom = max(minZoom, min(maxZoom, Self.intValue(tiles["default_zoom"]) ?? 11))
            tileSize = max(64, Self.intValue(tiles["tile_size_px"]) ?? 256)
            if let remote = tiles["remote"] as? [String: Any] {
                let enabled = (remote["enabled"] as? Bool) ?? true
                if enabled {
                    if let urls = remote["urls"] as? [Any] {
                        for item in urls {
                            if let url = item as? String, !url.isEmpty {
                                remoteSources.append((url, true))
                            } else if let obj = item as? [String: Any],
                                      let url = obj["url"] as? String, !url.isEmpty {
                                let restyle = ((obj["restyle"] as? Bool) ?? true)
                                    && ((obj["restyled_on_device"] as? Bool) ?? true)
                                remoteSources.append((url, restyle))
                            }
                        }
                    }
                    if remoteSources.isEmpty, let url = remote["url"] as? String, !url.isEmpty {
                        remoteSources.append((url, (remote["restyled_on_device"] as? Bool) ?? true))
                    }
                    if let first = remoteSources.first {
                        remoteTilesEnabled = true
                        remoteTileUrlTemplate = first.template
                        remoteMinZoom = max(minZoom, Self.intValue(remote["min_zoom"]) ?? 11)
                        // Разрешаем overscale-уровни (до z19) для чёткости на плотных экранах вне локальных @2x-тайлов.
                        remoteMaxZoom = min(19, max(remoteMinZoom, (Self.intValue(remote["max_zoom"]) ?? maxZoom) + 2))
                    }
                }
            }
            if let regionRemote = tiles["remote_region"] as? [String: Any] {
                let enabled = (regionRemote["enabled"] as? Bool) ?? true
                if enabled, let manifest = regionRemote["manifest_url"] as? String, !manifest.isEmpty {
                    regionManifestUrl = manifest
                    if let fallbacks = regionRemote["fallback_manifest_urls"] as? [Any],
                       let first = fallbacks.first as? String {
                        regionManifestFallbackUrl = first
                    }
                }
            }
            if let sets = tiles["offline_sets"] as? [Any] {
                for item in sets {
                    guard let setObj = item as? [String: Any] else { continue }
                    guard let path = setObj["path"] as? String, !path.isEmpty else { continue }
                    var ranges: [Int: TileRange] = [:]
                    if let rawRanges = setObj["ranges"] as? [String: Any] {
                        for (key, value) in rawRanges {
                            guard let z = Int(key), let range = value as? [String: Any] else { continue }
                            let xMin = Self.intValue(range["xMin"]) ?? 0
                            let xMax = Self.intValue(range["xMax"]) ?? 0
                            let yMin = Self.intValue(range["yMin"]) ?? 0
                            let yMax = Self.intValue(range["yMax"]) ?? 0
                            if xMax >= xMin && yMax >= yMin {
                                ranges[z] = TileRange(xMin: xMin, xMax: xMax, yMin: yMin, yMax: yMax)
                            }
                        }
                    }
                    if !ranges.isEmpty {
                        let baseTemplate = toAssetPath(path)
                        var hdTemplate: String? = nil
                        if let hdPath = setObj["path_2x"] as? String, !hdPath.isEmpty {
                            let candidate = toAssetPath(hdPath)
                            if assetDirExists(candidate) { hdTemplate = candidate }
                        }
                        if hdTemplate == nil, let candidate = deriveHdTemplate(baseTemplate), assetDirExists(candidate) {
                            hdTemplate = candidate
                        }
                        tileSets.append(TileSet(template: baseTemplate, hdTemplate: hdTemplate, ranges: ranges))
                    }
                }
            }
        }
        buildTilePaths()
        zoom = clampZoom(zoom)
        clampCurrentCenter()
        if !regionManifestUrl.isEmpty {
            loadRegionManifest(primary: regionManifestUrl, fallback: regionManifestFallbackUrl)
        }
        setNeedsDisplay()
    }

    private static func fetchRegionManifestJson(_ urlString: String) -> [String: Any]? {
        guard let url = URL(string: urlString) else { return nil }
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 8)
        request.setValue("GaiHelper/1.0 (iOS; map-region manifest)", forHTTPHeaderField: "User-Agent")
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        let sem = DispatchSemaphore(value: 0)
        let box = MapDataBox()
        URLSession.shared.dataTask(with: request) { data, response, _ in
            defer { sem.signal() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200,
                  let data = data, !data.isEmpty, data.count < 1024 * 1024 else { return }
            box.data = data
        }.resume()
        _ = sem.wait(timeout: .now() + 10)
        guard let data = box.data,
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return obj
    }

    private func loadRegionManifest(primary: String, fallback: String) {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self = self else { return }
            var used = primary
            var manifest = Self.fetchRegionManifestJson(primary)
            if manifest == nil && !fallback.isEmpty {
                used = fallback
                manifest = Self.fetchRegionManifestJson(fallback)
            }
            guard let manifest = manifest else { return }
            let rawTiles = (manifest["tiles"] as? [Any])?.compactMap { $0 as? String } ?? []
            var template = rawTiles.first ?? (manifest["tile"] as? String) ?? ""
            if template.isEmpty { return }
            if let base = URL(string: used), let abs = URL(string: template, relativeTo: base) {
                template = abs.absoluteString
            }
            guard let rawRanges = manifest["ranges"] as? [String: Any] else { return }
            var ranges: [Int: TileRange] = [:]
            var minZ = 99
            var maxZ = 0
            for (key, value) in rawRanges {
                guard let z = Int(key), let range = value as? [String: Any] else { continue }
                let xMin = Self.intValue(range["xMin"]) ?? 0
                let xMax = Self.intValue(range["xMax"]) ?? 0
                let yMin = Self.intValue(range["yMin"]) ?? 0
                let yMax = Self.intValue(range["yMax"]) ?? 0
                if xMax >= xMin && yMax >= yMin {
                    ranges[z] = TileRange(xMin: xMin, xMax: xMax, yMin: yMin, yMax: yMax)
                    minZ = min(minZ, z)
                    maxZ = max(maxZ, z)
                }
            }
            if ranges.isEmpty { return }
            let declaredMin = Self.intValue(manifest["min_zoom"]) ?? minZ
            let declaredMax = Self.intValue(manifest["max_zoom"]) ?? maxZ
            DispatchQueue.main.async {
                guard !self.destroyed else { return }
                self.regionLock.lock()
                self.regionTileTemplate = template
                self.regionMinZoom = max(self.minZoom, declaredMin)
                self.regionMaxZoom = min(self.maxZoom, max(self.regionMinZoom, declaredMax))
                self.regionRanges = ranges
                self.regionLoaded = true
                self.regionLock.unlock()
                self.setNeedsDisplay()
            }
        }
    }

    private func toAssetPath(_ raw: String?) -> String {
        var p = (raw ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        while p.hasPrefix("./") { p.removeFirst(2) }
        p = p.replacingOccurrences(of: "\\", with: "/")
        if p.hasPrefix("/") { p.removeFirst() }
        if !p.hasPrefix("public/") { p = "public/" + p }
        return p
    }

    /// Шаблон чётких @2x-тайлов (512px WebP): tiles/... -> tiles@2x/... .webp.
    private func deriveHdTemplate(_ baseTemplate: String) -> String? {
        guard let idx = baseTemplate.range(of: "/tiles/") else { return nil }
        var hd = baseTemplate.replacingCharacters(in: idx, with: "/tiles@2x/")
        if let dot = hd.lastIndex(of: "."), let slash = hd.lastIndex(of: "/"), dot > slash {
            hd = String(hd[..<dot]) + ".webp"
        }
        return hd
    }

    private func assetURL(_ path: String) -> URL? {
        guard let resourceURL = Bundle.main.resourceURL else { return nil }
        var clean = path
        while clean.hasPrefix("/") { clean.removeFirst() }
        return resourceURL.appendingPathComponent(clean)
    }

    private func assetFileExists(_ path: String) -> Bool {
        guard let url = assetURL(path) else { return false }
        return FileManager.default.fileExists(atPath: url.path)
    }

    private func assetDirExists(_ template: String) -> Bool {
        guard let brace = template.range(of: "{z}") else { return false }
        var dir = String(template[..<brace.lowerBound])
        while dir.hasSuffix("/") { dir.removeLast() }
        guard let url = assetURL(dir) else { return false }
        let items = (try? FileManager.default.contentsOfDirectory(atPath: url.path)) ?? []
        return !items.isEmpty
    }

    private func buildTilePaths() {
        for set in tileSets {
            for (z, range) in set.ranges {
                for x in range.xMin...range.xMax {
                    for y in range.yMin...range.yMax {
                        let path = set.template
                            .replacingOccurrences(of: "{z}", with: String(z))
                            .replacingOccurrences(of: "{x}", with: String(x))
                            .replacingOccurrences(of: "{y}", with: String(y))
                        let key = tileKey(z, x, y)
                        tilePaths[key] = path
                        if let hdTemplate = set.hdTemplate {
                            hdTilePaths[key] = hdTemplate
                                .replacingOccurrences(of: "{z}", with: String(z))
                                .replacingOccurrences(of: "{x}", with: String(x))
                                .replacingOccurrences(of: "{y}", with: String(y))
                        }
                    }
                }
                if var bounds = levelBounds[z] {
                    bounds.xMin = min(bounds.xMin, range.xMin)
                    bounds.yMin = min(bounds.yMin, range.yMin)
                    bounds.xMax = max(bounds.xMax, range.xMax)
                    bounds.yMax = max(bounds.yMax, range.yMax)
                    levelBounds[z] = bounds
                } else {
                    levelBounds[z] = LevelBounds(
                        xMin: range.xMin,
                        yMin: range.yMin,
                        xMax: range.xMax,
                        yMax: range.yMax
                    )
                }
            }
        }
    }

    private func tileKey(_ z: Int, _ x: Int, _ y: Int) -> String {
        return "\(z)/\(x)/\(y)"
    }

    // ------------------------------------------------------------------
    // Состояние из JS
    // ------------------------------------------------------------------
    func applyUiState(_ data: [String: Any]) {
        if let strings = data["strings"] as? [String: Any] {
            if let value = strings["scaleM"] as? String { scaleMTemplate = value }
            if let value = strings["scaleKm"] as? String { scaleKmTemplate = value }
            if let value = strings["zoomLabel"] as? String { zoomLabelTemplate = value }
            if let value = strings["overlayWaiting"] as? String { overlayWaiting = value }
            if let value = strings["overlayOutside"] as? String { overlayOutside = value }
            if let value = strings["overlayMarkerOffscreen"] as? String { overlayOffscreen = value }
            if let value = strings["overlayUnavailable"] as? String { overlayUnavailable = value }
        }
        overlayOverride = data["overlayOverride"] as? String ?? ""
        dark = Self.boolValue(data["dark"])

        if let marker = data["marker"] as? [String: Any] {
            let mla = Self.number(marker["lat"]) ?? Double.nan
            let mlo = Self.number(marker["lon"]) ?? Double.nan
            if mla.isFinite && mlo.isFinite {
                setMarkerTarget(mla, mlo)
            } else {
                cancelMarkerAnimation()
                markerLat = Double.nan
                markerLon = Double.nan
            }
        } else {
            cancelMarkerAnimation()
            markerLat = Double.nan
            markerLon = Double.nan
        }
        setNeedsDisplay()
    }

    private func cancelMarkerAnimation() {
        markerAnimLink?.invalidate()
        markerAnimLink = nil
    }

    private func setMarkerTarget(_ mla: Double, _ mlo: Double) {
        if !mla.isFinite || !mlo.isFinite {
            cancelMarkerAnimation()
            markerLat = Double.nan
            markerLon = Double.nan
            return
        }
        if !markerLat.isFinite || !markerLon.isFinite {
            cancelMarkerAnimation()
            markerLat = mla
            markerLon = mlo
            return
        }
        if abs(mla - markerLat) < 1e-9 && abs(mlo - markerLon) < 1e-9 { return }
        if abs(mla - markerLat) > 2.0 || abs(mlo - markerLon) > 2.0 {
            cancelMarkerAnimation()
            markerLat = mla
            markerLon = mlo
            return
        }
        cancelMarkerAnimation()
        markerAnimStartLat = markerLat
        markerAnimStartLon = markerLon
        markerAnimEndLat = mla
        markerAnimEndLon = mlo
        markerAnimStartTime = CACurrentMediaTime()
        let link = CADisplayLink(target: self, selector: #selector(stepMarkerAnimation(_:)))
        markerAnimLink = link
        link.add(to: .main, forMode: .common)
        stepMarkerAnimation(link)
    }

    @objc private func stepMarkerAnimation(_ link: CADisplayLink) {
        let elapsed = CACurrentMediaTime() - markerAnimStartTime
        let raw = min(1.0, max(0.0, elapsed / 0.35))
        let t = (1.0 - cos(raw * Double.pi)) / 2.0
        markerLat = markerAnimStartLat + (markerAnimEndLat - markerAnimStartLat) * t
        markerLon = markerAnimStartLon + (markerAnimEndLon - markerAnimStartLon) * t
        setNeedsDisplay()
        if raw >= 1.0 {
            link.invalidate()
            if markerAnimLink === link { markerAnimLink = nil }
            markerLat = markerAnimEndLat
            markerLon = markerAnimEndLon
            setNeedsDisplay()
        }
    }

    func setViewFromJs(_ data: [String: Any]) {
        var nlat = lat
        var nlon = lon
        if let value = Self.number(data["lat"]), value.isFinite { nlat = value }
        if let value = Self.number(data["lon"]), value.isFinite { nlon = value }
        var nzoom: Float? = nil
        if let raw = data["zoom"], !(raw is NSNull), let value = Self.number(raw), value.isFinite {
            nzoom = Float(value)
        }
        let animate = Self.boolValue(data["animate"])
        setViewInternal(nlat: nlat, nlon: nlon, nzoom: nzoom, animate: animate, report: true)
    }

    func setViewFromJson(_ data: [String: Any], animate: Bool = false, report: Bool = false) {
        var nlat = lat
        var nlon = lon
        if let value = Self.number(data["lat"]), value.isFinite { nlat = value }
        if let value = Self.number(data["lon"]), value.isFinite { nlon = value }
        var nzoom: Float? = nil
        if let raw = data["zoom"], !(raw is NSNull), let value = Self.number(raw), value.isFinite {
            nzoom = Float(value)
        }
        setViewInternal(nlat: nlat, nlon: nlon, nzoom: nzoom, animate: animate, report: report)
    }

    func getLat() -> Double { lat }
    func getLon() -> Double { lon }
    func getZoom() -> Float { zoom }

    func setViewport(offX: CGFloat, offY: CGFloat, vpW: CGFloat, vpH: CGFloat, round: Bool) {
        let changed = offsetX != offX || offsetY != offY || viewportW != vpW || viewportH != vpH || roundCorners != round
        offsetX = offX
        offsetY = offY
        viewportW = vpW
        viewportH = vpH
        if roundCorners != round {
            roundCorners = round
        }
        if changed {
            if viewportW > 0 && viewportH > 0 { clampCurrentCenter() }
            setNeedsDisplay()
        }
    }

    // Скругляем только те углы обрезанного view, которые совпадают с углами
    // HTML-рамки #mapWrap: при прокрутке карта не выходит за скруглённую рамку.
    func setCornerFrame(top: Bool, right: Bool, bottom: Bool, left: Bool) {
        var mask: CACornerMask = []
        if top && left { mask.insert(.layerMinXMinYCorner) }
        if top && right { mask.insert(.layerMaxXMinYCorner) }
        if bottom && right { mask.insert(.layerMaxXMaxYCorner) }
        if bottom && left { mask.insert(.layerMinXMaxYCorner) }
        layer.cornerRadius = mask.isEmpty ? 0 : 12
        layer.maskedCorners = mask
        layer.masksToBounds = true
    }

    func cancelAnimations() {
        cancelAnimators()
        if flingLink != nil {
            flingLink?.invalidate()
            flingLink = nil
            flingVX = 0
            flingVY = 0
        }
    }

    // ------------------------------------------------------------------
    // Математика Web Mercator
    // ------------------------------------------------------------------
    private func worldSize(_ z: Float) -> Double {
        return Double(tileSize) * pow(2.0, Double(z))
    }

    private func lonToX(_ lonValue: Double, _ z: Float) -> Double {
        return ((lonValue + 180.0) / 360.0) * worldSize(z)
    }

    private func latToY(_ latValue: Double, _ z: Float) -> Double {
        let clamped = max(-85.05112878, min(85.05112878, latValue))
        let rad = clamped * Double.pi / 180.0
        let yNorm = (1.0 - log(tan(rad) + 1.0 / cos(rad)) / Double.pi) / 2.0
        return yNorm * worldSize(z)
    }

    private func xToLon(_ x: Double, _ z: Float) -> Double {
        return (x / worldSize(z)) * 360.0 - 180.0
    }

    private func yToLat(_ y: Double, _ z: Float) -> Double {
        let n = Double.pi - (2.0 * Double.pi * y) / worldSize(z)
        return atan(sinh(n)) * 180.0 / Double.pi
    }

    private func clampZoom(_ z: Float) -> Float {
        if z.isNaN || z.isInfinite { return Float(defaultZoom) }
        return max(Float(minZoom), min(Float(maxZoom), z))
    }

    private func isInsideCoverage(_ la: Double, _ lo: Double) -> Bool {
        return hasCoverage && la.isFinite && lo.isFinite
            && la <= covNorth && la >= covSouth && lo >= covWest && lo <= covEast
    }

    private func clampCenter(nlat: Double, nlon: Double, z: Float) -> (lat: Double, lon: Double) {
        var nLa = nlat
        var nLo = nlon
        if !nLa.isFinite { nLa = lat }
        if !nLo.isFinite { nLo = lon }
        if !hasCoverage { return (nLa, nLo) }
        let westX = lonToX(covWest, z)
        let eastX = lonToX(covEast, z)
        let northY = latToY(covNorth, z)
        let southY = latToY(covSouth, z)
        let cx = lonToX(nLo, z)
        let cy = latToY(nLa, z)
        let w = Double(viewportW)
        let h = Double(viewportH)
        var nx = cx
        var ny = cy
        if w > 0 {
            if eastX - westX <= w {
                nx = (westX + eastX) / 2.0
            } else {
                nx = min(eastX - w / 2.0, max(westX + w / 2.0, cx))
            }
        } else {
            nx = min(eastX, max(westX, cx))
        }
        if h > 0 {
            if southY - northY <= h {
                ny = (northY + southY) / 2.0
            } else {
                ny = min(southY - h / 2.0, max(northY + h / 2.0, cy))
            }
        } else {
            ny = min(southY, max(northY, cy))
        }
        return (yToLat(ny, z), xToLon(nx, z))
    }

    private func clampCurrentCenter() {
        let c = clampCenter(nlat: lat, nlon: lon, z: zoom)
        lat = c.lat
        lon = c.lon
    }

    // ------------------------------------------------------------------
    // Программное изменение вида / анимации
    // ------------------------------------------------------------------
    private func cancelAnimators() {
        if viewAnimLink != nil {
            viewAnimLink?.invalidate()
            viewAnimLink = nil
        }
        if zoomAnimLink != nil {
            zoomAnimLink?.invalidate()
            zoomAnimLink = nil
        }
    }

    private func setViewInternal(nlat: Double, nlon: Double, nzoom: Float?, animate: Bool, report: Bool) {
        cancelAnimators()
        let endZoom = nzoom != nil ? clampZoom(nzoom!) : zoom
        var endLat = nlat
        var endLon = nlon
        if !endLat.isFinite || !endLon.isFinite {
            endLat = lat
            endLon = lon
        }
        let endCenter = clampCenter(nlat: endLat, nlon: endLon, z: endZoom)
        let eLat = endCenter.lat
        let eLon = endCenter.lon
        let eZoom = endZoom
        if !animate || bounds.width == 0 {
            zoom = eZoom
            lat = eLat
            lon = eLon
            setNeedsDisplay()
            if report { dispatchState(panned: false, zoomed: false) }
            return
        }
        let sLat = lat
        let sLon = lon
        let sZoom = zoom
        if abs(sLat - eLat) < 1e-9 && abs(sLon - eLon) < 1e-9 && abs(sZoom - eZoom) < 1e-4 {
            setNeedsDisplay()
            if report { dispatchState(panned: false, zoomed: false) }
            return
        }
        viewAnimStartLat = sLat
        viewAnimStartLon = sLon
        viewAnimStartZoom = sZoom
        viewAnimEndLat = eLat
        viewAnimEndLon = eLon
        viewAnimEndZoom = eZoom
        viewAnimReport = report
        viewAnimStartTime = CACurrentMediaTime()
        let link = CADisplayLink(target: self, selector: #selector(stepViewAnimation(_:)))
        viewAnimLink = link
        link.add(to: .main, forMode: .common)
        stepViewAnimation(link)
    }

    @objc private func stepViewAnimation(_ link: CADisplayLink) {
        let elapsed = CACurrentMediaTime() - viewAnimStartTime
        let raw = min(1.0, max(0.0, elapsed / 0.35))
        let t = (1.0 - cos(raw * Double.pi)) / 2.0
        let z = clampZoom(Float(Double(viewAnimStartZoom) + Double(viewAnimEndZoom - viewAnimStartZoom) * t))
        let la = viewAnimStartLat + (viewAnimEndLat - viewAnimStartLat) * t
        let lo = viewAnimStartLon + (viewAnimEndLon - viewAnimStartLon) * t
        let c = clampCenter(nlat: la, nlon: lo, z: z)
        zoom = z
        lat = c.lat
        lon = c.lon
        setNeedsDisplay()
        if raw >= 1.0 {
            link.invalidate()
            if viewAnimLink === link { viewAnimLink = nil }
            zoom = viewAnimEndZoom
            lat = viewAnimEndLat
            lon = viewAnimEndLon
            setNeedsDisplay()
            if viewAnimReport { dispatchState(panned: false, zoomed: false) }
        }
    }

    private func applyZoomAround(nz: Float, focusVx: CGFloat, focusVy: CGFloat, anchorLat: Double, anchorLon: Double) {
        let nx = lonToX(anchorLon, nz) - (Double(focusVx) - Double(viewportW) / 2.0)
        let ny = latToY(anchorLat, nz) - (Double(focusVy) - Double(viewportH) / 2.0)
        let c = clampCenter(nlat: yToLat(ny, nz), nlon: xToLon(nx, nz), z: nz)
        zoom = nz
        lat = c.lat
        lon = c.lon
    }

    private func animateZoomTo(_ target: Float, focusVx: CGFloat, focusVy: CGFloat, panned: Bool, zoomed: Bool) {
        cancelAnimators()
        let endZoom = clampZoom(target)
        if abs(endZoom - zoom) < 0.0005 {
            dispatchState(panned: panned, zoomed: zoomed)
            return
        }
        let startZoom = zoom
        let anchorLon = xToLon(lonToX(lon, startZoom) + (Double(focusVx) - Double(viewportW) / 2.0), startZoom)
        let anchorLat = yToLat(latToY(lat, startZoom) + (Double(focusVy) - Double(viewportH) / 2.0), startZoom)
        zoomAnimStartZoom = startZoom
        zoomAnimEndZoom = endZoom
        zoomAnimFocusX = focusVx
        zoomAnimFocusY = focusVy
        zoomAnimAnchorLat = anchorLat
        zoomAnimAnchorLon = anchorLon
        zoomAnimPanned = panned
        zoomAnimZoomed = zoomed
        zoomAnimStartTime = CACurrentMediaTime()
        let link = CADisplayLink(target: self, selector: #selector(stepZoomAnimation(_:)))
        zoomAnimLink = link
        link.add(to: .main, forMode: .common)
        stepZoomAnimation(link)
    }

    @objc private func stepZoomAnimation(_ link: CADisplayLink) {
        let elapsed = CACurrentMediaTime() - zoomAnimStartTime
        let raw = min(1.0, max(0.0, elapsed / 0.18))
        let t = (1.0 - cos(raw * Double.pi)) / 2.0
        let z = clampZoom(Float(Double(zoomAnimStartZoom) + Double(zoomAnimEndZoom - zoomAnimStartZoom) * t))
        applyZoomAround(
            nz: z,
            focusVx: zoomAnimFocusX,
            focusVy: zoomAnimFocusY,
            anchorLat: zoomAnimAnchorLat,
            anchorLon: zoomAnimAnchorLon
        )
        setNeedsDisplay()
        if raw >= 1.0 {
            link.invalidate()
            if zoomAnimLink === link { zoomAnimLink = nil }
            applyZoomAround(
                nz: zoomAnimEndZoom,
                focusVx: zoomAnimFocusX,
                focusVy: zoomAnimFocusY,
                anchorLat: zoomAnimAnchorLat,
                anchorLon: zoomAnimAnchorLon
            )
            setNeedsDisplay()
            dispatchState(panned: zoomAnimPanned, zoomed: zoomAnimZoomed)
        }
    }

    @discardableResult
    private func panBy(_ dxCss: CGFloat, _ dyCss: CGFloat) -> Bool {
        if !hasCoverage { return false }
        let oldLat = lat
        let oldLon = lon
        let cx = lonToX(lon, zoom) - Double(dxCss)
        let cy = latToY(lat, zoom) - Double(dyCss)
        let c = clampCenter(nlat: yToLat(cy, zoom), nlon: xToLon(cx, zoom), z: zoom)
        lat = c.lat
        lon = c.lon
        setNeedsDisplay()
        return abs(lat - oldLat) > 1e-12 || abs(lon - oldLon) > 1e-12
    }

    private func dispatchState(panned: Bool, zoomed: Bool) {
        listener?.nativeMapStateChanged(lat: lat, lon: lon, zoom: zoom, panned: panned, zoomed: zoomed)
    }

    // ------------------------------------------------------------------
    // Кэш и загрузка тайлов
    // ------------------------------------------------------------------
    private static func decodeImage(_ path: String) -> UIImage? {
        guard let resourceURL = Bundle.main.resourceURL else { return nil }
        var clean = path
        while clean.hasPrefix("/") { clean.removeFirst() }
        let url = resourceURL.appendingPathComponent(clean)
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return nil }
        let options = [kCGImageSourceShouldCacheImmediately: true] as CFDictionary
        guard let cgImage = CGImageSourceCreateImageAtIndex(source, 0, options) else { return nil }
        return UIImage(cgImage: cgImage)
    }

    private func imageCost(_ image: UIImage) -> Int {
        let pixels = Int(image.size.width * image.scale * image.size.height * image.scale)
        return max(1, pixels * 4)
    }

    private func isTileFailed(_ path: String) -> Bool {
        guard let until = failedTileRetryAfter[path] else { return false }
        if CACurrentMediaTime() >= until {
            failedTileRetryAfter.removeValue(forKey: path)
            return false
        }
        return true
    }

    private func markTileFailed(_ path: String) {
        failedTileRetryAfter[path] = CACurrentMediaTime() + 5.0
    }

    private func requestTile(_ path: String) {
        if pendingTiles.contains(path) || isTileFailed(path) { return }
        pendingTiles.insert(path)
        tileQueue.async { [weak self] in
            let image = Self.decodeImage(path)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.pendingTiles.remove(path)
                if self.destroyed { return }
                if let image = image {
                    self.failedTileRetryAfter.removeValue(forKey: path)
                    self.tileCache.setObject(image, forKey: path as NSString, cost: self.imageCost(image))
                } else {
                    self.markTileFailed(path)
                }
                self.setNeedsDisplay()
            }
        }
    }

    private func getTileImage(_ path: String) -> UIImage? {
        if isTileFailed(path) { return nil }
        if let cached = tileCache.object(forKey: path as NSString) { return cached }
        requestTile(path)
        return nil
    }

    /// Возвращает самый чёткий доступный тайл: @2x (512px) если уже загружен,
    /// иначе сразу рисует обычный 256px и параллельно догружает @2x.
    private func resolveTileImage(_ level: Int, _ x: Int, _ y: Int) -> UIImage? {
        let key = tileKey(level, x, y)
        if let hdPath = hdTilePaths[key], !isTileFailed(hdPath) {
            if let hd = tileCache.object(forKey: hdPath as NSString) { return hd }
            requestTile(hdPath)
        }
        if let path = tilePaths[key] { return getTileImage(path) }
        return nil
    }

    private func getCachedTileImage(_ level: Int, _ x: Int, _ y: Int) -> UIImage? {
        let key = tileKey(level, x, y)
        if let hdPath = hdTilePaths[key], let hd = tileCache.object(forKey: hdPath as NSString) { return hd }
        if let path = tilePaths[key] { return tileCache.object(forKey: path as NSString) }
        return nil
    }

    private func requestOverview() {
        if overviewImage != nil || overviewRequested || overviewFailed { return }
        overviewRequested = true
        let path = overviewAsset
        tileQueue.async { [weak self] in
            let image = Self.decodeImage(path)
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.overviewRequested = false
                if self.destroyed { return }
                if let image = image {
                    self.overviewImage = image
                } else {
                    self.overviewFailed = true
                }
                self.setNeedsDisplay()
            }
        }
    }

    // ------------------------------------------------------------------
    // Отрисовка
    // ------------------------------------------------------------------
    private func drawOverview(_ ctx: CGContext) -> Bool {
        guard let overview = overviewImage else {
            requestOverview()
            return false
        }
        let scale = pow(2.0, Double(zoom - Float(overviewZoom)))
        let leftWorld = lonToX(covWest, zoom)
        let topWorld = latToY(covNorth, zoom)
        let centerX = lonToX(lon, zoom)
        let centerY = latToY(lat, zoom)
        let left = CGFloat(leftWorld - centerX + Double(viewportW) / 2.0)
        let top = CGFloat(topWorld - centerY + Double(viewportH) / 2.0)
        let w = CGFloat(Double(overviewWidth) * scale)
        let h = CGFloat(Double(overviewHeight) * scale)
        if w <= 0 || h <= 0 { return false }
        // Рисуем только видимую часть обзора: на больших зумах это защищает от
        // гигантского масштабирования и от пустого кадра, пока грузятся тайлы.
        let visL = max(CGFloat(0), left)
        let visT = max(CGFloat(0), top)
        let visR = min(viewportW, left + w)
        let visB = min(viewportH, top + h)
        if visR <= visL || visB <= visT { return true }
        guard let cg = overview.cgImage else { return false }
        let bw = cg.width
        let bh = cg.height
        if bw <= 0 || bh <= 0 { return false }
        let sx0d = Double((visL - left) / w) * Double(bw)
        let sx1d = Double((visR - left) / w) * Double(bw)
        let sy0d = Double((visT - top) / h) * Double(bh)
        let sy1d = Double((visB - top) / h) * Double(bh)
        let sx0 = max(0, min(bw - 1, Int(floor(sx0d))))
        let sy0 = max(0, min(bh - 1, Int(floor(sy0d))))
        let sx1 = max(sx0 + 1, min(bw, Int(ceil(sx1d))))
        let sy1 = max(sy0 + 1, min(bh, Int(ceil(sy1d))))
        if sx1 <= sx0 || sy1 <= sy0 { return true }
        let scaleX = w / CGFloat(bw)
        let scaleY = h / CGFloat(bh)
        let crop = CGRect(x: sx0, y: sy0, width: sx1 - sx0, height: sy1 - sy0)
        guard let cropped = cg.cropping(to: crop) else { return false }
        let dst = CGRect(
            x: left + CGFloat(sx0) * scaleX,
            y: top + CGFloat(sy0) * scaleY,
            width: CGFloat(sx1 - sx0) * scaleX,
            height: CGFloat(sy1 - sy0) * scaleY
        )
        UIImage(cgImage: cropped, scale: overview.scale, orientation: overview.imageOrientation).draw(in: dst)
        return true
    }

    private func hasRequestableTile(_ level: Int, _ x: Int, _ y: Int) -> Bool {
        let key = tileKey(level, x, y)
        if let hdPath = hdTilePaths[key], !isTileFailed(hdPath) { return true }
        if let path = tilePaths[key], !isTileFailed(path) { return true }
        return false
    }

    private func isRemoteEligible(_ level: Int, _ x: Int, _ y: Int) -> Bool {
        guard remoteTilesEnabled, level >= remoteMinZoom, level <= remoteMaxZoom else { return false }
        let n = 1 << level
        return x >= 0 && y >= 0 && x < n && y < n
    }

    private func isRegionEligible(_ level: Int, _ x: Int, _ y: Int) -> Bool {
        regionLock.lock()
        defer { regionLock.unlock() }
        guard regionLoaded, level >= regionMinZoom, level <= regionMaxZoom else { return false }
        let n = 1 << level
        if x < 0 || y < 0 || x >= n || y >= n { return false }
        guard let tr = regionRanges[level] else { return false }
        return x >= tr.xMin && x <= tr.xMax && y >= tr.yMin && y <= tr.yMax
    }

    private func isAnyRemoteEligible(_ level: Int, _ x: Int, _ y: Int) -> Bool {
        return isRegionEligible(level, x, y) || isRemoteEligible(level, x, y)
    }

    private func regionTileUrlString(_ level: Int, _ x: Int, _ y: Int) -> String? {
        regionLock.lock()
        defer { regionLock.unlock() }
        guard regionLoaded, !regionTileTemplate.isEmpty else { return nil }
        return regionTileTemplate
            .replacingOccurrences(of: "{z}", with: String(level))
            .replacingOccurrences(of: "{x}", with: String(x))
            .replacingOccurrences(of: "{y}", with: String(y))
    }

    private func remoteTileKey(_ level: Int, _ x: Int, _ y: Int) -> String {
        return "remote:\(level)/\(x)/\(y)"
    }

    /// Очищает кэш тайлов в памяти (вызывать на главном потоке).
    func clearTileCache() {
        tileCache.removeAllObjects()
        remoteRetryAfter.removeAll()
        failedTileRetryAfter.removeAll()
        setNeedsDisplay()
    }

    /// Удаляет дисковый кэш тайлов карты (текущий и legacy-каталоги).
    static func clearDiskTileCache() {
        let fm = FileManager.default
        let base = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? URL(fileURLWithPath: NSTemporaryDirectory())
        for name in ["GaiMapTilesV5", "GaiMapTilesV4", "GaiMapTilesV3"] {
            let dir = base.appendingPathComponent(name, isDirectory: true)
            try? fm.removeItem(at: dir)
        }
    }

    private func remoteTileFile(_ level: Int, _ x: Int, _ y: Int) -> URL {
        return remoteTileDir
            .appendingPathComponent(String(level), isDirectory: true)
            .appendingPathComponent(String(x), isDirectory: true)
            .appendingPathComponent("\(y).png", isDirectory: false)
    }

    private func hasRequestableRemote(_ level: Int, _ x: Int, _ y: Int) -> Bool {
        guard isAnyRemoteEligible(level, x, y) else { return false }
        if let retry = remoteRetryAfter[remoteTileKey(level, x, y)], CACurrentMediaTime() < retry { return false }
        return true
    }

    private func getCachedRemoteImage(_ level: Int, _ x: Int, _ y: Int) -> UIImage? {
        return tileCache.object(forKey: remoteTileKey(level, x, y) as NSString)
    }

    private func resolveRemoteImage(_ level: Int, _ x: Int, _ y: Int) -> UIImage? {
        let key = remoteTileKey(level, x, y)
        if let cached = tileCache.object(forKey: key as NSString) { return cached }
        if !hasRequestableRemote(level, x, y) { return nil }
        requestRemoteTile(level, x, y)
        return nil
    }

    private func maybeTrimRemoteTileCache() {
        remoteTileCacheLock.lock()
        defer { remoteTileCacheLock.unlock() }
        remoteTileWritesUntilTrim -= 1
        if remoteTileWritesUntilTrim > 0 { return }
        remoteTileWritesUntilTrim = Self.remoteTileTrimInterval
        let fm = FileManager.default
        let keys: Set<URLResourceKey> = [.isRegularFileKey, .fileSizeKey, .contentModificationDateKey]
        guard let enumerator = fm.enumerator(at: remoteTileDir, includingPropertiesForKeys: Array(keys), options: [.skipsHiddenFiles]) else { return }
        var entries: [(url: URL, size: Int64, date: Date)] = []
        var totalBytes: Int64 = 0
        for case let url as URL in enumerator {
            guard url.pathExtension.lowercased() == "png",
                  let values = try? url.resourceValues(forKeys: keys),
                  values.isRegularFile == true else { continue }
            let size = Int64(values.fileSize ?? 0)
            totalBytes += size
            entries.append((url, size, values.contentModificationDate ?? Date.distantPast))
        }
        var count = entries.count
        if count <= Self.remoteTileCacheMaxFiles && totalBytes <= Self.remoteTileCacheMaxBytes { return }
        entries.sort { $0.date < $1.date }
        for entry in entries {
            if count <= Self.remoteTileCacheMaxFiles && totalBytes <= Self.remoteTileCacheMaxBytes { break }
            if (try? fm.removeItem(at: entry.url)) != nil {
                count -= 1
                totalBytes -= entry.size
            }
        }
    }

    private static func fetchRemoteTileData(_ url: URL) -> Data? {
        // Не полагаемся на reachability (VPN/Private Relay/captive portal часто дают
        // ложное «нет сети»): пробуем запрос, ошибку обрабатываем по таймауту.
        var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 12)
        request.setValue("GaiHelper/1.0 (iOS; offline map tile cache)", forHTTPHeaderField: "User-Agent")
        request.setValue("image/png,image/*;q=0.8,*/*;q=0.5", forHTTPHeaderField: "Accept")
        let sem = DispatchSemaphore(value: 0)
        let box = MapDataBox()
        URLSession.shared.dataTask(with: request) { data, response, _ in
            defer { sem.signal() }
            guard let http = response as? HTTPURLResponse, http.statusCode == 200 else { return }
            // OSM tile policy blocks return HTTP 200 + image/png with x-blocked header.
            if let blocked = http.value(forHTTPHeaderField: "x-blocked"), !blocked.isEmpty { return }
            guard let mime = http.mimeType, mime.lowercased().hasPrefix("image/") else { return }
            guard let data = data, !data.isEmpty, data.count < 2 * 1024 * 1024 else { return }
            box.data = data
        }.resume()
        _ = sem.wait(timeout: .now() + 15)
        return box.data
    }

    /// Перекрашивает цвет OSM Carto в Google-подобную палитру: обратно-взвешенная
    /// интерполяция по опорным цветам (p=8), как в Android-версии.
    private static func restyleRemoteRgb(_ rgb: Int, _ memo: inout [Int: Int]) -> Int {
        if let cached = memo[rgb] { return cached }
        let r = (rgb >> 16) & 0xFF
        let g = (rgb >> 8) & 0xFF
        let b = rgb & 0xFF
        var numR = 0.0, numG = 0.0, numB = 0.0, den = 0.0
        var bestDist = Int.max
        var bestRgb = rgb
        for i in 0..<remoteStyleSrc.count {
            let s = remoteStyleSrc[i]
            let dr = r - ((s >> 16) & 0xFF)
            let dg = g - ((s >> 8) & 0xFF)
            let db = b - (s & 0xFF)
            let d2 = dr * dr + dg * dg + db * db
            if d2 == 0 {
                let exact = remoteStyleDst[i]
                memo[rgb] = exact
                return exact
            }
            if d2 < bestDist {
                bestDist = d2
                bestRgb = remoteStyleDst[i]
            }
            if Double(d2) > remoteStyleRadius2 { continue }
            let inv = 1.0 / Double(d2)
            let w = inv * inv * inv * inv
            let t = remoteStyleDst[i]
            numR += w * Double((t >> 16) & 0xFF)
            numG += w * Double((t >> 8) & 0xFF)
            numB += w * Double(t & 0xFF)
            den += w
        }
        let out: Int
        if den <= 0.0 {
            out = bestRgb
        } else {
            let nr = max(0, min(255, Int((numR / den).rounded())))
            let ng = max(0, min(255, Int((numG / den).rounded())))
            let nb = max(0, min(255, Int((numB / den).rounded())))
            out = (nr << 16) | (ng << 8) | nb
        }
        memo[rgb] = out
        return out
    }

    private static func restyleRemoteImage(_ image: UIImage) -> UIImage? {
        guard let cg = image.cgImage else { return nil }
        let w = cg.width
        let h = cg.height
        if w <= 0 || h <= 0 { return image }
        let bytesPerRow = w * 4
        let colorSpace = CGColorSpaceCreateDeviceRGB()
        let bitmapInfo = CGImageAlphaInfo.premultipliedLast.rawValue | CGBitmapInfo.byteOrder32Big.rawValue
        var pixels = [UInt8](repeating: 0, count: h * bytesPerRow)
        var outImage: UIImage?
        pixels.withUnsafeMutableBytes { buffer in
            guard let base = buffer.baseAddress,
                  let ctx = CGContext(data: base, width: w, height: h, bitsPerComponent: 8,
                                      bytesPerRow: bytesPerRow, space: colorSpace, bitmapInfo: bitmapInfo) else {
                return
            }
            ctx.draw(cg, in: CGRect(x: 0, y: 0, width: w, height: h))
            let bytes = base.assumingMemoryBound(to: UInt8.self)
            var memo = [Int: Int]()
            var i = 0
            let count = w * h * 4
            while i < count {
                let rgb = (Int(bytes[i]) << 16) | (Int(bytes[i + 1]) << 8) | Int(bytes[i + 2])
                let mapped = restyleRemoteRgb(rgb, &memo)
                bytes[i] = UInt8((mapped >> 16) & 0xFF)
                bytes[i + 1] = UInt8((mapped >> 8) & 0xFF)
                bytes[i + 2] = UInt8(mapped & 0xFF)
                i += 4
            }
            if let outCg = ctx.makeImage() {
                outImage = UIImage(cgImage: outCg, scale: image.scale, orientation: image.orientation)
            }
        }
        return outImage
    }

    private func requestRemoteTile(_ level: Int, _ x: Int, _ y: Int) {
        let key = remoteTileKey(level, x, y)
        if pendingTiles.contains(key) || !isAnyRemoteEligible(level, x, y) { return }
        if let retry = remoteRetryAfter[key], CACurrentMediaTime() < retry { return }
        pendingTiles.insert(key)
        let file = remoteTileFile(level, x, y)
        let legacyUrlString = remoteTileUrlTemplate
            .replacingOccurrences(of: "{z}", with: String(level))
            .replacingOccurrences(of: "{x}", with: String(x))
            .replacingOccurrences(of: "{y}", with: String(y))
        let regionUrlString = isRegionEligible(level, x, y) ? regionTileUrlString(level, x, y) : nil
        let legacySources = remoteSources
        tileQueue.async { [weak self] in
            var image: UIImage? = nil
            let fm = FileManager.default
            if fm.fileExists(atPath: file.path), let diskImage = UIImage(contentsOfFile: file.path) {
                image = diskImage
                // Продлеваем жизнь часто используемого тайла в дисковом кэше.
                try? fm.setAttributes([.modificationDate: Date()], ofItemAtPath: file.path)
            } else {
                var data: Data? = nil
                var needRestyle = true
                if let ru = regionUrlString, let url = URL(string: ru), let d = Self.fetchRemoteTileData(url) {
                    data = d
                    needRestyle = false
                }
                if data == nil {
                    for src in legacySources {
                        let legacy = src.template
                            .replacingOccurrences(of: "{z}", with: String(level))
                            .replacingOccurrences(of: "{x}", with: String(x))
                            .replacingOccurrences(of: "{y}", with: String(y))
                        if let url = URL(string: legacy), let d = Self.fetchRemoteTileData(url) {
                            data = d
                            needRestyle = src.restyle
                            break
                        }
                    }
                }
                if data == nil, let url = URL(string: legacyUrlString), let d = Self.fetchRemoteTileData(url) {
                    data = d
                    needRestyle = true
                }
                if let data = data, let decoded = UIImage(data: data) {
                    let finalImage = needRestyle ? (Self.restyleRemoteImage(decoded) ?? decoded) : decoded
                    let dir = file.deletingLastPathComponent()
                    try? fm.createDirectory(at: dir, withIntermediateDirectories: true)
                    if let png = finalImage.pngData() {
                        try? png.write(to: file, options: .atomic)
                        self?.maybeTrimRemoteTileCache()
                    }
                    image = finalImage
                }
            }
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.pendingTiles.remove(key)
                if self.destroyed { return }
                if let image = image {
                    self.remoteRetryAfter.removeValue(forKey: key)
                    self.tileCache.setObject(image, forKey: key as NSString, cost: self.imageCost(image))
                } else {
                    let delay: TimeInterval = 15
                    self.remoteRetryAfter[key] = CACurrentMediaTime() + delay
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                        guard let self = self, !self.destroyed else { return }
                        self.setNeedsDisplay()
                    }
                }
                self.setNeedsDisplay()
            }
        }
    }

    /// Рисует тайлы целевого уровня, а для каждого из них берёт самый чёткий
    /// доступный тайл-предок (если детального тайла нет в офлайн-наборе или он
    /// ещё не загрузился). Так вместо растянутого z10 подставляется z16/z15/...,
    /// а загрузка запрашивается только для самого детального существующего уровня.
    @discardableResult
    private func drawBestTiles(_ targetLevel: Int) -> Bool {
        var drawn = 0
        let scale = pow(2.0, Double(zoom - Float(targetLevel)))
        let cx = lonToX(lon, Float(targetLevel))
        let cy = latToY(lat, Float(targetLevel))
        let halfW = Double(viewportW) / (2.0 * scale)
        let halfH = Double(viewportH) / (2.0 * scale)
        let minX = Int(floor((cx - halfW) / Double(tileSize)))
        let maxX = Int(floor((cx + halfW) / Double(tileSize)))
        let minY = Int(floor((cy - halfH) / Double(tileSize)))
        let maxY = Int(floor((cy + halfH) / Double(tileSize)))
        if minX > maxX || minY > maxY { return false }
        let tileCss = CGFloat(Double(tileSize) * scale)
        // Не уходим глубже 8 уровней: иначе 256px тайл-предок даст < 1 px на суб-тайл.
        // При overscale выше maxZoom отталкиваемся от maxZoom, чтобы не потерять z10-фолбэк.
        let lowestLevel = max(max(1, minZoom), min(maxZoom, targetLevel) - 8)
        let maxZoomAncestorShift = max(0, targetLevel - maxZoom)
        for x in minX...maxX {
            for y in minY...maxY {
                var localDetailedAncestor = false
                if targetLevel > maxZoom {
                    let bx = x >> maxZoomAncestorShift
                    let by = y >> maxZoomAncestorShift
                    let bkey = tileKey(maxZoom, bx, by)
                    localDetailedAncestor = tilePaths[bkey] != nil || hdTilePaths[bkey] != nil
                }
                var image: UIImage?
                var usedLevel = -1
                var usedX = 0
                var usedY = 0
                var bundledSlotUsed = false
                var remoteSlotUsed = false
                for level in stride(from: targetLevel, through: lowestLevel, by: -1) {
                    let delta = targetLevel - level
                    let ax = x >> delta
                    let ay = y >> delta
                    let key = tileKey(level, ax, ay)
                    let bundledDefined = tilePaths[key] != nil || hdTilePaths[key] != nil
                    var remote = !bundledDefined && isAnyRemoteEligible(level, ax, ay)
                    // Внутри детального локального покрытия (Сургут z17) не подменяем
                    // офлайн @2x-тайл удалённым overscale-тайлом более высокого уровня.
                    if remote && level > maxZoom && localDetailedAncestor { remote = false }
                    if !bundledDefined && !remote { continue }
                    if bundledDefined {
                        if !bundledSlotUsed {
                            image = resolveTileImage(level, ax, ay)
                            bundledSlotUsed = true
                        } else {
                            image = getCachedTileImage(level, ax, ay)
                        }
                    } else {
                        if !remoteSlotUsed {
                            image = resolveRemoteImage(level, ax, ay)
                            // Если уровень недоступен/исчерпал попытки — пробуем более низкий
                            // (например z19 -> z18 -> ... -> map-region z12), а не сдаёмся сразу.
                            if image != nil || pendingTiles.contains(remoteTileKey(level, ax, ay)) {
                                remoteSlotUsed = true
                            }
                        } else {
                            image = getCachedRemoteImage(level, ax, ay)
                        }
                    }
                    if image != nil {
                        usedLevel = level
                        usedX = ax
                        usedY = ay
                        break
                    }
                }
                guard let tile = image else { continue }
                let left = CGFloat((Double(x * tileSize) - cx) * scale + Double(viewportW) / 2.0)
                let top = CGFloat((Double(y * tileSize) - cy) * scale + Double(viewportH) / 2.0)
                let dst = CGRect(x: left, y: top, width: tileCss, height: tileCss)
                let delta = targetLevel - usedLevel
                if delta == 0 {
                    tile.draw(in: dst)
                    drawn += 1
                    continue
                }
                guard let cg = tile.cgImage else { continue }
                let factor = 1 << delta
                let bw = cg.width
                let bh = cg.height
                let subX = x - (usedX << delta)
                let subY = y - (usedY << delta)
                let crop = CGRect(
                    x: subX * bw / factor,
                    y: subY * bh / factor,
                    width: bw / factor,
                    height: bh / factor
                )
                guard let cropped = cg.cropping(to: crop) else { continue }
                UIImage(cgImage: cropped, scale: tile.scale, orientation: tile.imageOrientation).draw(in: dst)
                drawn += 1
            }
        }
        prefetchAround(targetLevel, minX: minX, maxX: maxX, minY: minY, maxY: maxY)
        return drawn > 0
    }

    private func prefetchAround(_ targetLevel: Int, minX: Int, maxX: Int, minY: Int, maxY: Int) {
        let now = CACurrentMediaTime()
        if now - lastPrefetchTime < 0.45 { return }
        lastPrefetchTime = now
        let n = 1 << targetLevel
        let x0 = max(0, minX - 1)
        let x1 = min(n - 1, maxX + 1)
        let y0 = max(0, minY - 1)
        let y1 = min(n - 1, maxY + 1)
        for x in x0...x1 {
            for y in y0...y1 {
                if x >= minX && x <= maxX && y >= minY && y <= maxY { continue }
                if hasRequestableTile(targetLevel, x, y) {
                    _ = resolveTileImage(targetLevel, x, y)
                } else if isAnyRemoteEligible(targetLevel, x, y) {
                    _ = resolveRemoteImage(targetLevel, x, y)
                }
            }
        }
    }

    private func drawMap(_ ctx: CGContext) {
        if !hasCoverage { return }
        // Обзорный слой z8 — только для малых зумов (z < 9). При z >= 9 под тайлами
        // его не рисуем, иначе он просвечивает и накладывается на детальную карту.
        if zoom < 9 {
            let overviewDrawn = drawOverview(ctx)
            if !overviewDrawn { drawBestTiles(10) }
            return
        }
        var targetLevel: Int
        if zoom < 10.5 {
            targetLevel = 10
        } else {
            // округляем вверх для резкости при дробном зуме
            targetLevel = min(maxZoom, max(11, Int(ceil(Double(zoom) - 0.0001))))
        }
        // На плотных экранах берём дополнительные уровни (overscale) — даже выше
        // maxZoom, чтобы удалённые тайлы вне Сургута не растягивались. Для локальных
        // тайлов Сургута drawBestTiles сам подберёт @2x/z17.
        if zoom >= 9.5 {
            let over: Int
            if contentScaleFactor > 2.5 { over = 2 }
            else if contentScaleFactor > 1.25 { over = 1 }
            else { over = 0 }
            targetLevel = min(maxZoom + 2, targetLevel + over)
        }
        let anyTile = drawBestTiles(targetLevel)
        if !anyTile { drawOverview(ctx) }
    }

    private func isMarkerOnScreen() -> Bool {
        if !markerLat.isFinite || !markerLon.isFinite || viewportW <= 0 || viewportH <= 0 { return false }
        let mx = lonToX(markerLon, zoom) - lonToX(lon, zoom) + Double(viewportW) / 2.0
        let my = latToY(markerLat, zoom) - latToY(lat, zoom) + Double(viewportH) / 2.0
        let margin = 14.0
        return mx >= -margin && mx <= Double(viewportW) + margin && my >= -margin && my <= Double(viewportH) + margin
    }

    private func drawMarker() {
        if !markerLat.isFinite || !markerLon.isFinite { return }
        if !isInsideCoverage(markerLat, markerLon) { return }
        let mx = CGFloat(lonToX(markerLon, zoom) - lonToX(lon, zoom) + Double(viewportW) / 2.0)
        let my = CGFloat(latToY(markerLat, zoom) - latToY(lat, zoom) + Double(viewportH) / 2.0)
        let margin: CGFloat = 14
        if mx < -margin || mx > viewportW + margin || my < -margin || my > viewportH + margin { return }

        // внешний статичный ореол
        fillCircle(center: CGPoint(x: mx, y: my), radius: 14, color: UIColor(red: 56.0 / 255.0, green: 189.0 / 255.0, blue: 248.0 / 255.0, alpha: 90.0 / 255.0))
        // белая окантовка
        fillCircle(center: CGPoint(x: mx, y: my), radius: 9, color: .white)
        // синяя точка
        let blue = dark
            ? UIColor(red: 37.0 / 255.0, green: 99.0 / 255.0, blue: 235.0 / 255.0, alpha: 1)
            : UIColor(red: 29.0 / 255.0, green: 78.0 / 255.0, blue: 216.0 / 255.0, alpha: 1)
        fillCircle(center: CGPoint(x: mx, y: my), radius: 7, color: blue)
        // кольцо
        let ring = UIBezierPath(ovalIn: CGRect(x: mx - 9.5, y: my - 9.5, width: 19, height: 19))
        ring.lineWidth = 2
        UIColor(red: 125.0 / 255.0, green: 211.0 / 255.0, blue: 252.0 / 255.0, alpha: 1).setStroke()
        ring.stroke()
    }

    private func fillCircle(center: CGPoint, radius: CGFloat, color: UIColor) {
        let path = UIBezierPath(ovalIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
        color.setFill()
        path.fill()
    }

    private func currentOverlayText() -> String {
        if !overlayOverride.isEmpty { return overlayOverride }
        if !hasCoverage { return overlayUnavailable }
        if !markerLat.isFinite || !markerLon.isFinite { return overlayWaiting }
        if !isInsideCoverage(markerLat, markerLon) { return overlayOutside }
        if !isMarkerOnScreen() { return overlayOffscreen }
        return ""
    }

    private func drawCard(l: CGFloat, t: CGFloat, r: CGFloat, b: CGFloat, radius: CGFloat, alpha: CGFloat) {
        if r <= l || b <= t { return }
        let rect = CGRect(x: l, y: t, width: r - l, height: b - t)
        let path = UIBezierPath(roundedRect: rect, cornerRadius: radius)
        colCardBg().withAlphaComponent(242.0 / 255.0 * alpha).setFill()
        path.fill()
        colCardBorder().withAlphaComponent(alpha).setStroke()
        path.lineWidth = 1
        path.stroke()
    }

    private func drawOverlay() {
        let text = currentOverlayText()
        if text.isEmpty { return }
        let maxCardW = viewportW - 72
        if maxCardW < 64 { return }
        let avail = max(CGFloat(32), (maxCardW - 20).rounded(.down))
        let paragraph = NSMutableParagraphStyle()
        paragraph.lineBreakMode = .byWordWrapping
        paragraph.lineSpacing = 2.4
        let attrs: [NSAttributedString.Key: Any] = [
            .font: mediumFont,
            .foregroundColor: colOverlayText(),
            .paragraphStyle: paragraph
        ]
        let bounds = (text as NSString).boundingRect(
            with: CGSize(width: avail, height: .greatestFiniteMagnitude),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: attrs,
            context: nil
        )
        let textW = min(avail, bounds.width.rounded(.up))
        let textH = bounds.height.rounded(.up)
        let cardW = min(maxCardW, textW + 20)
        let cardH = textH + 12
        let left = Self.edge
        let top = Self.edge
        drawCard(l: left, t: top, r: left + cardW, b: top + cardH, radius: 8, alpha: 1)
        (text as NSString).draw(
            with: CGRect(x: left + 10, y: top + 6, width: max(1, cardW - 20), height: textH),
            options: [.usesLineFragmentOrigin, .usesFontLeading],
            attributes: attrs,
            context: nil
        )
    }

    private func buttonRect(_ index: Int) -> CGRect {
        let right = viewportW - Self.edge
        let top = Self.edge + CGFloat(index) * (Self.buttonSize + Self.buttonGap)
        return CGRect(x: right - Self.buttonSize, y: top, width: Self.buttonSize, height: Self.buttonSize)
    }

    private func isButtonDisabled(_ index: Int) -> Bool {
        if index == 0 { return zoom >= Float(maxZoom) - 0.001 }
        if index == 1 { return zoom <= Float(minZoom) + 0.001 }
        return false
    }

    private func hitButton(_ vx: CGFloat, _ vy: CGFloat) -> Int {
        for i in 0..<3 {
            if buttonRect(i).contains(CGPoint(x: vx, y: vy)) { return i }
        }
        return -1
    }

    private func drawButtonIcon(index: Int, rect: CGRect, disabled: Bool) {
        let cx = rect.midX
        let cy = rect.midY
        let color = colAccent().withAlphaComponent(disabled ? 0.4 : 1)
        color.setStroke()
        color.setFill()
        if index == 0 || index == 1 {
            let path = UIBezierPath()
            path.lineWidth = 2
            path.lineCapStyle = .round
            path.lineJoinStyle = .round
            path.move(to: CGPoint(x: cx - 5, y: cy))
            path.addLine(to: CGPoint(x: cx + 5, y: cy))
            if index == 0 {
                path.move(to: CGPoint(x: cx, y: cy - 5))
                path.addLine(to: CGPoint(x: cx, y: cy + 5))
            }
            path.stroke()
        } else {
            let circle = UIBezierPath(ovalIn: CGRect(x: cx - 5.4, y: cy - 5.4, width: 10.8, height: 10.8))
            circle.lineWidth = 2
            circle.stroke()
            let ticks = UIBezierPath()
            ticks.lineWidth = 2
            ticks.lineCapStyle = .round
            ticks.move(to: CGPoint(x: cx, y: cy - 9.5))
            ticks.addLine(to: CGPoint(x: cx, y: cy - 6.6))
            ticks.move(to: CGPoint(x: cx, y: cy + 6.6))
            ticks.addLine(to: CGPoint(x: cx, y: cy + 9.5))
            ticks.move(to: CGPoint(x: cx - 9.5, y: cy))
            ticks.addLine(to: CGPoint(x: cx - 6.6, y: cy))
            ticks.move(to: CGPoint(x: cx + 6.6, y: cy))
            ticks.addLine(to: CGPoint(x: cx + 9.5, y: cy))
            ticks.stroke()
            fillCircle(center: CGPoint(x: cx, y: cy), radius: 1.4, color: color)
        }
    }

    private func formatNumber(_ value: Float) -> String {
        let rounded = value.rounded()
        if abs(value - rounded) < 0.001 {
            return String(Int(rounded))
        }
        return String(format: "%.1f", Double(value)).replacingOccurrences(of: ".", with: ",")
    }

    private func drawControls() {
        // Кнопки справа сверху
        for i in 0..<3 {
            let r = buttonRect(i)
            let disabled = isButtonDisabled(i)
            drawCard(l: r.minX, t: r.minY, r: r.maxX, b: r.maxY, radius: 12, alpha: disabled ? 0.4 : 1)
            drawButtonIcon(index: i, rect: r, disabled: disabled)
        }

        let textH = boldFont.lineHeight
        let textAttrs: [NSAttributedString.Key: Any] = [
            .font: boldFont,
            .foregroundColor: colAccent()
        ]

        // Масштабная линейка слева снизу
        let mpp = 156543.03392 * cos(lat * Double.pi / 180.0) / pow(2.0, Double(zoom))
        let nice: [Float] = [1, 2, 5, 10, 20, 50, 100, 200, 500, 1000, 2000, 5000, 10000, 20000, 50000, 100000, 200000, 500000]
        var dist: Float = 1
        for n in nice {
            if Double(n) / mpp <= 96.0 { dist = n }
        }
        let px = CGFloat(max(18.0, min(110.0, Double(dist) / mpp)))
        let scaleText = dist >= 1000
            ? scaleKmTemplate.replacingOccurrences(of: "{value}", with: formatNumber(dist / 1000))
            : scaleMTemplate.replacingOccurrences(of: "{value}", with: formatNumber(dist))
        let scaleTextW = (scaleText as NSString).size(withAttributes: textAttrs).width
        let innerW = max(px, scaleTextW)
        let scaleW = innerW + 16
        let scaleH = 4 + 6 + 2 + textH + 4
        let sLeft = Self.edge
        let sBottom = viewportH - Self.edge
        let sTop = sBottom - scaleH
        drawCard(l: sLeft, t: sTop, r: sLeft + scaleW, b: sBottom, radius: 8, alpha: 1)
        let lineLeft = sLeft + 8
        let lineTop = sTop + 4
        let linePath = UIBezierPath()
        linePath.lineWidth = 2
        linePath.lineCapStyle = .butt
        linePath.move(to: CGPoint(x: lineLeft, y: lineTop))
        linePath.addLine(to: CGPoint(x: lineLeft + px, y: lineTop))
        linePath.move(to: CGPoint(x: lineLeft, y: lineTop))
        linePath.addLine(to: CGPoint(x: lineLeft, y: lineTop + 6))
        linePath.move(to: CGPoint(x: lineLeft + px, y: lineTop))
        linePath.addLine(to: CGPoint(x: lineLeft + px, y: lineTop + 6))
        colAccent().setStroke()
        linePath.stroke()
        (scaleText as NSString).draw(
            at: CGPoint(x: lineLeft, y: lineTop + 8),
            withAttributes: textAttrs
        )

        // Подпись зума/масштаба справа снизу
        let mppText: String
        if mpp < 10.0 {
            mppText = String(format: "%.2f", mpp).replacingOccurrences(of: ".", with: ",")
        } else {
            mppText = String(Int(mpp.rounded()))
        }
        let zoomText = zoomLabelTemplate
            .replacingOccurrences(of: "{z}", with: String(Int(zoom.rounded())))
            .replacingOccurrences(of: "{mpp}", with: mppText)
        let zoomTextW = (zoomText as NSString).size(withAttributes: textAttrs).width
        let zW = zoomTextW + 16
        let zH = textH + 8
        let zRight = viewportW - Self.edge
        let zBottom = viewportH - Self.edge
        let zLeft = zRight - zW
        let zTop = zBottom - zH
        drawCard(l: zLeft, t: zTop, r: zRight, b: zBottom, radius: 8, alpha: 1)
        (zoomText as NSString).draw(
            at: CGPoint(x: zLeft + 8, y: zTop + 4),
            withAttributes: textAttrs
        )
    }

    private func colCardBg() -> UIColor {
        return dark
            ? UIColor(red: 15.0 / 255.0, green: 23.0 / 255.0, blue: 42.0 / 255.0, alpha: 1)
            : UIColor(red: 1, green: 1, blue: 1, alpha: 1)
    }

    private func colCardBorder() -> UIColor {
        return dark
            ? UIColor(red: 51.0 / 255.0, green: 65.0 / 255.0, blue: 85.0 / 255.0, alpha: 1)
            : UIColor(red: 219.0 / 255.0, green: 234.0 / 255.0, blue: 254.0 / 255.0, alpha: 1)
    }

    private func colAccent() -> UIColor {
        return dark
            ? UIColor(red: 125.0 / 255.0, green: 211.0 / 255.0, blue: 252.0 / 255.0, alpha: 1)
            : UIColor(red: 29.0 / 255.0, green: 78.0 / 255.0, blue: 216.0 / 255.0, alpha: 1)
    }

    private func colOverlayText() -> UIColor {
        return dark
            ? UIColor(red: 186.0 / 255.0, green: 230.0 / 255.0, blue: 253.0 / 255.0, alpha: 1)
            : UIColor(red: 30.0 / 255.0, green: 58.0 / 255.0, blue: 138.0 / 255.0, alpha: 1)
    }

    private func colBackground() -> UIColor {
        return dark
            ? UIColor(red: 2.0 / 255.0, green: 6.0 / 255.0, blue: 23.0 / 255.0, alpha: 1)
            : UIColor(red: 239.0 / 255.0, green: 246.0 / 255.0, blue: 255.0 / 255.0, alpha: 1)
    }

    override func draw(_ rect: CGRect) {
        guard viewportW > 0, viewportH > 0, let ctx = UIGraphicsGetCurrentContext() else { return }
        ctx.saveGState()
        ctx.interpolationQuality = .high
        ctx.translateBy(x: offsetX, y: offsetY)

        // Карта + маркер (обрезаем по границам вьюпорта)
        ctx.saveGState()
        ctx.clip(to: CGRect(x: 0, y: 0, width: viewportW, height: viewportH))
        ctx.setFillColor(colBackground().cgColor)
        ctx.fill(CGRect(x: 0, y: 0, width: viewportW, height: viewportH))
        drawMap(ctx)
        drawMarker()
        ctx.restoreGState()

        drawOverlay()
        drawControls()
        ctx.restoreGState()
    }

    // ------------------------------------------------------------------
    // Жесты и кнопки
    // ------------------------------------------------------------------
    private func activateButton(_ index: Int) {
        if isButtonDisabled(index) { return }
        if index == 0 {
            let target = Float(floor(Double(zoom + 0.0001))) + 1
            animateZoomTo(target, focusVx: viewportW / 2, focusVy: viewportH / 2, panned: false, zoomed: true)
        } else if index == 1 {
            let target = Float(ceil(Double(zoom - 0.0001))) - 1
            animateZoomTo(target, focusVx: viewportW / 2, focusVy: viewportH / 2, panned: false, zoomed: true)
        } else {
            listener?.nativeMapLocateRequested()
        }
    }

    private func stopFling(dispatch: Bool) {
        flingLink?.invalidate()
        flingLink = nil
        flingVX = 0
        flingVY = 0
        if dispatch { dispatchState(panned: true, zoomed: false) }
    }

    private func startFling(vx: CGFloat, vy: CGFloat) {
        cancelAnimators()
        flingVX = vx
        flingVY = vy
        flingLastTime = CACurrentMediaTime()
        let link = CADisplayLink(target: self, selector: #selector(stepFling(_:)))
        flingLink = link
        link.add(to: .main, forMode: .common)
    }

    @objc private func stepFling(_ link: CADisplayLink) {
        if flingLink !== link { return }
        let now = CACurrentMediaTime()
        let dt = max(0.0, min(0.05, now - flingLastTime))
        flingLastTime = now
        if dt <= 0 { return }
        let dx = flingVX * CGFloat(dt)
        let dy = flingVY * CGFloat(dt)
        let decay = pow(0.998, dt * 1000.0)
        flingVX *= CGFloat(decay)
        flingVY *= CGFloat(decay)
        if hypot(flingVX, flingVY) < 20 {
            stopFling(dispatch: true)
            return
        }
        if !panBy(dx, dy) {
            stopFling(dispatch: true)
        }
    }

    private func startPinch() {
        cancelAnimators()
        if flingLink != nil { stopFling(dispatch: true) }
        let points = Array(activeTouches.values)
        guard points.count >= 2 else { return }
        let distance = hypot(points[1].x - points[0].x, points[1].y - points[0].y)
        pinchLastDistance = max(1, distance)
        scaling = true
        scaleJustEnded = false
        gestureHadMove = true
    }

    private func updatePinch() {
        let points = Array(activeTouches.values)
        guard points.count >= 2 else { return }
        let a = points[0]
        let b = points[1]
        let distance = hypot(b.x - a.x, b.y - a.y)
        if distance <= 0 { return }
        if pinchLastDistance <= 0 { pinchLastDistance = distance; return }
        let factor = Float(distance / pinchLastDistance)
        pinchLastDistance = distance
        if !factor.isFinite || factor <= 0 { return }
        let oldZ = zoom
        let newZ = clampZoom(oldZ + Float(log2(Double(factor))))
        if abs(newZ - oldZ) < 0.0001 { return }
        let focusX = (a.x + b.x) / 2 - offsetX
        let focusY = (a.y + b.y) / 2 - offsetY
        let anchorLon = xToLon(lonToX(lon, oldZ) + (Double(focusX) - Double(viewportW) / 2.0), oldZ)
        let anchorLat = yToLat(latToY(lat, oldZ) + (Double(focusY) - Double(viewportH) / 2.0), oldZ)
        applyZoomAround(nz: newZ, focusVx: focusX, focusVy: focusY, anchorLat: anchorLat, anchorLon: anchorLon)
        setNeedsDisplay()
    }

    private func endPinchIfNeeded() {
        if !scaling { return }
        scaling = false
        scaleJustEnded = true
        gestureHadMove = false
        if let remaining = activeTouches.keys.first, let p = activeTouches[remaining] {
            lastPanPoint = p
            lastMoveTime = CACurrentMediaTime()
            velocityX = 0
            velocityY = 0
        } else {
            lastPanPoint = nil
        }
        dispatchState(panned: true, zoomed: true)
    }

    private func point(from touch: UITouch) -> CGPoint {
        return touch.location(in: self)
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent?) {
        if !hasCoverage || viewportW <= 0 || viewportH <= 0 { return }
        for touch in touches {
            let p = point(from: touch)
            activeTouches[touch] = p
            if activeTouches.count == 1 {
                let vx = p.x - offsetX
                let vy = p.y - offsetY
                let btn = hitButton(vx, vy)
                activeButton = btn
                if btn >= 0 {
                    activeButtonDown = p
                    continue
                }
                cancelAnimators()
                if flingLink != nil { stopFling(dispatch: true) }
                scaleJustEnded = false
                gestureHadMove = false
                tapMoved = false
                lastPanPoint = p
                tapStartPoint = p
                touchStartTime = CACurrentMediaTime()
                lastMoveTime = touchStartTime
                velocityX = 0
                velocityY = 0
            } else if activeTouches.count == 2 && activeButton < 0 && !scaling {
                startPinch()
            }
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent?) {
        if !hasCoverage || viewportW <= 0 || viewportH <= 0 { return }
        if activeButton >= 0 { return }
        for touch in touches {
            activeTouches[touch] = point(from: touch)
        }
        if activeTouches.count >= 2 {
            if !scaling { startPinch() }
            updatePinch()
            return
        }
        guard let touch = touches.first, let current = activeTouches[touch] else { return }
        if let last = lastPanPoint {
            let dx = current.x - last.x
            let dy = current.y - last.y
            if dx != 0 || dy != 0 {
                if hypot(current.x - tapStartPoint.x, current.y - tapStartPoint.y) > 10 {
                    tapMoved = true
                }
                gestureHadMove = true
                _ = panBy(dx, dy)
                let now = touch.timestamp
                let dt = now - lastMoveTime
                if dt > 0.001 {
                    let instantVX = dx / CGFloat(dt)
                    let instantVY = dy / CGFloat(dt)
                    velocityX = velocityX * 0.3 + instantVX * 0.7
                    velocityY = velocityY * 0.3 + instantVY * 0.7
                    lastMoveTime = now
                }
            }
        }
        lastPanPoint = current
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent?) {
        handleTouchesEnded(touches, cancelled: false)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent?) {
        handleTouchesEnded(touches, cancelled: true)
    }

    private func handleTouchesEnded(_ touches: Set<UITouch>, cancelled: Bool) {
        if activeButton >= 0 {
            for touch in touches {
                let p = point(from: touch)
                activeTouches.removeValue(forKey: touch)
                if !cancelled && activeTouches.isEmpty {
                    let vx = p.x - offsetX
                    let vy = p.y - offsetY
                    let btn = hitButton(vx, vy)
                    let moved = hypot(p.x - activeButtonDown.x, p.y - activeButtonDown.y)
                    if btn == activeButton && moved <= 24 {
                        activateButton(btn)
                    }
                    activeButton = -1
                } else if cancelled && activeTouches.isEmpty {
                    activeButton = -1
                }
            }
            return
        }

        let wasScaling = scaling || activeTouches.count >= 2
        for touch in touches {
            activeTouches.removeValue(forKey: touch)
        }
        if scaling {
            endPinchIfNeeded()
            return
        }
        if wasScaling && !activeTouches.isEmpty {
            // После щипка остался один палец — продолжаем панорамирование без инерции.
            scaleJustEnded = true
            if let remaining = activeTouches.keys.first, let p = activeTouches[remaining] {
                lastPanPoint = p
            }
            return
        }
        if !activeTouches.isEmpty { return }

        let touch = touches.first
        let p = touch != nil ? point(from: touch!) : lastPanPoint ?? .zero
        if cancelled {
            lastPanPoint = nil
            gestureHadMove = false
            scaleJustEnded = false
            return
        }

        // Двойной тап
        let now = CACurrentMediaTime()
        if !scaleJustEnded && !tapMoved {
            if now - lastTapTime <= 0.35 && hypot(p.x - lastTapPoint.x, p.y - lastTapPoint.y) <= 24 {
                lastTapTime = 0
                let vx = p.x - offsetX
                let vy = p.y - offsetY
                let target = Float(floor(Double(zoom + 0.0001))) + 1
                animateZoomTo(target, focusVx: vx, focusVy: vy, panned: true, zoomed: true)
                lastPanPoint = nil
                gestureHadMove = false
                return
            }
            lastTapTime = now
            lastTapPoint = p
        } else {
            lastTapTime = 0
        }

        if gestureHadMove && !scaleJustEnded {
            let speed = hypot(velocityX, velocityY)
            if speed >= 180 {
                startFling(vx: velocityX, vy: velocityY)
            } else {
                dispatchState(panned: true, zoomed: false)
            }
        }
        lastPanPoint = nil
        gestureHadMove = false
    }

    // ------------------------------------------------------------------
    // Освобождение ресурсов
    // ------------------------------------------------------------------
    func destroy() {
        destroyed = true
        cancelAnimations()
        cancelMarkerAnimation()
        NotificationCenter.default.removeObserver(self)
        tileCache.removeAllObjects()
        overviewImage = nil
        tilePaths.removeAll()
        hdTilePaths.removeAll()
        tileSets.removeAll()
        levelBounds.removeAll()
        remoteRetryAfter.removeAll()
        failedTileRetryAfter.removeAll()
        activeTouches.removeAll()
        listener = nil
    }

    // ------------------------------------------------------------------
    // Разбор значений из JS-словаря
    // ------------------------------------------------------------------
    private static func number(_ value: Any?) -> Double? {
        if let n = value as? NSNumber { return n.doubleValue }
        if let d = value as? Double { return d }
        if let i = value as? Int { return Double(i) }
        if let f = value as? Float { return Double(f) }
        if let s = value as? String { return Double(s) }
        return nil
    }

    private static func intValue(_ value: Any?) -> Int? {
        if let n = value as? NSNumber { return n.intValue }
        if let i = value as? Int { return i }
        if let d = value as? Double { return Int(d) }
        if let s = value as? String { return Int(s) }
        return nil
    }

    private static func boolValue(_ value: Any?) -> Bool {
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber { return n.boolValue }
        return false
    }
}
