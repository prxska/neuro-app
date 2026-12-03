# NeuroFlex — documento de referencia del modelo de datos

**Estado:** propuesta de trabajo para adaptar y validar.  
**Propósito:** describir lo que Unity guarda hoy, lo que el visor Firebase lee y un esquema objetivo para presentar métricas por sesión, escena y nivel sin confundir datos observados con estimaciones.

> Los campos marcados como **actuales** se verificaron en el código consultado. Los marcados como **propuestos** son un diseño de referencia, no una afirmación de que ya estén en Firestore. Los ejemplos son sintéticos.

## 1. Resumen del diseño

Una sesión agrupa ejecuciones de escenas; una escena agrupa niveles; un nivel agrupa rondas. La ronda es la unidad mínima que Unity registra y la unidad a la que pertenecen las métricas observadas.

```mermaid
erDiagram
    SESSION ||--o{ SCENE : contiene
    SCENE ||--o{ DIFFICULTY : ofrece
    DIFFICULTY ||--o{ ROUND : agrupa
    SESSION ||--o{ ANALYSIS_RUN : puede_tener
    ANALYSIS_RUN ||--o{ SCENE_ANALYSIS : resume
    SCENE_ANALYSIS ||--o{ DIFFICULTY_ANALYSIS : resume

    SESSION {
        string session_id PK
        string session_code
        datetime session_started_at
        datetime updated_at
        boolean anonymous
    }
    SCENE {
        string scenario_id PK
        string scenario_name
    }
    DIFFICULTY {
        int difficulty PK
        string difficulty_name
    }
    ROUND {
        string round_id PK
        string status
        datetime started_at
        datetime ended_at
        object metrics
    }
    ANALYSIS_RUN {
        string analysis_id PK
        string model_version
        datetime generated_at
        string scope
    }
    SCENE_ANALYSIS {
        string scenario_id PK
        float score
        object probabilities
    }
    DIFFICULTY_ANALYSIS {
        int difficulty PK
        float score
        object probabilities
    }
```

En Firestore, las escenas y niveles son **subcolecciones**. Las relaciones del diagrama se materializan por la ruta del documento; no son claves foráneas relacionales.

## 2. Qué existe hoy

### 2.1 Unity y base local

Unity conserva una base SQLite local:

- `patient_profiles`: `profile_id`, `alias`, `alias_key`, `created_at` y `age`.
- `activity_results`: `result_id`, `profile_id`, `session_id`, `scenario_id`, `difficulty`, `status`, `started_at`, `ended_at` y `metrics_json`.
- `scenario_id` se limita a `pigeons`, `memory` o `puzzle`; `difficulty` se limita a 1–3; el estado puede ser `completed`, `abandoned` o `interrupted`.

La base local es la fuente de persistencia del juego. Firebase funciona como destino de telemetría en paralelo; no se debe asumir que contiene los mismos datos de perfil.

### 2.2 Firestore escrito por Unity

La jerarquía actual que escribe `FirebaseTelemetryUploader` es:

```text
sessions/{sessionId}
  scenes/{scenarioId}
    difficulties/{difficulty}
      rounds/{roundId}

metadata/sessionCodeCounter
```

Campos escritos en cada nivel:

| Documento | Campos observados actualmente |
|---|---|
| `sessions/{sessionId}` | `session_id`, `session_code`, `session_started_at`, `anonymous`, `updated_at` |
| `scenes/{scenarioId}` | `scenario_id`, `scenario_name`, `updated_at` |
| `difficulties/{difficulty}` | `difficulty`, `difficulty_name`, `updated_at` |
| `rounds/{roundId}` | `session_id`, `session_code`, `round_id`, `scenario_id`, `scenario_name`, `difficulty`, `difficulty_name`, `status`, `started_at`, `ended_at`, `metrics_json`, `metrics`, `uploaded_at` |
| `metadata/sessionCodeCounter` | `value`, `updated_at` |

