import UIKit
import Capacitor

/**
 * Capacitor-плагин нативной карты для iOS. Создаёт NativeMapView поверх WKWebView
 * в границах HTML-контейнера #mapViewport и управляет его состоянием.
 *
 * Методы Capacitor выполняются в фоновой очереди bridge, поэтому все операции
 * с UIView и кадром переключаются на главный поток.
 *
 * Регистрируется вручную в MainViewController.capacitorDidLoad() через
 * bridge?.registerPluginInstance(NativeMapPlugin()), чтобы не зависеть от
 * packageClassList, который Capacitor CLI перезаписывает при `cap sync ios`.
 */
@objc(NativeMapPlugin)
public class NativeMapPlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "NativeMapPlugin"
    public let jsName = "NativeMap"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "mount", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setBounds", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setState", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "setView", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "clearTileCache", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "unmount", returnType: CAPPluginReturnPromise)
    ]

    private struct ScrollBoundsSnapshot {
        let docTop: CGFloat
        let vpLeft: CGFloat
        let vpWidth: CGFloat
        let vpHeight: CGFloat
        let clipLeft: CGFloat
        let clipTop: CGFloat
        let clipRight: CGFloat
        let clipBottom: CGFloat
    }

    private var mapView: NativeMapView?
    private var destroyed = false
    private var scrollSnapshot: ScrollBoundsSnapshot?
    private var scrollObserver: NSKeyValueObservation?
    private weak var observedScrollView: UIScrollView?
    private var scrollBaseOffsetY: CGFloat = 0

    @objc func mount(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.handleMount(call)
        }
    }

    @objc func setBounds(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.handleSetBounds(call)
        }
    }

    @objc func setState(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.handleSetState(call)
        }
    }

    @objc func setView(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            self?.handleSetView(call)
        }
    }

    @objc func clearTileCache(_ call: CAPPluginCall) {
        DispatchQueue.global(qos: .utility).async { [weak self] in
            NativeMapView.clearDiskTileCache()
            DispatchQueue.main.async {
                self?.mapView?.clearTileCache()
            }
            call.resolve()
        }
    }

    @objc func unmount(_ call: CAPPluginCall) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else {
                call.resolve()
                return
            }
            if let view = self.mapView {
                view.cancelAnimations()
                view.isHidden = true
            }
            self.scrollSnapshot = nil
            call.resolve()
        }
    }

    deinit {
        scrollObserver?.invalidate()
        scrollObserver = nil
        let view = mapView
        mapView = nil
        if Thread.isMainThread {
            view?.destroy()
            view?.removeFromSuperview()
        } else {
            DispatchQueue.main.async {
                view?.destroy()
                view?.removeFromSuperview()
            }
        }
    }

    // MARK: - Реализация методов (главный поток)

    private func handleMount(_ call: CAPPluginCall) {
        if destroyed {
            call.reject("Native map is destroyed")
            return
        }
        let data = dictionary(call.jsObjectRepresentation) ?? [:]
        do {
            if let existing = mapView {
                if let meta = dictionary(data["meta"]) {
                    try existing.configure(meta: meta)
                }
                existing.applyUiState(data)
                if let viewState = dictionary(data["view"]) {
                    existing.setViewFromJson(viewState)
                }
            } else {
                guard let webView = bridge?.webView else {
                    call.reject("WebView is not available")
                    return
                }
                guard let meta = dictionary(data["meta"]) else {
                    call.reject("Map metadata is missing")
                    return
                }
                let view = NativeMapView(frame: .zero)
                view.listener = self
                try view.configure(meta: meta)
                view.applyUiState(data)
                if let viewState = dictionary(data["view"]) {
                    view.setViewFromJson(viewState)
                }
                view.isHidden = true
                webView.addSubview(view)
                mapView = view
                observedScrollView = webView.scrollView
                scrollBaseOffsetY = webView.scrollView.contentOffset.y
                if scrollObserver == nil {
                    scrollObserver = webView.scrollView.observe(\.contentOffset, options: [.new]) { [weak self] scrollView, _ in
                        guard let self = self, !self.destroyed, self.scrollSnapshot != nil else { return }
                        let live = self.clampedLiveScroll(scrollView)
                        if Thread.isMainThread {
                            self.applyScrollSnapshot(liveScroll: live)
                        } else {
                            DispatchQueue.main.async { [weak self] in
                                guard let self = self, !self.destroyed, self.scrollSnapshot != nil else { return }
                                self.applyScrollSnapshot(liveScroll: self.clampedLiveScroll(scrollView))
                            }
                        }
                    }
                }
            }
            call.resolve()
        } catch {
            call.reject("Native map mount failed: \(error.localizedDescription)")
        }
    }

    private func handleSetBounds(_ call: CAPPluginCall) {
        let data = dictionary(call.jsObjectRepresentation) ?? [:]
        guard let view = mapView, view.superview != nil else {
            call.resolve()
            return
        }
        if data["pageVisible"] != nil, data["docTop"] != nil {
            let pageVisible = boolValue(data["pageVisible"])
            if !pageVisible {
                scrollSnapshot = nil
                view.isHidden = true
                call.resolve()
                return
            }
            let snap = ScrollBoundsSnapshot(
                docTop: CGFloat(number(data["docTop"]) ?? 0),
                vpLeft: CGFloat(number(data["vpLeft"]) ?? 0),
                vpWidth: CGFloat(number(data["vpWidth"]) ?? 0),
                vpHeight: CGFloat(number(data["vpHeight"]) ?? 0),
                clipLeft: CGFloat(number(data["clipLeft"]) ?? 0),
                clipTop: CGFloat(number(data["clipTop"]) ?? 0),
                clipRight: CGFloat(number(data["clipRight"]) ?? 0),
                clipBottom: CGFloat(number(data["clipBottom"]) ?? 0)
            )
            scrollSnapshot = snap
            let live = observedScrollView.map { self.clampedLiveScroll($0) } ?? 0
            applyScrollSnapshot(liveScroll: live)
            call.resolve()
            return
        }
        scrollSnapshot = nil
        let visible = boolValue(data["visible"])
        if !visible {
            view.isHidden = true
            call.resolve()
            return
        }
        applyBoundsRect(
            x: CGFloat(number(data["x"]) ?? 0),
            y: CGFloat(number(data["y"]) ?? 0),
            w: CGFloat(number(data["width"]) ?? 0),
            h: CGFloat(number(data["height"]) ?? 0),
            offX: CGFloat(number(data["offsetX"]) ?? 0),
            offY: CGFloat(number(data["offsetY"]) ?? 0),
            vpW: CGFloat(number(data["viewportW"]) ?? 0),
            vpH: CGFloat(number(data["viewportH"]) ?? 0)
        )
        call.resolve()
    }

    /// Смещение прокрутки относительно позиции при монтировании, ограниченное
    /// допустимым диапазоном (защита от bounce/overscroll на краях страницы).
    private func clampedLiveScroll(_ scrollView: UIScrollView) -> CGFloat {
        let minOffset = -scrollView.adjustedContentInset.top
        let maxOffset = max(minOffset, scrollView.contentSize.height - scrollView.bounds.height + scrollView.adjustedContentInset.bottom)
        let offset = min(max(scrollView.contentOffset.y, minOffset), maxOffset)
        return offset - scrollBaseOffsetY
    }

    private func applyScrollSnapshot(liveScroll: CGFloat) {
        guard let view = mapView, let snap = scrollSnapshot else { return }
        let vpTop = snap.docTop - liveScroll
        let vpLeft = snap.vpLeft
        let vpBottom = vpTop + snap.vpHeight
        let left = max(vpLeft, snap.clipLeft)
        let top = max(vpTop, snap.clipTop)
        let right = min(vpLeft + snap.vpWidth, snap.clipRight)
        let bottom = min(vpBottom, snap.clipBottom)
        if right - left < 2 || bottom - top < 2 {
            if !view.isHidden { view.isHidden = true }
            return
        }
        applyBoundsRect(
            x: left, y: top, w: right - left, h: bottom - top,
            offX: vpLeft - left, offY: vpTop - top,
            vpW: snap.vpWidth, vpH: snap.vpHeight
        )
    }

    private func applyBoundsRect(x: CGFloat, y: CGFloat, w: CGFloat, h: CGFloat,
                                 offX: CGFloat, offY: CGFloat, vpW: CGFloat, vpH: CGFloat) {
        guard let view = mapView, let superview = view.superview else { return }
        if w < 1 || h < 1 || vpW < 1 || vpH < 1 {
            view.isHidden = true
            return
        }
        view.frame = CGRect(x: x, y: y, width: max(1, w), height: max(1, h))
        let topFrame = abs(offY) < 0.6
        let leftFrame = abs(offX) < 0.6
        // локальная координата правого/нижнего края view = original + offset,
        // поэтому совпадение с краем полного вьюпорта: h - offY == vpH, w - offX == vpW
        let bottomFrame = abs(h - offY - vpH) < 0.6
        let rightFrame = abs(w - offX - vpW) < 0.6
        let round = topFrame && leftFrame && bottomFrame && rightFrame
        view.setCornerFrame(top: topFrame, right: rightFrame, bottom: bottomFrame, left: leftFrame)
        view.setViewport(offX: offX, offY: offY, vpW: vpW, vpH: vpH, round: round)
        if view.isHidden {
            view.isHidden = false
            superview.bringSubviewToFront(view)
        }
    }

    private func handleSetState(_ call: CAPPluginCall) {
        guard let view = mapView else {
            call.resolve()
            return
        }
        let data = dictionary(call.jsObjectRepresentation) ?? [:]
        view.applyUiState(data)
        call.resolve()
    }

    private func handleSetView(_ call: CAPPluginCall) {
        guard let view = mapView else {
            call.resolve()
            return
        }
        let data = dictionary(call.jsObjectRepresentation) ?? [:]
        view.setViewFromJs(data)
        call.resolve()
    }

    // MARK: - Разбор данных из JS

    private func normalize(_ value: Any) -> Any {
        if let dict = value as? [String: Any] {
            var result: [String: Any] = [:]
            for (key, item) in dict {
                result[key] = normalize(item)
            }
            return result
        }
        if let array = value as? [Any] {
            return array.map { normalize($0) }
        }
        if let dict = value as? NSDictionary {
            var result: [String: Any] = [:]
            for (key, item) in dict {
                if let keyString = key as? String {
                    result[keyString] = normalize(item)
                }
            }
            return result
        }
        if let array = value as? NSArray {
            return array.map { normalize($0) }
        }
        return value
    }

    private func dictionary(_ value: Any?) -> [String: Any]? {
        guard let value = value else { return nil }
        if value is NSNull { return nil }
        if let dict = value as? [String: Any] {
            var result: [String: Any] = [:]
            for (key, item) in dict {
                result[key] = normalize(item)
            }
            return result
        }
        if let dict = value as? NSDictionary {
            var result: [String: Any] = [:]
            for (key, item) in dict {
                if let keyString = key as? String {
                    result[keyString] = normalize(item)
                }
            }
            return result
        }
        return nil
    }

    private func number(_ value: Any?) -> Double? {
        if let n = value as? NSNumber { return n.doubleValue }
        if let d = value as? Double { return d }
        if let i = value as? Int { return Double(i) }
        if let f = value as? Float { return Double(f) }
        if let s = value as? String { return Double(s) }
        return nil
    }

    private func boolValue(_ value: Any?) -> Bool {
        if let b = value as? Bool { return b }
        if let n = value as? NSNumber { return n.boolValue }
        return false
    }
}

extension NativeMapPlugin: NativeMapViewListener {
    public func nativeMapStateChanged(lat: Double, lon: Double, zoom: Float, panned: Bool, zoomed: Bool) {
        notifyListeners("state", data: [
            "lat": lat,
            "lon": lon,
            "zoom": Double(zoom),
            "pan": panned,
            "zoomed": zoomed
        ])
    }

    public func nativeMapLocateRequested() {
        notifyListeners("locate", data: [String: Any]())
    }

    public func nativeMapError(_ message: String) {
        notifyListeners("error", data: ["message": message])
    }
}
