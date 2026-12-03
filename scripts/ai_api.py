#!/usr/bin/env python3
"""Loopback-only HTTP wrapper for the frozen NeuroFlex Qwen adapter."""

import argparse
import hashlib
import json
import logging
import math
import os
import re
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LOGGER = logging.getLogger("neuroflex.ai")
MAX_BODY_BYTES = 64 * 1024
MAX_ITEMS = 24
GENERATION_LOCK = threading.Lock()
SESSION_SYNTHESIS_PROMPT = (
    "Eres un asistente de apoyo para rehabilitación cognitiva en realidad virtual (NeuroFlex). "
    "Redacta un resumen breve y claro en español (máximo 3 oraciones) integrando las métricas de las rondas "
    "y la orientación del modelo ML recibido. Indica primero el rendimiento general de la sesión, luego si el "
    "modelo ML sugiere un desempeño dentro de lo esperado o señales de posible deterioro cognitivo (leve o significativo), "
    "y cierra señalando en qué tarea destacar o reforzar en la próxima sesión. No inventes datos ni entregues diagnóstico médico definitivo."
)


def generate_session_synthesis(
    generator: object,
    summaries: list[dict],
    ml_prediction: object,
    comparison_text: str | None = None,
) -> str:
    """Generates a concise Spanish session synthesis combining ML output and round summaries."""
    round_lines = "\n".join(f"- {entry['summary']}" for entry in summaries)
    ml_line = (
        json.dumps(ml_prediction, ensure_ascii=False)
        if isinstance(ml_prediction, dict)
        else "Sin predicción ML disponible."
    )
    comparison_line = (
        f"\n\nComparación con la sesión anterior:\n{comparison_text}"
        if comparison_text
        else ""
    )
    user_content = (
        f"Predicción del modelo ML:\n{ml_line}\n\nRondas de la sesión:\n"
        f"{round_lines}{comparison_line}"
    )

    model = getattr(generator, "model", None)
    tokenizer = getattr(generator, "tokenizer", None)
    torch_mod = getattr(generator, "torch", None)
    if model is not None and tokenizer is not None and torch_mod is not None:
        try:
            messages = [
                {"role": "system", "content": SESSION_SYNTHESIS_PROMPT},
                {"role": "user", "content": user_content},
            ]
            inputs = tokenizer.apply_chat_template(
                messages,
                tokenize=True,
                add_generation_prompt=True,
                enable_thinking=False,
                return_dict=True,
                return_tensors="pt",
            ).to("cuda")
            with torch_mod.inference_mode(), model.disable_adapter():
                tokens = model.generate(
                    **inputs,
                    do_sample=False,
                    max_new_tokens=220,
                    pad_token_id=tokenizer.pad_token_id,
                    eos_token_id=tokenizer.eos_token_id,
                )
            text = tokenizer.decode(tokens[0][inputs["input_ids"].shape[1]:], skip_special_tokens=True).strip()
            if text:
                return text
        except Exception:
            LOGGER.exception("No se pudo generar la síntesis global con Qwen3-4B; usando respaldo.")

    if isinstance(ml_prediction, dict):
        score = ml_prediction.get("estimatedScore0to100", "--")
        risk_label = ml_prediction.get("riskLabel", "Evaluado")
        return (
            f"Sesión con {len(summaries)} ronda(s) analizadas y puntaje ML de {score}/100 ({risk_label}). "
            "Orientación automatizada de apoyo; revisar tendencias por escenario antes de definir ajustes."
        )
    return f"Sesión con {len(summaries)} ronda(s) resumidas correctamente."

