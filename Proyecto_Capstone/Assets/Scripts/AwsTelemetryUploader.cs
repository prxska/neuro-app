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
        private float nextStatusReport;

        public static event Action<string, bool, string> UploadCompleted;
        public static event Action<bool, string> FinalizationCompleted;
        public static event Action<string, string> SessionClosedRemotely;

        public static AwsTelemetryUploader Instance => instance;
        public static bool IsSessionFinalizing => instance != null && instance.finalizing;
        public static bool HasPendingForCurrentSession => instance != null && instance.MatchingCount() > 0;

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
            instance.requestedReason = string.IsNullOrWhiteSpace(reason) ? "completed" : reason;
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
                nextStatusReport = 0f;
            }

            if (!sending && !finalizing && Time.unscaledTime >= nextQueueAttempt)
                ProcessQueue();

            if (!reporting && Time.unscaledTime >= nextStatusReport)
            {
                nextStatusReport = Time.unscaledTime + 15f;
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
            try
            {
                Directory.CreateDirectory(QueueDirectory);
                string path = Path.Combine(QueueDirectory, result.id + ".json");
                if (!File.Exists(path))
                    File.WriteAllText(path, BuildPayload(result), new UTF8Encoding(false));
                if (!queue.Contains(path)) queue.Add(path);
                ProcessQueue();
            }
            catch (Exception exception)
            {
                Debug.LogError("[NeuroFlex AWS] No se pudo preparar la métrica para AWS: " + exception.Message);
            }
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
                Directory.CreateDirectory(QueueDirectory);
                string path = Path.Combine(QueueDirectory, eventId + ".json");
                File.WriteAllText(path, payload.ToString(Formatting.None), new UTF8Encoding(false));
                queue.Add(path);
                ProcessQueue();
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
                nextQueueAttempt = Time.unscaledTime + (finalizationRequested ? 0f : 1f);
                if (finalizationRequested) StartCoroutine(FinalizeAfterQueueRoutine());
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
            for (int i = 0; i < queue.Count; i++)
            {
                string sessionId = TryReadSessionId(queue[i]);
                if (sessionId == null) continue;
                if (sessionId == bridge.CurrentSessionId) return i;
            }
            return -1;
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

        private static string TryReadSessionId(string path)
        {
            try
            {
                if (!File.Exists(path)) return null;
                return (string)JObject.Parse(File.ReadAllText(path))["sessionId"];
            }
            catch
            {
                return null;
            }
        }

        private IEnumerator SendAt(int index)
        {
            if (index < 0 || index >= queue.Count) yield break;
            sending = true;
            string path = queue[index];
            string body;
            try
            {
                body = File.ReadAllText(path);
            }
            catch (Exception exception)
            {
                Debug.LogError("[NeuroFlex AWS] No se pudo leer una métrica pendiente: " + exception.Message);
                queue.RemoveAt(index);
                sending = false;
                ProcessQueue();
                yield break;
            }

            string postEndpoint = Endpoint;
            try
            {
                var envelope = JObject.Parse(body);
                if ((string)envelope["contractVersion"] == "event-v1")
                    postEndpoint += "/events";
                string payloadSession = (string)envelope["sessionId"];
                if (payloadSession != AwsSessionBridge.Instance.CurrentSessionId)
                {
                    // No se borra: queda pendiente para una eventual recuperación.
                    queue.RemoveAt(index);
                    sending = false;
                    ProcessQueue();
                    yield break;
                }
            }
            catch (Exception exception)
            {
                Debug.LogError("[NeuroFlex AWS] Elemento pendiente inválido: " + exception.Message);
                queue.RemoveAt(index);
                sending = false;
                ProcessQueue();
                yield break;
            }

            using (var request = new UnityWebRequest(postEndpoint, UnityWebRequest.kHttpVerbPOST))
            {
                byte[] bytes = Encoding.UTF8.GetBytes(body);
                request.uploadHandler = new UploadHandlerRaw(bytes);
                request.downloadHandler = new DownloadHandlerBuffer();
                request.SetRequestHeader("Content-Type", "application/json");
                request.SetRequestHeader(
                    "Authorization",
                    "Bearer " + AwsSessionBridge.Instance.SessionToken);

                yield return request.SendWebRequest();

                if (request.result == UnityWebRequest.Result.Success &&
                    request.responseCode >= 200 && request.responseCode < 300)
                {
                    try
                    {
                        File.Delete(path);
                        queue.RemoveAt(index);
                        string roundId = Path.GetFileNameWithoutExtension(path);
                        Debug.Log("[NeuroFlex AWS] Métrica enviada exitosamente a AWS: " + roundId);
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
                    Debug.LogWarning("[NeuroFlex AWS] Reintentando envío a AWS: " + err);
                    UploadCompleted?.Invoke(Path.GetFileNameWithoutExtension(path), false, err);
                }
            }

            sending = false;
            if (queue.Count > 0)
            {
                nextQueueAttempt = Time.unscaledTime + 5f;
                ProcessQueue();
            }
            else
            {
                ProcessQueue();
            }
            StartCoroutine(ReportMetricsStatusRoutine());
        }

        private IEnumerator ReportMetricsStatusRoutine()
        {
            if (reporting) yield break;
            var bridge = AwsSessionBridge.Instance;
            if (bridge == null || !bridge.IsSessionActive || string.IsNullOrWhiteSpace(Endpoint))
                yield break;

            reporting = true;
            int pending = MatchingCount();
            string body = JsonConvert.SerializeObject(new
            {
                sessionId = bridge.CurrentSessionId,
                pendingMetrics = pending
            });
            using (var request = new UnityWebRequest(Endpoint + "/status", UnityWebRequest.kHttpVerbPOST))
            {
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
                        if (status == "COMPLETED" && !remoteClosureNotified && !finalizationRequested)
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

            if (MatchingCount() > 0)
            {
                ProcessQueue();
                yield break;
            }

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
                request.uploadHandler = new UploadHandlerRaw(Encoding.UTF8.GetBytes(body));
                request.downloadHandler = new DownloadHandlerBuffer();
                request.SetRequestHeader("Content-Type", "application/json");
                request.SetRequestHeader("Authorization", "Bearer " + bridge.SessionToken);
                yield return request.SendWebRequest();

                if (request.result == UnityWebRequest.Result.Success &&
                    request.responseCode >= 200 && request.responseCode < 300)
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
                    string error =
                        $"No se pudo confirmar el cierre ({request.responseCode}). " +
                        "Las métricas pendientes se conservan.";
                    Debug.LogWarning("[NeuroFlex AWS] " + error);
                    finalizing = false;
                    nextQueueAttempt = Time.unscaledTime + 5f;
                    Invoke(nameof(ProcessQueue), 5f);
                    FinalizationCompleted?.Invoke(false, error);
                }
            }
        }

        private string BuildPayload(PatientResult result)
        {
            JToken metrics;
            try
            {
                metrics = JToken.Parse(string.IsNullOrWhiteSpace(result.metricsJson) ? "{}" : result.metricsJson);
            }
            catch (JsonException exception)
            {
                throw new FormatException("Las métricas locales no son JSON válido.", exception);
            }

            string sessionId = string.IsNullOrWhiteSpace(result.sessionId) ? NeuroFlexSession.SessionId : result.sessionId;
            // Formato scenes-v1 compatible con el worker Lambda y DynamoDB multi-tenant
            var roundItem = new JObject
            {
                ["sessionId"] = sessionId,
                ["roundId"] = result.id,
                ["scenarioId"] = result.scenarioId,
                ["difficultyLevel"] = result.difficulty,
                ["status"] = result.status,
                ["startedAt"] = result.startedAt,
                ["endedAt"] = result.endedAt
            };

            // Incorporar campos específicos de métricas si existen
            if (metrics is JObject metricsObj)
            {
                foreach (var prop in metricsObj.Properties())
                {
                    roundItem[prop.Name] = prop.Value;
                }
            }

            var payload = new JObject
            {
                ["contractVersion"] = "scenes-v1",
                ["rounds"] = new JArray { roundItem },
                ["metricas"] = metrics
            };

            return payload.ToString(Formatting.None);
        }
    }
}
