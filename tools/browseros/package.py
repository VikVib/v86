#!/usr/bin/env python3
"""Embed the engine from this checkout in a portable BrowserOS HTML."""
import argparse
import base64
import json
import os
from pathlib import Path
import subprocess
import tempfile
from storage_performance import tune_storage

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


def tune_manager(html):
    # The original portable manager embeds a lightly customized v86 JS
    # bundle and calls its internal APIs for disk and snapshot persistence.
    marker = '<script id="browseros-custom-emulator">'
    prefix, embedded = html.split(marker, 1)
    engine, suffix = embedded.split("</script>", 1)
    old_upload = (
        "a<d&&(a=Math.max(a,0),d=Math.min(d,this.svga_height),"
        "this.screen.update_buffer([{image_data:this.image_data,screen_x:0,screen_y:a,"
        "buffer_x:0,buffer_y:a,buffer_width:this.svga_width,buffer_height:d-a}]))"
    )
    new_upload = (
        "a=Math.max(a,0);d=Math.min(d,this.svga_height);"
        "a<d&&this.screen.update_buffer([{image_data:this.image_data,screen_x:0,screen_y:a,"
        "buffer_x:0,buffer_y:a,buffer_width:this.svga_width,buffer_height:d-a}])"
    )
    engine = engine.replace(old_upload, new_upload, 1)
    html = prefix + marker + engine + "</script>" + suffix
    html = html.replace(
        'fps: 30, budget: 14, batches: 6',
        'fps: 60, budget: 7, batches: 4',
    )
    html = html.replace(
        "        let delay = owner.original.call(this);\n"
        "        if (owner.hidden() || !owner.core.running || owner.core.stopping) return delay;",
        "        if (owner.hidden() || !owner.core.running || owner.core.stopping) return owner.original.call(this);",
    )
    html = html.replace(
        "        if (delay > 0 || start - owner.lastInput < 100 || inputPending()) return delay;\n"
        "        if (profile.idle && delay <= 0) return profile.idle;",
        "        if (start - owner.lastInput < 100 || inputPending()) return owner.original.call(this);\n"
        "        const budgetedLoop = owner.cpu.wm?.exports?.main_loop_budget;\n"
        "        if (profile.budget && budgetedLoop) return budgetedLoop(profile.budget);\n"
        "        let delay = owner.original.call(this);\n"
        "        if (profile.idle && delay <= 0) return profile.idle;",
    )
    # The main-thread manager embeds custom JavaScript for disk and snapshot
    # handling. Wire the new exports into that existing manager.
    old_loop = (
        "        if (start - owner.lastInput < 100 || inputPending()) return owner.original.call(this);\n"
        "        const budgetedLoop = owner.cpu.wm?.exports?.main_loop_budget;\n"
        "        if (profile.budget && budgetedLoop) return budgetedLoop(profile.budget);"
    )
    adaptive_loop = """        const exports = owner.cpu.wm?.exports;
        const interacting = start - owner.lastInput < 100 || inputPending();
        const limit = profile.budget || 1;
        if (exports?.main_loop_budget_at) {
          const budget = interacting ? 1 : Math.min(owner.cpuBudget || 1, limit);
          const delay = exports.main_loop_budget_at(budget, start);
          owner.cpuBudget = delay > 0 || interacting ? 1 : Math.min(budget + 0.5, limit);
          return profile.idle && delay <= 0 ? profile.idle : delay;
        }
        if (interacting) return owner.original.call(this);
        if (profile.budget && exports?.main_loop_budget) return exports.main_loop_budget(profile.budget);"""
    if old_loop in html:
        html = html.replace(old_loop, adaptive_loop, 1)
    elif adaptive_loop not in html:
        raise ValueError("BrowserOS CPU scheduling hook is missing")
    old_jit = '      if (runtime === "custom") emu.v86?.cpu?.set_jit_config?.(4, Number($("#jit-threshold").value));'
    adaptive_jit = '      if (runtime === "custom") configureCustomJIT(emu, $("#jit-threshold").value);'
    if old_jit in html:
        html = html.replace(old_jit, adaptive_jit, 1)
        html = html.replace(
            '      if (id === "jit-threshold" && active?.config.runtimeEngine === "custom") active.emu.v86?.cpu?.set_jit_config?.(4, Number(control.value));',
            '      if (id === "jit-threshold" && active?.config.runtimeEngine === "custom") configureCustomJIT(active.emu, control.value);',
            1,
        )
        html = html.replace("  function updateEngineStatus() {", """  function configureCustomJIT(emu, value) {
    const cpu = emu.v86?.cpu;
    cpu?.set_jit_config?.(4, value === "auto" ? 100000 : Number(value));
    if (cpu?.wm?.exports?.main_loop_budget_at) cpu.set_jit_config(5, Number(value === "auto"));
  }
  function updateEngineStatus() {""", 1)
        html = html.replace(
            '<select id="jit-threshold">',
            '<select id="jit-threshold"><option value="auto" selected>Adaptive (default)</option>',
            1,
        ).replace('value="50000" selected>50,000 · aggressive default', 'value="50000">50,000 · aggressive', 1)
    elif adaptive_jit not in html:
        raise ValueError("BrowserOS JIT configuration hook is missing")
    if "      this.cpuBudget = 1;\n      this.mode = Object.hasOwn" not in html:
        html = html.replace(
            "      this.mode = Object.hasOwn(PERFORMANCE_PROFILES, value)",
            "      this.cpuBudget = 1;\n      this.mode = Object.hasOwn(PERFORMANCE_PROFILES, value)",
            1,
        )
    return html


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path)
    parser.add_argument("output", type=Path)
    parser.add_argument("--profiler", action="store_true")
    args = parser.parse_args()
    html = args.source.read_text()
    if 'id="browseros-performance-open"' in html:
        panel_start = html.index("<style>\n#browseros-performance-dialog")
        html = html[:panel_start] + "</body></html>"
        html = html.replace('<button id="browseros-performance-open" type="button">Performance</button>', "", 1)
    html = tune_storage(tune_manager(html))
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
    if 'applyPerformanceMode("turbo");' in suffix:
        panel = panel.replace('<option value="performance">', '<option value="performance" selected>', 1)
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