SCENE_METRICS = {
    "puzzle": {
        "resolutionTimeSeconds": "nullable_number",
        "activeTimeSeconds": "number",
        "incorrectMoves": "integer",
        "completedPieces": "integer",
        "totalPieces": "integer",
        "aidsUsed": "integer",
    },
    "memory": {
        "matchingAccuracyPercent": "nullable_number",
        "incorrectAttempts": "integer",
        "resolutionTimeSeconds": "nullable_number",
        "activeTimeSeconds": "number",
        "cardsShown": "integer",
        "pairsFound": "integer",
        "totalPairs": "integer",
        "aidsUsed": "integer",
    },
    "pigeons": {
        "responseCorrect": "nullable_boolean",
        "signedCountError": "nullable_signed_integer",
        "absoluteCountError": "nullable_integer",
        "actualPigeonCount": "integer",
        "userPigeonCount": "nullable_integer",
        "responseTimeSeconds": "nullable_number",
        "enabledResponseActiveSeconds": "nullable_number",
    },
}
STATUSES = {"completed", "abandoned", "interrupted"}


def verify_manifest(model_dir: Path) -> None:
    manifest_path = model_dir / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    for relative_name, expected_digest in manifest["files"].items():
        file_path = (model_dir / relative_name).resolve()
        if not file_path.is_relative_to(model_dir):
            raise ValueError(f"Ruta fuera del paquete del modelo: {relative_name}")
        with file_path.open("rb") as stream:
            digest = hashlib.file_digest(stream, "sha256").hexdigest()
        if digest != expected_digest:
            raise ValueError(f"El archivo del paquete no coincide con manifest.json: {relative_name}")


def is_number(value: object) -> bool:
    return (
        isinstance(value, (int, float))
        and not isinstance(value, bool)
        and math.isfinite(value)
    )


def validate_item(item: object) -> dict:
    if not isinstance(item, dict) or set(item) != {"scenarioId", "status", "metrics"}:
        raise ValueError("Cada elemento debe contener scenarioId, status y metrics.")

    scene = item["scenarioId"]
    status = item["status"]
    metrics = item["metrics"]
    if not isinstance(scene, str) or not isinstance(status, str) or scene not in SCENE_METRICS or status not in STATUSES:
        raise ValueError("Escena o estado de ronda no reconocido.")
    if not isinstance(metrics, dict) or set(metrics) != set(SCENE_METRICS[scene]):
        raise ValueError(f"Las métricas no coinciden con el contrato para {scene}.")

    for key, value_type in SCENE_METRICS[scene].items():
        value = metrics[key]
        nullable = value_type.startswith("nullable_")
        if value is None and nullable:
            continue
        if value_type.endswith("boolean") and isinstance(value, bool):
            continue
        if value_type.endswith("signed_integer") and isinstance(value, int) and not isinstance(value, bool):
            continue
        if value_type.endswith("integer") and isinstance(value, int) and not isinstance(value, bool) and value >= 0:
            continue
        if value_type.endswith("number") and is_number(value) and value >= 0:
            continue
        raise ValueError(f"Valor inválido para metrics.{key}.")

    if scene == "puzzle":
        if metrics["completedPieces"] > metrics["totalPieces"] or metrics["totalPieces"] < 1:
            raise ValueError("Las piezas completadas deben estar entre cero y el total.")
        expected_resolution = status == "completed"
        if (metrics["resolutionTimeSeconds"] is not None) != expected_resolution:
            raise ValueError("El tiempo de resolución sólo corresponde a una ronda completada.")
    elif scene == "memory":
        if metrics["totalPairs"] < 1 or metrics["cardsShown"] < 2:
            raise ValueError("La ronda de Memoria necesita cartas y parejas.")
        expected_resolution = status == "completed"
        if (metrics["resolutionTimeSeconds"] is not None) != expected_resolution:
            raise ValueError("El tiempo de resolución sólo corresponde a una ronda completada.")
        if metrics["matchingAccuracyPercent"] is not None and metrics["matchingAccuracyPercent"] > 100:
            raise ValueError("La precisión de Memoria debe estar entre cero y cien.")
    else:
        user_count = metrics["userPigeonCount"]
        if user_count is None:
            if any(metrics[key] is not None for key in ("responseCorrect", "signedCountError", "absoluteCountError", "responseTimeSeconds", "enabledResponseActiveSeconds")):
                raise ValueError("Una ronda sin respuesta no puede incluir métricas de respuesta.")
            if status == "completed":
                raise ValueError("Una ronda completada de Palomas requiere respuesta.")
        else:
            if metrics["responseCorrect"] is None or metrics["responseTimeSeconds"] is None:
                raise ValueError("La respuesta requiere exactitud y tiempo de reloj desde la ocultación.")
            if metrics["signedCountError"] != user_count - metrics["actualPigeonCount"]:
                raise ValueError("El error con signo no coincide con respuesta menos cantidad real.")
            if metrics["absoluteCountError"] != abs(metrics["signedCountError"]):
                raise ValueError("El error absoluto no coincide con el error con signo.")
            if metrics["responseCorrect"] != (metrics["signedCountError"] == 0):
                raise ValueError("La exactitud no coincide con el conteo.")

    return item