`sessionId` es el ID técnico del documento y no debe reemplazarse por el código legible. `session_code` (por ejemplo, `sesion-A001`) es el código de gestión humana. El dashboard Expo puede mostrar un ID corto derivado si ese campo falta; Unity no escribe actualmente `session_id_short`.

En las rondas, `started_at` y `ended_at` se escriben como texto; `uploaded_at` y `updated_at` son marcas de tiempo de Firestore. `session_started_at` se escribe como texto al asignar el código de sesión. En la ruta normal de subida, el valor se toma de `started_at` de la primera ronda que obtiene el código; por tanto, no se debe asumir que representa el inicio real de la sesión si hubo una espera antes de la primera ronda o si las subidas llegaron desordenadas. Para un esquema futuro conviene registrar explícitamente el inicio de sesión y normalizar fechas a `Timestamp` o a ISO 8601 UTC, conservando compatibilidad al leer registros antiguos.

El uploader guarda tanto `metrics` (objeto convertido desde JSON) como `metrics_json` (el JSON original serializado). El visor intenta leer primero el objeto y usa la cadena como alternativa. A largo plazo, conviene definir `metrics` como representación canónica tipada y mantener `metrics_json` únicamente para compatibilidad con datos existentes.

### 2.3 Compatibilidad histórica

El visor reconoce también rondas en `sessions/{sessionId}/rounds`. Las presenta como estructura anterior; no las migra. Al cargar datos, se deben leer ambas rutas hasta que se confirme que ya no hay rondas históricas que necesiten mostrarse.

El visor de escritorio de referencia consulta hasta 50 sesiones y carga escenas, dificultades y rondas bajo demanda. La consulta del dashboard es de solo lectura y no escribe el resultado del modelo en Firestore.

### 2.4 Métricas que produce Unity

La forma de las métricas depende de la escena:

| Escena (`scenario_id`) | Campos observados principales en Unity |
|---|---|
| `puzzle` / Biblioteca | `totalPieces`, `correctPlacements`, `incorrectPlacements`, `activeTimeMs`, `aidsUsed`, `puzzleId`, `rotationEnabled` |
| `memory` / Memoria | `correctPairAttempts`, `incorrectPairAttempts`, `pairsFound`, `totalPairs`, `totalCards`, `previewDurationMs`, `deckId`, `activeTimeMs`, `aidsUsed` |
| `pigeons` / Palomas | Contrato `scenes-v1` dentro de `metrics_json`: `actualPigeonCount`, `userPigeonCount`, `displayDurationMs`, `responseTimeMs`, `pigeonsHiddenAt`, `answerEnabledAt`, `answerSubmittedAt`, `movementLevel`, `retentionDelayMs`, además de contexto y estado |

En Palomas, los datos de `scenes-v1` se serializan dentro de `metrics_json.request.rounds[0]`; el uploader convierte ese JSON a `metrics`, por lo que la estructura de request queda anidada. El cliente ML de referencia sabe extraer esa primera ronda. No asumir que todas las escenas tienen hoy la misma forma interna.

El contrato `scenes-v1` de entrenamiento define más contexto común —por ejemplo, `scenarioVersion`, `assessmentMode`, pausas y distractores— que el serializador actual de Biblioteca y Memoria. Antes de usar esos campos en análisis, hay que comprobar que se produzcan efectivamente en cada escena.

## 3. Esquema objetivo recomendado

Se recomienda conservar la jerarquía actual de Firestore para no romper el dashboard, y fijar un contrato estable por versión.

### 3.1 Sesión

Ruta: `sessions/{sessionId}`.

