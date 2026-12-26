package ai.tlbx.health

import android.content.Context
import androidx.health.connect.client.HealthConnectClient
import androidx.health.connect.client.records.*
import androidx.health.connect.client.request.ReadRecordsRequest
import androidx.health.connect.client.time.TimeRangeFilter
import org.json.JSONArray
import org.json.JSONObject
import java.time.Duration
import java.time.Instant

class HealthQueryExecutor(private val context: Context) {

    suspend fun executeQuery(requestJson: JSONObject): JSONObject {
        val id = requestJson.optString("id", "")
        val metric = requestJson.optString("metric", "")
        val startIso = requestJson.optString("startTime", "")
        val endIso = requestJson.optString("endTime", "")
        val pageToken = if (requestJson.isNull("pageToken")) null else requestJson.optString("pageToken", "").ifBlank { null }
        val pageSize = requestJson.optInt("pageSize", 1000).coerceIn(10, 5000)

        val response = JSONObject()
            .put("type", "query_result")
            .put("id", id)
            .put("metric", metric)

        val spec = HealthPermissions.METRIC_BY_ID[metric]
        if (spec == null) {
            return response.put("records", JSONArray()).put("error", "Unbekannte Metrik: $metric")
        }

        if (HealthConnectClient.getSdkStatus(context) != HealthConnectClient.SDK_AVAILABLE) {
            return response.put("records", JSONArray()).put("error", "Health Connect nicht verfügbar")
        }

        val startInstant = runCatching { Instant.parse(startIso) }.getOrNull()
        val endInstant = runCatching { Instant.parse(endIso) }.getOrNull()
        if (startInstant == null || endInstant == null || !endInstant.isAfter(startInstant)) {
            return response.put("records", JSONArray()).put("error", "Ungültiger Zeitraum")
        }

        val client = HealthConnectClient.getOrCreate(context)
        val granted = client.permissionController.getGrantedPermissions()
        if (!granted.contains(spec.permission)) {
            return response.put("records", JSONArray()).put("error", "Berechtigung fehlt: ${spec.label}")
        }

        val range = TimeRangeFilter.between(startInstant, endInstant)

        return try {
            val req = ReadRecordsRequest(
                recordType = spec.recordClass,
                timeRangeFilter = range,
                pageSize = pageSize,
                pageToken = pageToken
            )
            val result = client.readRecords(req)
            val out = JSONArray()
            for (record in result.records) {
                serializeRecord(metric, record, out)
            }
            response
                .put("records", out)
                .put("nextPageToken", result.pageToken ?: JSONObject.NULL)
                .put("error", JSONObject.NULL)
        } catch (se: SecurityException) {
            response.put("records", JSONArray()).put("error", "Keine Berechtigung: ${se.message}")
        } catch (t: Throwable) {
            response.put("records", JSONArray()).put("error", t.message ?: t.javaClass.simpleName)
        }
    }

