"""Export the merged, tied-weight Qwen3 decoder without loading a 4B PyTorch model.

Single unpadded request, explicit KV cache, next-token logits. Opset 17,
portable CPU operators; no GPU-specific/custom operators. External tensors are
aligned for Windows mmap. Both precisions use the same graph-building code.
"""
import argparse
import hashlib
import json
import math
import os
import shutil
import struct
import tempfile
from pathlib import Path

import numpy as np
import onnx
from onnx import TensorProto as T, helper as H, numpy_helper as NH


def sha(path):
    with path.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


class Weights:
    def __init__(self, path):
        self.path = path
        with path.open("rb") as f:
            n, = struct.unpack("<Q", f.read(8))
            self.header = json.loads(f.read(n))
            self.start = f.tell()
        self.used = set()

    def get(self, name):
        meta = self.header[name]
        a, b = meta["data_offsets"]
        if meta["dtype"] != "F16" or b - a != math.prod(meta["shape"]) * 2:
            raise ValueError(f"Unexpected tensor: {name}")
        self.used.add(name)
        return np.memmap(self.path, dtype="<f2", mode="r", offset=self.start + a,
                         shape=tuple(meta["shape"]))


class Decoder:
    def __init__(self, config, weights, folder, int8):
        self.cfg, self.weights, self.folder, self.int8 = config, weights, folder, int8
        self.nodes, self.initializers, self.inputs, self.outputs = [], [], [], []
        self.constants = {}
        self.data = (folder / "weights.data").open("w+b")

    def const(self, value, dtype=np.int64):
        a = np.asarray(value, dtype=dtype)
        key = (a.dtype.str, a.shape, a.tobytes())
        if key not in self.constants:
            name = f"const_{len(self.constants)}"
            self.initializers.append(NH.from_array(a, name))
            self.constants[key] = name
        return self.constants[key]

    def op(self, kind, *inputs, out=None, **attributes):
        name = out or f"{kind}_{len(self.nodes)}"
        self.nodes.append(H.make_node(kind, inputs, [name], **attributes))
        return name

    def matrix(self, name, shape, dtype):
        """Reserve a row-major matrix in the external-data sidecar."""
        offset = (self.data.seek(0, os.SEEK_END) + 65535) // 65536 * 65536
        length = math.prod(shape) * np.dtype(dtype).itemsize
        self.data.truncate(offset + length)
        t = T(name=name, dims=shape, data_type=H.np_dtype_to_tensor_dtype(np.dtype(dtype)),
              data_location=T.EXTERNAL)
        for k, v in {"location": "weights.data", "offset": offset, "length": length}.items():
            t.external_data.add(key=k, value=str(v))
        self.initializers.append(t)
        return np.memmap(self.data, dtype=dtype, mode="r+", offset=offset, shape=shape)

    def projection(self, x, source, name=None):
        w = self.weights.get(source)
        name = name or source
        rows, cols = w.shape
        # Bound heap usage even for the [151936, 2560] tied LM head.
        target = self.matrix(name, (cols, rows), "uint8" if self.int8 else "<f4")
        scales = np.empty(rows, dtype="<f4") if self.int8 else None
        for start in range(0, rows, 256):
            block = np.asarray(w[start:start + 256], dtype="<f4")
            if self.int8:
                scale = np.max(np.abs(block), axis=1) / 127
                scale[scale == 0] = 1
                scales[start:start + len(block)] = scale
                block = np.clip(np.rint(block / scale[:, None]), -127, 127) + 128
            target[:, start:start + len(block)] = block.T
        target.flush()
        if not self.int8:
            return self.op("MatMul", x, name)
        # U8/U8 avoids the U8/S8 pair-saturation problem on older x86 CPUs.
        # Keep one outlier token from determining precision for the entire prompt.
        row_max = self.op("ReduceMax", self.op("Abs", x), axes=[-1], keepdims=1)
        row_scale = self.op("Max", row_max, self.const(1e-12, np.float32))
        normalized = self.op("Div", x, row_scale)
        def integer_pass(value, tag):
            q, s, z = (f"{name}.{tag}.{suffix}" for suffix in ("x", "scale", "zero"))
            self.nodes.append(H.make_node("DynamicQuantizeLinear", [value], [q, s, z]))
            dot = self.op("MatMulInteger", q, name, z, self.const(128, np.uint8))
            return self.op("Mul", self.op("Cast", dot, to=T.FLOAT), s), (q, s, z)
        first, quant = integer_pass(normalized, "hi")
        residual = self.op("Sub", normalized, self.op("DequantizeLinear", *quant))
        correction, _ = integer_pass(residual, "lo")
        dot = self.op("Add", first, correction)
        return self.op("Mul", dot, self.op("Mul", row_scale, self.const(scales, np.float32)))

    def norm(self, x, name):
        w = self.const(self.weights.get(name), np.float32)
        variance = self.op("ReduceMean", self.op("Mul", x, x), axes=[-1], keepdims=1)
        rms = self.op("Sqrt", self.op("Add", variance, self.const(self.cfg["rms_norm_eps"], np.float32)))
        return self.op("Mul", self.op("Div", x, rms), w)

    def rope(self, x, c, s, dim):
        a = self.op("Slice", x, self.const([0]), self.const([dim // 2]), self.const([-1]))
        b = self.op("Slice", x, self.const([dim // 2]), self.const([dim]), self.const([-1]))
        rotated = self.op("Concat", self.op("Neg", b), a, axis=-1)
        return self.op("Add", self.op("Mul", x, c), self.op("Mul", rotated, s))

    def build(self):
        cfg = self.cfg
        h, kv, d, layers = (cfg[k] for k in ["num_attention_heads", "num_key_value_heads",
                                               "head_dim", "num_hidden_layers"])
        rope = cfg.get("rope_parameters") or {"rope_theta": cfg.get("rope_theta", 10000)}
        if not (cfg["model_type"] == "qwen3" and cfg["tie_word_embeddings"]
                and not cfg.get("attention_bias") and not cfg.get("use_sliding_window")
                and set(cfg.get("layer_types", ["full_attention"])) == {"full_attention"}
                and rope.get("rope_type", "default") == "default" and not cfg.get("rope_scaling")
                and cfg["hidden_act"] == "silu" and h % kv == 0 and d % 2 == 0):
            raise ValueError("Unsupported architecture: expected full-attention, tied-weight Qwen3.")
        io = H.make_tensor_value_info
        self.inputs = [io("input_ids", T.INT64, [1, "seq"]), io("position_ids", T.INT64, [1, "seq"])]
        self.outputs = [io("logits", T.FLOAT, [1, 1, cfg["vocab_size"]])]
        wname = "model.embed_tokens.weight"
        w = self.weights.get(wname)
        # Gather first, then cast the selected rows; no FP32 expansion of the table.
        emb = self.matrix("embedding", w.shape, "<f2")
        for start in range(0, len(w), 1024):
            emb[start:start + 1024] = w[start:start + 1024]
        emb.flush()
        del emb, w
        x = self.op("Cast", self.op("Gather", "embedding", "input_ids", axis=0), to=T.FLOAT)
        pos = self.op("Unsqueeze", "position_ids", self.const([-1]))
        inv = 1 / (float(rope["rope_theta"]) ** (np.arange(0, d, 2, dtype=np.float32) / d))
        angle = self.op("Mul", self.op("Cast", pos, to=T.FLOAT), self.const(inv, np.float32))
        angle = self.op("Unsqueeze", self.op("Concat", angle, angle, axis=-1), self.const([1]))
        cos, sin = self.op("Cos", angle), self.op("Sin", angle)
        end = self.op("Add", self.op("ReduceMax", "position_ids", keepdims=0), self.const(1))
        keys = self.op("Range", self.const(0), end, self.const(1))
        mask = self.op("Greater", keys, pos)
        mask = self.op("Where", mask, self.const(-1e30, np.float32), self.const(0, np.float32))
        heads = self.const(np.repeat(np.arange(kv), h // kv))
        for i in range(layers):
            p = f"model.layers.{i}."
            a = p + "self_attn."
            t = self.norm(x, p + "input_layernorm.weight")
            qkv = []
            for kind, count in [("q", h), ("k", kv), ("v", kv)]:
                y = self.projection(t, a + kind + "_proj.weight")
                y = self.op("Reshape", y, self.const([1, -1, count, d]))
                if kind in ("q", "k"):
                    y = self.norm(y, a + kind + "_norm.weight")
                y = self.op("Transpose", y, perm=[0, 2, 1, 3])
                if kind in ("q", "k"):
                    y = self.rope(y, cos, sin, d)
                if kind != "q":
                    suffix = "key" if kind == "k" else "value"
                    past, present = f"past_key_values.{i}.{suffix}", f"present.{i}.{suffix}"
                    self.inputs.append(io(past, T.FLOAT, [1, kv, "past", d]))
                    self.outputs.append(io(present, T.FLOAT, [1, kv, "total", d]))
                    y = self.op("Concat", past, y, axis=2, out=present)
                    y = self.op("Gather", y, heads, axis=1)
                qkv.append(y)
            q, k, v = qkv
            scores = self.op("MatMul", q, self.op("Transpose", k, perm=[0, 1, 3, 2]))
            scores = self.op("Mul", scores, self.const(d ** -0.5, np.float32))
            prob = self.op("Softmax", self.op("Add", scores, mask), axis=-1)
            y = self.op("Transpose", self.op("MatMul", prob, v), perm=[0, 2, 1, 3])
            y = self.op("Reshape", y, self.const([1, -1, h * d]))
            x = self.op("Add", x, self.projection(y, a + "o_proj.weight"))
            t = self.norm(x, p + "post_attention_layernorm.weight")
            g = self.projection(t, p + "mlp.gate_proj.weight")
            u = self.projection(t, p + "mlp.up_proj.weight")
            y = self.op("Mul", self.op("Mul", self.op("Sigmoid", g), g), u)
            x = self.op("Add", x, self.projection(y, p + "mlp.down_proj.weight"))
        last = self.op("Gather", x, self.const([-1]), axis=1)
        logits = self.projection(self.norm(last, "model.norm.weight"), wname, "lm_head")
        self.op("Identity", logits, out="logits")
        if self.weights.used != self.weights.header.keys() - {"__metadata__"}:
            raise ValueError("Checkpoint contains unused weights.")
        graph = H.make_graph(self.nodes, "NeuroFlex-Qwen3-KV", self.inputs, self.outputs, self.initializers)
        model = H.make_model(graph, opset_imports=[H.make_opsetid("", 17)], ir_version=9)
        name = "model_quantized.onnx" if self.int8 else "model.onnx"
        onnx.save(model, self.folder / name)
        onnx.checker.check_model(str(self.folder / name))
        return name


def export(source, target, int8):
    if target.exists():
        raise FileExistsError(f"Choose a new output directory: {target}")
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = Path(tempfile.mkdtemp(prefix=target.name + "-", dir=target.parent))
    try:
        w = Weights(source / "model.safetensors")
        cfg = json.loads((source / "config.json").read_text())
        decoder = Decoder(cfg, w, tmp, int8)
        try:
            model_file = decoder.build()
        finally:
            decoder.data.close()
        for name in ["config.json", "generation_config.json", "tokenizer.json",
                     "tokenizer_config.json", "chat_template.jinja", "LICENSE"]:
            shutil.copyfile(source / name, tmp / name)
        manifest = {"format": 1, "precision": "int8-dynamic" if int8 else "float32",
                    "model": model_file, "source_sha256": sha(w.path),
                    "files": {p.name: {"size": p.stat().st_size, "sha256": sha(p)}
                              for p in sorted(tmp.iterdir())}}
        (tmp / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
        tmp.rename(target)
        print(target, sum(f["size"] for f in manifest["files"].values()), "bytes", flush=True)
    finally:
        if tmp.exists():
            shutil.rmtree(tmp)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, help="HF directory containing model.safetensors")
    parser.add_argument("output", type=Path)
    parser.add_argument("--precision", choices=["fp32", "int8"], required=True)
    args = parser.parse_args()
    export(args.source.resolve(), args.output.resolve(), args.precision == "int8")
