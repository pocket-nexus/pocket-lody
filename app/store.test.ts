import { describe, expect, test } from "bun:test";
import type { Item } from "../service/protocol.ts";
import { age, duration, groupSessions } from "./format.ts";
import { createFixtureBackend } from "../service/fixture.ts";
import { createLodyService } from "../service/service.ts";
import { createLodyStore, mergeItems, partsOf } from "./store.ts";

const text = (id: string, value: string): Item => ({ k: "text", id, turn: "t", at: 0, text: value });

describe("mergeItems", () => {
  test("changed items replace by id and unchanged ones keep their objects", () => {
    const a = text("a", "one");
    const b = text("b", "two");
    const merged = mergeItems([a, b], [text("b", "two more"), text("c", "three")], ["a", "b", "c"]);
    expect(merged.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(merged[0]).toBe(a);
    expect((merged[1] as { text: string }).text).toBe("two more");
    expect(mergeItems([a, b], [text("b", "two")], ["a", "b"])[1]).toBe(b);
  });
  test("order drops what is gone", () => {
    expect(mergeItems([text("a", "1"), text("b", "2")], [], ["b"]).map((item) => item.id)).toEqual(["b"]);
  });
  test("a page replaces the list", () => {
    expect(mergeItems([text("z", "old")], [text("a", "1")], undefined).map((item) => item.id)).toEqual(["a"]);
  });
});

test("partsOf cuts by UTF-8 bytes and never inside a pair", () => {
  const parts = partsOf("修复测试".repeat(100), 600);
  expect(parts.join("")).toBe("修复测试".repeat(100));
  for (const part of parts) expect(new TextEncoder().encode(part).length).toBeLessThanOrEqual(600);
  expect(partsOf("😀😀😀", 5)).toEqual(["😀", "😀", "😀"]);
  expect(partsOf("")).toEqual([""]);
});

test("ages and durations", () => {
  const now = 1_000_000_000;
  expect([10, 300, 7200, 172800, 86400 * 21].map((s) => age(now - s * 1000, now))).toEqual(["now", "5m", "2h", "2d", "3w"]);
  expect([42_000, 185_000, 4_320_000].map(duration)).toEqual(["42s", "3m 05s", "1h 12m"]);
});

test("groupSessions orders by what needs a person", () => {
  const row = (id: string, state: string, unread = false, at = 0) => ({ id, title: id, state, unread, createdAt: at, updatedAt: at }) as never;
  const groups = groupSessions([row("idle", "idle", false, 1), row("run", "running", false, 2), row("ask", "waiting", false, 3), row("new", "idle", true, 4), row("bad", "failed", false, 5)], "");
  expect(groups.map((g) => [g.id, g.rows.map((r) => r.id)])).toEqual([["waiting", ["bad", "ask"]], ["running", ["run"]], ["unread", ["new"]], ["recent", ["idle"]]]);
  expect(groupSessions([row("alpha", "idle"), row("beta", "idle")], "bet")[0]!.rows.map((r) => r.id)).toEqual(["beta"]);
});

describe("the store beside the service", () => {
  const until = async (what: () => boolean) => {
    for (let at = 0; at < 200 && !what(); at++) await new Promise((r) => setTimeout(r, 5));
    expect(what()).toBe(true);
  };

  test("holds what the service has after changes to rows and to the open transcript", async () => {
    const backend = createFixtureBackend({ now: 1_760_000_000_000 });
    const service = createLodyService(backend);
    const sizes: number[] = [];
    const store = createLodyStore({
      after: (seconds, run) => {
        const timer = setTimeout(run, seconds * 1000);
        return () => clearTimeout(timer);
      },
      async request(path, init) {
        const url = new URL(path, "http://lody");
        const answer = await service.handle({ method: init?.method ?? "GET", path: url.pathname, query: url.searchParams, body: new TextEncoder().encode(init?.body ?? "") });
        if (url.pathname === "/sync") sizes.push(answer.body.length);
        return { status: answer.status, json: JSON.parse(new TextDecoder().decode(answer.body)) };
      },
    });
    const sorted = (rows: readonly { id: string }[]) => [...rows].sort((a, b) => a.id.localeCompare(b.id));
    await until(() => store.snapshot() !== null);
    const kept = store.session("s-long");
    store.open("s-docs");
    await until(() => (store.transcript()?.items.length ?? 0) > 0);

    await store.act("/rename", { session: "s-chat", title: "Lifetimes" });
    await until(() => store.session("s-chat")?.title === "Lifetimes");
    expect(store.session("s-long")).toBe(kept);
    expect(store.snapshot()!.workspaces.length).toBe(2);

    await store.send({ session: "s-docs", text: "again" });
    for (let turn = 0; turn < 12; turn++) {
      backend.advance(800);
      await new Promise((r) => setTimeout(r, 5));
    }
    const want = (await backend.transcript("s-docs"))!;
    await until(() => JSON.stringify(store.transcript()!.items) === JSON.stringify(want.items) && store.transcript()!.state === want.state);
    expect(sorted(store.sessions())).toEqual(sorted((await backend.snapshot()).sessions));
    // after the first two answers none carries the workspace or the transcript again
    expect(Math.max(...sizes.slice(2))).toBeLessThan(sizes[0]! / 3);
    store.stop();
    service.close();
  });
});
