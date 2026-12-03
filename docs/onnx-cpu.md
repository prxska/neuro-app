# NeuroFlex: Qwen3-4B fusionado → ONNX en CPU

## Flujo completo: del RAR de Colab al botón del dashboard

Un `.rar` **no se carga con ONNX Runtime**. Es sólo un contenedor: primero se
extrae el directorio que contiene `model.safetensors`, `config.json` y el
tokenizador; después ese directorio se convierte a un bundle ONNX. El dashboard
no habla con el RAR ni con `model.safetensors`: habla por HTTPS con
`POST /api/summaries`, y la API mantiene el bundle ONNX cargado en memoria.

### 1. Extraer y descargar el RAR desde Colab

En una celda de Colab, con el RAR subido a `/content`:

```python
!apt-get -qq update
!apt-get -qq install -y p7zip-full
!mkdir -p /content/neuroflex_model
!7z x /content/neuroflex-scenes-v1-merged-fp16.rar -o/content/neuroflex_model -y
!find /content/neuroflex_model -maxdepth 4 \
  \( -name model.safetensors -o -name manifest.json -o -name config.json \) -print
```

Comprueba que aparezca `.../model/model.safetensors`. Luego comprime la carpeta
y déjala en Google Drive, porque la descarga directa de varios GB puede
cortarse:

```python
!cd /content && zip -qr neuroflex-model.zip neuroflex_model
from google.colab import drive
drive.mount('/content/drive')
!cp /content/neuroflex-model.zip /content/drive/MyDrive/
```

Descarga `neuroflex-model.zip` desde Drive a este equipo y descomprímelo, por
ejemplo en `C:\Neuro\neuroflex-onnx-artifacts\source\neuroflex-scenes-v1-merged-fp16`.

### 2. Comparar con el modelo ya validado

No reexportes si es el mismo modelo. El `model.safetensors` de la fuente ya
validada tiene este SHA-256:

```text
95c8c2b46883e1d84d596ee344598711295fefa54565d1a5034ccdbff56aa3ff
```

Compruébalo en PowerShell:

```powershell
Get-FileHash .\neuroflex_model\model\model.safetensors -Algorithm SHA256
Select-String -Path .\neuroflex_model\manifest.json -Pattern 'source_manifest_sha256|approved_for_deployment'
```

Si el hash coincide, reutiliza `C:\Neuro\neuroflex-onnx-artifacts\modelo_qwen_onnx_int8`
y salta al paso 3. Si no coincide, el RAR contiene otro modelo: exporta con
`tools\onnx\export_qwen.py` y verifica los logits antes de usarlo (secciones
siguientes). No mezcles pesos de un RAR con el tokenizador de otro paquete.

### 3. Arrancar la IA y dejarla corriendo

```powershell
cd C:\Neuro\neuroflex-dashboard
.\tools\onnx\serve.ps1
```

El script inicia `scripts\ai_api.py` con el bundle INT8, espera a que
`/health` responda `ready` y publica el puerto local por Tailscale Serve. Deja
esa ventana y el proceso vivos mientras uses el dashboard. Al cambiar el código
de la API hay que detener el proceso y volver a ejecutar el script.

La API carga el modelo una sola vez. La primera petición puede tardar varios
segundos más; las siguientes reutilizan la sesión ONNX. En esta máquina, una
ronda de CPU tarda aproximadamente 87–105 segundos, así que una sesión de seis
rondas puede tardar unos diez minutos. Para la primera prueba usa una sesión
con pocas rondas; para uso interactivo real conviene GPU o un servidor con más
CPU.

En el host Linux que ya usa Tailscale (por ejemplo `archlinux`), el equivalente
para dejarla como servicio es:

```ini
# /etc/systemd/system/neuroflex-ai.service
[Unit]
Description=NeuroFlex ONNX API
After=network-online.target
Wants=network-online.target

[Service]
User=usuario
WorkingDirectory=/home/usuario/neuroflex-dashboard
ExecStart=/home/usuario/neuroflex-onnx-artifacts/venv/bin/python scripts/ai_api.py \
  --model-dir /home/usuario/neuroflex-onnx-artifacts/source/neuroflex-scenes-v1-merged-fp16 \
  --onnx-dir /home/usuario/neuroflex-onnx-artifacts/modelo_qwen_onnx_int8 \
  --port 8000
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now neuroflex-ai
sudo tailscale serve --bg 8000
tailscale serve status
```

Ajusta usuario y rutas. No expongas el puerto 8000 en el router: Tailscale
Serve es el único acceso y añade la cabecera `Tailscale-User-Login` que la API
exige.

### 4. Apuntar el dashboard a la API

`.env.development.local` y `.env.production.local` deben contener la URL HTTPS
que imprime `tailscale serve status`, por ejemplo:

```text
EXPO_PUBLIC_AI_API_URL=https://archlinux.tail1bd132.ts.net
```

Reinicia el servidor de Expo después de cambiar el `.env` (las variables
`EXPO_PUBLIC_*` se incorporan al build). Abre una sesión, pulsa **IA** y luego
**Generar resumen**. La API devuelve:

