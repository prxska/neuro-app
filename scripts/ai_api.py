#!/usr/bin/env python3
"""Loopback-only HTTP wrapper for the frozen NeuroFlex Qwen adapter."""

import argparse
import hashlib
import ipaddress
import json
import logging
import math
import os
import queue
import re
import sys
import threading
import time
import uuid
from collections import OrderedDict
from copy import deepcopy
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

LOGGER = logging.getLogger("neuroflex.ai")
MAX_BODY_BYTES = 64 * 1024
MAX_ITEMS = 24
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


class SummaryEngine:
    """Caches validated results for this loaded model only, with bounded memory.

    Keys include all input values, not session IDs. Replacing/restarting the
    engine invalidates caches together with the model, prompt and renderer.
    """

    def __init__(self, generator, renderer, round_capacity=256, response_capacity=64):
        self.generator = generator
        self.renderer = renderer
        runtime = getattr(generator, "runtime_info", {})
        self.model_revision = runtime.get("modelRevision") if isinstance(runtime, dict) else None
        self.round_capacity = round_capacity
        self.response_capacity = response_capacity
        self.rounds = OrderedDict()
        self.responses = OrderedDict()
        self.inference_lock = threading.Lock()
        self.cache_lock = threading.Lock()

    @staticmethod
    def key(value):
        raw = json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False,
                         separators=(",", ":"))
        return hashlib.sha256(raw.encode("utf-8")).hexdigest()

    def get(self, cache, key):
        with self.cache_lock:
            if key not in cache:
                return None
            cache.move_to_end(key)
            return deepcopy(cache[key])

    def put(self, cache, key, value, capacity):
        with self.cache_lock:
            cache[key] = deepcopy(value)
            cache.move_to_end(key)
            while len(cache) > capacity:
                cache.popitem(last=False)

    def summarize(self, items, ml_prediction=None, comparison=None, on_progress=None):
        started = time.perf_counter()
        request_key = self.key({
            "items": items, "mlPrediction": ml_prediction, "comparison": comparison,
        })

        def result(response, cached_rounds, hit):
            if on_progress:
                on_progress(deepcopy(response["summaries"]))
            response["performance"] = {
                "elapsedMs": round((time.perf_counter() - started) * 1000, 1),
                "cachedRounds": cached_rounds,
                "totalRounds": len(items),
                "responseCacheHit": hit,
            }
            return response

        cached = self.get(self.responses, request_key)
        if cached is not None:
            return result(cached, len(items), True)

        # Serialize inference and recheck after waiting: simultaneous clicks
        # for the same metrics must not run the model twice.
        with self.inference_lock:
            cached = self.get(self.responses, request_key)
            if cached is not None:
                return result(cached, len(items), True)
            summaries = []
            hits = 0
            for item in items:
                key = self.key(item)
                summary = self.get(self.rounds, key)
                if summary is not None:
                    hits += 1
                else:
                    expected = self.renderer(item)
                    try:
                        answer = self.generator(item)
                    except json.JSONDecodeError:
                        answer = None
                    summary = {
                        "summary": expected["resumen"],
                        "source": (
                            "model_verified_template"
                            if type(answer) is dict and answer == expected
                            else "deterministic_fallback"
                        ),
                    }
                    self.put(self.rounds, key, summary, self.round_capacity)
                summaries.append(summary)
                if on_progress:
                    on_progress(deepcopy(summaries))
            comparison_summary = render_comparison(comparison) if comparison else None
            response = {
                "summaries": summaries,
                "modelRevision": self.model_revision,
                "sessionSummary": generate_session_synthesis(
                    self.generator, summaries, ml_prediction, comparison_summary,
                ),
            }
            if comparison_summary is not None:
                response["comparisonSummary"] = comparison_summary
            self.put(self.responses, request_key, response, self.response_capacity)
            return result(response, hits, False)


class JobQueueFull(Exception):
    pass


