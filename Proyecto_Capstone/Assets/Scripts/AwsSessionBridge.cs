using System;
using System.Collections;
using System.Globalization;
using Newtonsoft.Json.Linq;
using UnityEngine;
using UnityEngine.Networking;
using UnityEngine.SceneManagement;

namespace NeuroFlexVR
{
    public enum SessionHandshakeState
    {
        Idle,
        Authenticating,
        WaitingForDashboard,
        Confirmed,
        Completed,
        Expired,
        Error
    }

    /// <summary>
    /// Solicita el código de pre-sesión a AWS y espera a que un especialista lo confirme
    /// desde el dashboard. Unity nunca crea el código ni decide el participante.
    /// </summary>
    public sealed class AwsSessionBridge : MonoBehaviour
    {
        private const string ApiBaseUrlKey = "NeuroFlex.Aws.ApiBaseUrl";
        public const string DefaultApiBaseUrl = "";

        private static AwsSessionBridge instance;
        public static AwsSessionBridge Instance => instance;

        [Header("Configuración Endpoint AWS")]
        [SerializeField] private string apiBaseUrl = DefaultApiBaseUrl;
        [SerializeField] private float pollIntervalSeconds = 3.0f;
        [SerializeField] private bool autoLoadReceptionOnConfirm = true;
        [SerializeField] private string receptionSceneName = "Recepción";

        [Header("Expiración de Sesión")]
        [Tooltip("Tiempo límite en segundos antes de que el código caduque.")]
        [SerializeField] private float sessionExpirationSeconds = 300f; // 5 minutos por defecto
        [Tooltip("Si es true, genera automáticamente un código nuevo al expirar.")]
        [SerializeField] private bool autoRegenerateOnExpire = false;

        [Header("Estado")]
        [SerializeField] private SessionHandshakeState currentState = SessionHandshakeState.Idle;
        [SerializeField] private string currentSessionId;
        [SerializeField] private string currentPreSessionCode;
        [SerializeField] private string currentParticipantId = "P001";

        private DateTime sessionExpirationTime = DateTime.MinValue;

        public SessionHandshakeState CurrentState => currentState;
        public string CurrentSessionId => currentSessionId;
        public string CurrentPreSessionCode => currentPreSessionCode;
        public string CurrentParticipantId => currentParticipantId;
        public string SessionToken { get; private set; }
        public string ApiBaseUrl
        {
            get
            {
                string configured = PlayerPrefs.GetString(ApiBaseUrlKey, apiBaseUrl);
                return (configured ?? "").Trim().TrimEnd('/');
            }
        }
        public bool IsSessionActive =>
            currentState == SessionHandshakeState.Confirmed &&
            !string.IsNullOrWhiteSpace(SessionToken);

        public float RemainingExpirationSeconds
        {
            get
            {
                if (currentState != SessionHandshakeState.WaitingForDashboard) return 0f;
                var remaining = (float)(sessionExpirationTime - DateTime.UtcNow).TotalSeconds;
                return Mathf.Max(0f, remaining);
            }
        }

        public event Action<SessionHandshakeState, string> StateChanged;
        public event Action<string, string> PreSessionCodeGenerated; // sessionId, code
        public event Action<string, string> SessionConfirmed;        // sessionId, participantId

        private Coroutine pollCoroutine;

        private void Awake()
        {
            if (instance != null && instance != this)
            {
                Destroy(gameObject);
                return;
            }
            instance = this;
            DontDestroyOnLoad(gameObject);
        }

        private void OnDestroy()
        {
            if (pollCoroutine != null) StopCoroutine(pollCoroutine);
        }

        public static void ConfigureApiBaseUrl(string value)
        {
            if (string.IsNullOrWhiteSpace(value))
                throw new ArgumentException("Configura la salida ApiUrl de NfCore.");
            PlayerPrefs.SetString(ApiBaseUrlKey, value.Trim().TrimEnd('/'));
            PlayerPrefs.Save();
        }

        /// <summary>
        /// Pide a AWS que cree una pre-sesión y el código que se muestra en el visor.
        /// </summary>
        public void StartPreSessionFlow()
        {
            if (pollCoroutine != null) StopCoroutine(pollCoroutine);
            SessionToken = null;
            currentPreSessionCode = "";
            currentSessionId = "";
            if (string.IsNullOrWhiteSpace(ApiBaseUrl))
            {
                SetState(SessionHandshakeState.Error,
                    "Falta configurar ApiUrl de NfCore en la configuración de Unity.");
                return;
            }
            SetState(SessionHandshakeState.Authenticating, "Solicitando código de emparejamiento a AWS...");
            pollCoroutine = StartCoroutine(CreatePreSessionRoutine());
        }

