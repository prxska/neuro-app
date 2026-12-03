"""Run from the repository root with `python -m unittest tools.onnx.test_delivery`."""
import hashlib
import io
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tools.onnx.lambda_handler import FILES, cached_model


class LocalObjectStore:
    def __init__(self):
        self.files = {name: name.encode() for name in FILES}
        manifest = {"format": 1, "model": "model_quantized.onnx", "precision": "int8-dynamic",
                    "files": {k: {"sha256": hashlib.sha256(v).hexdigest(), "size": len(v)}
                              for k, v in self.files.items()}}
        self.files["manifest.json"] = json.dumps(manifest).encode()

    def get_object(self, Bucket, Key):
        assert Bucket == "test" and Key.startswith("release/")
        return {"Body": io.BytesIO(self.files[Key.removeprefix("release/")])}


class DeliveryTest(unittest.TestCase):
    def test_recover_after_corrupt_sidecar_and_reuse_warm_cache(self):
        s3 = LocalObjectStore()
        digest = hashlib.sha256(s3.files["manifest.json"]).hexdigest()
        with tempfile.TemporaryDirectory() as tmp, patch.dict(os.environ, {
            "MODEL_BUCKET": "test", "MODEL_PREFIX": "release", "MODEL_MANIFEST_SHA256": digest
        }):
            good = s3.files["weights.data"]
            s3.files["weights.data"] = b"X" * len(good)
            with self.assertRaisesRegex(ValueError, "Integrity"):
                cached_model(tmp, s3)
            self.assertEqual(list(Path(tmp).iterdir()), [])
            s3.files["weights.data"] = good
            model = cached_model(tmp, s3)
            self.assertEqual((model / "weights.data").read_bytes(), good)
            s3.files.clear()
            self.assertEqual(cached_model(tmp, s3), model)