- un desglose por ronda, verificado contra la plantilla determinista;
- una síntesis de la sesión con el puntaje ML;
- una comparativa contra la sesión anterior del mismo participante, calculada
  con puntaje, duración, rondas completadas y puntajes por escena.

La comparativa se calcula en el servidor a partir de números agregados. El
cliente no envía IDs, nombres ni texto libre en ese bloque. El modelo sólo
redacta el resumen de cada ronda; las cifras y los deltas no se delegan al LLM.

## Probar en este equipo (PowerShell)

```powershell
cd C:\Neuro\neuroflex-dashboard
$a = 'C:\Neuro\neuroflex-onnx-artifacts'
$py = "$a\venv\Scripts\python.exe"
$src = "$a\source\neuroflex-scenes-v1-merged-fp16"
& $py tools\onnx\infer.py "$a\modelo_qwen_onnx_int8" --input tools\onnx\puzzle.json
```

`raw` es la generación sin corregir. La API y Lambda comparan el JSON generado con la plantilla original del proyecto, conservan las cifras calculadas y etiquetan cualquier sustitución. La prueba solo usa datos sintéticos.

Para arrancar la API existente con el nuevo motor:

```powershell
& $py scripts\ai_api.py --model-dir "$src" --onnx-dir "$a\modelo_qwen_onnx_int8"
# En otra terminal:
Invoke-RestMethod http://127.0.0.1:8000/health
```

`--model-dir` proporciona el contrato de escenas y su manifiesto. `--onnx-dir` proporciona los pesos de inferencia. En este modo no se necesita CUDA, `HF_HOME`, PyTorch ni Colab. La síntesis global usa el texto determinista del servicio: el modelo fusionado no puede desactivar el adaptador. El botón del dashboard sigue usando HTTPS/Tailscale y `POST /api/summaries` como antes.

## Artefactos y reproducción

Los pesos, datasets, entorno virtual y ZIP de despliegue se guardan fuera del repositorio, en `$a`. No basta con copiar el archivo `.onnx`: **`weights.data`, el tokenizador, la configuración, la licencia y `manifest.json` deben viajar juntos**. Cada manifiesto contiene los tamaños, SHA-256 de sus archivos y el hash del checkpoint fuente.

| Carpeta | Modelo | Tamaño aprox. |
| --- | --- | --- |
| `modelo_qwen_onnx` | Cálculo FP32, tabla de embedding FP16 | 16,88 GB |
| `modelo_qwen_onnx_int8` | Proyecciones dinámicas 8-bit por canal, acumulación INT32, KV en FP32 | 4,82 GB |

El exportador lee el `model.safetensors` fusionado mediante mapeo de archivo y convierte las matrices por bloques. No materializa un segundo modelo completo en RAM. Usa operaciones estándar ONNX (opset 17), atención causal completa Qwen3, RoPE y caché KV explícita en las 36 capas. Es un decoder específico para una sola solicitud sin padding, con logits del último token; no es un artefacto genérico de `ORTModelForCausalLM`. El runner aplica la plantilla de chat original, desactiva el razonamiento y genera con greedy decoding. No presupone AVX512-VNNI.

En la prueba de logits, usar **una sola escala dinámica para todas las activaciones del prompt** produjo similitudes coseno de 0,403 (prefill) y 0,925 (decode). Al redondear únicamente los pesos por canal y mantener las activaciones en FP32 se obtuvieron 0,993 y 0,998. Por eso el exportador INT8 normaliza cada token y calcula la corrección del residuo de activación con una segunda multiplicación entera que reutiliza los mismos pesos. La segunda operación tiene un coste de CPU: el tamaño del archivo no predice la latencia.

