import UIKit
import Capacitor
import SafariServices

/**
 * Native helper for in-app update UI on iOS.
 * iOS does not allow an app to download and install an IPA by itself,
 * so downloadAndInstall reports "unsupported" and the web UI opens the release page.
 */
@objc(AppUpdatePlugin)
public class AppUpdatePlugin: CAPPlugin, CAPBridgedPlugin {
    public let identifier = "AppUpdatePlugin"
    public let jsName = "AppUpdate"
    public let pluginMethods: [CAPPluginMethod] = [
        CAPPluginMethod(name: "getInfo", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "downloadAndInstall", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openUrl", returnType: CAPPluginReturnPromise),
        CAPPluginMethod(name: "openInApp", returnType: CAPPluginReturnPromise)
    ]

    @objc func getInfo(_ call: CAPPluginCall) {
        let info = Bundle.main.infoDictionary ?? [:]
        let versionName = info["CFBundleShortVersionString"] as? String ?? ""
        let build = info["CFBundleVersion"] as? String ?? ""
        call.resolve([
            "versionName": versionName,
            "versionCode": build,
            "platform": "ios",
            "packageName": Bundle.main.bundleIdentifier ?? ""
        ])
    }

    @objc func downloadAndInstall(_ call: CAPPluginCall) {
        call.resolve(["status": "unsupported"])
    }

    @objc func openUrl(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"),
              let url = URL(string: raw),
              url.scheme == "https" || url.scheme == "http" else {
            call.reject("Invalid URL")
            return
        }
        DispatchQueue.main.async {
            UIApplication.shared.open(url, options: [:]) { success in
                call.resolve(["opened": success])
            }
        }
    }

    /**
     * Opens an official web page inside the app using SFSafariViewController
     * (no switch to the Safari app, system Back/Close controls stay available).
     */
    @objc func openInApp(_ call: CAPPluginCall) {
        guard let raw = call.getString("url"),
              let url = URL(string: raw),
              url.scheme == "https" else {
            call.reject("Only https URLs are allowed")
            return
        }
        DispatchQueue.main.async {
            guard let presenter = self.bridge?.viewController else {
                call.reject("View controller is not available")
                return
            }
            let presentSafari = {
                let safari = SFSafariViewController(url: url)
                safari.modalPresentationStyle = .fullScreen
                presenter.present(safari, animated: true) {
                    call.resolve(["opened": true])
                }
            }
            if let presented = presenter.presentedViewController {
                if presented is SFSafariViewController {
                    call.resolve(["opened": true])
                    return
                }
                presented.dismiss(animated: false, completion: presentSafari)
            } else {
                presentSafari()
            }
        }
    }
}
