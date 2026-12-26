package ai.tlbx.health

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.HealthConnectFeatures
import androidx.health.connect.client.permission.HealthPermission
import androidx.health.connect.client.records.*
import kotlin.reflect.KClass

data class MetricPermissionSpec(
    val metricId: String,
    val label: String,
    val recordClass: KClass<out Record>,
    val permission: String
)

data class PermissionAuditReport(
    val sdkStatus: Int,
    val sdkStatusLabel: String,
    val grantedPermissions: Set<String>,
    val missingCorePermissions: List<MetricPermissionSpec>,
    val grantedCorePermissions: List<MetricPermissionSpec>,
    val historySupported: Boolean,
    val historyGranted: Boolean,
    val backgroundSupported: Boolean,
    val backgroundGranted: Boolean
) {
    val allCoreGranted: Boolean
        get() = sdkStatus == HealthConnectClient.SDK_AVAILABLE && missingCorePermissions.isEmpty()

    val allRecommendedGranted: Boolean
        get() = allCoreGranted && (!historySupported || historyGranted)

    fun missingPermissionsToRequest(): Set<String> {
        val set = mutableSetOf<String>()
        missingCorePermissions.forEach { set.add(it.permission) }
        if (historySupported && !historyGranted) {
            set.add(HealthPermission.PERMISSION_READ_HEALTH_DATA_HISTORY)
        }
        return set
    }
}

object HealthPermissions {
    val ALL_METRICS: List<MetricPermissionSpec> = listOf(
        MetricPermissionSpec("heart_rate", "Herzschlag", HeartRateRecord::class, HealthPermission.getReadPermission(HeartRateRecord::class)),
        MetricPermissionSpec("sleep", "Schlaf & Schlafphasen", SleepSessionRecord::class, HealthPermission.getReadPermission(SleepSessionRecord::class)),
        MetricPermissionSpec("steps", "Schritte", StepsRecord::class, HealthPermission.getReadPermission(StepsRecord::class)),
        MetricPermissionSpec("resting_heart_rate", "Ruhepuls", RestingHeartRateRecord::class, HealthPermission.getReadPermission(RestingHeartRateRecord::class)),
        MetricPermissionSpec("hrv", "HRV (RMSSD)", HeartRateVariabilityRmssdRecord::class, HealthPermission.getReadPermission(HeartRateVariabilityRmssdRecord::class)),
        MetricPermissionSpec("oxygen_saturation", "Blutsauerstoff (SpO2)", OxygenSaturationRecord::class, HealthPermission.getReadPermission(OxygenSaturationRecord::class)),
        MetricPermissionSpec("skin_temperature", "Hauttemperatur (Δ)", SkinTemperatureRecord::class, HealthPermission.getReadPermission(SkinTemperatureRecord::class)),
        MetricPermissionSpec("active_calories", "Aktive Kalorien", ActiveCaloriesBurnedRecord::class, HealthPermission.getReadPermission(ActiveCaloriesBurnedRecord::class)),
        MetricPermissionSpec("total_calories", "Gesamtkalorien", TotalCaloriesBurnedRecord::class, HealthPermission.getReadPermission(TotalCaloriesBurnedRecord::class)),
        MetricPermissionSpec("distance", "Distanz", DistanceRecord::class, HealthPermission.getReadPermission(DistanceRecord::class)),
        MetricPermissionSpec("elevation_gained", "Höhenmeter", ElevationGainedRecord::class, HealthPermission.getReadPermission(ElevationGainedRecord::class)),
        MetricPermissionSpec("speed", "Geschwindigkeit", SpeedRecord::class, HealthPermission.getReadPermission(SpeedRecord::class)),
        MetricPermissionSpec("floors_climbed", "Etagen", FloorsClimbedRecord::class, HealthPermission.getReadPermission(FloorsClimbedRecord::class)),
        MetricPermissionSpec("exercise", "Trainings / Workouts", ExerciseSessionRecord::class, HealthPermission.getReadPermission(ExerciseSessionRecord::class)),
        MetricPermissionSpec("respiratory_rate", "Atemfrequenz", RespiratoryRateRecord::class, HealthPermission.getReadPermission(RespiratoryRateRecord::class)),
        MetricPermissionSpec("weight", "Gewicht", WeightRecord::class, HealthPermission.getReadPermission(WeightRecord::class)),
        MetricPermissionSpec("body_fat", "Körperfett", BodyFatRecord::class, HealthPermission.getReadPermission(BodyFatRecord::class)),
        MetricPermissionSpec("body_temperature", "Körpertemperatur", BodyTemperatureRecord::class, HealthPermission.getReadPermission(BodyTemperatureRecord::class)),
        MetricPermissionSpec("vo2_max", "VO2 Max", Vo2MaxRecord::class, HealthPermission.getReadPermission(Vo2MaxRecord::class)),
        MetricPermissionSpec("blood_pressure", "Blutdruck", BloodPressureRecord::class, HealthPermission.getReadPermission(BloodPressureRecord::class)),
        MetricPermissionSpec("blood_glucose", "Blutzucker", BloodGlucoseRecord::class, HealthPermission.getReadPermission(BloodGlucoseRecord::class)),
        MetricPermissionSpec("nutrition", "Ernährung", NutritionRecord::class, HealthPermission.getReadPermission(NutritionRecord::class)),
        MetricPermissionSpec("hydration", "Wasserzufuhr", HydrationRecord::class, HealthPermission.getReadPermission(HydrationRecord::class))
    )

