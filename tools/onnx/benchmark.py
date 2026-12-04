"""Short, sequential CPU benchmark; not a full text-quality evaluation."""
import argparse
import gc
import hashlib
import json
import statistics
import time
from pathlib import Path

from tools.onnx.infer import EXAMPLE, Generator


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("model", type=Path)
    parser.add_argument("--threads", type=int, nargs="+", default=[4, 8])
    parser.add_argument("--tokens", type=int, default=24)
    parser.add_argument("--repeats", type=int, default=2)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if args.repeats < 1 or not 1 <= args.tokens <= 512 or any(t < 1 for t in args.threads):
        parser.error("Indica repeticiones/hilos positivos y entre 1 y 512 tokens.")
    results = []
    for threads in args.threads:
        before = time.perf_counter()
        generator = Generator(args.model, threads=threads)
        load_s = time.perf_counter() - before
        generator.generate(EXAMPLE, max_tokens=2)  # warmup, excluded
        runs = []
        for _ in range(args.repeats):
            before = time.perf_counter()
            text, count = generator.generate(EXAMPLE, max_tokens=args.tokens)
            runs.append({
                **generator.last_stats,
                "total_s": round(time.perf_counter() - before, 4),
                "text_sha256": hashlib.sha256(text.encode("utf-8")).hexdigest(),
            })
        entry = {
            "threads": threads, "load_s": round(load_s, 3),
            "runtime": generator.runtime_info, "runs": runs,
            "median_s": statistics.median(run["total_s"] for run in runs),
        }
        results.append(entry)
        print(json.dumps(entry), flush=True)
        del generator
        gc.collect()
    output = {
        "model_manifest_sha256": hashlib.sha256((args.model / "manifest.json").read_bytes()).hexdigest(),
        "scope": "synthetic Puzzle, short generation; not a complete session",
        "results": results,
    }
    args.output.write_text(json.dumps(output, indent=2), encoding="utf-8")


if __name__ == "__main__":
    main()
