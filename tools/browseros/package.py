#!/usr/bin/env python3
"""Embed the engine from this checkout in a portable BrowserOS HTML."""
import argparse
import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile

tools = Path(__file__).resolve().parent
root = tools.parents[1]


def run(*args):
    return subprocess.check_output(args, cwd=root)


def bundle(entry, *, esm=False):
    command = [
        os.environ.get("ESBUILD", "esbuild"), entry, "--bundle",
        "--platform=browser", "--target=chrome100", "--minify",
        "--define:DEBUG=false", "--format=" + ("esm" if esm else "iife"),
        "--external:perf_hooks", "--external:crypto", "--external:fs", "--external:node:*",
        "--external:./capstone-x86.min.js", "--external:./libwabt.cjs",
    ]
    return run(*command)


def encode(data):
    return base64.b64encode(data).decode("ascii")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--profiler", action="store_true")
    args = parser.parse_args()
    html = args.source.read_text()
    marker = '<script id="portable-resources" type="application/json">'
    prefix, remainder = html.split(marker, 1)
    packed, suffix = remainder.split("</script>", 1)
    resources = json.loads(packed)
    assets = resources["assets"]
    for name in ("v86.wasm", "v86-fallback.wasm"):
        assets["vendor/custom/" + name] = encode((root / "build" / name).read_bytes())
    if args.profiler:
        assets["performance/v86-profile.wasm"] = encode((root / "build/v86-profile.wasm").read_bytes())
    assets["performance/worker.js"] = encode(bundle("src/browser/browseros-cpu-worker.js"))
    with tempfile.TemporaryDirectory() as tmp:
        obj, binary = Path(tmp) / "boot.o", Path(tmp) / "boot.bin"
        run("as", "--32", str(tools / "benchmark-boot.S"), "-o", str(obj))
        run("objcopy", "-O", "binary", "-j", ".text", str(obj), str(binary))
        assets["performance/benchmark-boot.bin"] = encode(binary.read_bytes())
    revision = run("git", "rev-parse", "HEAD").decode().strip()
    panel = (tools / "panel.html").read_text().replace("__BROWSEROS_REVISION__", revision[:12])
    script = bundle("tools/browseros/panel.js", esm=True).decode().replace("</script", r"<\/script")
    link = f'<a href="https://github.com/VikVib/v86/commit/{revision}" target="_blank" rel="noopener noreferrer">{revision[:12]}</a>'
    panel = panel.replace("<code>" + revision[:12] + "</code>", link)
    assert '<div class="topbar-right">' in prefix and "</body>" in suffix
    prefix = prefix.replace('<div class="topbar-right">', '<div class="topbar-right">'
                            '<button id="browseros-performance-open" type="button">Performance</button>', 1)
    suffix = suffix.replace("</body>", panel + '<script type="module">' + script + "</script></body>", 1)
    args.output.write_text(prefix + marker + json.dumps(resources, separators=(",", ":")).replace("</", "<\\/") + "</script>" + suffix)


if __name__ == "__main__":
    main()
