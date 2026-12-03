"""Run the supplied synthetic scenes through ONNX and compare raw and guarded outputs."""
import argparse
import json
import sys
import time
from pathlib import Path

from infer import Generator


if __name__ == "__main__":
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("package", type=Path)
    p.add_argument("model", type=Path)
    p.add_argument("--split", choices=["examples", "validation", "test"], default="examples")
    p.add_argument("--output", type=Path, required=True)
    args = p.parse_args()
    sys.path.insert(0, str(args.package.resolve()))
    from scenes.contracts import model_input
    from scenes.summaries import render_input

    dataset = args.package / "data" / "scenes_v1_1"
    if args.split == "examples":
        rows = json.loads((dataset / "example_request.json").read_bytes())["rounds"]
    else:
        rows = [json.loads(line)["input"] for line in (dataset / f"{args.split}.jsonl").read_bytes().splitlines() if line.strip()]
    start = time.monotonic()
    generator = Generator(args.model)
    report = {"split": args.split, "provider": "CPUExecutionProvider",
              "load_seconds": round(time.monotonic() - start, 3), "rounds": []}
    for row in rows:
        item = model_input(row)
        expected = render_input(item)
        start = time.monotonic()
        text, n = generator.generate(item)
        try:
            decoded = json.loads(text)
        except json.JSONDecodeError:
            decoded = None
        result = {"scene": item["scenarioId"], "valid_summary_json": isinstance(decoded, dict) and
                  set(decoded) == {"resumen"} and isinstance(decoded["resumen"], str),
                  "exact": decoded == expected, "tokens": n, "raw": text, "expected": expected,
                  "seconds": round(time.monotonic() - start, 3)}
        report["rounds"].append(result)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
        print(result["scene"], "exact:", result["exact"], "tokens:", n, "seconds:", result["seconds"], flush=True)
