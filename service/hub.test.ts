import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLinked, linkAccount } from "./account.ts";
import type { SyncResponse } from "./protocol.ts";

// Pocket Hub links the module into the package it starts; here nothing serves.
mock.module("@pocketjs/service", () => ({ serve: async () => {} }));
const { default: service } = await import("./hub.ts");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pocket-lody-hub-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("the account of the Hub's service", () => {
  const text = (folder: string) => readFileSync(join(folder, "credentials.json"), "utf8");

  test("follows the computer's sign-in while it has none of its own", () => {
    const computer = join(dir, "computer");
    const account = join(dir, "account");
    linkAccount(account, computer);
    expect(existsSync(join(account, "credentials.json"))).toBe(false);

    mkdirSync(computer);
    writeFileSync(join(computer, "credentials.json"), "theirs");
    linkAccount(account, computer);
    expect(text(account)).toBe("theirs");
    expect(isLinked(account)).toBe(true);

    rmSync(join(computer, "credentials.json"));
    linkAccount(account, computer);
    expect(isLinked(account)).toBe(false);
  });

  test("keeps a sign-in made from a device, and the computer's as it was", () => {
    const computer = join(dir, "computer");
    const account = join(dir, "account");
    mkdirSync(computer);
    writeFileSync(join(computer, "credentials.json"), "theirs");
    linkAccount(account, computer);
    // as the lody package writes it
    writeFileSync(join(account, "credentials.json.tmp"), "ours");
    renameSync(join(account, "credentials.json.tmp"), join(account, "credentials.json"));
    linkAccount(account, computer);
    expect(text(account)).toBe("ours");
    expect(isLinked(account)).toBe(false);
    expect(text(computer)).toBe("theirs");
  });
});

describe("the service of Pocket Hub", () => {
  const start = async () => (typeof service === "function" ? await service({ app: "dev.pocket-nexus.lody", data: dir, log: () => {} }) : service);
  const from = { applet: "dev.pocket-nexus.lody", device: "d" };
  const get = async (running: Awaited<ReturnType<typeof start>>, path: string) => {
    const response = await running.fetch!(new Request(`http://localhost${path}`), from);
    return { status: response.status, body: (await response.json()) as SyncResponse };
  };

  test("answers the applet's requests on sample data", async () => {
    writeFileSync(join(dir, "config.json"), '{"driver":"fixture"}');
    const running = await start();
    const first = await get(running, "/sync?rev=-1");
    expect(first.status).toBe(200);
    expect(first.body.snapshot!.sessions.length).toBeGreaterThan(0);
    const missing = await running.fetch!(new Request("http://localhost/nothing"), from);
    expect(missing.status).toBe(404);
    await running.stop!();
  });

  test("says what is wrong with its config", async () => {
    writeFileSync(join(dir, "config.json"), '{"driver":"cli"}');
    const running = await start();
    const { link } = (await get(running, "/sync?rev=-1")).body.snapshot!;
    expect(link).toMatchObject({ phase: "unavailable", detail: `"driver" in ${join(dir, "config.json")} is "live" or "fixture" here.` });
    await running.stop!();
  });
});
