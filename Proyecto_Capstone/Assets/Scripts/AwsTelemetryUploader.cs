using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Globalization;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using UnityEngine;
using UnityEngine.Networking;

namespace NeuroFlexVR
{
    /// <summary>
    /// Envía eventos y rondas al endpoint de sesiones durante la partida y
    /// mantiene una cola local para reintentar si la red no está disponible.
    /// El cierre solo se confirma después de que AWS responde 200; si falla,
    /// el token y la cola se conservan para reintentar sin duplicar.
    /// </summary>
    public sealed class AwsTelemetryUploader : MonoBehaviour
    {
        private const string QueueDirectoryName = "NeuroFlexTelemetry/cloud-pending";

        private static AwsTelemetryUploader instance;
        private readonly List<string> queue = new List<string>();
        private readonly Dictionary<string, string> sessionsByPath = new Dictionary<string, string>();
        private bool sending;
        private bool reporting;
        private bool captureSuspended;
        private bool finalizationRequested;
        private bool finalizing;
        private bool remoteClosureNotified;
        private string requestedReason = "completed";
        private string requestedNote;
        private string observedSessionId;
        private float nextQueueAttempt;
        private float nextLocalAttempt;
        private float nextStatusReport;
        private int lastReportedPending;

        public static event Action<string, bool, string> UploadCompleted;
        public static event Action<bool, string> FinalizationCompleted;
        public static event Action<string, string> SessionClosedRemotely;

        public static AwsTelemetryUploader Instance => instance;
        public static bool IsSessionFinalizing => instance != null && instance.finalizing;
        public static bool HasPendingForCurrentSession => PatientSession.HasPendingResults ||
            (instance != null && instance.MatchingCount() > 0);

        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
        private static void CreateInstance()
        {
            // El envío queda activo por defecto. Se puede deshabilitar solo en builds
            // de prueba que no tengan configurado el flujo AWS.
            if (PlayerPrefs.GetInt("NeuroFlex.UseAwsTelemetry", 1) != 1) return;
            if (instance != null) return;
            var gameObject = new GameObject("NeuroFlex AWS Telemetry");
            instance = gameObject.AddComponent<AwsTelemetryUploader>();
            DontDestroyOnLoad(gameObject);
        }

        private string Endpoint
        {
            get
            {
                var bridge = AwsSessionBridge.Instance;
                return bridge == null || string.IsNullOrWhiteSpace(bridge.ApiBaseUrl)
                    ? ""
                    : bridge.ApiBaseUrl + "/sessions";
            }
        }

        private string QueueDirectory => Path.Combine(Application.persistentDataPath, QueueDirectoryName);

        public static void Configure(string apiBaseUrl)
        {
            AwsSessionBridge.ConfigureApiBaseUrl(apiBaseUrl);
            if (instance != null) instance.ProcessQueue();
        }

        /// <summary>Bloquea eventos nuevos, pero deja terminar y enviar la ronda en curso.</summary>
        public static void SuspendCapture(bool suspended)
        {
            if (instance != null) instance.captureSuspended = suspended;
        }

        public static void RecordGameEvent(string eventType, string scenarioId, JObject data)
        {
            if (instance != null)
                instance.EnqueueGameEvent(eventType, scenarioId, data);
        }

        /// <summary>Compatibilidad con llamadas antiguas.</summary>
        public static void RequestSessionFinalization()
        {
            RequestSessionFinalization("completed", null);
        }

        public static void RequestSessionFinalization(string reason, string note)
        {
            if (instance == null) return;
            if (reason != "surrendered" && reason != "dashboard" &&
                (reason != "completed" || !SessionCloseController.CanComplete()))
            {
                FinalizationCompleted?.Invoke(false, "Faltan dificultades por completar.");
                return;
            }
            instance.requestedReason = reason;
            instance.requestedNote = note;
            instance.finalizationRequested = true;
            instance.ProcessQueue();
        }

        public static void CancelPendingFinalization()
        {
            if (instance == null) return;
            instance.finalizationRequested = false;
            instance.requestedNote = null;
            instance.requestedReason = "completed";
        }

