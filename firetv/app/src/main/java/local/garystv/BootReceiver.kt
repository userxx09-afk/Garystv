package local.garystv

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

// Settings > When it starts > "Open GarysTV when this Fire TV turns on": when the Fire TV starts
// up (a full start, not waking from sleep), open GarysTV instead of staying on the Fire TV home.
// On newer Fire TVs (Android 10 and up) Android only lets an app open itself like this if it's
// allowed to "display over other apps"; without that the start is quietly ignored.
class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val action = intent.action ?: return
        if (action != Intent.ACTION_BOOT_COMPLETED && action != Intent.ACTION_LOCKED_BOOT_COMPLETED &&
            action != "android.intent.action.QUICKBOOT_POWERON") return
        if (!StartOnBoot.isOn(context)) return
        try {
            context.startActivity(Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        } catch (_: Exception) { /* Android said no */ }
    }
}

object StartOnBoot {
    private const val PREFS = "gtv"
    private const val KEY = "startOnBoot"
    fun isOn(context: Context) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getBoolean(KEY, false)
    fun set(context: Context, on: Boolean) = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putBoolean(KEY, on).apply()
}