| Campo propuesto | Tipo | Significado |
|---|---|---|
| `session_id` | string | ID técnico; idealmente coincide con el ID del documento. |
| `session_code` | string | Código legible y único para gestionar la sesión. |
| `session_started_at` | Timestamp UTC | Inicio real capturado por Unity; no inferirlo de la hora de subida. Si no se captura, usar un nombre como `first_round_started_at` para evitar afirmar una precisión que no existe. |
| `session_ended_at` | Timestamp UTC o null | Fin real, si Unity puede determinarlo. |
| `updated_at` | Timestamp UTC | Última modificación remota. No usarlo como sustituto del inicio. |
| `anonymous` | boolean | Indica si la sesión se creó sin perfil vinculado. |
| `schema_version` | string | Versión del contrato de datos, separada de la versión del modelo ML. |
| `participant_pseudo_id` | string o null | Identificador seudónimo, si es necesario enlazar sesiones; nunca alias ni nombre. |

No añadir duración total si no se mide con una definición estable. Si se agrega, definir si es tiempo de reloj o suma de tiempo activo y cómo se tratan pausas.

### 3.2 Escena y nivel

`scenario_id` debe ser estable (`puzzle`, `memory`, `pigeons`) y `scenario_name` sólo una etiqueta de presentación (`Biblioteca`, `Memoria`, `Palomas`). No usar el nombre traducido como clave.

`difficulty` debe ser un entero y `difficulty_name` una etiqueta. El nivel 2 de una escena no necesariamente representa la misma dificultad que el nivel 2 de otra; el análisis debe conservar siempre ambos campos, escena y nivel.

### 3.3 Ronda y métricas

Ruta: `sessions/{sessionId}/scenes/{scenarioId}/difficulties/{difficulty}/rounds/{roundId}`.

| Campo | Tipo recomendado | Regla |
|---|---|---|
| `round_id` | string | Único dentro de la sesión; coincide con el ID del documento. |
| `session_id` | string | Referencia redundante útil para exportación y verificación. |
| `scenario_id` | string | Debe coincidir con la escena de la ruta. |
| `difficulty` | integer | Debe coincidir con el nivel de la ruta. |
| `status` | enum | `completed`, `abandoned` o `interrupted`. |
| `started_at`, `ended_at` | Timestamp UTC | Inicio y término de la ronda. |
| `metrics_version` | string | Por ejemplo, `scenes-v1`; permite validar cambios de forma/semántica. |
| `metrics` | map | Métricas observadas y contexto de esa ronda, en tipos nativos de Firestore. |
| `uploaded_at` | Timestamp UTC | Marca de carga; no usar como fecha del evento. |

Métricas por escena que conviene conservar como **datos observados**:

```text
puzzle:
  totalPieces, correctPlacements, incorrectPlacements,
  activeTimeMs, aidsUsed, puzzleId, rotationEnabled

memory:
  totalCards, totalPairs, correctPairAttempts, incorrectPairAttempts,
  pairsFound, activeTimeMs, aidsUsed, previewDurationMs, deckId

pigeons:
  actualPigeonCount, userPigeonCount, displayDurationMs, responseTimeMs,
  pigeonsHiddenAt, answerEnabledAt, answerSubmittedAt, movementLevel,
  retentionDelayMs
```

El contrato de Unity puede incluir además `pausedDurationMs`, `scenarioVersion`, configuración de distractores y modo de evaluación. Sólo se deben guardar esos campos cuando Unity los mida o configure de verdad. Diferenciar:

- `0`: valor observado igual a cero.
- `null`: no registrado o no aplicable.
- Campo ausente: dato antiguo o no disponible; no convertirlo automáticamente en cero.

No guardar campos inferidos como si fueran mediciones. Por ejemplo, repartir `activeTimeMs` entre aciertos y errores da una **estimación proporcional**, no el tiempo cronometrado de cada acción.

### 3.4 Ejemplo sintético de una ronda

Ejemplo orientativo de un documento de Biblioteca; valores inventados:

```json
{
  "session_id": "s-ejemplo-001",
  "session_code": "sesion-A001",
  "round_id": "r-puzzle-001",
  "scenario_id": "puzzle",
  "scenario_name": "Biblioteca",
  "difficulty": 1,
  "difficulty_name": "Nivel 1",
  "status": "completed",
  "started_at": "2026-11-26T10:00:00.000Z",
  "ended_at": "2026-11-26T10:00:38.000Z",
  "metrics_version": "scenes-v1",
  "metrics": {
    "totalPieces": 10,
    "correctPlacements": 10,
    "incorrectPlacements": 1,
    "activeTimeMs": 34000,
    "aidsUsed": 0,
    "puzzleId": "library-level-1",
    "rotationEnabled": true
  }
}
```

Una respuesta incorrecta no debe convertir `correctPlacements` en un puntaje negativo. Conservar aciertos, errores, totales y tiempos como medidas separadas; las tasas y porcentajes se calculan después con una definición explícita.

## 4. Análisis cognitivo y puntajes

### 4.1 Mantener los resultados derivados separados

El dashboard de referencia lee las rondas y calcula inferencia en el cliente. No persiste el score, las probabilidades ni los factores del modelo en Firestore. Si se necesita guardar una predicción para que sea reproducible, usar una subcolección separada:

```text
sessions/{sessionId}/analyses/{analysisId}
  model_version
  generated_at
  scope
  source_round_ids
  data_completeness
  score_0_100
  risk_key
  probabilities
  features
  disclaimer
  scenes/{scenarioId}
    score_0_100
    risk_key
    probabilities
    source_round_ids
    difficulties/{difficulty}
      score_0_100
      risk_key
      probabilities
      source_round_ids
```

`analysisId` debe identificar una ejecución reproducible, por ejemplo `1.1.0-frozen_2026-11-26T100000Z`. No sobrescribir una predicción de otra versión del modelo. Guardar sólo si existe una necesidad funcional; para calcular al mostrar, basta con mantener el análisis en memoria y evita duplicar datos derivados.

El análisis debe incluir cobertura (`total_rounds`, `completed_rounds`, escenas con datos) y los IDs de las rondas de origen. Así se puede explicar qué información alimentó cada resultado.

### 4.2 Diferencias entre los artefactos ML

Se verificaron dos versiones relevantes:

| Artefacto | Versión | Entradas |
|---|---:|---:|
| Dashboard Firebase de referencia (`src/frozenModel.json`) | `1.0.0-frozen` | 18 features |
| Modelo congelado usado por la app actual y exportación web del modelo cognitivo | `1.1.0-frozen` | 34 features |

La versión 1.1 amplía las métricas globales y de escena con tiempo de pausas/distracciones, intensidad, tiempos buenos/malos estimados, rotación, duración de exposición, retención y movimiento. No intercambiar el orden ni los nombres de features entre versiones. La salida almacenada debe llevar siempre `model_version`.

El vector 1.1 contiene:

```text
Globales:
completion_rate, abandonment_rate, mean_difficulty, distraction_ratio,
distraction_count_per_round, distraction_duration_s_per_round,
pause_time_s_per_round, mean_distraction_intensity

Biblioteca:
puzzle_completion_ratio, puzzle_error_rate, puzzle_time_per_piece_s,
puzzle_aids_per_piece, puzzle_completed_flag, puzzle_good_time_s_per_piece,
puzzle_bad_time_s_per_piece, puzzle_rotation_enabled_rate

Memoria:
memory_accuracy, memory_pairs_ratio, memory_incorrect_per_pair,
memory_time_per_pair_s, memory_aids_per_pair, memory_good_time_s_per_pair,
memory_bad_time_s_per_pair, memory_preview_s_per_pair

Palomas:
pigeons_exact_accuracy, pigeons_mean_abs_error, pigeons_response_time_s,
pigeons_no_response_rate, pigeons_mean_actual_count,
pigeons_display_time_s, pigeons_retention_delay_s,
pigeons_movement_level, pigeons_good_response_time_s,
pigeons_bad_response_time_s
```