        private void Awake()
        {
            if (instance != null && instance != this)
            {
                Destroy(gameObject);
                return;
            }

            instance = this;
            PatientSession.ResultStored += Enqueue;
            LoadQueue();
            ProcessQueue();
        }

        private void OnDestroy()
        {
            if (instance == this) PatientSession.ResultStored -= Enqueue;
        }

        private void Update()
        {
            var bridge = AwsSessionBridge.Instance;
            if (bridge == null || !bridge.IsSessionActive) return;

            if (bridge.CurrentSessionId != observedSessionId)
            {
                observedSessionId = bridge.CurrentSessionId;
                remoteClosureNotified = false;
                captureSuspended = false;
                finalizationRequested = false;
                finalizing = false;
                requestedReason = "completed";
                requestedNote = null;
                nextQueueAttempt = 0f;
                nextLocalAttempt = 0f;
                nextStatusReport = 0f;
                lastReportedPending = 0;
            }

            if (Time.unscaledTime >= nextLocalAttempt)
            {
                nextLocalAttempt = Time.unscaledTime + 5f;
                if (PatientSession.HasPendingResults) PatientSession.RetryPending();
            }

            if (!sending && !finalizing && Time.unscaledTime >= nextQueueAttempt)
                ProcessQueue();

            if (!reporting && !finalizing && Time.unscaledTime >= nextStatusReport)
            {
                nextStatusReport = Time.unscaledTime + 5f;
                StartCoroutine(ReportMetricsStatusRoutine());
            }
        }

        private void Enqueue(PatientResult result)
        {
            if (result == null) return;
            var bridge = AwsSessionBridge.Instance;
            if (bridge == null || !bridge.IsSessionActive ||
                result.sessionId != bridge.CurrentSessionId)
                return;
            // Si falla la escritura, PatientSession conserva el respaldo local para reintentar.
            WritePending(result.id, result.sessionId, BuildPayload(result));
        }

        private void WritePending(string id, string sessionId, string body)
        {
            Directory.CreateDirectory(QueueDirectory);
            string path = Path.Combine(QueueDirectory, id + ".json");
            if (!File.Exists(path))
            {
                string temporary = path + ".tmp";
                File.WriteAllText(temporary, body, new UTF8Encoding(false));
                File.Move(temporary, path);
            }
            else if (TryReadSessionId(path) != sessionId)
                throw new IOException("El pendiente existente no pertenece a la sesión actual.");
            sessionsByPath[path] = sessionId;
            if (!queue.Contains(path)) queue.Add(path);
            ProcessQueue();
        }

