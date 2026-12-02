import { BrowserOSWorker } from "../../src/browser/browseros-worker-client.js";
import { BOOT_ORDER_CD_FIRST, BOOT_ORDER_HD_FIRST } from "../../src/rtc.js";

const dialog = document.querySelector("#browseros-performance-dialog");
const find = id => dialog.querySelector("#browseros-" + id);
const screen = find("worker-screen");
const status = find("worker-status");
const profile = find("worker-profile");
const file = find("worker-image");
const disk = find("worker-disk");
const restore = find("worker-restore");
const startButton = find("worker-start");
const saveButton = find("worker-save");
const stopButton = find("worker-stop");
const benchmarkButton = find("benchmark");
const table = find("benchmark-results");
const closeButton = find("worker-close");
const memory = find("worker-memory");
const mib = 1024 * 1024;
const assets = { ...globalThis.__BROWSEROS_PORTABLE__.assets };
const modules = new Map();
const workerScript = new TextDecoder().decode(decode("performance/worker.js"));
let workerURL;
let vm;
let busy = false;

function decode(path)
{
    const raw = atob(assets[path]);
    return Uint8Array.from(raw, char => char.charCodeAt(0)).buffer;
}

function compile(engine)
{
    if(!modules.has(engine))
    {
        const prefix = engine === "legacy" ? "vendor/" : "vendor/custom/";
        const pending = Promise.resolve().then(async () => {
            // Keep references to assets even after the VM manager decodes them.
            if(engine === "profile")
                return WebAssembly.compile(decode("performance/v86-profile.wasm"));
            try { return await WebAssembly.compile(decode(prefix + "v86.wasm")); }
            catch(error) {
                return WebAssembly.compile(decode(prefix + "v86-fallback.wasm"));
            }
        }).catch(error => {
            modules.delete(engine);
            throw error;
        });
        modules.set(engine, pending);
    }
    return modules.get(engine);
}

function options(ram)
{
    return {
        bios: { buffer: decode("vendor/seabios.bin") },
        vga_bios: { buffer: decode("vendor/vgabios.bin") },
        memory_size: ram * mib,
        vga_memory_size: 8 * mib,
        fastboot: true,
        disable_speaker: true,
        autostart: false,
    };
}

async function createWorker(config, mode = "custom")
{
    const module = await compile(mode);
    workerURL ||= URL.createObjectURL(new Blob([workerScript], { type: "text/javascript" }));
    const emulator = new BrowserOSWorker(config, screen, { worker_url: workerURL, wasm_module: module, worker_type: "classic" });
    try {
        await emulator.ready;
        return emulator;
    } catch(error) {
        await emulator.destroy();
        throw error;
    }
}

function refresh()
{
    for(const control of [startButton, benchmarkButton, file, disk, restore, memory, profileButton])
        control.disabled = busy || !!vm;
    saveButton.disabled = stopButton.disabled = busy || !vm;
    closeButton.disabled = busy;
}

async function runTask(action)
{
    if(busy) return;
    busy = true;
    refresh();
    try { await action(); }
    catch(error) { status.textContent = error.message || String(error); }
    finally { busy = false; refresh(); }
}

function saveFile(buffer, name)
{
    const url = URL.createObjectURL(new Blob([buffer], { type: "application/octet-stream" }));
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
}

async function closeVM()
{
    const old = vm;
    vm = null;
    await old?.destroy();
    status.textContent = "Ready.";
}