COMPARISON_KEYS = {"score", "durationSeconds", "completedRounds", "sceneScores"}
MAX_COMPARISON_SCENES = 6


def validate_comparison_snapshot(value: object, label: str) -> dict:
    """Validates one aggregate block; it never contains identifiers or free text."""
    if not isinstance(value, dict) or set(value) != COMPARISON_KEYS:
        raise ValueError(f"El bloque {label} de la comparación no coincide con el contrato.")
    score = value["score"]
    if score is not None and not (is_number(score) and 0 <= score <= 100):
        raise ValueError(f"El puntaje de {label} debe estar entre cero y cien.")
    duration = value["durationSeconds"]
    if duration is not None and not (is_number(duration) and 0 <= duration <= 86400):
        raise ValueError(f"La duración de {label} debe estar entre cero y 86400 segundos.")
    rounds = value["completedRounds"]
    if not isinstance(rounds, int) or isinstance(rounds, bool) or not 0 <= rounds <= 100:
        raise ValueError(f"Las rondas completadas de {label} deben ser un entero entre cero y cien.")
    scenes = value["sceneScores"]
    if not isinstance(scenes, list) or len(scenes) > MAX_COMPARISON_SCENES:
        raise ValueError(f"La comparación admite hasta {MAX_COMPARISON_SCENES} escenas.")

    normalized_scenes = []
    seen = set()
    for scene in scenes:
        if not isinstance(scene, dict) or set(scene) != {"name", "score"}:
            raise ValueError("Cada escena debe contener sólo name y score.")
        name = scene["name"]
        scene_score = scene["score"]
        if not isinstance(name, str) or not re.fullmatch(r"[\wÁÉÍÓÚÜÑáéíóúüñ .-]{1,40}", name.strip()):
            raise ValueError("El nombre de escena no es válido.")
        if not is_number(scene_score) or not 0 <= scene_score <= 100:
            raise ValueError("El puntaje de escena debe estar entre cero y cien.")
        normalized_name = name.strip()
        key = normalized_name.casefold()
        if key in seen:
            raise ValueError("La comparación repite una escena.")
        seen.add(key)
        normalized_scenes.append({"name": normalized_name, "score": float(scene_score)})

    return {
        "score": None if score is None else float(score),
        "durationSeconds": None if duration is None else float(duration),
        "completedRounds": rounds,
        "sceneScores": normalized_scenes,
    }


def validate_comparison(value: object) -> dict:
    if not isinstance(value, dict) or set(value) != {"current", "previous"}:
        raise ValueError("La comparación debe contener current y previous.")
    return {
        "current": validate_comparison_snapshot(value["current"], "current"),
        "previous": validate_comparison_snapshot(value["previous"], "previous"),
    }


def format_metric(value: float | int) -> str:
    rounded = round(float(value), 1)
    return str(int(rounded)) if rounded.is_integer() else f"{rounded:.1f}"