Los tiempos buenos/malos de Biblioteca y Memoria se derivan distribuyendo el tiempo activo proporcionalmente entre conteos correctos e incorrectos. Deben etiquetarse como estimaciones. El modelo fue entrenado con datos sintéticos; sus probabilidades y clases no son diagnóstico ni validación clínica.

### 4.3 Unidad adecuada del score

El clasificador se diseñó para una **sesión** agregada con rondas de sus escenas. Aplicarlo a una sola escena o a un nivel aislado produce una salida del mismo formato, pero no demuestra que esa predicción específica esté calibrada o validada. Para presentar puntajes por escena/nivel como resultados concluyentes, validar esa granularidad con datos y protocolo adecuados, o entrenar/calibrar modelos específicos. Mientras tanto, etiquetarlos como exploratorios y mostrar también cuántas rondas y qué métricas estuvieron disponibles.

La etiqueta positiva/neutra/negativa es una traducción de clases de riesgo del modelo para la interfaz, no una categoría clínica ni necesariamente una medida directa de si el desempeño de esa ronda fue “bueno” o “malo”.

## 5. Reglas de integridad para adaptar el dashboard

1. Usar `session_id` como identificador técnico y `session_code` como ID legible. No derivar relaciones desde nombres visibles.
2. Verificar que IDs de escena, nivel y ronda concuerden con su ruta Firestore.
3. Unir `metrics` y `metrics_json` sólo en el adaptador de lectura legado; no contar ambas copias como dos mediciones.
4. Aceptar las dos formas históricas: `metrics` como objeto plano y `metrics.request.rounds[0]` para telemetría `scenes-v1`.
5. Si un JSON de métricas no se puede parsear, mostrar el error o marcar esa ronda como inválida; no sustituir silenciosamente por métricas vacías que produzcan un score.
6. Usar timestamps de evento para ordenar rondas; `uploaded_at`/`updated_at` sólo describen la carga.
7. Agrupar rondas por sesión, escena y dificultad antes de calcular score o agregados; nunca mezclar niveles entre escenas.
8. No sumar promedios de ronda como si fueran métricas de sesión. Definir cada agregación: suma para conteos, media ponderada para tasas, y tratamiento de rondas incompletas.
9. No incluir alias, nombres, edades ni tokens en el documento de ronda. El serializador de Palomas incorpora `participantId` dentro del contrato; confirmar que ese campo sea seudónimo antes de usarlo con datos reales.
10. Mantener el modelo y los resultados identificados por versión. Las métricas faltantes pueden ser imputadas por el modelo; mostrar completitud para que un resultado con poca cobertura no parezca equivalente a uno completo.

## 6. Fuentes revisadas

Se contrastó este diseño con:

- Unity: `Proyecto Capstone/Assets/Scripts/FirebaseTelemetryUploader.cs`, `LocalProfileDatabase.cs`, `SavedRoundMetrics.cs`, `PuzzleProfileRecorder.cs`, `MemoryGameManager.cs` y `Assets/Scenes/Palomas/Scripts/PigeonTelemetry.cs`.
- Dashboard Firebase de referencia: `firebase-test-dashboard/README.md`, `src/firestore.js`, `src/mlEngine.js`, `src/frozenModel.json` y `src/syntheticSessions.js`.
- Modelo congelado: `modelo_ml_cognitivo/README.md` y `frozen/modelo_cognitivo_web.json`.
- Contrato de métricas Unity: `entrenamiento_modelo_ia/docs/metricas_unity.md`.
- App Expo actual: `src/hooks/useSessions.ts` y `src/services/cognitiveModel.ts`.

La observación del dashboard confirma la jerarquía y sus etiquetas; no sustituye una auditoría de todos los documentos de Firestore. Antes de usar este esquema como descripción “real”, exportar una sesión por escena y comparar los campos efectivos con esta propuesta.
