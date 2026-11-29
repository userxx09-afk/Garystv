package local.garystv

import android.annotation.SuppressLint
import android.app.Activity
import android.app.PendingIntent
import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.PackageInstaller
import android.content.pm.PackageManager
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.OpenableColumns
import android.provider.Settings
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebView
import org.json.JSONObject
import java.io.File
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.Socket
import java.net.URL
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import kotlin.concurrent.thread

// Fire TV side of GarysTV: the same screens as the PC and Samsung apps (bundled in
// assets/www with tizen/tv.js), shown full screen. tv.js finds the GarysTV server on
// the home network and turns remote buttons into the keys the screens understand.
class MainActivity : Activity() {
    private lateinit var web: WebView

    // Remote buttons the WebView doesn't pass on (or passes as something else) -> the Samsung
    // remote codes tv.js already maps. Covers the Fire TV remote and a TV's own remote working the
    // Fire TV over HDMI-CEC (e.g. a Samsung remote: RETURN/EXIT, A B C D, ⏮ ⏭, GUIDE, INFO,
    // PRE-CH, CH ▲▼ arrive as these), so both do the same thing with no setting to pick.
    private val remote = mapOf(
        KeyEvent.KEYCODE_BACK to 10009, // Fire TV Back, Samsung RETURN (and EXIT on most TVs)
        KeyEvent.KEYCODE_ESCAPE to 10009, // EXIT on TVs that send it as Escape
        KeyEvent.KEYCODE_MEDIA_RECORD to 403,
        KeyEvent.KEYCODE_MEDIA_NEXT to 417, // ⏭ : like fast-forward
        KeyEvent.KEYCODE_MEDIA_PREVIOUS to 412, // ⏮ : like rewind
        KeyEvent.KEYCODE_TV_CONTENTS_MENU to 10001, // TOOLS / contents menu: the menu, like holding OK
        KeyEvent.KEYCODE_TV_MEDIA_CONTEXT_MENU to 10001,
        KeyEvent.KEYCODE_MENU to 403, // ≡ : record (Fire TV remotes have no red button)
        KeyEvent.KEYCODE_PROG_RED to 403,
        KeyEvent.KEYCODE_PROG_GREEN to 404,
        KeyEvent.KEYCODE_PROG_YELLOW to 405,
        KeyEvent.KEYCODE_PROG_BLUE to 406,
        KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE to 10252,
        KeyEvent.KEYCODE_MEDIA_PLAY to 10252,
        KeyEvent.KEYCODE_MEDIA_PAUSE to 10252,
        KeyEvent.KEYCODE_MEDIA_STOP to 413,
        KeyEvent.KEYCODE_MEDIA_REWIND to 412,
        KeyEvent.KEYCODE_MEDIA_FAST_FORWARD to 417,
        KeyEvent.KEYCODE_CHANNEL_UP to 427,
        KeyEvent.KEYCODE_CHANNEL_DOWN to 428,
        KeyEvent.KEYCODE_GUIDE to 458,
        KeyEvent.KEYCODE_INFO to 457,
        KeyEvent.KEYCODE_LAST_CHANNEL to 10190, // previous channel, on remotes that have the button
        KeyEvent.KEYCODE_CAPTIONS to 10221, // CC, on remotes that have the button
    )

