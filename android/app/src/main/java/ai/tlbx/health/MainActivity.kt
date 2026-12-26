package ai.tlbx.health

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.view.WindowManager
import android.widget.Button
import android.widget.EditText
import android.widget.TextView
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.PermissionController
import androidx.lifecycle.lifecycleScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale

class MainActivity : AppCompatActivity() {

    companion object {
        private const val PREFS_NAME = "tlbx_health_connector_prefs"
        private const val KEY_SERVER_URL = "server_url"
        private const val MAX_LOG_LINES = 14
        private const val PERM_ACCESS_LOCAL_NETWORK = "android.permission.ACCESS_LOCAL_NETWORK"
    }

    private lateinit var urlInput: EditText
    private lateinit var connectBtn: Button
    private lateinit var disconnectBtn: Button
    private lateinit var connectionStatusText: TextView
    private lateinit var connectionDetailText: TextView

    private lateinit var checkPermissionsBtn: Button
    private lateinit var grantPermissionsBtn: Button
    private lateinit var openHealthConnectBtn: Button
    private lateinit var permissionSummaryText: TextView
    private lateinit var permissionListText: TextView
    private lateinit var queryLogText: TextView

    private lateinit var queryExecutor: HealthQueryExecutor
    private lateinit var connectorClient: ConnectorWebSocketClient

    private var lastAudit: PermissionAuditReport? = null
    private val logLines = ArrayDeque<String>()
    private val timeFormat = SimpleDateFormat("HH:mm:ss", Locale.GERMANY)

    private val requestPermissionsLauncher = registerForActivityResult(
        PermissionController.createRequestPermissionResultContract()
    ) { _ ->
        runPermissionCheck(notifyServer = true)
    }

    private val requestLocalNetworkLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { _ ->
        runPermissionCheck(notifyServer = true)
        val saved = urlInput.text.toString().trim()
        if (saved.isNotBlank()) {
            connectorClient.start(saved)
        }
    }

    private fun isLocalNetworkGranted(): Boolean {
        if (Build.VERSION.SDK_INT < 37) return true
        return ContextCompat.checkSelfPermission(this, PERM_ACCESS_LOCAL_NETWORK) == PackageManager.PERMISSION_GRANTED
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        urlInput = findViewById(R.id.urlInput)
        connectBtn = findViewById(R.id.connectBtn)
        disconnectBtn = findViewById(R.id.disconnectBtn)
        connectionStatusText = findViewById(R.id.connectionStatusText)
        connectionDetailText = findViewById(R.id.connectionDetailText)

        checkPermissionsBtn = findViewById(R.id.checkPermissionsBtn)
        grantPermissionsBtn = findViewById(R.id.grantPermissionsBtn)
        openHealthConnectBtn = findViewById(R.id.openHealthConnectBtn)
        permissionSummaryText = findViewById(R.id.permissionSummaryText)
        permissionListText = findViewById(R.id.permissionListText)
        queryLogText = findViewById(R.id.queryLogText)

        queryExecutor = HealthQueryExecutor(applicationContext)
        connectorClient = ConnectorWebSocketClient(
            context = applicationContext,
            queryExecutor = queryExecutor,
            scope = lifecycleScope,
            onStateChange = { state, detail -> runOnUiThread { renderConnectionState(state, detail) } },
            onQueryLog = { line -> runOnUiThread { appendLog(line) } }
        )

        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val savedUrl = prefs.getString(KEY_SERVER_URL, "") ?: ""
        if (savedUrl.isNotBlank()) {
            urlInput.setText(savedUrl)
        }

        connectBtn.setOnClickListener {
            val url = urlInput.text.toString().trim()
            prefs.edit().putString(KEY_SERVER_URL, url).apply()
            connectorClient.start(url)
        }

        disconnectBtn.setOnClickListener {
            connectorClient.stop()
        }

        checkPermissionsBtn.setOnClickListener {
            runPermissionCheck(notifyServer = true)
        }

        grantPermissionsBtn.setOnClickListener {
            launchGrantMissingPermissions()
        }

        openHealthConnectBtn.setOnClickListener {
            openHealthConnectSettings()
        }

        // Initial permission check + auto-connect if URL is already saved
        runPermissionCheck(notifyServer = false)
        if (savedUrl.isNotBlank()) {
            connectorClient.start(savedUrl)
        }
    }

    override fun onResume() {
        super.onResume()
        // Refresh permissions when returning from Health Connect system settings
        runPermissionCheck(notifyServer = true)
    }

    override fun onDestroy() {
        connectorClient.stop()
        super.onDestroy()
    }