class SummaryJobs:
    """Single-worker, bounded in-memory jobs; same process lifetime as the model."""

    def __init__(self, engine, max_pending=8, capacity=64, ttl=3600, clock=time.monotonic):
        self.engine = engine
        self.max_pending = max_pending
        self.capacity = capacity
        self.ttl = ttl
        self.clock = clock
        self.jobs = OrderedDict()
        self.index = {}
        self.lock = threading.Lock()
        self.queue = queue.Queue(maxsize=max_pending + 1)
        self.closed = False
        self.worker = threading.Thread(target=self._work, daemon=True, name="summary-worker")
        self.worker.start()

    def _remove(self, job_id):
        job = self.jobs.pop(job_id)
        self.index.pop(job["key"], None)

    def _prune(self):
        for job_id, job in list(self.jobs.items()):
            if job["finished"] is not None and self.clock() - job["finished"] >= self.ttl:
                self._remove(job_id)

    @staticmethod
    def _snapshot(job):
        return deepcopy(job["public"])

    def submit(self, owner, payload):
        key = (owner, SummaryEngine.key(payload))
        with self.lock:
            self._prune()
            if self.closed:
                raise JobQueueFull("El servicio se está apagando.")
            existing = self.index.get(key)
            if existing:
                if self.jobs[existing]["public"]["status"] != "failed":
                    return self._snapshot(self.jobs[existing])
                self._remove(existing)
            pending = sum(j["finished"] is None for j in self.jobs.values())
            if pending >= self.max_pending:
                raise JobQueueFull("La cola de IA está llena. Intenta nuevamente en unos minutos.")
            if len(self.jobs) >= self.capacity:
                for old_id, old in self.jobs.items():
                    if old["finished"] is not None:
                        self._remove(old_id)
                        break
                else:
                    raise JobQueueFull("La cola de IA está llena.")
            job_id = uuid.uuid4().hex
            job = {
                "key": key, "owner": owner, "finished": None,
                "public": {
                    "jobId": job_id, "status": "queued",
                    "completedRounds": 0, "totalRounds": len(payload["items"]),
                    "summaries": [],
                },
            }
            self.jobs[job_id] = job
            self.index[key] = job_id
            self.queue.put_nowait((job_id, deepcopy(payload)))
            return self._snapshot(job)

    def get(self, owner, job_id):
        with self.lock:
            self._prune()
            job = self.jobs.get(job_id)
            if job is None or job["owner"] != owner:
                return None
            return self._snapshot(job)

    def _work(self):
        while True:
            task = self.queue.get()
            try:
                if task is None:
                    return
                job_id, payload = task
                with self.lock:
                    job = self.jobs[job_id]
                    job["public"]["status"] = "running"

                def progress(summaries):
                    with self.lock:
                        job["public"]["summaries"] = summaries
                        job["public"]["completedRounds"] = len(summaries)

                try:
                    result = self.engine.summarize(
                        payload["items"], payload.get("mlPrediction"),
                        payload.get("comparison"), on_progress=progress,
                    )
                    with self.lock:
                        job["public"].update(status="completed", result=result)
                        job["finished"] = self.clock()
                    LOGGER.info("Trabajo completado: %s", result["performance"])
                except Exception:
                    LOGGER.exception("Fallo en trabajo de resumen")
                    with self.lock:
                        job["public"].update(
                            status="failed",
                            error="No se pudo completar la inferencia. Puedes reintentar.",
                        )
                        job["finished"] = self.clock()
            finally:
                self.queue.task_done()

    def close(self):
        with self.lock:
            if not self.closed:
                self.closed = True
                self.queue.put_nowait(None)