Para repetir en una máquina con Python 3.11, descomprime el ZIP original; apunta `$src` a la carpeta que contiene `model\`. Para reproducir la fuente de este ensayo, el SHA-256 del ZIP es `2c59d2999bc7a69fff850b71665165fc68f31345079381c034821c015ac1211f`. Usa carpetas de salida **nuevas**:

```powershell
python -m venv "$a\venv"
& $py -m pip install -r tools\onnx\requirements-export.txt
& $py tools\onnx\export_qwen.py "$src\model" "$a\modelo_qwen_onnx_int8" --precision int8
& $py tools\onnx\export_qwen.py "$src\model" "$a\modelo_qwen_onnx" --precision fp32
$env:OPENBLAS_NUM_THREADS = '2'
& $py tools\onnx\verify.py "$src\model" "$a\modelo_qwen_onnx_int8" --output "$a\logits-int8.json"
```

La verificación numérica compara logits de prefill y del token siguiente con caché contra una implementación NumPy independiente que lee los pesos originales. No mide por sí sola la calidad de los resúmenes ni su latencia en AWS. Para evaluar texto generado, usa los ejemplos o los conjuntos de validación/prueba incluidos en la entrega. Se guarda una fila con el texto crudo, el esperado, la coincidencia literal y la duración por ronda:

```powershell
& $py tools\onnx\evaluate_rounds.py "$src" "$a\modelo_qwen_onnx_int8" --split examples --output "$a\rondas-int8.json"
# Cambia examples por validation o test y usa un archivo de salida distinto.
```

Como referencia, el **informe original del fusionado FP16** adjunto al ZIP registró 24/48 coincidencias literales antes del control y 48/48 después. Son resultados de aquella evaluación, no de la exportación INT8.

La prueba local de los tres ejemplos con INT8 produjo 3/3 JSON válidos y 2/3 coincidencias literales: Puzzle y Memoria coincidieron; Palomas produjo un JSON válido pero con una redacción diferente y fue correctamente enviado al fallback determinista. En esta máquina Windows, cada ronda tardó aproximadamente 87--105 segundos con cuatro hilos de CPU. No se debe interpretar una salida no coincidente como una métrica nueva: el servicio conserva la plantilla calculada.

## Prueba privada en AWS Lambda

La plantilla `tools/onnx/lambda.yaml` configura **Python 3.12 en Linux x86_64**, 10.240 MiB de memoria, 8.192 MiB de `/tmp` y 900 s de timeout. El ZIP local `neuroflex-lambda-linux-x86_64.zip` contiene los wheels Linux, el handler y la plantilla de resúmenes del paquete original. No necesita Docker. El modelo se descarga por bloques desde S3 **en la primera invocación**, se verifica contra el SHA-256 del manifiesto y se reutiliza en invocaciones calientes. S3 reduce el tamaño del despliegue; descargar 4,82 GB **añade** latencia en frío.

El ZIP generado ocupa **48,9 MB** (159,8 MB descomprimido). La plantilla pasó `cfn-lint` para `us-east-1`. También se verificó localmente que una descarga corrupta no quede en caché y que una segunda carga válida no vuelva a solicitar los pesos. Estas pruebas no sustituyen una invocación real en AWS.

El manifiesto fuente del modelo aún dice `approved_for_deployment: false`; por seguridad, el script de despliegue lo rechaza. Para un piloto explícito, con un bucket privado existente en la **misma región** de la función, configura `$bucket` y `$region` y ejecuta:

```powershell
$digest = (Get-FileHash "$a\modelo_qwen_onnx_int8\manifest.json" -Algorithm SHA256).Hash.ToLower()
$prefix = "neuroflex/onnx/$digest"
$zip = "$a\neuroflex-lambda-linux-x86_64.zip"
$zipHash = (Get-FileHash $zip -Algorithm SHA256).Hash.ToLower()
$key = "neuroflex/code/$zipHash.zip"
aws s3 sync "$a\modelo_qwen_onnx_int8" "s3://$bucket/$prefix/" --region $region
aws s3 cp $zip "s3://$bucket/$key" --region $region
aws cloudformation deploy --stack-name neuroflex-onnx-pilot --template-file tools/onnx/lambda.yaml --region $region --capabilities CAPABILITY_IAM --parameter-overrides "ArtifactBucket=$bucket" "LambdaZipKey=$key" "ModelPrefix=$prefix" "ModelManifestSHA256=$digest"
$fn = aws cloudformation describe-stacks --stack-name neuroflex-onnx-pilot --region $region --query 'Stacks[0].Outputs[0].OutputValue' --output text
aws lambda invoke --function-name $fn --region $region --cli-read-timeout 910 --payload fileb://tools/onnx/puzzle.json "$a\respuesta-lambda.json"
Get-Content "$a\respuesta-lambda.json"
```

La versión reproducible y segura de esos pasos es:

```powershell
.\tools\onnx\deploy.ps1 -Artifacts $a -Bucket $bucket -Region $region -AllowUnapprovedModel
```

Quita `-AllowUnapprovedModel` cuando el equipo de evaluación marque el modelo como aprobado. El script valida identidad AWS antes de subir cualquier objeto, usa claves versionadas por SHA-256 y no borra objetos antiguos del bucket.

El handler privado recibe **una ronda normalizada**, no un evento de API Gateway. Devuelve `resumen` y `source`; no se conecta al dashboard sustituyendo su URL de Tailscale. El rol solo tiene lectura del prefijo del modelo y escritura de logs. Si el bucket utiliza una clave KMS administrada por el cliente, el rol necesitará `kms:Decrypt` para esa clave. Mide la primera y la segunda invocación en CloudWatch (`Duration`, `Billed Duration`, `Max Memory Used`), además de coincidencia literal y tasa de sustituciones, antes de decidir si Lambda es rentable. [Cuotas oficiales de Lambda](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html).

Para reconstruir el ZIP desde Windows en una **carpeta de dependencias vacía** (los binarios de Windows no sirven en Lambda):

```powershell
& $py -m pip install --only-binary=:all: --no-compile --target "$a\lambda-linux-deps" --implementation cp --python-version 3.12 --platform manylinux_2_34_x86_64 --platform manylinux_2_28_x86_64 --platform manylinux_2_27_x86_64 --platform manylinux2014_x86_64 -r tools\onnx\requirements.txt
& $py tools\onnx\package_lambda.py "$a\lambda-linux-deps" "$src" "$a\neuroflex-lambda-linux-x86_64.zip"
```