    private fun renderConnectionState(state: ConnectionState, detail: String) {
        when (state) {
            ConnectionState.CONNECTED -> {
                connectionStatusText.text = "● Verbunden"
                connectionStatusText.setTextColor(ContextCompat.getColor(this, R.color.tlbx_green))
                window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
            ConnectionState.CONNECTING -> {
                connectionStatusText.text = "◌ Verbinde…"
                connectionStatusText.setTextColor(ContextCompat.getColor(this, R.color.tlbx_accent))
            }
            ConnectionState.RECONNECT_WAITING -> {
                connectionStatusText.text = "↻ Auto-Reconnect aktiv"
                connectionStatusText.setTextColor(ContextCompat.getColor(this, R.color.tlbx_amber))
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
            ConnectionState.DISCONNECTED -> {
                connectionStatusText.text = "○ Getrennt"
                connectionStatusText.setTextColor(ContextCompat.getColor(this, R.color.tlbx_muted))
                window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            }
        }
        connectionDetailText.text = detail
    }

    private fun runPermissionCheck(notifyServer: Boolean) {
        lifecycleScope.launch {
            val report = withContext(Dispatchers.IO) {
                HealthPermissions.audit(applicationContext)
            }
            lastAudit = report
            renderPermissionAudit(report)
            if (notifyServer) {
                connectorClient.pushPermissionsUpdate()
            }
        }
    }

    private fun renderPermissionAudit(report: PermissionAuditReport) {
        if (report.sdkStatus != HealthConnectClient.SDK_AVAILABLE) {
            permissionSummaryText.text = when (report.sdkStatus) {
                HealthConnectClient.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED ->
                    "✗ Health Connect braucht ein Update."
                else ->
                    "✗ Health Connect ist auf diesem Gerät nicht verfügbar."
            }
            permissionSummaryText.setTextColor(ContextCompat.getColor(this, R.color.tlbx_red))
            permissionListText.text = "Bitte Health Connect im System prüfen bzw. aktivieren."
            grantPermissionsBtn.isEnabled = false
            return
        }

        val totalCore = HealthPermissions.ALL_METRICS.size
        val grantedCore = report.grantedCorePermissions.size
        val localNetOk = isLocalNetworkGranted()
        val missingCount = report.missingPermissionsToRequest().size + if (localNetOk) 0 else 1

        if (missingCount == 0) {
            permissionSummaryText.text = "✓ Alles bereit ($grantedCore/$totalCore Metriken + Verlauf + LAN)"
            permissionSummaryText.setTextColor(ContextCompat.getColor(this, R.color.tlbx_green))
            grantPermissionsBtn.isEnabled = false
        } else {
            permissionSummaryText.text = "⚠ $grantedCore/$totalCore Metriken freigegeben ($missingCount fehlen)"
            permissionSummaryText.setTextColor(ContextCompat.getColor(this, R.color.tlbx_amber))
            grantPermissionsBtn.isEnabled = true
        }

        val sb = StringBuilder()
        sb.appendLine("SDK: Health Connect verfügbar")
        sb.appendLine("${if (localNetOk) "✓" else "✗"} Lokales Netzwerk (WLAN-Zugriff)")
        if (report.historySupported) {
            val mark = if (report.historyGranted) "✓" else "✗"
            sb.appendLine("$mark Verlaufsdaten (> 30 Tage / Jahr)")
        }
        if (report.backgroundSupported) {
            val mark = if (report.backgroundGranted) "✓" else "·"
            sb.appendLine("$mark Hintergrundzugriff (optional)")
        }
        sb.appendLine("────────────────────────────")
        for (spec in HealthPermissions.ALL_METRICS) {
            val ok = report.grantedPermissions.contains(spec.permission)
            sb.appendLine("${if (ok) "✓" else "✗"} ${spec.label}")
        }
        permissionListText.text = sb.toString().trimEnd()
    }

    private fun launchGrantMissingPermissions() {
        if (!isLocalNetworkGranted()) {
            requestLocalNetworkLauncher.launch(PERM_ACCESS_LOCAL_NETWORK)
            return
        }
        lifecycleScope.launch {
            val report = lastAudit ?: withContext(Dispatchers.IO) { HealthPermissions.audit(applicationContext) }
            val missing = report.missingPermissionsToRequest()
            if (missing.isNotEmpty()) {
                requestPermissionsLauncher.launch(missing)
            } else {
                runPermissionCheck(notifyServer = true)
            }
        }
    }

    private fun openHealthConnectSettings() {
        val intent = Intent(HealthConnectClient.ACTION_HEALTH_CONNECT_SETTINGS)
        if (intent.resolveActivity(packageManager) != null) {
            startActivity(intent)
        } else {
            val fallback = Intent(Intent.ACTION_VIEW, Uri.parse("market://details?id=com.google.android.apps.healthdata"))
            runCatching { startActivity(fallback) }
        }
    }

    private fun appendLog(line: String) {
        val stamped = "[${timeFormat.format(Date())}] $line"
        logLines.addFirst(stamped)
        while (logLines.size > MAX_LOG_LINES) {
            logLines.removeLast()
        }
        queryLogText.text = logLines.joinToString("\n")
    }
}