    @SuppressLint("SetJavaScriptEnabled")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        web = WebView(this).apply {
            setBackgroundColor(Color.parseColor("#05070c"))
            settings.javaScriptEnabled = true
            settings.domStorageEnabled = true // remembers the server's address
            settings.mediaPlaybackRequiresUserGesture = false
            // The page says width=1920; show all of it, scaled to the screen, at the size it was designed.
            settings.useWideViewPort = true
            settings.loadWithOverviewMode = true
            settings.textZoom = 100
            settings.setSupportZoom(false)
            webChromeClient = Chrome()
            addJavascriptInterface(Bridge(), "GTVAndroid")
            isFocusable = true
            isFocusableInTouchMode = true
        }
        setContentView(web)
        web.requestFocus()
        web.loadUrl("file:///android_asset/www/index.html")
    }

    // OK: a press is an ordinary OK (sent when it's let go); held for a moment, it's 10001, which
    // tv.js turns into the options menu while watching.
    private val handler = Handler(Looper.getMainLooper())
    private var okHeld = false
    private var okDown: KeyEvent? = null
    private val okHold = Runnable { okHeld = true; send(10001) }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        // OK arrives as DPAD_CENTER from the Fire TV remote, and as ENTER or NUMPAD_ENTER from some
        // TV remotes over HDMI-CEC: all three are the same OK (quick press vs hold).
        if (event.keyCode == KeyEvent.KEYCODE_DPAD_CENTER || event.keyCode == KeyEvent.KEYCODE_ENTER || event.keyCode == KeyEvent.KEYCODE_NUMPAD_ENTER) {
            if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
                okHeld = false
                okDown = asOk(event)
                handler.postDelayed(okHold, 600)
            } else if (event.action == KeyEvent.ACTION_UP) {
                handler.removeCallbacks(okHold)
                // A press: hand the real button press to the page (so OK on a text box still brings up the keyboard).
                val down = okDown
                if (!okHeld && down != null) {
                    super.dispatchKeyEvent(down)
                    super.dispatchKeyEvent(asOk(event))
                }
                okDown = null
            }
            return true
        }
        val code = remote[event.keyCode] ?: return super.dispatchKeyEvent(event)
        if (event.action == KeyEvent.ACTION_DOWN) send(code)
        return true
    }

    // NUMPAD_ENTER (some TV remotes' OK over HDMI-CEC) handed on as ENTER, which the page knows;
    // DPAD_CENTER and ENTER go on as they are (as before).
    private fun asOk(e: KeyEvent) = if (e.keyCode != KeyEvent.KEYCODE_NUMPAD_ENTER) KeyEvent(e)
        else KeyEvent(e.downTime, e.eventTime, e.action, KeyEvent.KEYCODE_ENTER, 0, e.metaState, e.deviceId, e.scanCode, e.flags, e.source)

    private fun send(code: Int) {
        // Back before the screens have loaded just leaves the app.
        web.evaluateJavascript("window.GTV_REMOTE ? (GTV_REMOTE($code), true) : false") { handled ->
            if (handled == "false" && code == 10009) finish()
        }
    }

    // Leaving the app (Home button) stops what's playing, so the server isn't streaming to nobody.
    override fun onStop() {
        super.onStop()
        // (The screens are top-level consts, not window properties, so typeof, not window.X.)
        web.evaluateJavascript("if (typeof Multiview !== 'undefined' && Multiview.active) Multiview.stop(); if (typeof Player !== 'undefined' && Player.mode) Player.stop(); if (typeof App !== 'undefined' && App.render) App.render();", null)
    }

    override fun onDestroy() {
        web.destroy()
        super.onDestroy()
    }

    inner class Bridge {
        // This Fire TV's home-network address and the network's size, e.g. "192.168.5.40/22";
        // tv.js searches that network for the server.
        @JavascriptInterface
        fun ipAddress(): String =
            NetworkInterface.getNetworkInterfaces().toList()
                .filter { it.isUp && !it.isLoopback }
                .flatMap { it.interfaceAddresses }
                .firstOrNull { (it.address as? Inet4Address)?.isSiteLocalAddress == true }
                ?.let { "${it.address.hostAddress}/${it.networkPrefixLength}" } ?: ""

        // Which of these addresses have the GarysTV port open; answers through GTV_SCANNED([...]).
        @JavascriptInterface
        fun scan(hosts: String, port: Int) {
            thread {
                val pool = Executors.newFixedThreadPool(64)
                val open = try {
                    pool.invokeAll(hosts.split(',').filter { it.isNotBlank() }.map { host ->
                        Callable {
                            try {
                                Socket().use { it.connect(InetSocketAddress(host, port), 700) }
                                host
                            } catch (_: Exception) {
                                null
                            }
                        }
                    }).mapNotNull { it.get() }
                } finally {
                    pool.shutdown()
                }
                val list = open.joinToString(",") { "\"$it\"" }
                runOnUiThread { web.evaluateJavascript("window.GTV_SCANNED && GTV_SCANNED([$list])", null) }
            }
        }

        @JavascriptInterface
        fun exit() = runOnUiThread { finish() }

        // Saving a file (a backup): Android's file picker asks where, then it's written there.
        // Answers through GTV_SAVED(state, detail): 'saved' (detail: the file's name), 'cancelled',
        // 'error' (detail: why), or 'nopicker' when this device has no file picker (some Fire TVs).
        @JavascriptInterface
        fun saveFile(name: String, mime: String, text: String) = runOnUiThread {
            pendingSave = text
            val pick = Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(mime.ifBlank { "application/octet-stream" })
                .putExtra(Intent.EXTRA_TITLE, name)
            try {
                startActivityForResult(pick, SAVE_FILE)
            } catch (_: ActivityNotFoundException) {
                pendingSave = null
                saved("nopicker")
            }
        }

        // The name given to this Fire TV (Settings > My Fire TV > About), e.g. "Living room Fire TV":
        // playback health reports say which TV they came from.
        @JavascriptInterface
        fun deviceName(): String =
            (try { Settings.Global.getString(contentResolver, Settings.Global.DEVICE_NAME) } catch (_: Exception) { null })
                ?.takeIf { it.isNotBlank() } ?: "Fire TV (${Build.MODEL})"

        // VLC, the backup player. url is GarysTV's /direct/ address for the video.
        // Updates: answers through GTV_UPDATE_INFO(info, error) and GTV_UPDATE_STATE(state, detail).
        @JavascriptInterface
        fun appVersion(): String = "${packageManager.getPackageInfo(packageName, 0).versionName} (build ${installedCode()})"

        // Settings > When it starts: open GarysTV when the Fire TV starts up (BootReceiver).
        @JavascriptInterface
        fun startOnBoot(): Boolean = StartOnBoot.isOn(this@MainActivity)

        // "ok", or "overlay" when this Fire TV (Android 10+) also needs "display over other apps" for it.
        @JavascriptInterface
        fun startOnBootState(): String =
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && !Settings.canDrawOverlays(this@MainActivity)) "overlay" else "ok"

        // Turning it on asks for "display over other apps" where it's needed. -> whether that screen opened.
        @JavascriptInterface
        fun setStartOnBoot(on: Boolean): Boolean {
            StartOnBoot.set(this@MainActivity, on)
            if (!on || startOnBootState() == "ok") return false
            return try {
                startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName")))
                true
            } catch (_: Exception) { false } // Fire TV has no such screen
        }

        @JavascriptInterface
        fun checkUpdate() { checkForUpdate() }

        @JavascriptInterface
        fun installUpdate() { downloadAndInstall() }

        @JavascriptInterface
        fun hasVlc(): Boolean = try {
            packageManager.getPackageInfo(VLC, 0)
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        }

        // Xfinity first (src/ui/xfinity.js): whether an app is installed, and opening it. With a
        // link, the app is asked to open that (a channel, once its link format is known); without
        // one, or if it won't take the link, it just opens. Answers whether anything opened.
        @JavascriptInterface
        fun hasApp(pkg: String): Boolean = try {
            packageManager.getPackageInfo(pkg, 0)
            true
        } catch (_: PackageManager.NameNotFoundException) {
            false
        }

        @JavascriptInterface
        fun openApp(pkg: String, link: String): Boolean {
            if (link.isNotBlank()) {
                val view = Intent(Intent.ACTION_VIEW, Uri.parse(link)).setPackage(pkg).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                try {
                    startActivity(view)
                    return true
                } catch (_: Exception) { /* falls back to just opening the app */ }
            }
            val open = packageManager.getLeanbackLaunchIntentForPackage(pkg)
                ?: packageManager.getLaunchIntentForPackage(pkg)
                ?: return false
            return try {
                startActivity(open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
                true
            } catch (_: Exception) {
                false
            }
        }

        @JavascriptInterface
        fun openVlc(url: String, title: String) = runOnUiThread {
            val play = Intent(Intent.ACTION_VIEW).setPackage(VLC)
                .setDataAndTypeAndNormalize(Uri.parse(url), "video/*")
                .putExtra("title", title)
            try {
                startActivity(play)
            } catch (_: ActivityNotFoundException) {
                // Not installed: its page in the app store (Amazon's on a Fire TV, else Google Play).
                val amazon = Intent(Intent.ACTION_VIEW, Uri.parse("amzn://apps/android?p=$VLC"))
                val google = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=$VLC"))
                try { startActivity(amazon) } catch (_: ActivityNotFoundException) {
                    try { startActivity(google) } catch (_: ActivityNotFoundException) { }
                }
            }
        }
    }

    // ---------- files: saving where you choose, and opening one ----------
    private var pendingSave: String? = null
    private var pendingOpen: ValueCallback<Array<Uri>?>? = null

    private fun saved(state: String, detail: String = "") =
        js("window.GTV_SAVED && GTV_SAVED(${JSONObject.quote(state)}, ${JSONObject.quote(detail)})")

    // A page's <input type="file"> (Restore a backup): Android's file picker. Without this the
    // WebView ignores the button.
    private inner class Chrome : WebChromeClient() {
        override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>?>, params: WebChromeClient.FileChooserParams): Boolean {
            pendingOpen?.onReceiveValue(null)
            pendingOpen = callback
            // Any kind of file: Android often doesn't know a .json file's type.
            val pick = Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE).setType("*/*")
            try {
                startActivityForResult(Intent.createChooser(pick, params.title ?: "Choose a file"), OPEN_FILE)
            } catch (_: ActivityNotFoundException) {
                pendingOpen = null
                callback.onReceiveValue(null)
            }
            return true
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        when (requestCode) {
            OPEN_FILE -> {
                pendingOpen?.onReceiveValue(WebChromeClient.FileChooserParams.parseResult(resultCode, data))
                pendingOpen = null
            }
            SAVE_FILE -> {
                val text = pendingSave
                pendingSave = null
                val uri = data?.data
                if (resultCode != RESULT_OK || uri == null || text == null) { saved("cancelled"); return }
                thread {
                    try {
                        val out = contentResolver.openOutputStream(uri, "w") ?: throw Exception("Android didn't open the file")
                        out.use { it.write(text.toByteArray(Charsets.UTF_8)) }
                        val name = contentResolver.query(uri, arrayOf(OpenableColumns.DISPLAY_NAME), null, null, null)?.use {
                            if (it.moveToFirst()) it.getString(0) else null
                        }
                        saved("saved", name ?: "")
                    } catch (e: Exception) {
                        saved("error", e.message ?: "It couldn't be written")
                    }
                }
            }
        }
    }

    // ---------- updates ----------
    // New versions come from the GitHub Release CI publishes on every change (version.json says
    // which build it is). Android always shows its own Install button for an update; the first
    // time it also asks to let GarysTV install apps.
    private fun installedCode(): Long {
        val info = packageManager.getPackageInfo(packageName, 0)
        @Suppress("DEPRECATION")
        return if (Build.VERSION.SDK_INT >= 28) info.longVersionCode else info.versionCode.toLong()
    }

    private fun js(script: String) = runOnUiThread { web.evaluateJavascript(script, null) }

    private fun fetch(url: String): HttpURLConnection {
        var conn = URL(url).openConnection() as HttpURLConnection
        var hops = 0
        // GitHub sends release downloads on to its file servers.
        while (conn.responseCode in 301..308 && hops++ < 5) {
            val next = URL(conn.url, conn.getHeaderField("Location"))
            conn.disconnect()
            conn = next.openConnection() as HttpURLConnection
        }
        if (conn.responseCode != 200) throw Exception("GitHub answered ${conn.responseCode}")
        return conn
    }

    private fun checkForUpdate() = thread {
        try {
            val text = fetch("$RELEASES/version.json").inputStream.bufferedReader().use { it.readText() }
            val latest = JSONObject(text)
            val code = latest.getLong("code")
            val out = JSONObject().put("installed", installedCode()).put("version", latest.getString("version"))
                .put("code", code).put("newer", code > installedCode())
            js("window.GTV_UPDATE_INFO && GTV_UPDATE_INFO($out)")
        } catch (e: Exception) {
            js("window.GTV_UPDATE_INFO && GTV_UPDATE_INFO(null, ${JSONObject.quote(e.message ?: "No answer")})")
        }
    }

    private fun downloadAndInstall() = thread {
        try {
            if (Build.VERSION.SDK_INT >= 26 && !packageManager.canRequestPackageInstalls()) {
                runOnUiThread {
                    startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
                }
                js("window.GTV_UPDATE_STATE && GTV_UPDATE_STATE('permission')")
                return@thread
            }
            val file = File(cacheDir, "update.apk")
            val conn = fetch("$RELEASES/GarysTV.apk")
            val total = conn.contentLengthLong
            var done = 0L
            var shown = -1
            conn.inputStream.use { input ->
                file.outputStream().use { output ->
                    val buf = ByteArray(64 * 1024)
                    while (true) {
                        val n = input.read(buf)
                        if (n < 0) break
                        output.write(buf, 0, n)
                        done += n
                        val pct = if (total > 0) (done * 100 / total).toInt() else -1
                        if (pct != shown && pct % 5 == 0) { shown = pct; js("window.GTV_UPDATE_STATE && GTV_UPDATE_STATE('downloading', $pct)") }
                    }
                }
            }
            val installer = packageManager.packageInstaller
            val id = installer.createSession(PackageInstaller.SessionParams(PackageInstaller.SessionParams.MODE_FULL_INSTALL))
            installer.openSession(id).use { session ->
                session.openWrite("GarysTV.apk", 0, file.length()).use { out ->
                    file.inputStream().use { it.copyTo(out) }
                    session.fsync(out)
                }
                val flags = PendingIntent.FLAG_UPDATE_CURRENT or (if (Build.VERSION.SDK_INT >= 31) PendingIntent.FLAG_MUTABLE else 0)
                val finished = PendingIntent.getActivity(this, 0, Intent(this, MainActivity::class.java).setAction(INSTALLED), flags)
                session.commit(finished.intentSender)
            }
            js("window.GTV_UPDATE_STATE && GTV_UPDATE_STATE('confirm')")
        } catch (e: Exception) {
            js("window.GTV_UPDATE_STATE && GTV_UPDATE_STATE('error', ${JSONObject.quote(e.message ?: "Download failed")})")
        }
    }

    // Android's answer to the install: show its Install screen, or say what went wrong.
    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (intent.action != INSTALLED) return
        when (intent.getIntExtra(PackageInstaller.EXTRA_STATUS, PackageInstaller.STATUS_FAILURE)) {
            PackageInstaller.STATUS_PENDING_USER_ACTION -> {
                @Suppress("DEPRECATION")
                val confirm = intent.getParcelableExtra<Intent>(Intent.EXTRA_INTENT)
                if (confirm != null) startActivity(confirm)
            }
            PackageInstaller.STATUS_SUCCESS -> Unit // the new version starts in place of this one
            else -> {
                val why = intent.getStringExtra(PackageInstaller.EXTRA_STATUS_MESSAGE) ?: "Android didn't install it"
                js("window.GTV_UPDATE_STATE && GTV_UPDATE_STATE('error', ${JSONObject.quote(why)})")
            }
        }
    }

    private companion object {
        const val VLC = "org.videolan.vlc"
        const val RELEASES = "https://github.com/userxx09-afk/prod/releases/download/garystv-latest"
        const val INSTALLED = "local.garystv.INSTALLED"
        const val SAVE_FILE = 41
        const val OPEN_FILE = 42
    }
}