        private void EnqueueGameEvent(string eventType, string scenarioId, JObject data)
        {
            if (captureSuspended) return;
            var bridge = AwsSessionBridge.Instance;
            if (bridge == null || !bridge.IsSessionActive ||
                string.IsNullOrWhiteSpace(eventType))
                return;

            string eventId = "e-" + Guid.NewGuid().ToString("N");
            var payload = new JObject
            {
                ["contractVersion"] = "event-v1",
                ["eventId"] = eventId,
                ["sessionId"] = bridge.CurrentSessionId,
                ["eventType"] = eventType,
                ["scenarioId"] = scenarioId,
                ["occurredAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture),
                ["data"] = data ?? new JObject()
            };
            try
            {
                WritePending(eventId, bridge.CurrentSessionId, payload.ToString(Formatting.None));
            }
            catch (Exception exception)
            {
                Debug.LogError("[NeuroFlex AWS] No se pudo guardar el evento pendiente: " + exception.Message);
            }
        }

        private void LoadQueue()
        {
            try
            {
                Directory.CreateDirectory(QueueDirectory);
                foreach (string path in Directory.GetFiles(QueueDirectory, "*.json"))
                    if (!queue.Contains(path)) queue.Add(path);
            }
            catch (Exception exception)
            {
                Debug.LogError("[NeuroFlex AWS] No se pudo leer la cola local de AWS: " + exception.Message);
            }
        }

        private void ProcessQueue()
        {
            if (!isActiveAndEnabled || sending || finalizing) return;
            if (Time.unscaledTime < nextQueueAttempt) return;

            var bridge = AwsSessionBridge.Instance;
            if (bridge == null || !bridge.IsSessionActive) return;

            int index = FindMatchingIndex();
            if (index < 0)
            {
                // No hay pendientes de esta sesión. Los archivos de sesiones
                // anteriores se conservan en disco y no bloquean el cierre.
                if (finalizationRequested && !PatientSession.HasPendingResults)
                    StartCoroutine(FinalizeAfterQueueRoutine());
                else if (lastReportedPending > 0 && !PatientSession.HasPendingResults)
                    nextStatusReport = 0f;
                return;
            }

            if (string.IsNullOrWhiteSpace(Endpoint))
            {
                Debug.LogWarning("[NeuroFlex AWS] Configura ApiUrl de NfCore antes de enviar datos.");
                return;
            }

            StartCoroutine(SendAt(index));
        }

        private int FindMatchingIndex()
        {
            var bridge = AwsSessionBridge.Instance;
            if (bridge == null) return -1;
            int firstEvent = -1;
            for (int i = 0; i < queue.Count; i++)
            {
                if (TryReadSessionId(queue[i]) != bridge.CurrentSessionId) continue;
                // No dejar una ronda detrás de todos los clics individuales de la partida.
                if (!Path.GetFileName(queue[i]).StartsWith("e-", StringComparison.Ordinal)) return i;
                if (firstEvent < 0) firstEvent = i;
            }
            return firstEvent;
        }

        private int MatchingCount()
        {
            var bridge = AwsSessionBridge.Instance;
            if (bridge == null) return 0;
            int count = 0;
            foreach (string path in queue)
                if (TryReadSessionId(path) == bridge.CurrentSessionId) count++;
            return count;
        }

        private static string ReadSessionId(JObject payload) =>
            (string)payload["sessionId"] ?? (string)payload["rounds"]?[0]?["sessionId"];

        private string TryReadSessionId(string path)
        {
            if (sessionsByPath.TryGetValue(path, out string id)) return id;
            try
            {
                if (!File.Exists(path)) return null;
                return sessionsByPath[path] = ReadSessionId(JObject.Parse(File.ReadAllText(path)));
            }
            catch (Exception ex)
            {
                Debug.LogWarning($"[NeuroFlex AWS] Pendiente ilegible {Path.GetFileName(path)}: {ex.Message}");
                return sessionsByPath[path] = null;
            }
        }

        private IEnumerator SendAt(int index)
        {
            if (index < 0 || index >= queue.Count) yield break;
            sending = true;
            string path = queue[index];
            string sessionId = AwsSessionBridge.Instance.CurrentSessionId;
            string body;
            string postEndpoint = Endpoint;
            try
            {
                body = File.ReadAllText(path);
                var envelope = JsonConvert.DeserializeObject<JObject>(body,
                    new JsonSerializerSettings { DateParseHandling = DateParseHandling.None });
                if (ReadSessionId(envelope) != sessionId)
                    throw new FormatException("La sesión del pendiente no coincide.");
                if ((string)envelope["contractVersion"] == "event-v1")
                    postEndpoint += "/events";
                else
                {
                    // Compatibilidad con pendientes sin ID raíz y Palomas dentro de request.rounds.
                    envelope["sessionId"] = sessionId;
                    foreach (JObject round in (JArray)envelope["rounds"])
                    {
                        if ((string)round["sessionId"] != sessionId)
                            throw new FormatException("La ronda pertenece a otra sesión.");
                        if (round["request"]?["rounds"]?[0] is JObject nested)
                        {
                            if ((string)nested["sessionId"] != sessionId ||
                                (string)nested["roundId"] != (string)round["roundId"])
                                throw new FormatException("Identidad de ronda anidada inválida.");
                            foreach (var field in nested.Properties())
                                if (round[field.Name] == null) round[field.Name] = field.Value;
                            round.Remove("request");
                        }
                    }
                    body = envelope.ToString(Formatting.None);
                }
            }
            catch (Exception exception)
            {
                Debug.LogError("[NeuroFlex AWS] Elemento pendiente inválido: " + exception.Message);
                nextQueueAttempt = Time.unscaledTime + 5f;
                sending = false;
                yield break;
            }

            using (var request = new UnityWebRequest(postEndpoint, UnityWebRequest.kHttpVerbPOST))
            {
                byte[] bytes = Encoding.UTF8.GetBytes(body);
                request.uploadHandler = new UploadHandlerRaw(bytes);
                request.downloadHandler = new DownloadHandlerBuffer();
                request.timeout = 12;
                request.SetRequestHeader("Content-Type", "application/json");
                request.SetRequestHeader(
                    "Authorization",
                    "Bearer " + AwsSessionBridge.Instance.SessionToken);

                yield return request.SendWebRequest();

                nextQueueAttempt = Time.unscaledTime + 5f;
                if (request.result == UnityWebRequest.Result.Success &&
                    request.responseCode >= 200 && request.responseCode < 300)
                {
                    try
                    {
                        var receipt = JObject.Parse(request.downloadHandler.text);
                        string roundId = Path.GetFileNameWithoutExtension(path);
                        if ((string)receipt["status"] != "queued" ||
                            (postEndpoint.EndsWith("/events", StringComparison.Ordinal)
                                ? (string)receipt["eventId"] != roundId
                                : (string)receipt["sessionId"] != sessionId || (int?)receipt["roundsReceived"] != 1))
                            throw new FormatException("Acuse de recibo inválido.");
                        File.Delete(path);
                        queue.RemoveAt(index);
                        sessionsByPath.Remove(path);
                        nextQueueAttempt = 0f;
                        Debug.Log($"[NeuroFlex AWS] Encolada en AWS: {sessionId}/{roundId}");
                        UploadCompleted?.Invoke(roundId, true, "");
                    }
                    catch (Exception exception)
                    {
                        Debug.LogError("[NeuroFlex AWS] AWS respondió correctamente, pero error en cola local: " + exception.Message);
                    }
                }
                else
                {
                    string err = $"HTTP {request.responseCode}: {request.error} - {request.downloadHandler.text}";
                    Debug.LogWarning($"[NeuroFlex AWS] Reintentando {sessionId}/{Path.GetFileName(path)}: {err}");
                    UploadCompleted?.Invoke(Path.GetFileNameWithoutExtension(path), false, err);
                }
            }

            sending = false;
            ProcessQueue();
        }

        private IEnumerator ReportMetricsStatusRoutine()
        {
            if (reporting) yield break;
            var bridge = AwsSessionBridge.Instance;
            if (bridge == null || !bridge.IsSessionActive || string.IsNullOrWhiteSpace(Endpoint))
                yield break;

            reporting = true;
            int pending = MatchingCount() + PatientSession.PendingCount;
            lastReportedPending = pending;
            string body = JsonConvert.SerializeObject(new
            {
                sessionId = bridge.CurrentSessionId,
                pendingMetrics = pending
            });
            using (var request = new UnityWebRequest(Endpoint + "/status", UnityWebRequest.kHttpVerbPOST))
            {
                request.timeout = 10;
                request.uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(body));
                request.downloadHandler = new DownloadHandlerBuffer();
                request.SetRequestHeader("Content-Type", "application/json");
                request.SetRequestHeader("Authorization", "Bearer " + bridge.SessionToken);
                yield return request.SendWebRequest();

                if (request.result == UnityWebRequest.Result.Success &&
                    request.responseCode >= 200 && request.responseCode < 300)
                {
                    try
                    {
                        var json = JObject.Parse(request.downloadHandler.text);
                        string status = (string)json["status"];
                        if ((string)json["sessionId"] == bridge.CurrentSessionId && bridge.IsSessionActive &&
                            status == "COMPLETED" && !remoteClosureNotified && !finalizationRequested)
                        {
                            remoteClosureNotified = true;
                            SessionClosedRemotely?.Invoke(
                                (string)json["closureReason"] ?? "dashboard",
                                (string)json["endedBy"] ?? "specialist");
                        }
                    }
                    catch (Exception exception)
                    {
                        Debug.LogWarning("[NeuroFlex AWS] Respuesta de estado no válida: " + exception.Message);
                    }
                }
            }
            reporting = false;
        }