    val METRIC_BY_ID: Map<String, MetricPermissionSpec> = ALL_METRICS.associateBy { it.metricId }

    suspend fun audit(context: Context): PermissionAuditReport {
        val status = HealthConnectClient.getSdkStatus(context)
        val statusLabel = when (status) {
            HealthConnectClient.SDK_AVAILABLE -> "AVAILABLE"
            HealthConnectClient.SDK_UNAVAILABLE_PROVIDER_UPDATE_REQUIRED -> "UPDATE_REQUIRED"
            else -> "UNAVAILABLE"
        }

        if (status != HealthConnectClient.SDK_AVAILABLE) {
            return PermissionAuditReport(
                sdkStatus = status,
                sdkStatusLabel = statusLabel,
                grantedPermissions = emptySet(),
                missingCorePermissions = ALL_METRICS,
                grantedCorePermissions = emptyList(),
                historySupported = false,
                historyGranted = false,
                backgroundSupported = false,
                backgroundGranted = false
            )
        }

        val client = HealthConnectClient.getOrCreate(context)
        val granted = client.permissionController.getGrantedPermissions()
        val grantedCore = ALL_METRICS.filter { granted.contains(it.permission) }
        val missingCore = ALL_METRICS.filter { !granted.contains(it.permission) }

        val historySupported = runCatching {
            client.features.getFeatureStatus(HealthConnectFeatures.FEATURE_READ_HEALTH_DATA_HISTORY) ==
                HealthConnectFeatures.FEATURE_STATUS_AVAILABLE
        }.getOrDefault(false)

        val bgSupported = runCatching {
            client.features.getFeatureStatus(HealthConnectFeatures.FEATURE_READ_HEALTH_DATA_IN_BACKGROUND) ==
                HealthConnectFeatures.FEATURE_STATUS_AVAILABLE
        }.getOrDefault(false)

        return PermissionAuditReport(
            sdkStatus = status,
            sdkStatusLabel = statusLabel,
            grantedPermissions = granted,
            missingCorePermissions = missingCore,
            grantedCorePermissions = grantedCore,
            historySupported = historySupported,
            historyGranted = granted.contains(HealthPermission.PERMISSION_READ_HEALTH_DATA_HISTORY),
            backgroundSupported = bgSupported,
            backgroundGranted = granted.contains(HealthPermission.PERMISSION_READ_HEALTH_DATA_IN_BACKGROUND)
        )
    }
}
