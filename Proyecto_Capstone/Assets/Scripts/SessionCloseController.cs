using System;
using System.Collections;
using System.Collections.Generic;
using TMPro;
using UnityEngine;
using UnityEngine.EventSystems;
using UnityEngine.SceneManagement;
using UnityEngine.UI;
using UnityEngine.XR.Interaction.Toolkit.UI;

namespace NeuroFlexVR
{
    /// <summary>
    /// Controla los tres cierres de sesión:
    ///  - Terminar sesión desde Unity (requiere las 3 dificultades de la actividad).
    ///  - Rendirse desde Unity (confirmación + motivo + progreso parcial).
    ///  - Cierre desde el dashboard (lo detecta al reconectar).
    /// Nunca borra el token ni muestra «Sesión guardada» antes de que AWS confirme.
    /// </summary>
    [DisallowMultipleComponent]
    public sealed class SessionCloseController : MonoBehaviour
    {
        private enum PanelState { Hidden, SurrenderReasons, Saving, Error, Saved }

        private static SessionCloseController instance;
        public static SessionCloseController Instance => instance;

        private Canvas canvas;
        private Text titleText;
        private Text messageText;
        private readonly List<Button> actionButtons = new List<Button>();
        private readonly List<string> activityButtonNames = new List<string>();
        private readonly List<GameObject> activityButtons = new List<GameObject>();
        private PanelState state = PanelState.Hidden;

        private string pendingReason = "surrendered";
        private string pendingNote;
        private bool pendingCompleted;

