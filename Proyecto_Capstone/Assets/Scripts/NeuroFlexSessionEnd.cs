using UnityEngine;
using UnityEngine.SceneManagement;

namespace NeuroFlexVR
{
    public sealed class NeuroFlexSessionEnd : MonoBehaviour
    {
        [SerializeField] private string thankYouScene = "Gracias";

        public void ShowThankYouIfComplete()
        {
            // La sesión NO se finaliza automáticamente. El cierre solo ocurre
            // cuando el participante pulsa «Terminar sesión».
            if (NeuroFlexSessionProgress.AreAllScenesComplete())
                SceneManager.LoadScene(thankYouScene);
        }
    }
}
