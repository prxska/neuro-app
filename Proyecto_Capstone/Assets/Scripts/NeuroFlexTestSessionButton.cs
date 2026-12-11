using UnityEngine;
using UnityEngine.UI;

namespace NeuroFlexVR
{
    /// <summary>
    /// Conserva compatibilidad con botones antiguos de escenas. Ya no crea
    /// sesiones sintéticas; las sesiones se inician mediante el código de AWS.
    /// </summary>
    [RequireComponent(typeof(Button))]
    public sealed class NeuroFlexTestSessionButton : MonoBehaviour
    {
        [SerializeField] private bool confirmBeforeRunning;
        [SerializeField] private TMPro.TMP_Text statusText;

        private Button button;

        private void Awake()
        {
            button = GetComponent<Button>();
            button.onClick.AddListener(RunTestSession);
        }

        private void OnDestroy()
        {
            if (button != null) button.onClick.RemoveListener(RunTestSession);
        }

        public void RunTestSession()
        {
            if (statusText != null)
            {
                statusText.text = confirmBeforeRunning
                    ? "Las sesiones sintéticas están deshabilitadas."
                    : "Empareja una sesión real de Unity desde el dashboard de especialista.";
            }
        }
    }
}