def format_delta(value: float | int) -> str:
    rounded = round(float(value), 1)
    if rounded == 0:
        return "0"
    sign = "+" if rounded > 0 else "-"
    return sign + format_metric(abs(rounded))


def render_comparison(comparison: dict) -> str:
    """Builds a factual description of deltas; the clinic meaning stays outside the model."""
    current, previous = comparison["current"], comparison["previous"]
    sentences = []

    if current["score"] is not None and previous["score"] is not None:
        delta = current["score"] - previous["score"]
        if delta == 0:
            sentences.append(f"El puntaje se mantuvo en {format_metric(current['score'])}/100.")
        else:
            sentences.append(
                f"El puntaje pasó de {format_metric(previous['score'])} a "
                f"{format_metric(current['score'])}/100 ({format_delta(delta)})."
            )
    elif current["score"] is not None:
        sentences.append(
            f"El puntaje actual es {format_metric(current['score'])}/100; "
            "la sesión anterior no tiene puntaje registrado."
        )

    if current["durationSeconds"] is not None and previous["durationSeconds"] is not None:
        delta = current["durationSeconds"] - previous["durationSeconds"]
        sentences.append(
            f"La duración cambió de {format_metric(previous['durationSeconds'])} s a "
            f"{format_metric(current['durationSeconds'])} s ({format_delta(delta)} s)."
        )

    if current["completedRounds"] == previous["completedRounds"]:
        sentences.append(
            f"Se completaron {current['completedRounds']} ronda(s) en ambas sesiones."
        )
    else:
        sentences.append(
            f"Las rondas completadas pasaron de {previous['completedRounds']} a "
            f"{current['completedRounds']} ({format_delta(current['completedRounds'] - previous['completedRounds'])})."
        )

    previous_scenes = {scene["name"].casefold(): scene for scene in previous["sceneScores"]}
    for scene in current["sceneScores"][:3]:
        prior = previous_scenes.get(scene["name"].casefold())
        if prior is None:
            sentences.append(
                f"En {scene['name']}, el puntaje actual es {format_metric(scene['score'])}; "
                "no hay registro previo comparable."
            )
        elif prior["score"] != scene["score"]:
            sentences.append(
                f"En {scene['name']}, el puntaje pasó de {format_metric(prior['score'])} a "
                f"{format_metric(scene['score'])} ({format_delta(scene['score'] - prior['score'])})."
            )
        else:
            sentences.append(
                f"En {scene['name']}, el puntaje se mantuvo en {format_metric(scene['score'])}."
            )

    if not sentences:
        return "No hay métricas agregadas suficientes para comparar con la sesión anterior."
    sentences.append("Diferencia descriptiva, sin interpretación clínica.")
    return " ".join(sentences)


