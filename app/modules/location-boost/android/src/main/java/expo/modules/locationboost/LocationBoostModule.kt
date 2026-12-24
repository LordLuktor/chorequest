package expo.modules.locationboost

import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/**
 * Android only gives a closed app a new position a few times an hour, unless the app is
 * running a location foreground service. This starts one briefly when the server's
 * high-priority wake-up arrives, which is one of the moments Android permits it.
 */
class LocationBoostModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("LocationBoost")

    // Resolves to whether the service is running. Never rejects: without it the phone can
    // still answer with the position it has.
    AsyncFunction("start") { durationMs: Double, promise: Promise ->
      val context = appContext.reactContext?.applicationContext
      if (context == null || !mayStart(context)) {
        promise.resolve(false)
        return@AsyncFunction
      }
      LocationBoostService.onStarted(promise)
      try {
        // startService rather than startForegroundService: the latter crashes the app if
        // Android then refuses to let the service go to the foreground.
        val intent = Intent(context, LocationBoostService::class.java)
          .putExtra(LocationBoostService.EXTRA_DURATION, durationMs.toLong())
        if (context.startService(intent) == null) LocationBoostService.settle(false)
      } catch (e: Exception) {
        Log.w("LocationBoost", "Could not start", e)
        LocationBoostService.settle(false)
      }
    }

    AsyncFunction("stop") {
      appContext.reactContext?.applicationContext?.let {
        it.stopService(Intent(it, LocationBoostService::class.java))
      }
      Unit
    }
  }

  private fun mayStart(context: Context): Boolean {
    fun granted(permission: String) =
      ContextCompat.checkSelfPermission(context, permission) == PackageManager.PERMISSION_GRANTED
    val foreground = granted(Manifest.permission.ACCESS_FINE_LOCATION) || granted(Manifest.permission.ACCESS_COARSE_LOCATION)
    val background = Build.VERSION.SDK_INT < Build.VERSION_CODES.Q || granted(Manifest.permission.ACCESS_BACKGROUND_LOCATION)
    return foreground && background
  }
}
