# BrowserOS Worker prototype

The `BrowserOSWorker` client runs the existing single-vCPU v86 engine in a dedicated module Worker. Guest WASM memory, CPU, JIT and virtual devices reside there. The main thread retains keyboard/mouse adapters and ScreenAdapter (including experimental WebGL). The display protocol uses one in-flight request and transferable, compact copies of dirty rectangles; guest WASM memory is never transferred.

## Trying it

Serve the repository over HTTP(S), build the upstream debug WASM using the documented build prerequisites, and load the client as an ES module:

```js
import { BrowserOSWorker } from "./src/browser/browseros-worker-client.js";

const vm = new BrowserOSWorker({
    wasm_path: "./build/v86-debug.wasm",
    bios: { url: "./bios/seabios.bin" },
    vga_bios: { url: "./bios/vgabios.bin" },
    cdrom: { url: "./images/linux4.iso", async: true },
    memory_size: 256 * 1024 * 1024,
    autostart: true
}, document.querySelector("#screen_container"), { renderer: "canvas", fps: 30 });
await vm.ready;
```

Use a normal v86 screen container containing a div and a canvas. Supply an ISO that is actually available on the server. The client resolves media URLs relative to the page and defaults to a debug WASM build. The standalone panel supplies a compiled release module.

Worker API: run, stop, restart, save_state, restore_state (leaves guest paused), asynchronous get_instruction_counter, get_metrics, set_profile, is_running, events, input enabling, scale and screenshot. Explicitly save before destroying. Guest state and media configuration still must match for restoration.

## Limitations and acceptance criteria

- Not a drop-in replacement for V86: direct device references, custom buffer callbacks, full audio, file sharing/9p, modem, graphical VGA fonts and runtime media management are not wired into this client.
- BrowserOS hosts requiring audio, networking, custom media adapters or machine-manager saves use the ordinary constructor. The Worker panel has its own snapshot and file inputs.
- No SharedArrayBuffer or cross-origin isolation needed for the proposed message transport. This is not multicore guest emulation.
- Run `node tests/api/browseros-worker-screen.js` for screen protocol regression checks, then benchmark real guest interaction and validate lifecycle and disk consistency. Isolated screen tests are not a full Worker boot test.

## Standalone BrowserOS

The BrowserOS **Performance** panel runs a separate Worker session with a local
ISO, raw disk, or both. The host keeps the display and input adapters. A compiled
WASM module is structured-cloned into the Worker and executed there. It needs
neither a server nor cross-origin isolation. Worker sessions support offline
Canvas 2D display and downloading/restoring full snapshots. Use the same RAM,
disk and ISO for restore. Writes to the disk overlay live in the Worker and
are included in the snapshot. The BrowserOS machine manager has its own
persistence path and continues to use the main-thread constructor.

Worker CPU slices use a local MessageChannel. Balanced and Performance batch
up to 3 and 5 ms respectively, checking time between slices and yielding after
each batch. Input returns the Worker to single slices for 100 ms. Positive
guest idle delays are preserved, and Power saver adds a short delay on busy
slices. These budgets are targets, so an individual WASM call can overrun one.

The benchmark boots the same real-mode VGA/PS2 guest on the original bundled
engine, the updated custom main-thread engine and the updated custom Worker.
Each receives 32 MiB guest RAM and an identical warm-up and sample period.
Display FPS counts changed frames presented by the screen adapter. Input
latency ends at the guest acknowledgement on COM1. UI frame p95 measures
long gaps between host animation frames. Memory reports allocated
WASM linear-memory capacity and excludes browser, JavaScript and GPU allocations.
The optional profiler runs separately because counters alter performance.

To package with GNU binutils, Python 3, and esbuild installed:

```sh
make build/v86.wasm build/v86-fallback.wasm
python3 tools/browseros/package.py input.html output.html
```

For profiling, keep the two builds separate:
```sh
mv build/v86.wasm build/v86-release.wasm
make with-profiler
mv build/v86.wasm build/v86-profile.wasm
mv build/v86-release.wasm build/v86.wasm
python3 tools/browseros/package.py input.html output.html --profiler
```
The input must be the portable BrowserOS 0.24 HTML. The resulting HTML embeds
the binaries and links to the source revision.

The release engine converts four 32-bit SVGA pixels per SIMD operation on
supported browsers. The fallback WASM uses scalar conversion. Both limit
conversion to visible pixels in dirty pages, including partial pages when the
guest pans or flips the display. The portable manager's Maximum CPU mode
uses a 7 ms CPU slice target and allows up to 60 FPS in automatic display
mode. Input temporarily uses the ordinary short slices. Actual frame rate
depends on the guest, available CPU time and framebuffer upload cost.
