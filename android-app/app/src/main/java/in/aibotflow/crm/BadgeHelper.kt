package `in`.aibotflow.crm

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import android.os.Bundle
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat

/**
 * Updates the numeric unread message count badge on the Android home-screen
 * launcher icon (Samsung One UI, Xiaomi HyperOS/MIUI, OnePlus, Oppo, Vivo,
 * Pixel/Stock Android, Huawei, Sony) just like official WhatsApp.
 *
 * When count > 0:
 *   - Posts/updates a single silent badge notification with `.setNumber(count)`
 *     on a badge-enabled NotificationChannel (`setShowBadge(true)`).
 *   - Sends OEM launcher badge broadcasts/provider calls for legacy/custom launchers.
 *
 * When count == 0 (all messages read or user signed out):
 *   - Cancels the badge & message notifications and resets OEM badges to 0,
 *     immediately removing the count from the app logo.
 */
object BadgeHelper {

    private const val PREFS_NAME = "aibotflow_badge_prefs"
    private const val KEY_LAST_COUNT = "last_unread_count"

    const val BADGE_CHANNEL_ID = "aibotflow_unread_badge"
    private const val BADGE_CHANNEL_NAME = "Unread Message Count"
    const val UNREAD_BADGE_NOTIF_ID = 9001

    fun ensureBadgeChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val notifManager =
                context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val existing = notifManager.getNotificationChannel(BADGE_CHANNEL_ID)
            if (existing == null) {
                val channel = NotificationChannel(
                    BADGE_CHANNEL_ID,
                    BADGE_CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_LOW
                ).apply {
                    description = "Shows unread inbox message count on the app icon"
                    setShowBadge(true)
                    setSound(null, null)
                    enableVibration(false)
                    enableLights(false)
                }
                notifManager.createNotificationChannel(channel)
            }
        }
    }

    fun updateBadge(context: Context, rawCount: Int) {
        val count = if (rawCount > 0) rawCount else 0
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val prevCount = prefs.getInt(KEY_LAST_COUNT, -1)

        // Update OEM launcher badges first
        applyOemBadges(context, count)

        val notifManager =
            context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        if (count <= 0) {
            notifManager.cancel(UNREAD_BADGE_NOTIF_ID)
            if (prevCount > 0) {
                // Also clear individual message notifications once inbox is completely read
                notifManager.cancelAll()
            }
            prefs.edit().putInt(KEY_LAST_COUNT, 0).apply()
            return
        }

        // Avoid redundant notification updates if count hasn't changed
        if (prevCount == count) {
            return
        }

        ensureBadgeChannel(context)

        val hasNotifPerm = Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
            PackageManager.PERMISSION_GRANTED

        if (hasNotifPerm) {
            val intent = Intent(context, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            }
            val pendingIntent = PendingIntent.getActivity(
                context,
                UNREAD_BADGE_NOTIF_ID,
                intent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )

            val largeIcon = try {
                BitmapFactory.decodeResource(context.resources, R.mipmap.ic_launcher)
            } catch (_: Exception) {
                null
            }

            val messageLabel = if (count == 1) "1 unread message in Inbox" else "$count unread messages in Inbox"

            val builder = NotificationCompat.Builder(context, BADGE_CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_email)
                .setContentTitle("AI Botflow CRM")
                .setContentText(messageLabel)
                .setNumber(count)
                .setBadgeIconType(NotificationCompat.BADGE_ICON_SMALL)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setSilent(true)
                .setOnlyAlertOnce(true)
                .setAutoCancel(true)
                .setContentIntent(pendingIntent)

            if (largeIcon != null) {
                builder.setLargeIcon(largeIcon)
            }

            try {
                notifManager.notify(UNREAD_BADGE_NOTIF_ID, builder.build())
            } catch (_: Exception) {
                // ignore
            }
        }

        prefs.edit().putInt(KEY_LAST_COUNT, count).apply()
    }

    private fun applyOemBadges(context: Context, count: Int) {
        val packageName = context.packageName
        val launcherClassName = MainActivity::class.java.name

        // 1. Samsung TouchWiz / One UI broadcast
        try {
            val intent = Intent("android.intent.action.BADGE_COUNT_UPDATE").apply {
                putExtra("badge_count", count)
                putExtra("badge_count_package_name", packageName)
                putExtra("badge_count_class_name", launcherClassName)
            }
            context.sendBroadcast(intent)
        } catch (_: Exception) {
        }

        // 2. Huawei / Honor launcher content provider
        try {
            val extra = Bundle().apply {
                putString("package", packageName)
                putString("class", launcherClassName)
                putInt("badgenumber", count)
            }
            context.contentResolver.call(
                Uri.parse("content://com.huawei.android.launcher.settings/badge/"),
                "change_badge",
                null,
                extra
            )
        } catch (_: Exception) {
        }

        // 3. Vivo launcher broadcast
        try {
            val intent = Intent("launcher.action.CHANGE_APPLICATION_NOTIFICATION_NUM").apply {
                putExtra("packageName", packageName)
                putExtra("className", launcherClassName)
                putExtra("notificationNum", count)
            }
            context.sendBroadcast(intent)
        } catch (_: Exception) {
        }

        // 4. Oppo / Realme launcher content provider
        try {
            val extras = Bundle().apply {
                putInt("app_badge_count", count)
            }
            context.contentResolver.call(
                Uri.parse("content://com.android.badge/badge"),
                "setAppBadgeCount",
                null,
                extras
            )
        } catch (_: Exception) {
        }

        // 5. Sony launcher broadcast
        try {
            val intent = Intent("com.sonyericsson.home.action.UPDATE_BADGE").apply {
                putExtra("com.sonyericsson.home.intent.extra.badge.PACKAGE_NAME", packageName)
                putExtra("com.sonyericsson.home.intent.extra.badge.ACTIVITY_NAME", launcherClassName)
                putExtra("com.sonyericsson.home.intent.extra.badge.MESSAGE", if (count > 0) count.toString() else "")
                putExtra("com.sonyericsson.home.intent.extra.badge.SHOW_MESSAGE", count > 0)
            }
            context.sendBroadcast(intent)
        } catch (_: Exception) {
        }
    }
}
