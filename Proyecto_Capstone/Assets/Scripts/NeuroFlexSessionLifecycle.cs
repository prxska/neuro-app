using System;

namespace NeuroFlexVR
{
    /// <summary>
    /// Aviso sincrónico a las actividades para que cierren la ronda en curso y
    /// guarden el progreso parcial antes de pedir el cierre a AWS.
    /// </summary>
    public static class NeuroFlexSessionLifecycle
    {
        /// <summary>
        /// status esperado: "completed" para Terminar sesión,
        /// "abandoned" para Rendirse.
        /// </summary>
        public static event Action<string> CaptureStopRequested;

        public static void RequestCaptureStop(string status)
        {
            CaptureStopRequested?.Invoke(
                string.IsNullOrWhiteSpace(status) ? "abandoned" : status);
        }
    }
}