class ApiHandler(BaseHTTPRequestHandler):
    server_version = "NeuroFlexDemo/1.0"

    def send_cors_headers(self) -> None:
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.send_cors_headers()
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self) -> None:
        self.send_response(204)
        self.send_cors_headers()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_GET(self) -> None:
        if self.path != "/health":
            self.send_json(404, {"error": "Ruta no encontrada."})
            return
        self.send_json(200, {"status": "ready", "model": self.server.model_name})

    def do_POST(self) -> None:
        if self.path != "/api/summaries":
            self.send_json(404, {"error": "Ruta no encontrada."})
            return
        if not self.headers.get("Tailscale-User-Login"):
            self.send_json(403, {"error": "La solicitud debe llegar mediante Tailscale Serve."})
            return

        try:
            content_length = int(self.headers.get("Content-Length", "0"))
            if content_length < 1 or content_length > MAX_BODY_BYTES:
                raise ValueError("El cuerpo de la solicitud debe tener entre 1 byte y 64 KiB.")
            payload = json.loads(self.rfile.read(content_length))
            if not isinstance(payload, dict) or "items" not in payload or not set(payload).issubset({"items", "mlPrediction", "comparison"}):
                raise ValueError("El cuerpo debe contener items y opcionalmente mlPrediction y comparison.")
            ml_prediction = payload.get("mlPrediction")
            if ml_prediction is not None and not isinstance(ml_prediction, dict):
                raise ValueError("mlPrediction debe ser un objeto JSON o null.")
            comparison = payload.get("comparison")
            if comparison is not None:
                comparison = validate_comparison(comparison)
            items = payload["items"]
            if not isinstance(items, list) or not 1 <= len(items) <= MAX_ITEMS:
                raise ValueError(f"Envía entre 1 y {MAX_ITEMS} rondas por solicitud.")
            validated = [validate_item(item) for item in items]
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError) as error:
            self.send_json(400, {"error": str(error)})
            return

        summaries = []
        comparison_summary = render_comparison(comparison) if comparison else None
        try:
            from scenes.summaries import render_input

            with GENERATION_LOCK:
                for item in validated:
                    expected = render_input(item)
                    try:
                        answer = self.server.generator(item)
                    except json.JSONDecodeError:
                        answer = None
                    if type(answer) is dict and answer == expected:
                        summaries.append({"summary": answer["resumen"], "source": "model_verified_template"})
                    else:
                        summaries.append({"summary": expected["resumen"], "source": "deterministic_fallback"})
                session_summary = generate_session_synthesis(
                    self.server.generator,
                    summaries,
                    ml_prediction,
                    comparison_summary,
                )
        except (RuntimeError, OSError) as error:
            LOGGER.exception("Fallo de inferencia del modelo")
            self.send_json(503, {"error": f"El modelo no pudo completar la inferencia: {error}"})
            return
        except (json.JSONDecodeError, ValueError) as error:
            LOGGER.exception("La salida del modelo no pudo validarse")
            self.send_json(503, {"error": f"No se pudo validar la salida del modelo: {error}"})
            return

        response = {"summaries": summaries, "sessionSummary": session_summary}
        if comparison_summary is not None:
            response["comparisonSummary"] = comparison_summary
        self.send_json(200, response)

    def log_message(self, format_string: str, *args: object) -> None:
        LOGGER.info("%s - %s", self.address_string(), format_string % args)


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--model-dir",
        type=Path,
        default=Path(os.environ["NEUROFLEX_MODEL_DIR"])
        if os.environ.get("NEUROFLEX_MODEL_DIR")
        else None,
    )
    parser.add_argument(
        "--cache-dir",
        type=Path,
        default=Path(os.environ["HF_HOME"]) if os.environ.get("HF_HOME") else None,
    )
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--onnx-dir", type=Path, help="Usa el decoder ONNX en CPU en lugar de CUDA.")
    args = parser.parse_args()
    if not args.model_dir or (not args.onnx_dir and not args.cache_dir):
        parser.error("Indica --model-dir y, para CUDA, --cache-dir (o NEUROFLEX_MODEL_DIR y HF_HOME).")
    if not 1024 <= args.port <= 65535:
        parser.error("--port debe estar entre 1024 y 65535.")

    model_dir = args.model_dir.resolve()
    verify_manifest(model_dir)
    sys.path.insert(0, str(model_dir))
    if args.onnx_dir:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from tools.onnx.infer import Generator
        generator = Generator(args.onnx_dir)
        model_name = "Qwen3-4B-ONNX-CPU"
    else:
        os.environ["HF_HOME"] = str(args.cache_dir.resolve())
        from scenes.runtime import Generator
        generator = Generator(model_dir / "model")
        model_name = "Qwen3-4B-QLoRA"
    server = ThreadingHTTPServer(("127.0.0.1", args.port), ApiHandler)
    server.daemon_threads = True
    server.generator = generator
    server.model_name = model_name
    LOGGER.info("Modelo cargado. API local disponible en http://127.0.0.1:%s", args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        LOGGER.info("Apagando API de inferencia.")
    finally:
        server.server_close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    main()