        private IEnumerator CreatePreSessionRoutine()
        {
            byte[] bytes = System.Text.Encoding.UTF8.GetBytes("{}");
            using (var request = new UnityWebRequest(ApiBaseUrl + "/pre-sessions", UnityWebRequest.kHttpVerbPOST))
            {
                request.uploadHandler = new UploadHandlerRaw(bytes);
                request.downloadHandler = new DownloadHandlerBuffer();
                request.SetRequestHeader("Content-Type", "application/json");
                yield return request.SendWebRequest();

                if (request.result != UnityWebRequest.Result.Success ||
                    request.responseCode < 200 || request.responseCode >= 300)
                {
                    SetState(SessionHandshakeState.Error,
                        $"No se pudo crear el código en AWS ({request.responseCode}): {request.error}");
                    yield break;
                }

                try
                {
                    var json = JObject.Parse(request.downloadHandler.text);
                    currentPreSessionCode = (string)json["code"];
                    currentSessionId = (string)json["sessionId"];
                    long expiresAt = (long?)json["expiresAt"] ?? 0;
                    if (string.IsNullOrWhiteSpace(currentPreSessionCode) ||
                        string.IsNullOrWhiteSpace(currentSessionId))
                        throw new FormatException("AWS no devolvió code y sessionId.");

                    sessionExpirationTime = expiresAt > 0
                        ? DateTimeOffset.FromUnixTimeSeconds(expiresAt).UtcDateTime
                        : DateTime.UtcNow.AddSeconds(sessionExpirationSeconds);
                    SetState(SessionHandshakeState.WaitingForDashboard,
                        "Escribe este código en el dashboard de un especialista.");
                    PreSessionCodeGenerated?.Invoke(currentSessionId, currentPreSessionCode);
                    pollCoroutine = StartCoroutine(PollSessionConfirmationRoutine());
                }
                catch (Exception exception)
                {
                    SetState(SessionHandshakeState.Error,
                        "Respuesta inválida al crear la pre-sesión: " + exception.Message);
                }
            }
        }

        private IEnumerator PollSessionConfirmationRoutine()
        {
            while (currentState == SessionHandshakeState.WaitingForDashboard)
            {
                // Verificar si el tiempo expiró
                if (DateTime.UtcNow >= sessionExpirationTime)
                {
                    Debug.LogWarning("[NeuroFlex AWS] La sesión pre-sesión ha expirado sin confirmación.");
                    SetState(SessionHandshakeState.Expired, "El código ha expirado por tiempo límite.");

                    if (autoRegenerateOnExpire)
                    {
                        yield return new WaitForSecondsRealtime(2.0f);
                        StartPreSessionFlow();
                    }
                    yield break;
                }

                yield return new WaitForSecondsRealtime(pollIntervalSeconds);

                // El código es la credencial temporal de esta pre-sesión.
                string url = $"{ApiBaseUrl}/pre-sessions/status?code={UnityWebRequest.EscapeURL(currentPreSessionCode)}";

                using (var req = UnityWebRequest.Get(url))
                {
                    yield return req.SendWebRequest();

                    if (req.result == UnityWebRequest.Result.Success)
                    {
                        try
                        {
                            var json = JObject.Parse(req.downloadHandler.text);
                            if ((string)json["status"] == "CONFIRMED")
                            {
                                string sessionId = (string)json["sessionId"];
                                string participant = (string)json["participantId"];
                                string token = (string)json["session_token"];
                                if (string.IsNullOrWhiteSpace(token))
                                    throw new FormatException("AWS confirmó sin emitir el token de sesión.");
                                ConfirmSession(sessionId, participant, token);
                                yield break;
                            }
                        }
                        catch (Exception ex)
                        {
                            Debug.LogWarning("[NeuroFlex AWS] Respuesta no esperada durante polling: " + ex.Message);
                        }
                    }
                }
            }
        }

        /// <summary>
        /// Confirma la sesión y transiciona a la experiencia principal.
        /// </summary>
        public void ConfirmSession(string sessionId, string participantId, string sessionToken)
        {
            if (string.IsNullOrWhiteSpace(sessionId) || string.IsNullOrWhiteSpace(participantId) ||
                string.IsNullOrWhiteSpace(sessionToken))
                throw new ArgumentException("Faltan datos de la sesión confirmada.");
            if (pollCoroutine != null) StopCoroutine(pollCoroutine);

            currentSessionId = sessionId;
            currentParticipantId = participantId;
            SessionToken = sessionToken;

            NeuroFlexSession.SetSessionId(currentSessionId);
            // El participantId seudónimo es también el id del perfil local. La
            // sesión nueva conserva el alias, pero su progreso empieza vacío.
            PatientSession.SelectSessionProfile(currentParticipantId);
            NeuroFlexSessionProgress.BeginSession(currentSessionId, currentParticipantId);

            SetState(SessionHandshakeState.Confirmed, $"¡Sesión confirmada para participante {currentParticipantId}!");
            SessionConfirmed?.Invoke(currentSessionId, currentParticipantId);

            if (autoLoadReceptionOnConfirm)
            {
                StartCoroutine(LoadReceptionRoutine());
            }
        }

        /// <summary>
        /// Cierre explícito. Ya no se dispara solo al completar un nivel: la
        /// sesión sigue activa hasta que el usuario pulsa «Finalizar sesión».
        /// </summary>
        public void FinalizeSession()
        {
            if (SessionCloseController.CanComplete())
                SessionCloseController.Instance?.RequestCompleteFromUnity();
        }

        public void MarkSessionCompleted(string message = "Sesión finalizada y guardada en AWS.")
        {
            SessionToken = null;
            SetState(SessionHandshakeState.Completed, message);
        }

        private IEnumerator LoadReceptionRoutine()
        {
            yield return new WaitForSecondsRealtime(1.5f);
            Debug.Log("[NeuroFlex AWS] Transicionando a la escena: " + receptionSceneName);
            SceneManager.LoadScene(receptionSceneName);
        }

        private void SetState(SessionHandshakeState state, string message)
        {
            currentState = state;
            StateChanged?.Invoke(state, message);
        }
    }
}
