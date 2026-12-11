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
        private static bool restoring;

        public static event Action Changed;

        public static string SessionId => sessionId;

        [RuntimeInitializeOnLoadMethod(RuntimeInitializeLoadType.SubsystemRegistration)]
        private static void Reset()
        {
            CompletedRounds.Clear();
            sessionId = "";
            restoring = false;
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
            if (id == sessionId)
            {
                Restore(profileId);
                return;
            }

            sessionId = id;
            CompletedRounds.Clear();
            Restore(profileId);
            Changed?.Invoke();
        }

        private static void Restore(string profileId)
        {
            if (string.IsNullOrWhiteSpace(profileId)) return;
            try
            {
                restoring = true;
                using (var database = PatientSession.OpenDatabase())
                {
                    foreach (PatientResult result in database.ListResults(profileId, 1000))
                    {
                        if (result.sessionId != sessionId) continue;
                        if (result.status != "completed") continue;
                        CompletedRounds.Add(Key(result.scenarioId, result.difficulty));
                    }
                }
            }
            catch (Exception exception)
            {
                Debug.LogWarning("[NeuroFlex] No se pudo recuperar el progreso de la sesión: " + exception.Message);
            }
            finally
            {
                restoring = false;
            }
        }

        public static bool IsDifficultyUnlocked(string scenarioId, int difficulty)
        {
            if (difficulty <= 1) return true;
            if (difficulty > 3) return false;
            return CompletedRounds.Contains(Key(scenarioId, difficulty - 1));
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

        // Se conserva por compatibilidad, pero el cierre de sesión ya NO depende
        // de completar las tres actividades: depende de la actividad jugada.
        public static bool AreAllScenesComplete()
        {
            return IsActivityComplete("pigeons") &&
                   IsActivityComplete("memory") &&
                   IsActivityComplete("puzzle");
        }

        public static bool IsSceneComplete(string scenarioId) => IsActivityComplete(scenarioId);

        public static bool IsSceneAvailable(string scenarioId) => !IsActivityComplete(scenarioId);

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
            if (result == null || result.status != "completed") return;
            if (string.IsNullOrWhiteSpace(result.sessionId)) return;
            if (string.IsNullOrWhiteSpace(sessionId))
                sessionId = result.sessionId;
            if (result.sessionId != sessionId) return;

            if (CompletedRounds.Add(Key(result.scenarioId, result.difficulty)) && !restoring)
                Changed?.Invoke();
        }

        private static string Key(string scenarioId, int difficulty)
        {
            return (scenarioId ?? "") + ":" + difficulty;
        }
    }
}