    private fun serializeRecord(metric: String, record: Record, out: JSONArray) {
        val uid = record.metadata.id
        val source = record.metadata.dataOrigin.packageName

        when (record) {
            is HeartRateRecord -> {
                for (sample in record.samples) {
                    val ts = sample.time.toEpochMilli()
                    out.put(
                        JSONObject()
                            .put("uid", "$uid#$ts")
                            .put("startMs", ts)
                            .put("endMs", ts)
                            .put("value", sample.beatsPerMinute)
                            .put("unit", "bpm")
                            .put("source", source)
                    )
                }
            }

            is SleepSessionRecord -> {
                val durMin = Duration.between(record.startTime, record.endTime).toMillis() / 60000.0
                val stagesJson = JSONArray()
                for (st in record.stages) {
                    stagesJson.put(
                        JSONObject()
                            .put("startMs", st.startTime.toEpochMilli())
                            .put("endMs", st.endTime.toEpochMilli())
                            .put("stage", st.stage)
                            .put("stageLabel", sleepStageLabel(st.stage))
                    )
                }
                val extra = JSONObject()
                    .put("title", record.title ?: JSONObject.NULL)
                    .put("notes", record.notes ?: JSONObject.NULL)
                    .put("stages", stagesJson)
                out.put(
                    JSONObject()
                        .put("uid", uid)
                        .put("startMs", record.startTime.toEpochMilli())
                        .put("endMs", record.endTime.toEpochMilli())
                        .put("value", durMin)
                        .put("unit", "min")
                        .put("source", source)
                        .put("extra", extra)
                )
            }

            is StepsRecord -> {
                out.put(intervalObj(uid, record.startTime, record.endTime, record.count.toDouble(), "Schritte", source))
            }

            is RestingHeartRateRecord -> {
                out.put(instantObj(uid, record.time, record.beatsPerMinute.toDouble(), "bpm", source))
            }

            is HeartRateVariabilityRmssdRecord -> {
                out.put(instantObj(uid, record.time, record.heartRateVariabilityMillis, "ms", source))
            }

            is OxygenSaturationRecord -> {
                out.put(instantObj(uid, record.time, record.percentage.value, "%", source))
            }

            is SkinTemperatureRecord -> {
                if (record.deltas.isNotEmpty()) {
                    for (d in record.deltas) {
                        val ts = d.time.toEpochMilli()
                        out.put(
                            JSONObject()
                                .put("uid", "$uid#$ts")
                                .put("startMs", ts)
                                .put("endMs", ts)
                                .put("value", d.delta.inCelsius)
                                .put("unit", "°C")
                                .put("source", source)
                        )
                    }
                } else if (record.baseline != null) {
                    out.put(intervalObj(uid, record.startTime, record.endTime, record.baseline!!.inCelsius, "°C", source))
                }
            }

            is ActiveCaloriesBurnedRecord -> {
                out.put(intervalObj(uid, record.startTime, record.endTime, record.energy.inKilocalories, "kcal", source))
            }

            is TotalCaloriesBurnedRecord -> {
                out.put(intervalObj(uid, record.startTime, record.endTime, record.energy.inKilocalories, "kcal", source))
            }

            is DistanceRecord -> {
                out.put(intervalObj(uid, record.startTime, record.endTime, record.distance.inKilometers, "km", source))
            }

            is ElevationGainedRecord -> {
                out.put(intervalObj(uid, record.startTime, record.endTime, record.elevation.inMeters, "m", source))
            }

            is SpeedRecord -> {
                for (sample in record.samples) {
                    val ts = sample.time.toEpochMilli()
                    out.put(
                        JSONObject()
                            .put("uid", "$uid#$ts")
                            .put("startMs", ts)
                            .put("endMs", ts)
                            .put("value", sample.speed.inKilometersPerHour)
                            .put("unit", "km/h")
                            .put("source", source)
                    )
                }
            }

            is FloorsClimbedRecord -> {
                out.put(intervalObj(uid, record.startTime, record.endTime, record.floors, "Etagen", source))
            }

            is ExerciseSessionRecord -> {
                val durMin = Duration.between(record.startTime, record.endTime).toMillis() / 60000.0
                val extra = JSONObject()
                    .put("exerciseType", record.exerciseType)
                    .put("exerciseLabel", exerciseTypeLabel(record.exerciseType))
                    .put("title", record.title ?: JSONObject.NULL)
                    .put("notes", record.notes ?: JSONObject.NULL)
                out.put(
                    JSONObject()
                        .put("uid", uid)
                        .put("startMs", record.startTime.toEpochMilli())
                        .put("endMs", record.endTime.toEpochMilli())
                        .put("value", durMin)
                        .put("unit", "min")
                        .put("source", source)
                        .put("extra", extra)
                )
            }

            is RespiratoryRateRecord -> {
                out.put(instantObj(uid, record.time, record.rate, "/min", source))
            }

            is WeightRecord -> {
                out.put(instantObj(uid, record.time, record.weight.inKilograms, "kg", source))
            }

            is BodyFatRecord -> {
                out.put(instantObj(uid, record.time, record.percentage.value, "%", source))
            }

            is BodyTemperatureRecord -> {
                out.put(instantObj(uid, record.time, record.temperature.inCelsius, "°C", source))
            }

            is Vo2MaxRecord -> {
                out.put(instantObj(uid, record.time, record.vo2MillilitersPerMinuteKilogram, "ml/kg/min", source))
            }

            is BloodPressureRecord -> {
                val extra = JSONObject()
                    .put("systolic", record.systolic.inMillimetersOfMercury)
                    .put("diastolic", record.diastolic.inMillimetersOfMercury)
                out.put(
                    JSONObject()
                        .put("uid", uid)
                        .put("startMs", record.time.toEpochMilli())
                        .put("endMs", record.time.toEpochMilli())
                        .put("value", record.systolic.inMillimetersOfMercury)
                        .put("unit", "mmHg")
                        .put("source", source)
                        .put("extra", extra)
                )
            }

            is BloodGlucoseRecord -> {
                out.put(instantObj(uid, record.time, record.level.inMilligramsPerDeciliter, "mg/dL", source))
            }

            is NutritionRecord -> {
                val kcal = record.energy?.inKilocalories ?: return
                val extra = JSONObject()
                    .put("name", record.name ?: JSONObject.NULL)
                    .put("proteinG", record.protein?.inGrams ?: JSONObject.NULL)
                    .put("carbsG", record.totalCarbohydrate?.inGrams ?: JSONObject.NULL)
                    .put("fatG", record.totalFat?.inGrams ?: JSONObject.NULL)
                out.put(
                    JSONObject()
                        .put("uid", uid)
                        .put("startMs", record.startTime.toEpochMilli())
                        .put("endMs", record.endTime.toEpochMilli())
                        .put("value", kcal)
                        .put("unit", "kcal")
                        .put("source", source)
                        .put("extra", extra)
                )
            }

            is HydrationRecord -> {
                out.put(intervalObj(uid, record.startTime, record.endTime, record.volume.inMilliliters, "ml", source))
            }
        }
    }

