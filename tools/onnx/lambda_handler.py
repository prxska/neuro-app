"""Private Lambda invocation: one normalized round. Keep one CPU session per worker."""
import hashlib
import json
import os
import re
import shutil
import tempfile
from pathlib import Path

from scripts.ai_api import validate_item
from tools.onnx.infer import Generator

_generator = None
FILES = {"model_quantized.onnx", "weights.data", "config.json", "generation_config.json",
         "tokenizer.json", "tokenizer_config.json", "chat_template.jinja", "LICENSE"}


def cached_model(cache_root=None, s3=None):
    """Stream verified S3 objects to disk; never buffer the weight sidecar in memory."""
    bucket = os.environ["MODEL_BUCKET"]
    prefix = os.environ["MODEL_PREFIX"].strip("/") + "/"
    digest = os.environ["MODEL_MANIFEST_SHA256"]
    if not re.fullmatch("[a-f0-9]{64}", digest):
        raise ValueError("Invalid model manifest digest")
    target = Path(cache_root or tempfile.gettempdir()) / ("neuroflex-" + digest)
    if (target / "manifest.json").is_file():
        return target
    if s3 is None:
        import boto3
        s3 = boto3.client("s3")
    def body(name):
        return s3.get_object(Bucket=bucket, Key=prefix + name)["Body"]
    with body("manifest.json") as stream:
        raw = stream.read(65537)
    if len(raw) > 65536 or hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("Model manifest integrity check failed")
    manifest = json.loads(raw)
    if (manifest["format"] != 1 or manifest["precision"] != "int8-dynamic"
            or manifest["model"] != "model_quantized.onnx" or set(manifest["files"]) != FILES):
        raise ValueError("Unexpected model bundle")
    # Clean up an interrupted cold start before downloading again.
    temp = target.with_suffix(".partial")
    if temp.exists():
        shutil.rmtree(temp)
    temp.mkdir()
    try:
        if sum(v["size"] for v in manifest["files"].values()) > shutil.disk_usage(temp).free:
            raise OSError("Insufficient /tmp space")
        for name, meta in manifest["files"].items():
            h = hashlib.sha256()
            size = 0
            with body(name) as stream, (temp / name).open("wb") as dest:
                for chunk in iter(lambda: stream.read(4 << 20), b""):
                    size += len(chunk)
                    if size > meta["size"]:
                        raise ValueError(f"Oversized object: {name}")
                    h.update(chunk)
                    dest.write(chunk)
            if size != meta["size"] or h.hexdigest() != meta["sha256"]:
                raise ValueError(f"Integrity check failed: {name}")
        (temp / "manifest.json").write_bytes(raw)
        temp.rename(target)
    finally:
        if temp.exists():
            shutil.rmtree(temp)
    return target


def handler(event, context):
    from scenes.summaries import render_input
    global _generator
    item = validate_item(event)
    if _generator is None:
        _generator = Generator(cached_model(), threads=4)
    expected = render_input(item)
    try:
        raw = _generator(item)
    except json.JSONDecodeError:
        raw = None
    return {**expected, "source": "model_verified_template" if raw == expected else "deterministic_fallback"}
