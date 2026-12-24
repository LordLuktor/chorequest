package expo.modules.locationboost

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import expo.modules.kotlin.Promise

class LocationBoostService : Service() {
  private val handler = Handler(Looper.getMainLooper())
  private val stop = Runnable { stopSelf() }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val duration = (intent?.getLongExtra(EXTRA_DURATION, MAX_MS) ?: MAX_MS).coerceIn(1_000L, MAX_MS)
    try {
      val type = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_LOCATION else 0
      ServiceCompat.startForeground(this, NOTIFICATION_ID, buildNotification(), type)
      // Each wake-up extends it. The timer is native, so it stops even if JS never does.
      handler.removeCallbacks(stop)
      handler.postDelayed(stop, duration)
      settle(true)
    } catch (e: Exception) {
      Log.w("LocationBoost", "Android refused the foreground service", e)
      settle(false)
      stopSelf()
    }
    return START_NOT_STICKY
  }

  override fun onDestroy() {
    handler.removeCallbacks(stop)
    settle(false)
    super.onDestroy()
  }

  private fun buildNotification(): Notification {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val channel = NotificationChannel(CHANNEL_ID, "Location checks", NotificationManager.IMPORTANCE_LOW)
      channel.description = "Shown while your family is looking at where you are"
      getSystemService(NotificationManager::class.java).createNotificationChannel(channel)
    }
    val open = packageManager.getLaunchIntentForPackage(packageName)?.let {
      PendingIntent.getActivity(this, 0, it, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
    }
    return NotificationCompat.Builder(this, CHANNEL_ID)
      .setSmallIcon(applicationInfo.icon)
      .setContentTitle("ChoreQuest")
      .setContentText("Sharing your location with your family")
      .setCategory(NotificationCompat.CATEGORY_SERVICE)
      .setContentIntent(open)
      .build()
  }

  companion object {
    const val EXTRA_DURATION = "durationMs"
    private const val MAX_MS = 60_000L
    private const val NOTIFICATION_ID = 481_900
    private const val CHANNEL_ID = "location-boost"

    private val waiting = mutableListOf<Promise>()

    fun onStarted(promise: Promise) {
      synchronized(waiting) { waiting.add(promise) }
    }

    fun settle(started: Boolean) {
      val promises = synchronized(waiting) { waiting.toList().also { waiting.clear() } }
      promises.forEach { it.resolve(started) }
    }
  }
}