    private fun instantObj(uid: String, time: Instant, value: Double, unit: String, source: String): JSONObject {
        val ts = time.toEpochMilli()
        return JSONObject()
            .put("uid", uid)
            .put("startMs", ts)
            .put("endMs", ts)
            .put("value", value)
            .put("unit", unit)
            .put("source", source)
    }

    private fun intervalObj(uid: String, start: Instant, end: Instant, value: Double, unit: String, source: String): JSONObject {
        return JSONObject()
            .put("uid", uid)
            .put("startMs", start.toEpochMilli())
            .put("endMs", end.toEpochMilli())
            .put("value", value)
            .put("unit", unit)
            .put("source", source)
    }

    private fun sleepStageLabel(stage: Int): String = when (stage) {
        SleepSessionRecord.STAGE_TYPE_AWAKE -> "Wach"
        SleepSessionRecord.STAGE_TYPE_SLEEPING -> "Schlafend"
        SleepSessionRecord.STAGE_TYPE_OUT_OF_BED -> "Außer Bett"
        SleepSessionRecord.STAGE_TYPE_LIGHT -> "Leichtschlaf"
        SleepSessionRecord.STAGE_TYPE_DEEP -> "Tiefschlaf"
        SleepSessionRecord.STAGE_TYPE_REM -> "REM"
        SleepSessionRecord.STAGE_TYPE_AWAKE_IN_BED -> "Wach (im Bett)"
        else -> "Unbekannt"
    }

    private fun exerciseTypeLabel(type: Int): String = when (type) {
        ExerciseSessionRecord.EXERCISE_TYPE_WALKING -> "Gehen"
        ExerciseSessionRecord.EXERCISE_TYPE_RUNNING -> "Laufen"
        ExerciseSessionRecord.EXERCISE_TYPE_RUNNING_TREADMILL -> "Laufband"
        ExerciseSessionRecord.EXERCISE_TYPE_BIKING -> "Radfahren"
        ExerciseSessionRecord.EXERCISE_TYPE_BIKING_STATIONARY -> "Ergometer"
        ExerciseSessionRecord.EXERCISE_TYPE_HIKING -> "Wandern"
        ExerciseSessionRecord.EXERCISE_TYPE_SWIMMING_POOL -> "Schwimmen (Pool)"
        ExerciseSessionRecord.EXERCISE_TYPE_SWIMMING_OPEN_WATER -> "Freiwasserschwimmen"
        ExerciseSessionRecord.EXERCISE_TYPE_STRENGTH_TRAINING -> "Krafttraining"
        ExerciseSessionRecord.EXERCISE_TYPE_WEIGHTLIFTING -> "Gewichtheben"
        ExerciseSessionRecord.EXERCISE_TYPE_YOGA -> "Yoga"
        ExerciseSessionRecord.EXERCISE_TYPE_PILATES -> "Pilates"
        ExerciseSessionRecord.EXERCISE_TYPE_HIGH_INTENSITY_INTERVAL_TRAINING -> "HIIT"
        ExerciseSessionRecord.EXERCISE_TYPE_ROWING_MACHINE -> "Rudergerät"
        ExerciseSessionRecord.EXERCISE_TYPE_ELLIPTICAL -> "Crosstrainer"
        ExerciseSessionRecord.EXERCISE_TYPE_BADMINTON -> "Badminton"
        ExerciseSessionRecord.EXERCISE_TYPE_TENNIS -> "Tennis"
        ExerciseSessionRecord.EXERCISE_TYPE_SOCCER -> "Fußball"
        ExerciseSessionRecord.EXERCISE_TYPE_CALISTHENICS -> "Calisthenics"
        else -> "Training (#$type)"
    }
}
