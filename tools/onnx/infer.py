"""Greedy CPU inference for the single-request NeuroFlex ONNX decoder."""
import argparse
import hashlib
import json
import time
from pathlib import Path

import numpy as np
import onnxruntime as ort
from jinja2.sandbox import ImmutableSandboxedEnvironment
from tokenizers import Tokenizer

ROUND_PROMPT = (
    "Genera exclusivamente un objeto JSON con una clave resumen, en español, describiendo la ronda y sus métricas. "
    "Conserva cifras y unidades; no diagnostiques, recomiendes ni infieras tendencias. "
    "null significa no disponible, no cero. Una ronda no completada tiene tiempo activo, no tiempo de resolución."
)
EXAMPLE = {"scenarioId": "puzzle", "status": "completed", "metrics": {
    "resolutionTimeSeconds": 60.494, "activeTimeSeconds": 60.494, "incorrectMoves": 0,
    "completedPieces": 18, "totalPieces": 18, "aidsUsed": 2,
}}


class Generator:
    def __init__(self, folder, threads=4):
        if threads < 1:
            raise ValueError("threads debe ser mayor que cero.")
        folder = Path(folder)
        manifest = json.loads((folder / "manifest.json").read_bytes())
        self.cfg = json.loads((folder / "config.json").read_bytes())
        self.tokenizer = Tokenizer.from_file(str(folder / "tokenizer.json"))
        env = ImmutableSandboxedEnvironment(trim_blocks=True, lstrip_blocks=True)
        self.template = env.from_string((folder / "chat_template.jinja").read_text(encoding="utf-8"))
        eos = json.loads((folder / "generation_config.json").read_bytes())["eos_token_id"]
        self.eos = set(eos if isinstance(eos, list) else [eos])
        opts = ort.SessionOptions()
        opts.intra_op_num_threads = threads
        opts.inter_op_num_threads = 1
        opts.enable_cpu_mem_arena = False
        opts.enable_mem_pattern = False
        opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_BASIC
        opts.add_session_config_entry("session.disable_prepacking", "1")
        opts.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self.session = ort.InferenceSession(str(folder / manifest["model"]), opts,
                                            providers=["CPUExecutionProvider"])
        self.runtime_info = {
            "providers": self.session.get_providers(),
            "threads": threads,
            "onnxruntime": ort.__version__,
            "modelRevision": hashlib.sha256((folder / "manifest.json").read_bytes()).hexdigest(),
        }
        self.cache_inputs = [i.name for i in self.session.get_inputs() if i.name.startswith("past_key_values.")]
        self.output_names = ["logits", *(s.replace("past_key_values.", "present.") for s in self.cache_inputs)]

    def encode(self, item):
        messages = [{"role": "system", "content": ROUND_PROMPT},
                    {"role": "user", "content": json.dumps(item, ensure_ascii=False, allow_nan=False)}]
        text = self.template.render(messages=messages, add_generation_prompt=True, enable_thinking=False)
        return self.tokenizer.encode(text, add_special_tokens=False).ids

    def empty_cache(self):
        shape = (1, self.cfg["num_key_value_heads"], 0, self.cfg["head_dim"])
        return [np.empty(shape, np.float32) for _ in self.cache_inputs]

    def step(self, ids, start, cache):
        feeds = {"input_ids": np.array([ids], np.int64),
                 "position_ids": np.arange(start, start + len(ids), dtype=np.int64)[None],
                 **dict(zip(self.cache_inputs, cache, strict=True))}
        logits, *present = self.session.run(self.output_names, feeds)
        return logits[0, -1], present

    def generate(self, item, max_tokens=220):
        ids = self.encode(item)
        if not 1 <= max_tokens <= 512 or len(ids) + max_tokens > min(2048, self.cfg["max_position_embeddings"]):
            raise ValueError("Se excedió el límite de contexto o generación.")
        cache, start, tokens = self.empty_cache(), 0, []
        prefill_s, decode_s, decode_steps = 0.0, 0.0, 0
        prompt_tokens = len(ids)
        for _ in range(max_tokens):
            before = time.perf_counter()
            logits, cache = self.step(ids, start, cache)
            elapsed = time.perf_counter() - before
            if start == 0:
                prefill_s = elapsed
            else:
                decode_s += elapsed
                decode_steps += 1
            token = int(np.argmax(logits))
            if token in self.eos:
                break
            tokens.append(token)
            start += len(ids)
            ids = [token]
        self.last_stats = {
            "prompt_tokens": prompt_tokens,
            "generated_tokens": len(tokens),
            "prefill_s": round(prefill_s, 4),
            "decode_s": round(decode_s, 4),
            "decode_steps": decode_steps,
            "decode_tokens_per_s": round(decode_steps / decode_s, 3) if decode_s else None,
        }
        return self.tokenizer.decode(tokens, skip_special_tokens=True), len(tokens)

    def __call__(self, item):
        text, _ = self.generate(item)
        return json.loads(text)


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("model", type=Path)
    p.add_argument("--input", type=Path, help="Una ronda normalizada: scenarioId, status, metrics")
    p.add_argument("--max-tokens", type=int, default=220)
    p.add_argument("--threads", type=int, default=4)
    args = p.parse_args()
    item = json.loads(args.input.read_bytes()) if args.input else EXAMPLE
    before = time.monotonic()
    generator = Generator(args.model, args.threads)
    ready = time.monotonic()
    text, n = generator.generate(item, args.max_tokens)
    print(json.dumps({"raw": text, "generated_tokens": n, "load_s": round(ready-before, 2),
                      "generation_s": round(time.monotonic()-ready, 2),
                      "runtime": generator.runtime_info, "timing": generator.last_stats},
                     ensure_ascii=True, indent=2))