        public bool IsPanelOpen => canvas != null && canvas.gameObject.activeSelf;

        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.BeforeSceneLoad)]
        private static void CreateInstance()
        {
            if (PlayerPrefs.GetInt("NeuroFlex.UseAwsTelemetry", 1) != 1) return;
            if (instance != null) return;
            var gameObject = new GameObject("NeuroFlex Session Close");
            instance = gameObject.AddComponent<SessionCloseController>();
            DontDestroyOnLoad(gameObject);
        }

        private void Awake()
        {
            if (instance != null && instance != this)
            {
                Destroy(gameObject);
                return;
            }
            instance = this;
            SceneManager.sceneLoaded += OnSceneLoaded;
            NeuroFlexSessionProgress.Changed += RefreshActivityButtons;
            AwsTelemetryUploader.FinalizationCompleted += OnFinalizationCompleted;
            AwsTelemetryUploader.SessionClosedRemotely += OnClosedRemotely;
        }

        private void OnDestroy()
        {
            if (instance != this) return;
            SceneManager.sceneLoaded -= OnSceneLoaded;
            NeuroFlexSessionProgress.Changed -= RefreshActivityButtons;
            AwsTelemetryUploader.FinalizationCompleted -= OnFinalizationCompleted;
            AwsTelemetryUploader.SessionClosedRemotely -= OnClosedRemotely;
        }

        private void LateUpdate()
        {
            if (canvas == null || !canvas.gameObject.activeSelf) return;
            Camera camera = Camera.main;
            if (camera == null) return;
            Transform cameraTransform = camera.transform;
            canvas.transform.position = cameraTransform.position + cameraTransform.forward * 1.35f;
            canvas.transform.rotation = cameraTransform.rotation;
        }

        // ------------------------------------------------------------------
        // API pública para botones de escena y joysticks
        // ------------------------------------------------------------------

        public void RequestCompleteFromUnity()
        {
            if (!IsSessionActive())
            {
                ShowMessage("Sesión no activa",
                    "No hay una sesión confirmada por el especialista.",
                    new[] { "Cerrar" }, new Action[] { HidePanel });
                return;
            }

            string activity = CurrentActivity();
            if (string.IsNullOrEmpty(activity) ||
                !NeuroFlexSessionProgress.IsActivityComplete(activity))
            {
                int completed = string.IsNullOrEmpty(activity)
                    ? 0 : NeuroFlexSessionProgress.CompletedDifficultyCount(activity);
                ShowMessage("Aún no puedes terminar",
                    $"Completa las tres dificultades de esta actividad ({completed}/3). " +
                    "Puedes volver al selector y retomarla cuando quieras.",
                    new[] { "Entendido" }, new Action[] { HidePanel });
                return;
            }

            StartCoroutine(CloseRoutine("completed", null, true));
        }

        public void RequestSurrenderFromUnity()
        {
            if (!IsSessionActive())
            {
                // Fuera de una sesión activa el gesto solo vuelve a recepción.
                SceneManager.LoadScene(NeuroFlexSceneNavigation.ReceptionScene);
                return;
            }

            ShowSurrenderReasons();
        }

        public void RetryClose()
        {
            if (state != PanelState.Error) return;
            StartCoroutine(CloseRoutine(pendingReason, pendingNote, pendingCompleted));
        }

        public void CancelClose()
        {
            AwsTelemetryUploader.CancelPendingFinalization();
            AwsTelemetryUploader.SuspendCapture(false);
            state = PanelState.Hidden;
            HidePanel();
        }

        // ------------------------------------------------------------------
        // Secuencia de cierre
        // ------------------------------------------------------------------

        private IEnumerator CloseRoutine(string reason, string note, bool completed)
        {
            if (state == PanelState.Saving) yield break;
            state = PanelState.Saving;
            pendingReason = reason;
            pendingNote = note;
            pendingCompleted = completed;

            AwsTelemetryUploader.SuspendCapture(true);
            ShowMessage(
                completed ? "Terminando sesión" : "Guardando retiro",
                "Cerrando captura y enviando las métricas pendientes. " +
                "No retires el visor hasta ver «Sesión guardada».",
                Array.Empty<string>(), Array.Empty<Action>());

            // Deja que la actividad en curso guarde su ronda parcial.
            NeuroFlexSessionLifecycle.RequestCaptureStop(completed ? "completed" : "abandoned");
            yield return null;
            yield return null;

            bool? success = null;
            string resultMessage = "";
            Action<bool, string> handler = (ok, message) =>
            {
                success = ok;
                resultMessage = message;
            };
            AwsTelemetryUploader.FinalizationCompleted += handler;
            AwsTelemetryUploader.RequestSessionFinalization(reason, note);

            float deadline = Time.realtimeSinceStartup + 35f;
            while (success == null && Time.realtimeSinceStartup < deadline)
                yield return null;
            AwsTelemetryUploader.FinalizationCompleted -= handler;

            if (success == true)
            {
                state = PanelState.Saved;
                ShowMessage(
                    "Sesión guardada",
                    "AWS confirmó el cierre y todas las métricas fueron recibidas.",
                    Array.Empty<string>(), Array.Empty<Action>());
                yield return new WaitForSecondsRealtime(1.4f);
                HidePanel();
                SceneManager.LoadScene(completed
                    ? NeuroFlexSceneNavigation.ThankYouScene
                    : NeuroFlexSceneNavigation.ReceptionScene);
            }
            else
            {
                state = PanelState.Error;
                string detail = string.IsNullOrWhiteSpace(resultMessage)
                    ? "AWS no confirmó el cierre dentro del tiempo esperado."
                    : resultMessage;
                ShowMessage(
                    "No se pudo confirmar el cierre",
                    detail + "\n\nTus datos siguen guardados en el visor. " +
                    "Puedes reintentar sin duplicar métricas.",
                    new[] { "Reintentar", "Cancelar" },
                    new Action[] { RetryClose, CancelClose });
            }
        }

        private void OnFinalizationCompleted(bool success, string message)
        {
            // Si la corrutina agotó su espera pero AWS confirmó después, se
            // refleja el cierre sin obligar a reintentar ni duplicar datos.
            // También cubre una confirmación que llegue tras cancelar el panel:
            // la sesión ya está cerrada en AWS y no debe quedar en una escena
            // de juego como si siguiera activa.
            if (!success || state == PanelState.Saving) return;
            state = PanelState.Saved;
            StartCoroutine(ShowSavedAndReturnRoutine());
        }

        private IEnumerator ShowSavedAndReturnRoutine()
        {
            ShowMessage(
                "Sesión guardada",
                "AWS confirmó el cierre y todas las métricas fueron recibidas.",
                Array.Empty<string>(), Array.Empty<Action>());
            yield return new WaitForSecondsRealtime(1.4f);
            HidePanel();
            SceneManager.LoadScene(pendingCompleted
                ? NeuroFlexSceneNavigation.ThankYouScene
                : NeuroFlexSceneNavigation.ReceptionScene);
        }

        private void OnClosedRemotely(string closureReason, string endedBy)
        {
            if (!IsSessionActive() || state == PanelState.Saving) return;
            StartCoroutine(RemoteCloseRoutine(closureReason, endedBy));
        }

        private IEnumerator RemoteCloseRoutine(string closureReason, string endedBy)
        {
            state = PanelState.Saving;
            pendingReason = "dashboard";
            pendingNote = "Cierre desde dashboard (" + (endedBy ?? "specialist") + ")";
            pendingCompleted = false;
            AwsTelemetryUploader.SuspendCapture(true);
            ShowMessage(
                "Sesión finalizada por el especialista",
                "El funcionario cerró la sesión. Sincronizando las métricas que " +
                "quedaron pendientes en el visor. No retires el visor.",
                Array.Empty<string>(), Array.Empty<Action>());

            NeuroFlexSessionLifecycle.RequestCaptureStop("abandoned");
            yield return null;
            yield return null;

            bool? success = null;
            string resultMessage = "";
            Action<bool, string> handler = (ok, message) =>
            {
                success = ok;
                resultMessage = message;
            };
            AwsTelemetryUploader.FinalizationCompleted += handler;
            AwsTelemetryUploader.RequestSessionFinalization(pendingReason, pendingNote);

            float deadline = Time.realtimeSinceStartup + 35f;
            while (success == null && Time.realtimeSinceStartup < deadline)
                yield return null;
            AwsTelemetryUploader.FinalizationCompleted -= handler;

            if (success == true)
            {
                ShowMessage("Sesión sincronizada",
                    "Las métricas pendientes llegaron a AWS. La sesión ya estaba cerrada.",
                    Array.Empty<string>(), Array.Empty<Action>());
                yield return new WaitForSecondsRealtime(1.4f);
                HidePanel();
                SceneManager.LoadScene(NeuroFlexSceneNavigation.ReceptionScene);
            }
            else
            {
                state = PanelState.Error;
                pendingCompleted = false;
                ShowMessage("Sincronización pendiente",
                    (string.IsNullOrWhiteSpace(resultMessage)
                        ? "No se pudo contactar a AWS."
                        : resultMessage) +
                    "\nLas métricas se conservan en el visor para el próximo reintento.",
                    new[] { "Reintentar", "Cancelar" },
                    new Action[] { RetryClose, CancelClose });
            }
        }

        // ------------------------------------------------------------------
        // UI de confirmación
        // ------------------------------------------------------------------

        private void ShowSurrenderReasons()
        {
            state = PanelState.SurrenderReasons;
            ShowMessage(
                "¿Rendirse de la sesión?",
                "Se guardará el progreso parcial y el especialista verá el motivo. " +
                "Elige el motivo para confirmar el retiro.",
                new[] { "Malestar o dolor", "Cansancio", "Decisión del participante", "Problema técnico", "Cancelar" },
                new Action[]
                {
                    () => StartCoroutine(CloseRoutine("surrendered", "malestar_dolor", false)),
                    () => StartCoroutine(CloseRoutine("surrendered", "cansancio", false)),
                    () => StartCoroutine(CloseRoutine("surrendered", "decision_participante", false)),
                    () => StartCoroutine(CloseRoutine("surrendered", "problema_tecnico", false)),
                    CancelClose
                });
        }

        private void ShowMessage(string title, string message, string[] labels, Action[] actions)
        {
            EnsurePanel();
            if (canvas == null) return;
            canvas.gameObject.SetActive(true);
            titleText.text = title;
            messageText.text = message;

            for (int i = 0; i < actionButtons.Count; i++)
            {
                bool used = labels != null && i < labels.Length && actions != null && i < actions.Length;
                actionButtons[i].gameObject.SetActive(used);
                if (!used) continue;
                int index = i;
                actionButtons[i].onClick = new Button.ButtonClickedEvent();
                actionButtons[i].onClick.AddListener(() => actions[index]());
                Text label = actionButtons[i].GetComponentInChildren<Text>(true);
                if (label != null) label.text = labels[i];
            }

            // Mantiene el panel delante de la cámara actual.
            LateUpdate();
        }

        private void HidePanel()
        {
            if (canvas != null) canvas.gameObject.SetActive(false);
        }

        private void EnsurePanel()
        {
            if (canvas != null) return;
            var canvasObject = new GameObject("SessionCloseCanvas");
            canvasObject.transform.SetParent(transform, false);
            canvas = canvasObject.AddComponent<Canvas>();
            canvas.renderMode = RenderMode.WorldSpace;
            canvas.sortingOrder = 200;
            canvasObject.AddComponent<CanvasScaler>().uiScaleMode = CanvasScaler.ScaleMode.ConstantPixelSize;
            canvasObject.AddComponent<GraphicRaycaster>();
            canvasObject.AddComponent<TrackedDeviceGraphicRaycaster>();
            var rect = canvasObject.GetComponent<RectTransform>();
            rect.sizeDelta = new Vector2(820f, 600f);
            rect.localScale = Vector3.one * 0.0012f;

            EnsureEventSystem();

            var background = new GameObject("Background", typeof(RectTransform), typeof(Image));
            background.transform.SetParent(canvasObject.transform, false);
            var backgroundRect = background.GetComponent<RectTransform>();
            backgroundRect.anchorMin = Vector2.zero;
            backgroundRect.anchorMax = Vector2.one;
            backgroundRect.offsetMin = Vector2.zero;
            backgroundRect.offsetMax = Vector2.zero;
            background.GetComponent<Image>().color = new Color(0.02f, 0.10f, 0.20f, 0.97f);

            titleText = CreateText(canvasObject.transform, "Title", 34,
                new Vector2(0, 230), new Vector2(740, 90), FontStyle.Bold);
            messageText = CreateText(canvasObject.transform, "Message", 22,
                new Vector2(0, 95), new Vector2(740, 170), FontStyle.Normal);
            for (int i = 0; i < 5; i++)
                actionButtons.Add(CreateButton(canvasObject.transform, "Action" + i,
                    new Vector2(0, -90 - i * 64)));

            canvasObject.SetActive(false);
        }

        private static void EnsureEventSystem()
        {
            if (EventSystem.current != null) return;
            var eventSystemObject = new GameObject("SessionCloseEventSystem");
            eventSystemObject.AddComponent<EventSystem>();
            eventSystemObject.AddComponent<StandaloneInputModule>();
            DontDestroyOnLoad(eventSystemObject);
        }

        private static Text CreateText(Transform parent, string name, int size,
            Vector2 position, Vector2 sizeDelta, FontStyle style)
        {
            var textObject = new GameObject(name, typeof(RectTransform), typeof(Text));
            textObject.transform.SetParent(parent, false);
            var rect = textObject.GetComponent<RectTransform>();
            rect.sizeDelta = sizeDelta;
            rect.anchoredPosition = position;
            var text = textObject.GetComponent<Text>();
            text.font = Resources.GetBuiltinResource<Font>("LegacyRuntime.ttf");
            text.fontSize = size;
            text.fontStyle = style;
            text.color = Color.white;
            text.alignment = TextAnchor.MiddleCenter;
            text.horizontalOverflow = HorizontalWrapMode.Wrap;
            text.verticalOverflow = VerticalWrapMode.Overflow;
            return text;
        }

        private static Button CreateButton(Transform parent, string name, Vector2 position)
        {
            var buttonObject = new GameObject(name, typeof(RectTransform), typeof(Image), typeof(Button));
            buttonObject.transform.SetParent(parent, false);
            var rect = buttonObject.GetComponent<RectTransform>();
            rect.sizeDelta = new Vector2(500f, 52f);
            rect.anchoredPosition = position;
            buttonObject.GetComponent<Image>().color = new Color(0.12f, 0.45f, 0.65f, 0.98f);
            var button = buttonObject.GetComponent<Button>();
            var label = CreateText(buttonObject.transform, "Label", 24,
                Vector2.zero, new Vector2(480f, 48f), FontStyle.Bold);
            label.raycastTarget = false;
            return button;
        }

        // ------------------------------------------------------------------
        // Botones añadidos a los paneles de resultados/victoria existentes
        // ------------------------------------------------------------------

        private void OnSceneLoaded(Scene scene, LoadSceneMode mode)
        {
            activityButtonNames.Clear();
            activityButtons.Clear();
            HidePanel();
            state = PanelState.Hidden;
            AwsTelemetryUploader.SuspendCapture(false);
            StartCoroutine(AddActivityButtonsNextFrame());
        }

        private IEnumerator AddActivityButtonsNextFrame()
        {
            yield return null;
            AddActivityButtons();
        }

        private void AddActivityButtons()
        {
            string activity = CurrentActivity();
            if (string.IsNullOrEmpty(activity)) return;

            if (activity == "memory")
            {
                GameObject canvasObject = FindInScene("ResultadosMemoriaCanvas");
                Button template = FindButton(canvasObject, "SiguienteNivel");
                CreateActivityButton(template, "TerminarSesionMemoria", "Terminar sesión",
                    new Vector2(-75f, -140f), new Vector2(90f, 26f),
                    () => RequestCompleteFromUnity(), "memory", 14f);
                CreateActivityButton(template, "RendirseMemoria", "Rendirse",
                    new Vector2(75f, -140f), new Vector2(90f, 26f),
                    () => RequestSurrenderFromUnity(), "memory", 14f);
            }
            else if (activity == "pigeons")
            {
                GameObject canvasObject = FindInScene("ResultadoCanvas");
                Button template = FindButton(canvasObject, "SiguienteNivel");
                if (template != null)
                {
                    ResizePanel(template.transform.parent, new Vector2(110f, 190f));
                    Transform blur = template.transform.parent.parent != null
                        ? template.transform.parent.parent.Find("BlurImage") : null;
                    if (blur != null)
                    {
                        var blurRect = blur.GetComponent<RectTransform>();
                        if (blurRect != null) blurRect.sizeDelta = new Vector2(110f, 190f);
                    }
                }
                CreateActivityButton(template, "TerminarSesionPalomas", "Terminar sesión",
                    new Vector2(0f, -66f), new Vector2(96f, 13f),
                    () => RequestCompleteFromUnity(), "pigeons", 12f);
                CreateActivityButton(template, "RendirsePalomas", "Rendirse",
                    new Vector2(0f, -82f), new Vector2(96f, 13f),
                    () => RequestSurrenderFromUnity(), "pigeons", 12f);
            }
            else if (activity == "puzzle")
            {
                GameObject victory = FindInScene("Canvas_Victoria");
                Button template = FindButton(victory, "Button");
                if (template != null)
                {
                    ResizePanel(template.transform.parent, new Vector2(500f, 650f));
                    Text existing = template.GetComponentInChildren<Text>(true);
                    if (existing == null)
                    {
                        var tmp = template.GetComponentInChildren<TMP_Text>(true);
                        if (tmp != null) tmp.text = "Volver al selector";
                    }
                    else existing.text = "Volver al selector";
                }
                CreateActivityButton(template, "TerminarSesionPuzzle", "Terminar sesión",
                    new Vector2(0f, -180f), new Vector2(260f, 60f),
                    () => RequestCompleteFromUnity(), "puzzle", 24f);
                CreateActivityButton(template, "RendirsePuzzle", "Rendirse",
                    new Vector2(0f, -270f), new Vector2(260f, 60f),
                    () => RequestSurrenderFromUnity(), "puzzle", 24f);
            }

            RefreshActivityButtons();
        }

        private static void ResizePanel(Transform panel, Vector2 size)
        {
            if (panel == null) return;
            var rect = panel.GetComponent<RectTransform>();
            if (rect != null) rect.sizeDelta = size;
        }

        private void CreateActivityButton(Button template, string name, string label,
            Vector2 position, Vector2 size, Action action, string activity, float maxFontSize)
        {
            if (template == null) return;
            Transform parent = template.transform.parent;
            Transform existing = parent.Find(name);
            GameObject clone;
            if (existing != null)
            {
                clone = existing.gameObject;
            }
            else
            {
                clone = Instantiate(template.gameObject, parent);
                clone.name = name;
                clone.SetActive(true);
                var cloneRect = clone.GetComponent<RectTransform>();
                if (cloneRect != null)
                {
                    cloneRect.anchorMin = new Vector2(0.5f, 0.5f);
                    cloneRect.anchorMax = new Vector2(0.5f, 0.5f);
                    cloneRect.pivot = new Vector2(0.5f, 0.5f);
                    cloneRect.anchoredPosition = position;
                    cloneRect.sizeDelta = size;
                }
                var button = clone.GetComponent<Button>();
                if (button != null)
                {
                    button.onClick = new Button.ButtonClickedEvent();
                    button.onClick.AddListener(() => action());
                }
                SetButtonLabel(clone, label, maxFontSize);
            }
            activityButtonNames.Add(activity);
            activityButtons.Add(clone);
        }

        private static void SetButtonLabel(GameObject button, string label, float maxFontSize)
        {
            TMP_Text tmp = button.GetComponentInChildren<TMP_Text>(true);
            if (tmp != null)
            {
                var rect = tmp.rectTransform;
                rect.anchorMin = Vector2.zero;
                rect.anchorMax = Vector2.one;
                rect.offsetMin = new Vector2(4f, 1f);
                rect.offsetMax = new Vector2(-4f, -1f);
                tmp.text = label;
                tmp.enableAutoSizing = true;
                tmp.fontSizeMin = 7f;
                tmp.fontSizeMax = maxFontSize;
                tmp.alignment = TextAlignmentOptions.Center;
                tmp.raycastTarget = false;
                return;
            }
            Text text = button.GetComponentInChildren<Text>(true);
            if (text != null)
            {
                var rect = text.GetComponent<RectTransform>();
                rect.anchorMin = Vector2.zero;
                rect.anchorMax = Vector2.one;
                rect.offsetMin = new Vector2(4f, 1f);
                rect.offsetMax = new Vector2(-4f, -1f);
                text.text = label;
                text.resizeTextForBestFit = true;
                text.resizeTextMinSize = 7;
                text.resizeTextMaxSize = Mathf.RoundToInt(maxFontSize);
                text.alignment = TextAnchor.MiddleCenter;
                text.raycastTarget = false;
            }
        }

        private static Button FindButton(GameObject root, string name)
        {
            if (root == null) return null;
            foreach (Button button in root.GetComponentsInChildren<Button>(true))
                if (button.name == name) return button;
            return null;
        }

        private static GameObject FindInScene(string name)
        {
            Scene scene = SceneManager.GetActiveScene();
            foreach (Transform transform in Resources.FindObjectsOfTypeAll<Transform>())
                if (transform.gameObject.scene == scene && transform.name == name)
                    return transform.gameObject;
            return null;
        }

        private void RefreshActivityButtons()
        {
            if (activityButtons.Count == 0) return;
            bool active = IsSessionActive();
            for (int i = 0; i < activityButtons.Count; i++)
            {
                if (activityButtons[i] == null) continue;
                bool isCompleteButton = activityButtons[i].name.StartsWith("TerminarSesion", StringComparison.Ordinal);
                bool show;
                if (isCompleteButton)
                {
                    string activity = activityButtonNames[i];
                    show = active && NeuroFlexSessionProgress.IsActivityComplete(activity);
                }
                else
                {
                    show = active;
                }
                activityButtons[i].SetActive(show);
            }
        }

        private static bool IsSessionActive()
        {
            return AwsSessionBridge.Instance != null && AwsSessionBridge.Instance.IsSessionActive;
        }

        private static string CurrentActivity()
        {
            string scene = SceneManager.GetActiveScene().name;
            if (scene.IndexOf("Memoria", StringComparison.OrdinalIgnoreCase) >= 0) return "memory";
            if (scene.IndexOf("Puzzle", StringComparison.OrdinalIgnoreCase) >= 0) return "puzzle";
            if (scene.IndexOf("Palomas", StringComparison.OrdinalIgnoreCase) >= 0) return "pigeons";
            return null;
        }
    }
}
