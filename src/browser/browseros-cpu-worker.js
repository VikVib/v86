/* global self */
import { V86 } from "../main.js";
import { WorkerScreen } from "./browseros-worker-screen.js";

let emulator = null;
let screen = null;
let loaded = false;
let profile = "balanced";
let last_interaction = -Infinity;
let cpu_budget = 1;
const active_budgets = { balanced: 3, performance: 5 };
const profiles = new Set(["balanced", "performance", "eco"]);
let rpc_queue = Promise.resolve();
const inputs = new Set(["keyboard-code", "mouse-delta", "mouse-absolute", "mouse-click",
    "mouse-wheel", "mouse-pointer-lock", "serial0-input"]);

function report_error(error)
{
    self.postMessage({ type: "fatal", error: String(error && error.stack || error) });
}

self.addEventListener("unhandledrejection", event => {
    report_error(event.reason);
});

function initialize(options)
{
    if(emulator) throw new Error("Worker already initialized");
    screen = new WorkerScreen();
    // All DOM-dependent adapters live on the host. The guest CPU, memory,
    // JIT, hardware timers and disk image access live in this Worker.
    emulator = new V86({
        ...options,
        ...(options.wasm_module && { wasm_fn: async imports =>
            (await WebAssembly.instantiate(options.wasm_module, imports)).exports }),
        autostart: false,
        disable_keyboard: true,
        disable_mouse: true,
        disable_speaker: true,
        screen: {},
        worker_screen_adapter: screen,
    });
    for(const name of ["emulator-started", "emulator-stopped", "mouse-enable",
        "vmware-absolute-mouse", "screen-set-size", "serial0-output-byte", "download-progress"])
    {
        emulator.add_listener(name, value => self.postMessage({ type: "event", name, value }));
    }
    emulator.add_listener("download-error", () => report_error("Guest image download failed"));
    emulator.add_listener("emulator-loaded", () => {
        const cpu = emulator.v86.cpu;
        const run_slice = cpu.main_loop;
        const exports = cpu.wm.exports;
        const run_timed_slice = exports["main_loop_budget_at"];
        const fixed_threshold = Number.isInteger(options.jit_threshold) && options.jit_threshold > 0;
        if(fixed_threshold) cpu.set_jit_config(4, options.jit_threshold);
        else if(run_timed_slice)
        {
            cpu.set_jit_config(4, 100000);
            cpu.set_jit_config(5, 1);
        }

        if(exports["main_loop_budget"]) cpu.main_loop = () => {
            const start = performance.now();
            const interaction = start - last_interaction < 100;
            const limit = active_budgets[profile] || 1;
            const budget = interaction ? 1 : Math.min(cpu_budget, limit);
            // Share the scheduling timestamp with the Rust loop. Device timer
            // and interrupt checks inside each slice keep their original cadence.
            const delay = run_timed_slice ? run_timed_slice(budget, start) :
                budget === 1 ? run_slice() : exports["main_loop_budget"](budget);
            cpu_budget = delay > 0 || interaction ? 1 : Math.min(budget + 0.5, limit);
            return profile === "eco" && delay <= 0 ? 2 : delay;
        };
        loaded = true;
        self.postMessage({ type: "ready" });
    });
}

async function handle_rpc(message)
{
    if(!loaded) throw new Error("Worker emulator is not ready");
    const args = message.args || [];
    let result;
    switch(message.method)
    {
        case "run": await emulator.run(); break;
        case "stop": await emulator.stop(); cpu_budget = 1; break;
        case "restart": emulator.restart(); cpu_budget = 1; break;
        case "get_instruction_counter": result = emulator.get_instruction_counter(); break;
        case "get_metrics": {
            const cpu = emulator.v86.cpu;
            result = {
                instructions: emulator.get_instruction_counter(),
                wasm_bytes: cpu.wasm_memory.buffer.byteLength,
                rust_stats: cpu.wm.exports["profiler_is_enabled"]() ? emulator.get_instruction_stats() : null,
            };
            break;
        }
        case "set_profile":
            if(!profiles.has(args[0])) throw new Error("Unknown CPU scheduling profile");
            profile = args[0];
            cpu_budget = 1;
            break;
        case "save_state":
            // Worker processing is serialized; the CPU cannot mutate state
            // during synchronous snapshot serialization.
            result = await emulator.save_state();
            break;
        case "restore_state":
            await emulator.stop();
            await emulator.restore_state(args[0]);
            cpu_budget = 1;
            break;
        case "destroy":
            await emulator.destroy();
            loaded = false;
            break;
        default: throw new Error("Unsupported Worker method: " + message.method);
    }
    self.postMessage({ type: "reply", id: message.id, result },
        result instanceof ArrayBuffer ? [result] : []);
}

self.addEventListener("message", event => {
    const message = event.data;
    try
    {
        if(message.type === "init") initialize(message.options);
        else if(message.type === "input" && loaded && inputs.has(message.name))
        {
            last_interaction = performance.now();
            emulator.bus.send(message.name, message.value);
        }
        else if(message.type === "frame")
        {
            if(!loaded)
            {
                self.postMessage({ type: "frame", frame: null });
                return;
            }
            const vga = emulator.v86.cpu.devices.vga;
            if(message.full) vga.complete_redraw();
            // The host pulls a frame only after processing the last one,
            // bounding display transfer backlog and memory consumption.
            vga.screen_fill_buffer();
            const { frame, transfer } = screen.take_frame();
            self.postMessage({ type: "frame", frame }, transfer);
        }
        else if(message.type === "rpc")
        {
            rpc_queue = rpc_queue.then(() => handle_rpc(message)).catch(error => {
                self.postMessage({ type: "reply", id: message.id, error: String(error) });
            });
        }
    }
    catch(error)
    {
        report_error(error);
    }
});
