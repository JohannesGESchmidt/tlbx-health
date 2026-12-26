package ai.tlbx.health

import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.Build
import kotlinx.coroutines.*
import okhttp3.*
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

enum class ConnectionState {
    DISCONNECTED,
    CONNECTING,
    CONNECTED,
    RECONNECT_WAITING
}

class ConnectorWebSocketClient(
    private val context: Context,
    private val queryExecutor: HealthQueryExecutor,
    private val scope: CoroutineScope,
    private val onStateChange: (ConnectionState, String) -> Unit,
    private val onQueryLog: (String) -> Unit
) {
    companion object {
        private const val CLOSE_CODE_REPLACED = 4000

        @Volatile
        private var currentOwner: ConnectorWebSocketClient? = null
    }

    private val httpClient = OkHttpClient.Builder()
        .pingInterval(10, TimeUnit.SECONDS)
        .connectTimeout(5, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile
    private var shouldRun = false

    @Volatile
    private var targetWsUrl: String? = null

    @Volatile
    private var activeSocket: WebSocket? = null

    private val connectionGen = AtomicLong(0)
    private var reconnectJob: Job? = null

    fun normalizeWsUrl(rawInput: String): String? {
        val trimmed = rawInput.trim()
        if (trimmed.isEmpty()) return null

        val withScheme = when {
            trimmed.startsWith("ws://", ignoreCase = true) -> trimmed
            trimmed.startsWith("wss://", ignoreCase = true) -> trimmed
            trimmed.startsWith("http://", ignoreCase = true) -> "ws://" + trimmed.substring(7)
            trimmed.startsWith("https://", ignoreCase = true) -> "wss://" + trimmed.substring(8)
            else -> "ws://$trimmed"
        }

        val noTrailingSlash = withScheme.trimEnd('/')
        return if (noTrailingSlash.endsWith("/ws/device")) {
            noTrailingSlash
        } else {
            "$noTrailingSlash/ws/device"
        }
    }

    fun start(rawUrl: String) {
        val wsUrl = normalizeWsUrl(rawUrl)
        if (wsUrl == null) {
            onStateChange(ConnectionState.DISCONNECTED, "Bitte gültige Dashboard-URL eingeben.")
            return
        }
        // Ensure only one ConnectorWebSocketClient in this process ever holds a live socket
        val previous = currentOwner
        if (previous != null && previous !== this) {
            previous.stop()
        }
        currentOwner = this

        shouldRun = true
        targetWsUrl = wsUrl
        reconnectJob?.cancel()
        closeSocketOnly()
        connectNow(wsUrl)
    }

    fun stop() {
        shouldRun = false
        connectionGen.incrementAndGet()
        reconnectJob?.cancel()
        reconnectJob = null
        closeSocketOnly()
        if (currentOwner === this) {
            currentOwner = null
        }
        onStateChange(ConnectionState.DISCONNECTED, "Manuell getrennt.")
    }

    fun pushPermissionsUpdate() {
        val ws = activeSocket ?: return
        scope.launch(Dispatchers.IO) {
            val report = HealthPermissions.audit(context)
            val msg = buildPermissionsPayload(report, id = null)
            ws.send(msg.toString())
        }
    }

    private fun closeSocketOnly() {
        val prev = activeSocket
        activeSocket = null
        try {
            prev?.close(1000, "Reconnect or stop")
        } catch (_: Throwable) {
        }
    }

    private fun connectNow(wsUrl: String) {
        if (!shouldRun) return
        val gen = connectionGen.incrementAndGet()
        onStateChange(ConnectionState.CONNECTING, "Verbinde mit $wsUrl …")
        val request = Request.Builder().url(wsUrl).build()

        val ws = httpClient.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (connectionGen.get() != gen || !shouldRun) {
                    webSocket.close(1000, "Stale socket")
                    return
                }
                activeSocket = webSocket
                onStateChange(ConnectionState.CONNECTED, "Verbunden mit $wsUrl")
                scope.launch(Dispatchers.IO) {
                    val report = HealthPermissions.audit(context)
                    val hello = buildHelloPayload(report)
                    webSocket.send(hello.toString())
                    onQueryLog("Verbunden · ${report.grantedCorePermissions.size}/${HealthPermissions.ALL_METRICS.size} Metriken freigegeben")
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (connectionGen.get() != gen) return
                scope.launch(Dispatchers.IO) {
                    handleServerMessage(webSocket, text)
                }
            }

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (connectionGen.get() == gen) {
                    activeSocket = null
                    if (code == CLOSE_CODE_REPLACED || reason.contains("Replaced by newer connection", ignoreCase = true)) {
                        shouldRun = false
                        onStateChange(ConnectionState.DISCONNECTED, "Durch neuere Verbindung ersetzt. Tippe auf Verbinden zum Übernehmen.")
                    } else {
                        scheduleReconnect("Verbindung geschlossen (${reason.ifBlank { "Server gestoppt" }})")
                    }
                }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (connectionGen.get() == gen) {
                    activeSocket = null
                    scheduleReconnect("Server nicht erreichbar (${t.message ?: t.javaClass.simpleName})")
                }
            }
        })
        if (connectionGen.get() == gen) {
            activeSocket = ws
        }
    }

    private fun scheduleReconnect(reason: String) {
        if (!shouldRun) {
            onStateChange(ConnectionState.DISCONNECTED, reason)
            return
        }
        val url = targetWsUrl ?: return
        onStateChange(ConnectionState.RECONNECT_WAITING, "$reason · Auto-Reconnect in 2,5s…")
        reconnectJob?.cancel()
        reconnectJob = scope.launch(Dispatchers.IO) {
            delay(2500)
            if (shouldRun && activeSocket == null) {
                connectNow(url)
            }
        }
    }

    private suspend fun handleServerMessage(webSocket: WebSocket, rawText: String) {
        val msg = runCatching { JSONObject(rawText) }.getOrNull() ?: return
        when (msg.optString("type")) {
            "welcome" -> {
                val name = msg.optString("serverName", "tlbx Health Dashboard")
                onQueryLog("Handshake OK ($name)")
            }

            "ping" -> {
                val pong = JSONObject().put("type", "pong").put("id", msg.optString("id"))
                webSocket.send(pong.toString())
            }

            "check_permissions" -> {
                val id = msg.optString("id", "")
                val report = HealthPermissions.audit(context)
                webSocket.send(buildPermissionsPayload(report, id).toString())
                onQueryLog("Berechtigungs-Check vom Dashboard ausgeführt")
            }

            "query" -> {
                val metric = msg.optString("metric", "?")
                val startIso = msg.optString("startTime", "").take(10)
                val endIso = msg.optString("endTime", "").take(10)
                val result = queryExecutor.executeQuery(msg)
                webSocket.send(result.toString())

                val err = if (result.isNull("error")) null else result.optString("error")
                val count = result.optJSONArray("records")?.length() ?: 0
                if (err != null) {
                    onQueryLog("Query $metric ($startIso..$endIso) → Fehler: $err")
                } else {
                    onQueryLog("Query $metric ($startIso..$endIso) → $count Einträge")
                }
            }
        }
    }

    private fun buildHelloPayload(report: PermissionAuditReport): JSONObject {
        val grantedArr = JSONArray()
        report.grantedPermissions.forEach { grantedArr.put(it) }

        val missingArr = JSONArray()
        report.missingCorePermissions.forEach { missingArr.put(it.permission) }

        val supportedArr = JSONArray()
        HealthPermissions.ALL_METRICS.forEach { supportedArr.put(it.metricId) }

        return JSONObject()
            .put("type", "hello")
            .put("appName", "tlbx Health Connector")
            .put("appVersion", "1.1.0")
            .put("deviceName", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
            .put("androidSdk", Build.VERSION.SDK_INT)
            .put("healthConnectStatus", report.sdkStatusLabel)
            .put("grantedPermissions", grantedArr)
            .put("missingPermissions", missingArr)
            .put("hasHistoryPermission", report.historyGranted)
            .put("hasBackgroundPermission", report.backgroundGranted)
            .put("supportedMetrics", supportedArr)
            .put("telemetry", collectPhoneTelemetry())
    }

    private fun collectPhoneTelemetry(): JSONObject {
        val intent = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
        val level = intent?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
        val scale = intent?.getIntExtra(BatteryManager.EXTRA_SCALE, 100) ?: 100
        val pct = if (level >= 0 && scale > 0) (level * 100) / scale else null
        val tempTenths = intent?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE) ?: Int.MIN_VALUE
        val voltage = intent?.getIntExtra(BatteryManager.EXTRA_VOLTAGE, -1) ?: -1
        val health = intent?.getIntExtra(BatteryManager.EXTRA_HEALTH, BatteryManager.BATTERY_HEALTH_UNKNOWN)
            ?: BatteryManager.BATTERY_HEALTH_UNKNOWN
        val status = intent?.getIntExtra(BatteryManager.EXTRA_STATUS, BatteryManager.BATTERY_STATUS_UNKNOWN)
            ?: BatteryManager.BATTERY_STATUS_UNKNOWN

        val healthLabel = when (health) {
            BatteryManager.BATTERY_HEALTH_GOOD -> "Gut"
            BatteryManager.BATTERY_HEALTH_OVERHEAT -> "Überhitzt"
            BatteryManager.BATTERY_HEALTH_DEAD -> "Defekt"
            BatteryManager.BATTERY_HEALTH_OVER_VOLTAGE -> "Überspannung"
            BatteryManager.BATTERY_HEALTH_COLD -> "Kalt"
            else -> "Unbekannt"
        }
        val statusLabel = when (status) {
            BatteryManager.BATTERY_STATUS_CHARGING -> "Lädt"
            BatteryManager.BATTERY_STATUS_DISCHARGING -> "Entlädt"
            BatteryManager.BATTERY_STATUS_FULL -> "Voll"
            BatteryManager.BATTERY_STATUS_NOT_CHARGING -> "Lädt nicht"
            else -> "Unbekannt"
        }
        val battery = JSONObject()
            .put("levelPct", pct ?: JSONObject.NULL)
            .put("temperatureC", if (tempTenths != Int.MIN_VALUE) tempTenths / 10.0 else JSONObject.NULL)
            .put("voltageMv", if (voltage > 0) voltage else JSONObject.NULL)
            .put("healthLabel", healthLabel)
            .put("statusLabel", statusLabel)
            .put("charging", status == BatteryManager.BATTERY_STATUS_CHARGING || status == BatteryManager.BATTERY_STATUS_FULL)

        return JSONObject()
            .put("osVersion", "Android ${Build.VERSION.RELEASE}")
            .put("buildId", Build.DISPLAY)
            .put("securityPatch", Build.VERSION.SECURITY_PATCH)
            .put("battery", battery)
    }

    private fun buildPermissionsPayload(report: PermissionAuditReport, id: String?): JSONObject {
        val grantedArr = JSONArray()
        report.grantedPermissions.forEach { grantedArr.put(it) }
        val missingArr = JSONArray()
        report.missingCorePermissions.forEach { missingArr.put(it.permission) }

        return JSONObject()
            .put("type", "permissions_status")
            .apply { if (!id.isNullOrBlank()) put("id", id) }
            .put("healthConnectStatus", report.sdkStatusLabel)
            .put("grantedPermissions", grantedArr)
            .put("missingPermissions", missingArr)
            .put("hasHistoryPermission", report.historyGranted)
            .put("hasBackgroundPermission", report.backgroundGranted)
    }
}
