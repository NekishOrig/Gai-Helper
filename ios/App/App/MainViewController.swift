import UIKit
import Capacitor

/**
 * Корневой контроллер Capacitor. Регистрирует локальный плагин NativeMap
 * (нативная офлайн-карта) до загрузки веб-страницы, чтобы window.Capacitor.Plugins.NativeMap
 * был доступен из www/index.html на iOS.
 */
class MainViewController: CAPBridgeViewController {
    override func capacitorDidLoad() {
        super.capacitorDidLoad()
        // Без упругого overscroll: страница не «съезжает» на краях прокрутки,
        // а нативная карта не выходит за рамку #mapWrap.
        if let scrollView = webView?.scrollView {
            scrollView.bounces = false
            scrollView.alwaysBounceVertical = false
            scrollView.alwaysBounceHorizontal = false
        }
        bridge?.registerPluginInstance(NativeMapPlugin())
        bridge?.registerPluginInstance(AppUpdatePlugin())
    }
}
