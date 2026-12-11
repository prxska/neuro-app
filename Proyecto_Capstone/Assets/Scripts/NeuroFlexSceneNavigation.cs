using UnityEngine.SceneManagement;

namespace NeuroFlexVR
{
    public static class NeuroFlexSceneNavigation
    {
        public const string ReceptionScene = "Recepción";
        public const string ThankYouScene = "Gracias";

        public static void LeaveActivity()
        {
            // Volver al selector no cierra la sesión: el progreso queda
            // guardado y la sesión sigue activa para retomarla.
            SceneManager.LoadScene(ReceptionScene);
        }
    }
}