        private IEnumerator FinalizeAfterQueueRoutine()
        {
            var bridge = AwsSessionBridge.Instance;
            if (bridge == null || !bridge.IsSessionActive || finalizing)
                yield break;

            if (HasPendingForCurrentSession) yield break;

            finalizing = true;
            string body = JsonConvert.SerializeObject(new
            {
                sessionId = bridge.CurrentSessionId,
                reason = requestedReason,
                note = requestedNote,
                pendingMetrics = 0
            });
            using (var request = new UnityWebRequest(Endpoint + "/finalize", UnityWebRequest.kHttpVerbPOST))
            {
                request.timeout = 12;
                request.uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(body));
                request.downloadHandler = new DownloadHandlerBuffer();
                request.SetRequestHeader("Content-Type", "application/json");
                request.SetRequestHeader("Authorization", "Bearer " + bridge.SessionToken);
                yield return request.SendWebRequest();

                JObject receipt = null;
                try { receipt = JObject.Parse(request.downloadHandler.text ?? ""); }
                catch (JsonException) { /* Sin acuse válido, conservar el token para reintentar. */ }
                if (request.result == UnityWebRequest.Result.Success && request.responseCode == 200 &&
                    (string)receipt?["sessionId"] == bridge.CurrentSessionId && (string)receipt?["status"] == "COMPLETED")
                {
                    finalizationRequested = false;
                    finalizing = false;
                    bridge.MarkSessionCompleted(requestedReason == "surrendered"
                        ? "Sesión guardada. El retiro quedó registrado en AWS."
                        : "Sesión finalizada y guardada en AWS.");
                    Debug.Log("[NeuroFlex AWS] Sesión finalizada en AWS.");
                    FinalizationCompleted?.Invoke(true, "Sesión guardada en AWS.");
                }
                else
                {
                    finalizing = false;
                    if (request.responseCode == 409 && requestedReason == "completed" &&
                        receipt?["retryable"]?.Type == JTokenType.Boolean && (bool)receipt["retryable"])
                    {
                        // SQS ya recibió la última ronda pero el worker todavía no la confirmó.
                        nextQueueAttempt = Time.unscaledTime + 2f;
                        yield break;
                    }
                    string error =
                        $"No se pudo confirmar el cierre ({request.responseCode}). " +
                        "Las métricas pendientes se conservan.";
                    Debug.LogWarning("[NeuroFlex AWS] " + error);
                    nextQueueAttempt = Time.unscaledTime + 5f;
                    FinalizationCompleted?.Invoke(false, error);
                }
            }
        }

        private static string BuildPayload(PatientResult result)
        {
            var metrics = SavedRoundMetrics.Read(result);
            var roundItem = new JObject
            {
                ["sessionId"] = result.sessionId,
                ["roundId"] = result.id,
                ["scenarioId"] = result.scenarioId,
                ["difficultyLevel"] = result.difficulty,
                ["status"] = result.status,
                ["startedAt"] = result.startedAt,
                ["endedAt"] = result.endedAt
            };

            foreach (var field in metrics.Round.Properties())
                if (roundItem[field.Name] == null) roundItem[field.Name] = field.Value;
            if (metrics.ArrivalMetadata != null) roundItem["arrivalMetadata"] = metrics.ArrivalMetadata;

            var payload = new JObject
            {
                ["contractVersion"] = "scenes-v1",
                ["sessionId"] = result.sessionId,
                ["rounds"] = new JArray { roundItem }
            };

            return payload.ToString(Formatting.None);
        }
    }
}
