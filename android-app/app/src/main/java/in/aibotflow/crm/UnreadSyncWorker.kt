package `in`.aibotflow.crm

import android.content.Context
import android.webkit.CookieManager
import androidx.work.Worker
import androidx.work.WorkerParameters
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL

/**
 * Periodic background worker that polls `/api/inbox/unread-count` using the
 * WebView's stored session cookies so the app icon badge updates even while
 * the app is minimized or closed (and clears immediately if logged out or read
 * from another device).
 */
class UnreadSyncWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : Worker(appContext, workerParams) {

    override fun doWork(): Result {
        return try {
            val baseUrl = "https://dash.aibotflow.in"
            val cookie = try {
                CookieManager.getInstance().getCookie(baseUrl)
            } catch (_: Exception) {
                null
            }

            if (cookie.isNullOrBlank()) {
                BadgeHelper.updateBadge(applicationContext, 0)
                return Result.success()
            }

            val url = URL("$baseUrl/api/inbox/unread-count")
            val conn = (url.openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = 10_000
                readTimeout = 10_000
                setRequestProperty("Cookie", cookie)
                setRequestProperty("Accept", "application/json")
            }

            try {
                if (conn.responseCode == HttpURLConnection.HTTP_OK) {
                    val body = conn.inputStream.bufferedReader().use { it.readText() }
                    val json = JSONObject(body)
                    val loggedIn = json.optBoolean("loggedIn", false)
                    val unreadMessages = if (loggedIn) json.optInt("unreadMessages", 0) else 0
                    BadgeHelper.updateBadge(applicationContext, unreadMessages)
                }
            } finally {
                conn.disconnect()
            }

            Result.success()
        } catch (_: Exception) {
            Result.retry()
        }
    }
}