startButton.onclick = () => runTask(async () => {
    const iso = file.files[0], hda = disk.files[0], snapshot = restore.files[0];
    if(!iso && !hda) throw new Error("Choose a bootable ISO or raw disk image.");
    if(hda && (hda.size < 512 || hda.size % 512))
        throw new Error("A raw disk image must contain complete 512-byte sectors.");
    status.textContent = "Starting the CPU Worker…";
    const config = options(Number(memory.value));
    if(iso) config.cdrom = { buffer: iso, async: true, read_cache_bytes: 16 * mib };
    if(hda) config.hda = { buffer: hda, async: true, read_cache_bytes: 16 * mib };
    config.boot_order = iso && !snapshot ? BOOT_ORDER_CD_FIRST : BOOT_ORDER_HD_FIRST;
    vm = await createWorker(config);
    try {
        vm.add_listener("worker-error", error => {
            vm = null;
            status.textContent = error.message;
            refresh();
        });
        await vm.set_profile(profile.value);
        if(snapshot) await vm.restore_state(await snapshot.arrayBuffer());
        await vm.run();
        status.textContent = "Running on the CPU Worker. Click the guest display to capture the keyboard.";
        screen.focus();
    } catch(error) {
        await closeVM();
        throw error;
    }
});

screen.addEventListener("focus", () => vm?.keyboard_set_enabled(true));
screen.addEventListener("blur", () => vm?.keyboard_set_enabled(false));
profile.onchange = () => vm?.set_profile(profile.value).catch(error => status.textContent = error.message);
saveButton.onclick = () => runTask(async () => {
    status.textContent = "Saving Worker session…";
    const snapshot = await vm.save_state();
    saveFile(snapshot, "BrowserOS-worker-session.bin");
    status.textContent = "Session downloaded. Use the same disk, ISO and RAM size to restore it.";
});
stopButton.onclick = () => runTask(closeVM);
closeButton.onclick = () => { if(!busy) runTask(async () => { await closeVM(); dialog.close(); }); };
dialog.addEventListener("cancel", event => {
    event.preventDefault();
    closeButton.click();
});
document.querySelector("#browseros-performance-open").onclick = () => {
    if(document.querySelector("#vm-dialog")?.open || document.querySelector("#engine-dialog")?.open) return;
    dialog.showModal();
};

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function waitForByte(emulator, value, limit)
{
    let listener, timer;
    const result = new Promise((resolve, reject) => {
        listener = byte => { if(byte === value) resolve(performance.now()); };
        timer = setTimeout(() => reject(new Error("Benchmark guest did not respond.")), limit);
        emulator.add_listener("serial0-output-byte", listener);
    });
    return result.finally(() => {
        clearTimeout(timer);
        emulator.remove_listener("serial0-output-byte", listener);
    });
}

function watchFrames(emulator)
{
    const adapter = emulator.screen_adapter;
    const update = adapter.update_buffer;
    let frames = 0;
    let previous = -1;
    adapter.update_buffer = function(layers)
    {
        // The workload changes the top-left pixel with every guest frame.
        const top = layers.find(layer => layer.screen_x === 0 && layer.screen_y === 0);
        if(top)
        {
            const { data, width } = top.image_data;
            const offset = (top.buffer_y * width + top.buffer_x) * 4;
            const color = data[offset] << 16 | data[offset + 1] << 8 | data[offset + 2];
            if(color !== previous) { previous = color; frames++; }
        }
        return update.call(this, layers);
    };
    return () => frames;
}

async function createMain(engine, config)
{
    const module = await compile(engine);
    const ctor = engine === "legacy" ? globalThis.BrowserOSLegacyV86 : globalThis.BrowserOSCustomV86;
    const emulator = new ctor({
        ...config, screen_container: screen,
        wasm_fn: async imports => (await WebAssembly.instantiate(module, imports)).exports,
    });
    try {
        await new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error("Benchmark engine initialization timed out.")), 30000);
            emulator.add_listener("emulator-loaded", () => { clearTimeout(timer); resolve(); });
            emulator.add_listener("download-error", () => { clearTimeout(timer); reject(new Error("Benchmark BIOS load failed.")); });
        });
        const cpu = emulator.v86.cpu;
        if(engine === "custom" && cpu.wm.exports["main_loop_budget_at"])
        {
            cpu.set_jit_config(4, 100000);
            cpu.set_jit_config(5, 1);
        }
        return emulator;
    } catch(error) {
        await emulator.destroy();
        throw error;
    }
}

