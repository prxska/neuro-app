using System;
using System.Collections.Generic;
using UnityEngine;

namespace NeuroFlexVR
{
    /// <summary>
    /// Progreso de dificultades de la sesión VR activa.
    /// El progreso es por sesión: una sesión nueva empieza vacía aunque reutilice
    /// el mismo participante seudónimo. También se reconstruye desde SQLite para
    /// sobrevivir a una recarga de escena o del dominio del Editor.
    /// </summary>
    public static class NeuroFlexSessionProgress
    {
        private static readonly HashSet<string> CompletedRounds = new HashSet<string>();
        private static string sessionId = "";

        public static event Action Changed;

        public static string SessionId => sessionId;
        public static int CompletedCount => CompletedRounds.Count;

        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.SubsystemRegistration)]
        private static void Reset()
        {
            CompletedRounds.Clear();
            sessionId = "";
            Changed = null;
        }

        /// <summary>
        /// Asocia el progreso a la sesión confirmada por AWS. Si cambia el
        /// sessionId se limpia todo y se recuperan las rondas completadas de esa
        /// misma sesión desde la base local.
        /// </summary>
        public static void BeginSession(string id, string profileId = null)
        {
            id = (id ?? "").Trim();
            if (id.Length == 0) return;
            if (id != sessionId)
            {
                sessionId = id;
                CompletedRounds.Clear();
            }
            Restore(profileId);
            Changed?.Invoke();
        }

        private static void Restore(string profileId)
        {
            if (string.IsNullOrWhiteSpace(profileId)) return;
            try
            {
                foreach (var result in PatientSession.PendingResults)
                    if (result?.profileId == profileId) AddVictory(result);
                using (var database = PatientSession.OpenDatabase())
                    foreach (var result in database.CompletedInSession(profileId, sessionId))
                        AddVictory(result);
            }
            catch (Exception exception)
            {
                Debug.LogWarning("[NeuroFlex] No se pudo recuperar el progreso de la sesión: " + exception.Message);
            }
        }

        public static bool IsDifficultyUnlocked(string scenarioId, int difficulty)
        {
            if (!IsSceneAvailable(scenarioId) || difficulty < 1 || difficulty > 3) return false;
            for (int previous = 1; previous < difficulty; previous++)
                if (!IsDifficultyComplete(scenarioId, previous)) return false;
            return true;
        }

        public static bool IsDifficultyComplete(string scenarioId, int difficulty)
        {
            return CompletedRounds.Contains(Key(scenarioId, difficulty));
        }

        /// <summary>Una actividad se completa al superar sus tres dificultades.</summary>
        public static bool IsActivityComplete(string scenarioId)
        {
            return IsDifficultyComplete(scenarioId, 1) &&
                   IsDifficultyComplete(scenarioId, 2) &&
                   IsDifficultyComplete(scenarioId, 3);
        }

        // Solo las nueve combinaciones distintas de esta sesión habilitan el cierre.
        public static bool AreAllScenesComplete()
        {
            return IsActivityComplete("pigeons") &&
                   IsActivityComplete("memory") &&
                   IsActivityComplete("puzzle");
        }

        public static bool IsSceneComplete(string scenarioId) => IsActivityComplete(scenarioId);

        // Repetir una actividad crea otra ronda, sin sumar otra combinación.
        public static bool IsSceneAvailable(string scenarioId) =>
            scenarioId == "pigeons" || scenarioId == "memory" || scenarioId == "puzzle";

        /// <summary>Primera dificultad no completada (1..3). Si todas están listas devuelve 3.</summary>
        public static int NextDifficulty(string scenarioId)
        {
            for (int difficulty = 1; difficulty <= 3; difficulty++)
                if (!IsDifficultyComplete(scenarioId, difficulty))
                    return difficulty;
            return 3;
        }

        public static int CompletedDifficultyCount(string scenarioId)
        {
            int count = 0;
            for (int difficulty = 1; difficulty <= 3; difficulty++)
                if (IsDifficultyComplete(scenarioId, difficulty)) count++;
            return count;
        }

        public static void Register(PatientResult result)
        {
            if (string.IsNullOrWhiteSpace(sessionId)) sessionId = NeuroFlexSession.SessionId;
            if (AddVictory(result)) Changed?.Invoke();
        }

        private static bool AddVictory(PatientResult result)
        {
            if (result == null || result.sessionId != sessionId || result.status != "completed" ||
                !IsSceneAvailable(result.scenarioId) || result.difficulty < 1 || result.difficulty > 3)
                return false;
            // Palomas registra como completed cualquier respuesta enviada, también las inexactas.
            if (result.scenarioId == "pigeons")
            {
                try
                {
                    if ((bool?)SavedRoundMetrics.Read(result).Computed["responseCorrect"] != true) return false;
                }
                catch (Exception ex)
                {
                    Debug.LogWarning($"[NeuroFlex] Respuesta de Palomas inválida en {result.id}: {ex.Message}");
                    return false;
                }
            }
            return CompletedRounds.Add(Key(result.scenarioId, result.difficulty));
        }

        private static string Key(string scenarioId, int difficulty)
        {
            return (scenarioId ?? "") + ":" + difficulty;
        }
    }
}
