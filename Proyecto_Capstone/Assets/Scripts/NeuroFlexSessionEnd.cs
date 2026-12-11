using UnityEngine;
using UnityEngine.SceneManagement;

namespace NeuroFlexVR
{
    public sealed class NeuroFlexSessionEnd : MonoBehaviour
    {
        [SerializeField] private string thankYouScene = "Gracias";

        public void ShowThankYouIfComplete()
        {
            // Un evento antiguo de victoria no puede saltarse el botón ni la confirmación.
            if (AwsSessionBridge.Instance != null &&
                AwsSessionBridge.Instance.CurrentState == SessionHandshakeState.Completed &&
                NeuroFlexSessionProgress.AreAllScenesComplete())
                SceneManager.LoadScene(thankYouScene);
        }
    }
}