async function measure(engine)
{
    const config = { ...options(32), disable_keyboard: true, disable_mouse: true };
    const boot = new Uint8Array(1440 * 1024);
    boot.set(new Uint8Array(decode("performance/benchmark-boot.bin")));
    config.fda = { buffer: boot.buffer };
    const worker = engine === "worker" || engine === "profile";
    const emulator = worker ? await createWorker(config, engine === "profile" ? engine : "custom") :
        await createMain(engine, config);
    let animation;
    try {
        const frames = watchFrames(emulator);
        const ready = waitForByte(emulator, 82, 30000);
        await Promise.all([ready, emulator.run()]);
        await sleep(1200);
        let previous = await emulator.get_instruction_counter();
        let instructions = 0;
        const firstFrame = frames();
        const started = performance.now();
        const latencies = [], hostFrames = [];
        let lastPaint = started;
        const recordPaint = now => {
            if(now > lastPaint) hostFrames.push(now - lastPaint);
            lastPaint = Math.max(lastPaint, now);
            animation = requestAnimationFrame(recordPaint);
        };
        animation = requestAnimationFrame(recordPaint);
        for(let sample = 0; sample < 10; sample++)
        {
            await sleep(Math.max(0, started + 500 * (sample + 1) - performance.now()));
            if(document.hidden) throw new Error("Keep BrowserOS visible during the benchmark.");
            const response = waitForByte(emulator, 75, 1500);
            const sent = performance.now();
            emulator.keyboard_send_scancodes([0x1e, 0x9e]);
            latencies.push(await response - sent);
            const next = await emulator.get_instruction_counter();
            instructions += (next - previous) >>> 0;
            previous = next;
        }
        const seconds = (performance.now() - started) / 1000;
        latencies.sort((a, b) => a - b);
        hostFrames.sort((a, b) => a - b);
        const metrics = worker ? await emulator.get_metrics() : { wasm_bytes: emulator.v86.cpu.wasm_memory.buffer.byteLength };
        return {
            mips: instructions / seconds / 1e6,
            fps: (frames() - firstFrame) / seconds,
            median: (latencies[4] + latencies[5]) / 2,
            wasm: metrics.wasm_bytes / mib,
            hostP95: hostFrames[Math.ceil(hostFrames.length * 0.95) - 1] ?? "—",
            rustStats: metrics.rust_stats,
        };
    } finally {
        cancelAnimationFrame(animation);
        await emulator.destroy();
    }
}

function appendResult(label, result)
{
    const row = table.tBodies[0].insertRow();
    for(const value of [label, result.mips, result.fps, result.median, result.wasm, result.hostP95])
        row.insertCell().textContent = typeof value === "number" ? value.toFixed(1) : value;
}

benchmarkButton.onclick = () => runTask(async () => {
    table.tBodies[0].replaceChildren();
    table.hidden = false;
    find("profile-output").hidden = true;
    for(const [label, engine] of [["Original v86", "legacy"], ["Custom v86 · main thread", "custom"],
        ["Custom v86 · Worker", "worker"]])
    {
        status.textContent = "Measuring " + label + "…";
        appendResult(label, await measure(engine));
    }
    status.textContent = "Benchmark complete.";
});

const profileButton = find("profile-run");
if(assets["performance/v86-profile.wasm"])
{
    profileButton.hidden = false;
    profileButton.onclick = () => {
        if(vm) return;
        runTask(async () => {
            status.textContent = "Collecting Rust CPU/JIT counters…";
            const result = await measure("profile");
            find("profile-output").hidden = false;
            find("profile-output").textContent = result.rustStats || "Rust counters unavailable.";
            status.textContent = "Profiling complete.";
        });
    };
}
