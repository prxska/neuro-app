"""Compare real ONNX logits (prefill and cached decode) to a streaming NumPy FP32 reference.

Run with OPENBLAS_NUM_THREADS=2 on small laptops. The reference reads the actual
FP16 checkpoint, independently of the exported graph and quantized weights.
"""
import argparse
import json
from pathlib import Path

import numpy as np

from export_qwen import Weights
from infer import Generator


def reference(model_dir, ids):
    cfg = json.loads((model_dir / "config.json").read_bytes())
    w = Weights(model_dir / "model.safetensors")
    h, kv, d = (cfg[k] for k in ("num_attention_heads", "num_key_value_heads", "head_dim"))
    theta = cfg["rope_parameters"]["rope_theta"]
    phases = np.outer(np.arange(len(ids)), theta ** (-np.arange(0, d, 2) / d))
    phases = np.concatenate([phases, phases], axis=-1).astype("f")
    mask = np.triu(np.full((len(ids), len(ids)), -1e30, "f"), k=1)

    def linear(x, key):
        m = w.get(key)
        out = np.empty((len(x), len(m)), dtype="f")
        for i in range(0, len(m), 512):
            out[:, i:i + 512] = x @ m[i:i + 512].astype("f").T
        return out

    def norm(x, key):
        return x / np.sqrt((x*x).mean(-1, keepdims=True) + cfg["rms_norm_eps"]) * w.get(key)

    def rotary(x):
        left, right = np.split(x, 2, axis=-1)
        return x * np.cos(phases) + np.concatenate([-right, left], axis=-1) * np.sin(phases)

    e = "model.embed_tokens.weight"
    x = w.get(e)[ids].astype("f")
    for i in range(cfg["num_hidden_layers"]):
        p = f"model.layers.{i}."
        a = p + "self_attn."
        y = norm(x, p + "input_layernorm.weight")
        def proj(kind, heads):
            return linear(y, a + kind + "_proj.weight").reshape(len(ids), heads, d).transpose(1, 0, 2)
        q = rotary(norm(proj("q", h), a + "q_norm.weight"))
        k = rotary(norm(proj("k", kv), a + "k_norm.weight")).repeat(h // kv, axis=0)
        v = proj("v", kv).repeat(h // kv, axis=0)
        scores = (q @ k.transpose(0, 2, 1)) * d**-0.5 + mask
        prob = np.exp(scores - scores.max(-1, keepdims=True))
        out = (prob / prob.sum(-1, keepdims=True)) @ v
        x += linear(out.transpose(1, 0, 2).reshape(len(ids), h*d), a + "o_proj.weight")
        y = norm(x, p + "post_attention_layernorm.weight")
        gate = linear(y, p + "mlp.gate_proj.weight")
        up = linear(y, p + "mlp.up_proj.weight")
        x += linear(gate / (1 + np.exp(-gate)) * up, p + "mlp.down_proj.weight")
    return linear(norm(x, "model.norm.weight"), e)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("source", type=Path)
    p.add_argument("onnx", type=Path)
    p.add_argument("--output", type=Path, required=True)
    args = p.parse_args()
    ids = [151644, 8948, 198, 40, 1417]
    ref = reference(args.source, ids)
    gen = Generator(args.onnx)
    pre, cache = gen.step(ids[:-1], 0, gen.empty_cache())
    cached, _ = gen.step(ids[-1:], len(ids)-1, cache)
    report = {}
    for name, gold, actual in [("prefill", ref[-2], pre), ("cached_decode", ref[-1], cached)]:
        report[name] = {
            "cosine": float(np.dot(actual, gold) / (np.linalg.norm(actual) * np.linalg.norm(gold))),
            "max_abs": float(np.max(np.abs(actual - gold))),
            "reference_top1": int(gold.argmax()), "onnx_top1": int(actual.argmax()),
        }
    print(json.dumps(report, indent=2))
    args.output.write_text(json.dumps(report, indent=2), encoding="utf-8")
    if any(not row["cosine"] >= 0.98 for row in report.values()):
        raise SystemExit("Failed logits similarity check.")
