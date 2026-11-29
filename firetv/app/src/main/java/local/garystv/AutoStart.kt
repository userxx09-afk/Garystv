package local.garystv

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings

// Settings > When it starts > "Start GarysTV when the Fire TV turns on".
// Two moments count as "turns on": a real power-up (BOOT_COMPLETED) and, far more often, the
// Fire TV waking from sleep when the TV is switched on (SCREEN_ON). Android only tells a running
// app about SCREEN_ON, so while the setting is on a small foreground service (WakeWatcher) stays
// running to hear it. Android 10 and later (Fire OS 8) also only let an app open itself from the
// background with "Display over other apps" (SYSTEM_ALERT_WINDOW); Fire OS 7 needs nothing.
object AutoStart {
    private const val PREFS = "garystv"
    private const val KEY = "autoStart"

    fun on(c: Context) = c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY, false)

    fun allowed(c: Context) = Build.VERSION.SDK_INT < 29 || Settings.canDrawOverlays(c)

    // What the Settings screen shows: off, on, or on but Android won't let it open itself yet.
    fun state(c: Context) = if (!on(c)) "off" else if (allowed(c)) "on" else "needs-permission"

    fun set(c: Context, on: Boolean) {
        c.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY, on).apply()
        if (on) watch(c) else c.stopService(Intent(c, WakeWatcher::class.java))
    }

    // Starts (or keeps) the watcher; launch = also open GarysTV in a moment (after a power-up).
    fun watch(c: Context, launch: Boolean = false) {
        if (!on(c)) return
        val i = Intent(c, WakeWatcher::class.java).putExtra(WakeWatcher.LAUNCH, launch)
        try {
            if (Build.VERSION.SDK_INT >= 26) c.startForegroundService(i) else c.startService(i)
        } catch (_: Exception) { /* Android refused this time; the next app start tries again */ }
    }

    fun launch(c: Context) {
        if (!on(c)) return
        try {
            c.startActivity(Intent(c, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_REORDER_TO_FRONT))
        } catch (_: Exception) { /* not allowed from the background (no overlay permission) */ }
    }
}

// Power-up, and after GarysTV updates itself (the update stops the watcher).
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(c: Context, intent: Intent) {
        val boot = intent.action != Intent.ACTION_MY_PACKAGE_REPLACED
        AutoStart.watch(c, launch = boot)
    }
}

class WakeWatcher : Service() {
    private val handler = Handler(Looper.getMainLooper())
    // Waits a moment so the Fire TV's own home screen has come up first and doesn't cover GarysTV.
    private val open = Runnable { AutoStart.launch(this) }
    private val wake = object : BroadcastReceiver() {
        override fun onReceive(c: Context, intent: Intent) {
            handler.removeCallbacks(open)
            handler.postDelayed(open, WAKE_DELAY)
        }
    }

    override fun onCreate() {
        super.onCreate()
        val chan = "autostart"
        if (Build.VERSION.SDK_INT >= 26) {
            getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(chan, "Start with the Fire TV", NotificationManager.IMPORTANCE_MIN))
        }
        @Suppress("DEPRECATION")
        val n = (if (Build.VERSION.SDK_INT >= 26) Notification.Builder(this, chan) else Notification.Builder(this))
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle("GarysTV")
            .setContentText("Opens GarysTV when the TV turns on (Settings > When it starts)")
            .build()
        if (Build.VERSION.SDK_INT >= 34) startForeground(1, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
        else startForeground(1, n)
        registerReceiver(wake, IntentFilter(Intent.ACTION_SCREEN_ON))
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!AutoStart.on(this)) { stopSelf(); return START_NOT_STICKY }
        if (intent?.getBooleanExtra(LAUNCH, false) == true) {
            handler.removeCallbacks(open)
            handler.postDelayed(open, BOOT_DELAY)
        }
        return START_STICKY
    }

    override fun onDestroy() {
        handler.removeCallbacks(open)
        try { unregisterReceiver(wake) } catch (_: Exception) { }
        super.onDestroy()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    companion object {
        const val LAUNCH = "launch"
        const val BOOT_DELAY = 4000L
        const val WAKE_DELAY = 2500L
    }
}
