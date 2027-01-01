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

    private var mapView: NativeMapView?
    private var destroyed = false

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
            call.resolve()
        }
    }

    deinit {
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
            }
            call.resolve()
        } catch {
            call.reject("Native map mount failed: \(error.localizedDescription)")
        }
    }

    private func handleSetBounds(_ call: CAPPluginCall) {
        let data = dictionary(call.jsObjectRepresentation) ?? [:]
        guard let view = mapView, let superview = view.superview else {
            call.resolve()
            return
        }
        let visible = boolValue(data["visible"])
        if !visible {
            view.isHidden = true
            call.resolve()
            return
        }
        let x = CGFloat(number(data["x"]) ?? 0)
        let y = CGFloat(number(data["y"]) ?? 0)
        let w = CGFloat(number(data["width"]) ?? 0)
        let h = CGFloat(number(data["height"]) ?? 0)
        let offX = CGFloat(number(data["offsetX"]) ?? 0)
        let offY = CGFloat(number(data["offsetY"]) ?? 0)
        let vpW = CGFloat(number(data["viewportW"]) ?? 0)
        let vpH = CGFloat(number(data["viewportH"]) ?? 0)
        if w < 1 || h < 1 || vpW < 1 || vpH < 1 {
            view.isHidden = true
            call.resolve()
            return
        }
        view.frame = CGRect(x: x, y: y, width: max(1, w), height: max(1, h))
        let topFrame = abs(offY) < 0.6
        let leftFrame = abs(offX) < 0.6
        let bottomFrame = abs(offY + h - vpH) < 0.6
        let rightFrame = abs(offX + w - vpW) < 0.6
        let round = topFrame && leftFrame && bottomFrame && rightFrame
        view.setCornerFrame(top: topFrame, right: rightFrame, bottom: bottomFrame, left: leftFrame)
        view.setViewport(offX: offX, offY: offY, vpW: vpW, vpH: vpH, round: round)
        if view.isHidden {
            view.isHidden = false
            superview.bringSubviewToFront(view)
        }
        call.resolve()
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
