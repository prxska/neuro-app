# NeuroFlex VR

Dashboard multiplataforma para consultar sesiones y métricas de NeuroFlex VR. La lectura de datos usa temporalmente Firebase Firestore en lugar de AWS, siguiendo la estructura del visor de referencia.

## Requisitos

- Node.js 24 LTS (24.3 o posterior dentro de la serie 24) y npm
- Navegador web moderno
- Acceso a Firestore con reglas que permitan leer `sessions` y sus subcolecciones

La versión web funciona sin emulador de Android.

## Ejecutar en el navegador

Desde la carpeta que contiene `package.json`:

```bash
npm ci
npm run web -- --localhost --port 8082
```

Abre `http://localhost:8082`. Este puerto permite ejecutar la variante junto a otro dashboard que use el 8081.

## Firebase temporal

La configuración local se carga desde `.env.local`. Si aún no existe, copia `.env.example` a `.env.local` y completa estas variables con los valores de tu aplicación web de Firebase:

```text
EXPO_PUBLIC_FIREBASE_API_KEY
EXPO_PUBLIC_FIREBASE_AUTH_DOMAIN
EXPO_PUBLIC_FIREBASE_PROJECT_ID
EXPO_PUBLIC_FIREBASE_APP_ID
```

`.env.local` está excluido de Git. Las variables `EXPO_PUBLIC_` se incluyen en el código enviado al navegador; la configuración web de Firebase no sustituye reglas de seguridad. Mantén las reglas de Firestore limitadas a los usuarios y datos que deban consultarse.

El dashboard lee hasta 50 documentos de `sessions` y sus rondas en las rutas `scenes/{sceneId}/difficulties/{difficultyId}/rounds`, además de las rondas heredadas en `rounds`. La consulta requiere lectura permitida por las reglas de Firestore y usa `updated_at` para ordenar.

El acceso de la pantalla de login es únicamente una puerta local de demostración: no valida credenciales con Firebase ni con AWS. La eliminación de sesiones está desactivada para proteger los datos respaldados.

## Informe PDF por sesión

Cada tarjeta de sesión muestra el ID completo y un ID corto (se toma de los metadatos cuando existe; de lo contrario, se usan los primeros ocho caracteres del ID de Firestore). El botón **PDF** genera un informe individual con el resumen del modelo, probabilidades, puntajes por escena y métricas por nivel. En web se abre el diálogo de impresión del navegador, donde se puede elegir **Guardar como PDF**; en Android/iOS se crea el archivo y se abre el menú para compartirlo o guardarlo.

## Puntaje cognitivo de demostración

La app carga el modelo congelado `1.1.0-frozen` desde `src/models/frozen-cognitive-model.json` y calcula puntajes para cada sesión, escena y nivel, sin enviar los datos a un servicio de inferencia. Las métricas se muestran dentro de la jerarquía sesión → escena → nivel; en Puzzle y Memoria los tiempos por acierto/error se estiman distribuyendo el tiempo activo según los conteos, mientras que Palomas usa el tiempo de respuesta registrado.

El modelo se entrenó con datos simulados. Sus categorías positivo, neutro y negativo son orientativas para esta demostración y no constituyen una evaluación ni un diagnóstico clínico.

## Modelo de lenguaje local por Tailscale

Para ejecutar el modelo fusionado en CPU o probar su despliegue en Lambda, consulta [Inferencia ONNX (INT8)](docs/onnx-cpu.md).

El botón **Generar con el modelo de tu PC** envía sólo las métricas de las rondas al adaptador QLoRA Qwen3-4B de `/data/Projects/NewroFlex/Pesos_IA`. No envía IDs de sesión, IDs de ronda ni participante. El servidor valida y limita los campos; las respuestas que no coinciden con la plantilla de referencia se sustituyen por un resumen determinista y se etiquetan.

### Preparar y arrancar en Arch Linux

El modelo requiere Python 3.12 y una GPU NVIDIA compatible. La RTX 3060 de 12 GB fue usada para la evaluación técnica del adaptador.

```bash
uv venv --python 3.12 /data/NeuroFlex/qwen-venv
uv pip install --python /data/NeuroFlex/qwen-venv/bin/python \
  --index-strategy unsafe-best-match \
  --extra-index-url https://download.pytorch.org/whl/cu130 \
  -r /data/Projects/NewroFlex/Pesos_IA/requirements-lock.txt

HF_HOME=/data/NeuroFlex/cache-training \
  /data/NeuroFlex/qwen-venv/bin/hf download Qwen/Qwen3-4B \
  --revision 1cfa9a7208912126459214e8b04321603b3df60c

NEUROFLEX_MODEL_DIR=/data/Projects/NewroFlex/Pesos_IA \
HF_HOME=/data/NeuroFlex/cache-training \
  /data/NeuroFlex/qwen-venv/bin/python scripts/ai_api.py
```

La primera descarga requiere varios GB y se hace una sola vez. La API sólo escucha en `127.0.0.1:8000`; no abrir ese puerto en el router ni usar Tailscale Funnel. En otra terminal, expón el servicio sólo al tailnet:

```bash
tailscale serve --bg 8000
tailscale serve status
```

Serve entrega una URL HTTPS privada del equipo. Si Tailscale pide habilitar certificados HTTPS, acepta esa configuración para el tailnet.

### Android y APK

1. Instala **Tailscale** desde Play Store e inicia sesión en el mismo tailnet que el computador.
2. Deja el PC encendido, conectado a Internet y con la API y Tailscale Serve activos.
3. Genera e instala el APK de vista previa. El perfil `preview` está configurado para APK; el build debe incorporar el endpoint local desde `.env.production.local`.
4. En la app, abre **IA** en una sesión y toca **Generar con el modelo de tu PC**.

Para compilar localmente en Arch, instala JDK 17 y Android SDK Platform/Build Tools; no necesitas crear ni iniciar un emulador:

```bash
npx expo prebuild --platform android
cd android
./gradlew assembleRelease
```

El APK se genera en `android/app/build/outputs/apk/release/`. La carpeta `android/` la genera Expo CNG y no se mantiene/editan sus archivos manualmente. El resumen remoto sólo estará disponible mientras el computador y Tailscale estén en línea.
