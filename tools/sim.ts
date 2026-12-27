#!/usr/bin/env bun
// bun tools/sim.ts [--size WxH | --psp] [--theme pocket|classic|luna|aqua] [--start setup|signed-out] [--do "<steps>"] [--shot out.png]
//
// The applet on PocketJS's simulation host, headless, on one surface:
// `--size` is a touch surface of that many points (default 640x360), `--psp`
// a 480x272 screen with buttons and no touch. The applet is compiled as for
// the 3DS (Pocket Shell's devices/3ds host contract); the steps are
// PocketJS's tools/pocketui-sim.ts runner's (frames, tap, drag, lift, press,
// type, key, hover, click, wheel, shot, texts, cmd, theme). What this adds is
// the companion's services, in process, `lody` on its fixture driver and a
// `store` in memory, and the Tab5's system font, which every device that runs
// the applet has one like. It is baked on the first run (the Noto fonts are
// fetched once).
//
// --theme starts in a theme (as if it were the one kept from last time);
// --start begins where a device without an account does (service/fixture.ts).
import { existsSync, readFileSync, renameSync } from "node:fs";
import { join } from "node:path";
import { buildApplet } from "./build.ts";
import { CACHE, POCKET_SHELL, POCKETJS, ROOT } from "./paths.ts";

const runner = (await import(join(POCKETJS, "tools/pocketui-sim.ts"))) as typeof import("../vendor/pocket-shell/vendor/pocketjs/tools/pocketui-sim.ts");
export const { runSteps } = runner;
export type Sim = import("../vendor/pocket-shell/vendor/pocketjs/tools/pocketui-sim.ts").Sim;
export type SimOptions = import("../vendor/pocket-shell/vendor/pocketjs/tools/pocketui-sim.ts").SimOptions;
export { ROOT };

/** The applet's bundle and pack, compiled as for the 3DS. */
export interface Guest {
  js: string;
  pak: string;
}

/** The applet built for the simulator. */
export async function buildGuest(): Promise<Guest> {
  const built = await buildApplet({ target: join(POCKET_SHELL, "devices/3ds/pocket.host.json"), out: join(CACHE, "sim/lody.pocket"), work: join(CACHE, "sim") });
  return { js: built.js, pak: built.pak };
}

/** The device's font: Pocket Shell's bake for the Tab5, kept by what it is baked from. */
export async function systemFont(): Promise<Uint8Array> {
  const key = Bun.hash([join(POCKET_SHELL, "devices/m5stack/tools/system-font.ts"), ...["contracts/spec/font-pack.ts", "framework/compiler/bake-font-pack.ts"].map((file) => join(POCKETJS, file))].map((file) => readFileSync(file, "utf8")).join("\0")).toString(36);
  const path = join(CACHE, `sim/system-font-${key}.pack`);
  if (!existsSync(path)) {
    const baked = Bun.spawn([process.execPath, join(POCKET_SHELL, "devices/m5stack/tools/system-font.ts"), `${path}.part`], { stdout: "ignore", stderr: "inherit" });
    if (await baked.exited) throw new Error("sim: the system font was not baked");
    renameSync(`${path}.part`, path);
  }
  return new Uint8Array(readFileSync(path));
}

/** Boot a built applet on a touch surface of `size` points, or (null) a PSP's 480x272 screen with buttons and no touch. */
export async function bootSim(guest: Guest, options: SimOptions & { size: [number, number] | null }): Promise<Sim> {
  const { size, ...rest } = options;
  return runner.bootSim(
    size ? { ...guest, viewport: { width: 400, height: 240, rasterDensity: 1, auxiliary: size }, surface: "auxiliary" } : { ...guest, viewport: { width: 480, height: 272, rasterDensity: 1 }, surface: "primary" },
    { systemFont: await systemFont(), ...rest },
  );
}

/** The companion's services for a simulated applet: `lody` on its fixture driver (its clock moves a frame at a time), and a `store` in memory. */
export async function fixtureServices(options: { remembered?: Record<string, unknown>; start?: "setup" | "signed-out" } = {}) {
  const { createBridge } = await import("./bridge.ts");
  const { createLodyService } = await import("../service/service.ts");
  const { createFixtureBackend } = await import("../service/fixture.ts");
  const backend = createFixtureBackend({ now: Date.UTC(2026, 10, 18, 14, 0, 0), start: options.start, machine: options.start ? "AYN Thor" : undefined });
  const service = createLodyService(backend, { now: () => backend.now() });
  const store = new Map<string, string>();
  // what the applet "kept from last time" (app/state.ts): the theme it starts in
  if (options.remembered) store.set("lody.state", JSON.stringify(options.remembered));
  const json = (status: number, value: unknown) => ({ status, headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
  const bridge = createBridge(
    {
      lody: async (request) => {
        const answer = await service.handle({ method: request.method, path: request.url.pathname.replace(/^\/lody/, "") || "/", query: request.url.searchParams, body: request.body });
        return { status: answer.status, headers: answer.headers, body: answer.body };
      },
      store: (request) => {
        const name = request.url.searchParams.get("name") ?? "";
        if (request.url.pathname === "/store/get") return json(200, { value: store.has(name) ? JSON.parse(store.get(name)!) : null });
        if (request.url.pathname === "/store/set") return store.set(name, new TextDecoder().decode(request.body)), json(200, { ok: true });
        return json(404, { error: "no such store call" });
      },
    },
    () => backend.advance(1000 / 60),
  );
  return { bridge, backend, service, close: () => service.close() };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const opt = (name: string) => { const at = argv.indexOf(name); return at >= 0 ? argv[at + 1] : undefined; };
  const started = performance.now();
  const guest = await buildGuest();
  const size = argv.includes("--psp") ? null : ((opt("--size") ?? "640x360").split("x").map(Number) as [number, number]);
  const services = argv.includes("--no-service") ? null : await fixtureServices({ remembered: opt("--theme") ? { theme: opt("--theme") } : undefined, start: opt("--start") as "setup" | "signed-out" | undefined });
  const sim = await bootSim(guest, { size, globals: services ? { __pocketWorkerChannels: services.bridge.channels } : {}, busy: services?.bridge.busy });
  await sim.run(30);
  for (const line of sim.logs()) console.log(line);
  await runSteps(sim, opt("--do") ?? "");
  const shot = opt("--shot");
  if (shot) sim.shot(shot);
  if (argv.includes("--net")) for (const line of services?.bridge.log ?? []) console.log(line);
  console.log(`done in ${Math.round(performance.now() - started)} ms`);
  services?.close();
  process.exit(0);
}
