"""Package Linux wheels, the handler and original summary contract; weights stay in S3."""
import argparse
import hashlib
import json
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED


def package(deps, source, output):
    repo = Path(__file__).resolve().parents[2]
    files = {}
    for p in deps.rglob("*"):
        rel = p.relative_to(deps)
        if (p.is_file() and not {"__pycache__", "tests", "bin", "Scripts"}.intersection(rel.parts)
                and p.suffix not in {".pyc", ".pyo"}):
            files[rel.as_posix()] = p
    if not any(p.startswith("onnxruntime/capi/") and p.endswith(".so") for p in files):
        raise ValueError("Linux x86_64 wheels required")
    for rel in ["scripts/__init__.py", "scripts/ai_api.py", "tools/__init__.py",
                "tools/onnx/__init__.py", "tools/onnx/infer.py", "tools/onnx/lambda_handler.py"]:
        files[rel] = repo / rel
    hashes = json.loads((source / "manifest.json").read_bytes())["files"]
    for rel in ["scenes/__init__.py", "scenes/contracts.py", "scenes/summaries.py",
                "evaluation/__init__.py", "evaluation/contracts.py"]:
        p = source / rel
        if hashlib.sha256(p.read_bytes()).hexdigest() != hashes[rel]:
            raise ValueError(f"Invalid contract hash: {rel}")
        files[rel] = p
    size = sum(p.stat().st_size for p in files.values())
    if size >= 250 * 1024**2:
        raise ValueError(f"Lambda ZIP exceeds the uncompressed limit: {size}")
    with ZipFile(output, "x", compression=ZIP_DEFLATED, compresslevel=6) as z:
        for rel, p in sorted(files.items()):
            z.write(p, rel)
    print(f"Lambda ZIP: {output} ({output.stat().st_size} bytes; extracted: {size} bytes)")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    for arg in ["deps", "source", "output"]:
        parser.add_argument(arg, type=Path)
    args = parser.parse_args()
    package(args.deps, args.source, args.output)
