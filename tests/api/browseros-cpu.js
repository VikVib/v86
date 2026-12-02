import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile as read_file, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { V86 } from "../../src/main.js";

const mode = process.env.BROWSEROS_BUILD || "release";
const wasm_name = { debug: "v86-debug.wasm", release: "v86.wasm", fallback: "v86-fallback.wasm" }[mode];
assert(wasm_name, "Unknown BROWSEROS_BUILD");

const wasm = await WebAssembly.compile(await read_file(new URL("../../build/" + wasm_name, import.meta.url)));
const floppy = new Uint8Array(1440 * 1024);
const temp = await mkdtemp(join(tmpdir(), "browseros-cpu-"));
try
{
    const output = join(temp, "guest.bin");
    execFileSync("nasm", ["-f", "bin", "-o", output,
        fileURLToPath(new URL("browseros-cpu-guest.asm", import.meta.url))]);
    floppy.set(await read_file(output));
}
finally
{
    await rm(temp, { recursive: true, force: true });
}
const bios_path = name => fileURLToPath(new URL("../../bios/" + name, import.meta.url));

const vm = new V86({
    wasm_fn: async imports => (await WebAssembly.instantiate(wasm, imports)).exports,
    bios: { url: bios_path("seabios.bin") },
    vga_bios: { url: bios_path("vgabios.bin") },
    fda: { buffer: floppy.buffer },
    memory_size: 32 * 1024 * 1024,
    disable_keyboard: true,
    disable_mouse: true,
    disable_speaker: true,
    autostart: false,
    log_level: 0,
});
const timeout = setTimeout(() => {
    console.error("BrowserOS CPU regression timed out:", mode);
    process.exit(1);
}, 30_000);
try
{
    await new Promise(resolve => vm.add_listener("emulator-loaded", resolve));
    const cpu = vm.v86.cpu;
    const exports = cpu.wm.exports;
    assert.equal(exports.get_jit_config(5), 0);
    exports.set_jit_config(4, 100000);
    exports.set_jit_config(5, 1);
    assert.equal(exports.get_jit_config(5), 1);
    cpu.main_loop = () => exports.main_loop_budget_at(2, performance.now());
    let guest_compiled = false;
    const finalize = cpu.codegen_finalize_finished;
    cpu.codegen_finalize_finished = (index, address, flags) => {
        finalize(index, address, flags);
        if((address >>> 12) === 7) guest_compiled = true;
    };

    const completed = new Promise(resolve => vm.add_listener("serial0-output-byte", resolve));
    await vm.run();
    assert.equal(await completed, "P".charCodeAt(0), "Guest register, flags, memory and SSE checks");
    await vm.stop();
    assert(guest_compiled, "JIT compiled the guest boot sector");
    console.log("BrowserOS CPU regression passed:", mode);
}
finally
{
    clearTimeout(timeout);
    await vm.destroy();
}
