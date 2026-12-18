package `in`.aibotflow.crm

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioAttributes
import android.media.MediaPlayer
import android.media.RingtoneManager
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.os.Handler
import android.os.Looper
import android.view.MotionEvent
import android.view.View
import android.webkit.CookieManager
import android.webkit.DownloadListener
import android.webkit.JavascriptInterface
import android.webkit.PermissionRequest
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Toast
import androidx.activity.OnBackPressedCallback
import androidx.activity.result.PickVisualMediaRequest
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import androidx.work.Constraints
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import `in`.aibotflow.crm.R
import `in`.aibotflow.crm.databinding.ActivityMainBinding
import java.util.concurrent.TimeUnit

class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private val appUrl = "https://dash.aibotflow.in/inbox"

    private var filePathCallback: ValueCallback<Array<Uri>>? = null
    private var pendingPermissionRequest: PermissionRequest? = null

    // Notification channel ID
    private val NOTIF_CHANNEL_ID = "aibotflow_messages"
    private val NOTIF_CHANNEL_NAME = "Message Notifications"
    private var notifIdCounter = 1000

    // JavaScript bridge exposed to web app for native notifications & sound
    inner class AndroidBridge {
        @JavascriptInterface
        fun showNotification(title: String, body: String) {
            Handler(Looper.getMainLooper()).post {
                showNativeNotification(title, body)
            }
        }

        @JavascriptInterface
        fun playNotificationSound() {
            Handler(Looper.getMainLooper()).post {
                playMsgSound()
            }
        }

        @JavascriptInterface
        fun setUnreadCount(count: Int) {
            Handler(Looper.getMainLooper()).post {
                BadgeHelper.updateBadge(applicationContext, count)
            }
        }

        @JavascriptInterface
        fun isAndroid(): Boolean = true
    }

    private fun playMsgSound() {
        try {
            val notification = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
            val mp = MediaPlayer()
            mp.setAudioAttributes(
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build()
            )
            mp.setDataSource(applicationContext, notification)
            mp.prepare()
            mp.setOnCompletionListener { it.release() }
            mp.start()
        } catch (e: Exception) {
            // fallback: ringtone
            try {
                val ringtone = RingtoneManager.getRingtone(
                    applicationContext,
                    RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
                )
                ringtone?.play()
            } catch (ex: Exception) {
                // ignore
            }
        }
    }

    private fun showNativeNotification(title: String, body: String) {
        val notifManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                NOTIF_CHANNEL_ID,
                NOTIF_CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "New message notifications from AI Botflow CRM"
                setShowBadge(true)
                enableLights(true)
                enableVibration(true)
            }
            notifManager.createNotificationChannel(channel)
        }

        val intent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val pendingIntent = PendingIntent.getActivity(
            this, 0, intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        val notif = NotificationCompat.Builder(this, NOTIF_CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_email)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
            .setDefaults(NotificationCompat.DEFAULT_SOUND or NotificationCompat.DEFAULT_VIBRATE)
            .build()

        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            == PackageManager.PERMISSION_GRANTED) {
            notifManager.notify(notifIdCounter++, notif)
        }
    }
    // Photos and videos: the system Photo Picker. It needs no storage or
    // media permission — the user hands over only the items they pick.
    private val photoPickerLauncher = registerForActivityResult(
        ActivityResultContracts.PickVisualMedia()
    ) { uri ->
        filePathCallback?.onReceiveValue(if (uri != null) arrayOf(uri) else null)
        filePathCallback = null
    }

    private val multiPhotoPickerLauncher = registerForActivityResult(
        ActivityResultContracts.PickMultipleVisualMedia()
    ) { uris ->
        filePathCallback?.onReceiveValue(if (uris.isNotEmpty()) uris.toTypedArray() else null)
        filePathCallback = null
    }

    /**
     * Which Photo Picker to show for an `<input type="file" accept="…">`, or
     * null when the input also takes documents (those use the system
     * document picker).
     */
    private fun visualMediaTypeFor(acceptTypes: Array<String>?): ActivityResultContracts.PickVisualMedia.VisualMediaType? {
        val types = (acceptTypes ?: emptyArray())
            .flatMap { it.split(",") }
            .map { it.trim().lowercase() }
            .filter { it.isNotEmpty() }
            .map { t ->
                if (t.startsWith(".")) {
                    android.webkit.MimeTypeMap.getSingleton().getMimeTypeFromExtension(t.removePrefix(".")) ?: t
                } else t
            }
        if (types.isEmpty()) return null
        val allImages = types.all { it.startsWith("image/") }
        val allVideos = types.all { it.startsWith("video/") }
        val allVisual = types.all { it.startsWith("image/") || it.startsWith("video/") }
        return when {
            allImages -> ActivityResultContracts.PickVisualMedia.ImageOnly
            allVideos -> ActivityResultContracts.PickVisualMedia.VideoOnly
            allVisual -> ActivityResultContracts.PickVisualMedia.ImageAndVideo
            else -> null
        }
    }

    // Activity result launcher for the system document picker (files, audio, docs)
    private val filePickerLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { result ->
        if (result.resultCode == RESULT_OK) {
            val data = result.data
            val uris = when {
                data?.clipData != null -> {
                    val count = data.clipData!!.itemCount
                    Array(count) { i -> data.clipData!!.getItemAt(i).uri }
                }
                data?.data != null -> arrayOf(data.data!!)
                else -> null
            }
            filePathCallback?.onReceiveValue(uris)
        } else {
            filePathCallback?.onReceiveValue(null)
        }
        filePathCallback = null
    }

    // Permission launcher for audio recording & camera (WhatsApp voice notes and photos)
    private val runtimePermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { permissions ->
        val audioGranted = permissions[Manifest.permission.RECORD_AUDIO] == true
        val cameraGranted = permissions[Manifest.permission.CAMERA] == true

        pendingPermissionRequest?.let { request ->
            val requestedResources = request.resources
            val grantedList = mutableListOf<String>()

            if (audioGranted && requestedResources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                grantedList.add(PermissionRequest.RESOURCE_AUDIO_CAPTURE)
            }
            if (cameraGranted && requestedResources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) {
                grantedList.add(PermissionRequest.RESOURCE_VIDEO_CAPTURE)
            }

            if (grantedList.isNotEmpty()) {
                request.grant(grantedList.toTypedArray())
            } else {
                request.deny()
            }
            pendingPermissionRequest = null
        }
    }

    // Notification permission launcher (Android 13+ required for notifications & icon badge count)
    private val notificationPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { /* granted or denied — badge helper checks permission safely */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        // Create notification channels early (with launcher badge enabled)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val notifManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            val channel = NotificationChannel(
                NOTIF_CHANNEL_ID,
                NOTIF_CHANNEL_NAME,
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "New message notifications from AI Botflow CRM"
                setShowBadge(true)
                enableVibration(true)
            }
            notifManager.createNotificationChannel(channel)
        }
        BadgeHelper.ensureBadgeChannel(this)

        // Request POST_NOTIFICATIONS on Android 13+ so notifications & icon badges show up
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED
        ) {
            notificationPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
        }

        scheduleBackgroundUnreadSync()

        setupWebView()
        setupBackNavigation()
        setupRetryButton()

        loadUrl(appUrl)
    }

    private fun scheduleBackgroundUnreadSync() {
        try {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val workRequest = PeriodicWorkRequestBuilder<UnreadSyncWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            WorkManager.getInstance(applicationContext).enqueueUniquePeriodicWork(
                "aibotflow_unread_badge_sync",
                ExistingPeriodicWorkPolicy.KEEP,
                workRequest
            )
        } catch (_: Exception) {
            // ignore
        }
    }

    @SuppressLint("SetJavaScriptEnabled", "ClickableViewAccessibility")
    private fun setupWebView() {
        val settings = binding.webView.settings
        settings.javaScriptEnabled = true
        settings.domStorageEnabled = true
        settings.databaseEnabled = true
        // Fixed-size page: no pinch/double-tap zoom, no font scaling, no
        // overview shrink — keyboard open/close must never change page scale.
        settings.useWideViewPort = true
        settings.loadWithOverviewMode = false
        settings.setSupportZoom(false)
        settings.builtInZoomControls = false
        settings.displayZoomControls = false
        settings.textZoom = 100
        settings.mediaPlaybackRequiresUserGesture = false
        settings.allowFileAccess = true
        settings.allowContentAccess = true
        settings.cacheMode = WebSettings.LOAD_DEFAULT
        // Hardware-accelerated GPU compositing for smooth 60fps inbox scrolling
        binding.webView.setLayerType(View.LAYER_TYPE_HARDWARE, null)

        // Append custom app identifier to User-Agent
        val defaultUserAgent = settings.userAgentString
        settings.userAgentString = "$defaultUserAgent AIBotflowCRM/${BuildConfig.VERSION_NAME} (Android)"

        // Enable cookies
        val cookieManager = CookieManager.getInstance()
        cookieManager.setAcceptCookie(true)
        cookieManager.setAcceptThirdPartyCookies(binding.webView, true)

        binding.webView.isVerticalScrollBarEnabled = false
        binding.webView.isHorizontalScrollBarEnabled = false
        binding.webView.overScrollMode = View.OVER_SCROLL_NEVER
        binding.webView.isNestedScrollingEnabled = true

        // Expose native bridge to JavaScript
        binding.webView.addJavascriptInterface(AndroidBridge(), "AndroidBridge")

        binding.webView.webViewClient = object : WebViewClient() {
            override fun shouldOverrideUrlLoading(view: WebView?, request: WebResourceRequest?): Boolean {
                val url = request?.url?.toString() ?: return false

                // Keep dash.aibotflow.in internal
                if (url.startsWith("https://dash.aibotflow.in") || url.startsWith("https://behqbokdnwsaflapewjf.supabase.co")) {
                    return false
                }

                // WhatsApp, mailto, tel, and external links open in device apps
                return try {
                    val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                    startActivity(intent)
                    true
                } catch (e: Exception) {
                    false
                }
            }

            // If the WebView ever scales anyway (keyboard / focus), snap back to 1x.
            override fun onScaleChanged(view: WebView?, oldScale: Float, newScale: Float) {
                super.onScaleChanged(view, oldScale, newScale)
                if (view != null && Math.abs(newScale - oldScale) > 0.01f) {
                    view.post { view.zoomBy(oldScale / newScale) }
                }
            }

            override fun onPageFinished(view: WebView?, url: String?) {
                super.onPageFinished(view, url)
                binding.progressBar.visibility = View.GONE
                CookieManager.getInstance().flush()
                if (url != null && (url.contains("/login") || url.contains("/signup"))) {
                    BadgeHelper.updateBadge(applicationContext, 0)
                }
            }

            override fun onReceivedError(view: WebView?, request: WebResourceRequest?, error: WebResourceError?) {
                if (request?.isForMainFrame == true) {
                    binding.progressBar.visibility = View.GONE
                    if (!isNetworkAvailable()) {
                        showErrorView()
                    }
                }
            }
        }

        binding.webView.webChromeClient = object : WebChromeClient() {
            override fun onProgressChanged(view: WebView?, newProgress: Int) {
                if (newProgress < 100) {
                    binding.progressBar.visibility = View.VISIBLE
                    binding.progressBar.progress = newProgress
                } else {
                    binding.progressBar.visibility = View.GONE
                }
            }

            // HTML5 File Chooser (<input type="file"> support)
            override fun onShowFileChooser(
                webView: WebView?,
                filePathCallback: ValueCallback<Array<Uri>>?,
                fileChooserParams: FileChooserParams?
            ): Boolean {
                this@MainActivity.filePathCallback?.onReceiveValue(null)
                this@MainActivity.filePathCallback = filePathCallback

                try {
                    val visual = visualMediaTypeFor(fileChooserParams?.acceptTypes)
                    if (visual != null) {
                        // Photos / videos → Photo Picker (no permission).
                        val request = PickVisualMediaRequest(visual)
                        if (fileChooserParams?.mode == FileChooserParams.MODE_OPEN_MULTIPLE) {
                            multiPhotoPickerLauncher.launch(request)
                        } else {
                            photoPickerLauncher.launch(request)
                        }
                    } else {
                        // Documents and anything else → system document picker (no permission).
                        val intent = fileChooserParams?.createIntent() ?: Intent(Intent.ACTION_GET_CONTENT).apply {
                            type = "*/*"
                            addCategory(Intent.CATEGORY_OPENABLE)
                        }
                        filePickerLauncher.launch(intent)
                    }
                } catch (e: Exception) {
                    this@MainActivity.filePathCallback = null
                    return false
                }
                return true
            }

            // WebRTC / Microphone / Camera Permissions (for WhatsApp voice recording & photos)
            override fun onPermissionRequest(request: PermissionRequest?) {
                if (request == null) return

                val requestedResources = request.resources
                val permissionsToAsk = mutableListOf<String>()

                if (requestedResources.contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) {
                    if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.RECORD_AUDIO)
                        != PackageManager.PERMISSION_GRANTED) {
                        permissionsToAsk.add(Manifest.permission.RECORD_AUDIO)
                    }
                }

                if (requestedResources.contains(PermissionRequest.RESOURCE_VIDEO_CAPTURE)) {
                    if (ContextCompat.checkSelfPermission(this@MainActivity, Manifest.permission.CAMERA)
                        != PackageManager.PERMISSION_GRANTED) {
                        permissionsToAsk.add(Manifest.permission.CAMERA)
                    }
                }

                if (permissionsToAsk.isNotEmpty()) {
                    pendingPermissionRequest = request
                    runtimePermissionLauncher.launch(permissionsToAsk.toTypedArray())
                } else {
                    request.grant(request.resources)
                }
            }
        }

        // Native Download Listener for exports, receipts, media files
        binding.webView.setDownloadListener(DownloadListener { url, userAgent, contentDisposition, mimetype, _ ->
            try {
                val request = DownloadManager.Request(Uri.parse(url)).apply {
                    setMimeType(mimetype)
                    addRequestHeader("cookie", CookieManager.getInstance().getCookie(url))
                    addRequestHeader("User-Agent", userAgent)
                    setDescription(getString(R.string.downloading))
                    setTitle(url.substringAfterLast('/'))
                    setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
                    setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, url.substringAfterLast('/'))
                }
                val dm = getSystemService(Context.DOWNLOAD_SERVICE) as DownloadManager
                dm.enqueue(request)
                Toast.makeText(this@MainActivity, R.string.downloading, Toast.LENGTH_SHORT).show()
            } catch (e: Exception) {
                // Fallback to external browser
                val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url))
                startActivity(intent)
            }
        })
    }

    private fun setupBackNavigation() {
        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                // If a chat conversation is currently open, close it first and return to conversation list (1 step back)
                binding.webView.evaluateJavascript(
                    "(function() { if (typeof window.__inboxHasActiveConversation === 'function' && window.__inboxHasActiveConversation()) { if (typeof window.__inboxCloseActiveConversation === 'function') { window.__inboxCloseActiveConversation(); return true; } } return false; })();"
                ) { result ->
                    val handled = result?.trim()?.equals("true", ignoreCase = true) == true
                    if (!handled) {
                        if (binding.webView.canGoBack()) {
                            binding.webView.goBack()
                        } else {
                            finish()
                        }
                    }
                }
            }
        })
    }

    private fun setupRetryButton() {
        binding.btnRetry.setOnClickListener {
            if (isNetworkAvailable()) {
                hideErrorView()
                binding.webView.reload()
            } else {
                Toast.makeText(this, R.string.no_internet, Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun loadUrl(url: String) {
        if (isNetworkAvailable()) {
            hideErrorView()
            binding.webView.loadUrl(url)
        } else {
            showErrorView()
        }
    }

    private fun showErrorView() {
        binding.errorView.visibility = View.VISIBLE
        binding.webView.visibility = View.GONE
    }

    private fun hideErrorView() {
        binding.errorView.visibility = View.GONE
        binding.webView.visibility = View.VISIBLE
    }

    private fun isNetworkAvailable(): Boolean {
        val connectivityManager = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val network = connectivityManager.activeNetwork ?: return false
        val capabilities = connectivityManager.getNetworkCapabilities(network) ?: return false
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    override fun onResume() {
        super.onResume()
        binding.webView.onResume()
        CookieManager.getInstance().flush()
    }

    override fun onPause() {
        super.onPause()
        binding.webView.onPause()
        CookieManager.getInstance().flush()
    }

    override fun onDestroy() {
        binding.webView.destroy()
        super.onDestroy()
    }
}
