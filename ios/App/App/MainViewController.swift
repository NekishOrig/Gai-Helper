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
        bridge?.registerPluginInstance(NativeMapPlugin())
        bridge?.registerPluginInstance(AppUpdatePlugin())
    }
}
