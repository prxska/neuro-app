# Flujo de sesiones Unity y dashboard en AWS

## Configuración

1. Despliega `NfAuth` y `NfCore`.
2. Copia `EXPO_PUBLIC_API_URL` desde la salida `ApiUrl` de `NfCore` (incluye `/v1/`).
3. Copia `EXPO_PUBLIC_COGNITO_CLIENT_ID` desde la salida `DashboardClientId` de `NfAuth`.
4. Configura `EXPO_PUBLIC_AWS_REGION` con la región de las pilas.
5. Copia `.env.example` a `.env.local` y reinicia Expo.
6. En Unity, asigna la salida `ApiUrl` de `NfCore` al campo `Api Base Url` del
   componente `AwsWaitingScreenController` en `PantallaDeEsperaVR`.

No se deben guardar credenciales de AWS ni contraseñas de especialistas en el
cliente Unity. Cognito autentica al dashboard; el visor solo recibe un token
efímero al confirmar su pre-sesión.

## Ciclo de vida

1. Unity llama `POST /pre-sessions`. AWS crea un código de un solo uso y una
   pre-sesión con expiración; Unity muestra el código.
2. Un especialista inicia sesión con Cognito en el dashboard y escribe el código
   junto al ID seudónimo del participante. `POST /pre-sessions/confirm` valida el
   grupo Cognito `Specialist`, vincula la sesión al `sub` y al tenant y la crea
   con estado `ACTIVE`.
3. Unity consulta `GET /pre-sessions/status?code=...`. Al recibir el token y el
   participante vinculados, carga la recepción y habilita la toma de datos.
4. Cada interacción relevante del juego se envía por
   `POST /sessions/events`; los resúmenes de rondas se envían por
   `POST /sessions`. Ambos usan `Authorization: Bearer <session_token>` y se
   procesan en SQS antes de persistirse en `nf-scenes-v1-mt`.
5. Al completar las tres escenas, Unity drena la cola local y ejecuta
   `POST /sessions/finalize`. AWS cambia el estado a `COMPLETED` y cierra el
   token.
6. `GET /sessions`, autenticado con Cognito, devuelve solo sesiones del
   especialista. El dashboard separa las `ACTIVE` de las finalizadas y actualiza
   las activas cada cinco segundos. Si vence el token efímero de 12 horas antes
   de finalizar, AWS marca la sesión como `INTERRUPTED`.

La tabla `nf-session-metadata-mt` contiene propietario, participante y estado.
La tabla `nf-scenes-v1-mt` contiene una fila por ronda y por evento, aisladas por
tenant y participante. Las métricas nunca se aceptan como autoridad de tenant o
participante desde Unity.
