import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const name = process.env.BROWSEROS_BUILD === "fallback" ? "v86-fallback.wasm" : "v86.wasm";
const module = await WebAssembly.compile(await readFile(new URL("../../build/" + name, import.meta.url)));
const env = Object.fromEntries(WebAssembly.Module.imports(module).map(({ name, kind }) => [
    name, kind === "table" ? new WebAssembly.Table({ initial: 4096, element: "anyfunc" }) : () => 0,
]));
const { exports: wasm } = await WebAssembly.instantiate(module, { env });
wasm.rust_init();

const vram = wasm.svga_allocate_memory(8 * 1024 * 1024);
const pixels = 2 * 1024 + 7;
const dest = wasm.svga_allocate_dest_buffer(pixels);
// Begin part way into a dirty page and end part way into the last page.
const start = 1025;
const source = new Uint32Array(wasm.memory.buffer, vram, start + pixels);
const rgba = new Uint32Array(wasm.memory.buffer, dest, pixels);
for(let i = 0; i < source.length; i++)
    source[i] = 0xAB000000 | ((i * 0x361) & 0xFFFFFF);

wasm.svga_mark_dirty();
wasm.svga_fill_pixel_buffer(32, start);
for(let i = 0; i < pixels; i++)
{
    const pixel = source[start + i];
    const expected = (0xFF000000 | ((pixel & 0xFF) << 16) | (pixel & 0xFF00) | ((pixel >>> 16) & 0xFF)) >>> 0;
    assert.equal(rgba[i], expected, "pixel " + i);
}

source[start] = 0x123456;
const previous = rgba[0];
wasm.svga_fill_pixel_buffer(32, start);
assert.equal(rgba[0], previous, "unchanged pages must not be converted again");
console.log("SVGA 32-bit conversion, unaligned page flip and idle frame passed:", name);
