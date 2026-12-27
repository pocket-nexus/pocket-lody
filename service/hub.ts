// pocket-lody/service/hub.ts — the `lody` service of Pocket Hub:
// `https://companion.pocket/lody/…` for an applet on any device of the Hub.
//
//   pocket-hub service install github:pocket-nexus/pocket-lody/service
//
// It runs as long as Hub does and follows the workspace with the runtime of
// the `lody` package it depends on, on the Bun that runs it, so the computer
// needs neither Node nor the Lody app. `<data>/config.json` may say
//
//   { "workspace": "my-team" }     the workspace to open first (id, slug or name)
//   { "driver": "fixture" }        sample data, and no account

import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { type ServiceFactory, serve } from "@pocketjs/service";
import { type LodyBackend, unavailableBackend } from "./backend.ts";
import { createFixtureBackend } from "./fixture.ts";
import { createLiveBackend } from "./live.ts";
import { loadConfig } from "./provider.ts";
import { createLodyService } from "./service.ts";

function backend(data: string, log: (line: string) => void): LodyBackend {
  const { config, error } = loadConfig(data);
  if (error) return unavailableBackend("live", error);
  if (config.driver === "fixture") return createFixtureBackend({ auto: true });
  if (config.driver !== undefined && config.driver !== "live") return unavailableBackend(config.driver, `"driver" in ${join(data, "config.json")} is "live" or "fixture" here.`);
  const dataDir = join(data, "account");
  return createLiveBackend({
    node: process.execPath,
    cli: join(import.meta.dir, "node_modules", "lody", "dist", "index.js"),
    cacheDir: data,
    dataDir,
    signInOf: join(homedir(), ".lody"),
    // what a sign-in from a device registers, next to the computer's own machine
    machineName: `Pocket Hub on ${hostname().replace(/\.local$/, "")}`,
    ...(config.workspace ? { workspace: config.workspace } : {}),
    log,
  });
}

const service: ServiceFactory = ({ data, log }) => {
  const lody = createLodyService(backend(data, log));
  return {
    async fetch(request) {
      const { pathname, searchParams } = new URL(request.url);
      const body = new Uint8Array(await request.arrayBuffer());
      const answer = await lody.handle({ method: request.method, path: pathname, query: searchParams, body, signal: request.signal });
      // 499 is a held request whose asker left; Response has no such status
      return new Response(answer.body as Uint8Array<ArrayBuffer>, { status: answer.status === 499 ? 408 : answer.status, headers: answer.headers });
    },
    stop: () => lody.close(),
  };
};

export default service;
if (import.meta.main) await serve(service);