class ApiHandler(BaseHTTPRequestHandler):
    server_version = "NeuroFlexDemo/1.0"
    LOCAL_DEV_ORIGINS = {
        "http://localhost:8081",
        "http://localhost:8082",
        "http://localhost:19006",
        "http://localhost:3000",
        "http://127.0.0.1:8081",
        "http://127.0.0.1:8082",
        "http://127.0.0.1:19006",
        "http://127.0.0.1:3000",
    }

    def send_cors_headers(self) -> None:
        origin = self.headers.get("Origin")
        if (
            getattr(self.server, "allow_loopback_dev", False)
            and origin in self.LOCAL_DEV_ORIGINS
        ):
            self.send_header("Access-Control-Allow-Origin", origin)
            self.send_header("Vary", "Origin")
        else:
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

    def discard_request_body(self) -> None:
        """Drain a small unread body before closing an early error response.

        Without this, Windows can reset the connection before the client reads
        the 403/404 response because the request body was never consumed.
        """
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if 0 < length <= MAX_BODY_BYTES:
            try:
                self.rfile.read(length)
            except OSError:
                pass
        self.close_connection = True

    def do_GET(self) -> None:
        if self.path.startswith("/api/summary-jobs/"):
            owner = self.authorize()
            if owner is None:
                return
            job_id = self.path.removeprefix("/api/summary-jobs/")
            job = self.server.summary_jobs.get(owner, job_id)
            if job is None:
                self.send_json(404, {"error": "Trabajo no encontrado o expirado. Vuelve a solicitarlo."})
            else:
                self.send_json(200, job)
            return
        if self.path != "/health":
            self.send_json(404, {"error": "Ruta no encontrada."})
            return
        self.send_json(200, {
            "status": "ready", "model": self.server.model_name,
            "runtime": getattr(self.server.generator, "runtime_info", {}),
        })

    def authorize(self):
        origin = self.headers.get("Origin")
        try:
            is_loopback = ipaddress.ip_address(self.client_address[0]).is_loopback
        except ValueError:
            is_loopback = False
        is_local_dev_request = (
            getattr(self.server, "allow_loopback_dev", False)
            and is_loopback
            and origin in self.LOCAL_DEV_ORIGINS
        )
        login = self.headers.get("Tailscale-User-Login")
        if login:
            return "tailscale:" + login
        if is_local_dev_request:
            return "loopback-dev"
        self.discard_request_body()
        self.send_json(403, {"error": "La solicitud debe llegar mediante Tailscale Serve."})
        return None

    def do_POST(self) -> None:
        if self.path not in {"/api/summaries", "/api/summary-jobs"}:
            self.discard_request_body()
            self.send_json(404, {"error": "Ruta no encontrada."})
            return
        owner = self.authorize()
        if owner is None:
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
            # Also reject non-finite values accepted by Python's JSON parser
            # before constructing cache keys or passing data to synthesis.
            json.dumps(payload, allow_nan=False)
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

        if self.path == "/api/summary-jobs":
            try:
                job = self.server.summary_jobs.submit(owner, {
                    "items": validated, "mlPrediction": ml_prediction, "comparison": comparison,
                })
            except JobQueueFull as error:
                self.send_json(429, {"error": str(error)})
                return
            self.send_json(200 if job["status"] == "completed" else 202, job)
            return

        try:
            response = self.server.summary_engine.summarize(
                validated, ml_prediction, comparison,
            )
        except (RuntimeError, OSError) as error:
            LOGGER.exception("Fallo de inferencia del modelo")
            self.send_json(503, {"error": f"El modelo no pudo completar la inferencia: {error}"})
            return
        except (json.JSONDecodeError, ValueError) as error:
            LOGGER.exception("La salida del modelo no pudo validarse")
            self.send_json(503, {"error": f"No se pudo validar la salida del modelo: {error}"})
            return

        LOGGER.info("Resumen completado: %s", response["performance"])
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
    parser.add_argument("--threads", type=int, default=4, help="Hilos intra-op del runner ONNX.")
    parser.add_argument(
        "--allow-loopback-dev",
        action="store_true",
        help="Permite el dashboard web local sólo desde loopback y orígenes localhost conocidos.",
    )
    args = parser.parse_args()
    if not args.model_dir or (not args.onnx_dir and not args.cache_dir):
        parser.error("Indica --model-dir y, para CUDA, --cache-dir (o NEUROFLEX_MODEL_DIR y HF_HOME).")
    if not 1024 <= args.port <= 65535:
        parser.error("--port debe estar entre 1024 y 65535.")
    if not 1 <= args.threads <= (os.cpu_count() or 1):
        parser.error("--threads debe estar entre 1 y el número de procesadores lógicos.")

    model_dir = args.model_dir.resolve()
    verify_manifest(model_dir)
    sys.path.insert(0, str(model_dir))
    if args.onnx_dir:
        sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
        from tools.onnx.infer import Generator
        generator = Generator(args.onnx_dir, threads=args.threads)
        model_name = "Qwen3-4B-ONNX-CPU"
    else:
        os.environ["HF_HOME"] = str(args.cache_dir.resolve())
        from scenes.runtime import Generator
        generator = Generator(model_dir / "model")
        model_name = "Qwen3-4B-QLoRA"
    server = ThreadingHTTPServer(("127.0.0.1", args.port), ApiHandler)
    server.daemon_threads = True
    server.generator = generator
    from scenes.summaries import render_input
    server.summary_engine = SummaryEngine(generator, render_input)
    server.summary_jobs = SummaryJobs(server.summary_engine)
    server.model_name = model_name
    server.allow_loopback_dev = args.allow_loopback_dev
    LOGGER.info("Modelo cargado. API local disponible en http://127.0.0.1:%s", args.port)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        LOGGER.info("Apagando API de inferencia.")
    finally:
        server.summary_jobs.close()
        server.server_close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    main()
