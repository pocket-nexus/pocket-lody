// pocket-lody/service/live.ts — persistent live Loro CRDT sync driver.
//
// Keeps ONE long-lived Node worker (`live-worker.mjs`) running against the
// installed `lody` package's LoroDocumentManager + Loro Streams WebSocket +
// local SQLite/Roost store + ephemeral presence.
//
// Compared to `cli.ts` (which cold-spawns Node + WASM for every single read
// and write, taking 12–75s on Android/proot and returning only final text):
//  - Session list & metadata sync in ~120ms and stream live via repo.observeDocs.
//  - Machine online/offline status streams live via ephemeral presence.
//  - Agent configs & local projects come from synced machine Flock docs.
//  - Open transcripts stay subscribed to the live Loro CRDT SessionDocument:
//    real-time streaming text, thoughts, tool calls with output AND unified
//    diffs, plans, notices, turn ends, and interactive permission prompts.
//  - Send, steer, cancel, permission answers, create, archive, rename and read
//    write directly on the open LoroDocumentManager in milliseconds.

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ActionResponse, CreateOptions, Item, Link, MachineRow, MentionRow, SessionRow, SessionState } from "./protocol.ts";
import { Changes, OK, refuse, type BackendCreate, type BackendSend, type BackendSnapshot, type BackendTranscript, type LodyBackend, type MentionQuery } from "./backend.ts";
import { capRows, cleanError, isSignedOutError, mapExportTranscript, mapMachines, mapProjects, mapRoles, mapSessionRow, mapWorkspaces, mentionText, oneLine, projectsOfSessions, sessionState, type TurnItems, type CliAgent, type CliProject, type CliWorkspace } from "./cli-map.ts";
import { isLinked, linkAccount } from "./account.ts";
import { LIVE_WORKER_SOURCE } from "./live-worker-source.ts";
import { qrRows } from "./qr.ts";

type Json = Record<string, unknown>;

export interface LiveConfig {
  /** Node 22.23.4+ / 24.22.1+ binary */
  node: string;
  /** The `lody` CLI entry script (dist/index.js); its directory provides the live CRDT runtime */
  cli: string | string[];
  /** LODY_DATA_DIR when the bridge owns a dedicated account directory */
  dataDir?: string;
  /** Preferred initial workspace (id, slug or name) */
  workspace?: string;
  /** Machine name used when signing in from this device */
  machineName?: string;
  /** Local cache directory (worker script, saved workspace/read marks) */
  cacheDir?: string;
  /** Maximum sessions carried in a snapshot */
  sessionLimit?: number;
  /** A Lody folder whose sign-in `dataDir` uses while it has none of its own (account.ts) */
  signInOf?: string;
  /** Allow /signout even when using the default ~/.lody dataDir */
  allowSignOut?: boolean;
  /** Open a device sign-in URL directly on this device (e.g., Android WebView) */
  openLogin?: (url: string) => Promise<void> | void;
  log?: (line: string) => void;
}

const SESSIONS_MAX = 150;
const ARCHIVED_MAX = 20;
const INITIAL_TURN_LIMIT = 30;
const TURN_STEP = 30;
const RPC_TIMEOUT_MS = 35_000;
const SCRUBBED_ENV = ["LODY_SESSION_ID", "LODY_AGENT_SESSION_ID", "LODY_WORKSPACE_SESSION_ID", "LODY_WORKSPACE_ID", "LODY_AGENT_CONFIG_ID"];

/** Whether `cli` points to a `lody` dist/ directory carrying the live CRDT modules. */
export function supportsLiveDriver(cli: string | string[]): boolean {
  const entry = typeof cli === "string" ? cli : cli[0];
  if (!entry) return false;
  const dir = dirname(entry);
  if (!existsSync(dir)) return false;
  try {
    const files = readdirSync(dir);
    return (
      files.some((f) => f.startsWith("command-runtime-") && f.endsWith(".js")) &&
      files.some((f) => f.startsWith("cli-presence-application-") && f.endsWith(".js")) &&
      files.some((f) => f.startsWith("session-") && f.endsWith(".js"))
    );
  } catch {
    return false;
  }
}

interface SessionStateCache {
  turns: Json[];
  total: number;
  hasMore: boolean;
  limit: number;
  meta?: Json;
  touchedAt: number;
  opened: boolean;
  /** the turns by the ids the worker gives them */
  byId: Map<string, Json>;
}

interface LocalSend {
  item: Extract<Item, { k: "user" }>;
  userTurnId?: string;
  error?: string;
}

export function createLiveBackend(config: LiveConfig): LodyBackend {
  const log = config.log ?? (() => {});
  const changes = new Changes();
  const dataDir = config.dataDir ?? process.env.LODY_DATA_DIR ?? join(homedir(), ".lody");
  const cacheDir = config.cacheDir ?? join(tmpdir(), "pocket-lody-live");
  const statePath = join(cacheDir, "state.json");
  const workerPath = join(cacheDir, "live-worker.mjs");
  // a sign-in that is a link is the computer's, and not this bridge's to end
  const ownAccount = () => Boolean(config.dataDir || config.allowSignOut) && !isLinked(dataDir);
  const entryScript = typeof config.cli === "string" ? config.cli : config.cli[0]!;
  const distDir = dirname(entryScript);

  let closed = false;
  let phase: Link["phase"] = "ready";
  let syncState: Link["sync"] = "syncing";
  let detail: string | undefined;
  let signin: { url?: string; code?: string; qr?: string[]; expiresAt?: number } | undefined;
  let me: { id?: string; name?: string; email?: string; machineId?: string; machineName?: string } = {};
  let workspaces: CliWorkspace[] = [];
  let workspaceId: string | undefined;

  const metas = new Map<string, Json>();
  const patches = new Map<string, { fields: Json; at: number }>();
  const transcripts = new Map<string, SessionStateCache>();
  const mapped: TurnItems = new WeakMap();
  const locals = new Map<string, LocalSend[]>();
  let localSeq = 0;

  let machines: MachineRow[] = [];
  let agents: CliAgent[] = [];
  let projects: CliProject[] = [];
  let roles: MentionRow[] = [];

  let saved: { workspaceId?: string; readAt: Record<string, number> } = { readAt: {} };
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as { workspaceId?: unknown; readAt?: unknown };
    saved = {
      ...(typeof parsed.workspaceId === "string" ? { workspaceId: parsed.workspaceId } : {}),
      readAt: parsed.readAt && typeof parsed.readAt === "object" ? (parsed.readAt as Record<string, number>) : {},
    };
  } catch {}

  function saveState() {
    try {
      mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
      writeFileSync(statePath, JSON.stringify(saved), { mode: 0o600 });
    } catch {}
  }

  /** The sign-in file's text, "" without one. */
  function signInText(): string {
    try {
      if (config.signInOf) linkAccount(dataDir, config.signInOf);
      return readFileSync(join(dataDir, "credentials.json"), "utf8");
    } catch {
      return "";
    }
  }
  let lastSignIn = signInText();

  function readAccountMeta(): boolean {
    try {
      const file = JSON.parse(readFileSync(join(dataDir, "credentials.json"), "utf8")) as {
        user?: { id?: unknown; name?: unknown; email?: unknown };
        machine?: { machineId?: unknown; machineName?: unknown };
      };
      const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
      me = {
        id: str(file.user?.id),
        name: str(file.user?.name),
        email: str(file.user?.email),
        machineId: str(file.machine?.machineId),
        machineName: str(file.machine?.machineName),
      };
      return true;
    } catch {
      me = {};
      return false;
    }
  }

  const buildLink = (): Link => ({
    phase,
    driver: "live",
    ...(phase === "ready" && syncState ? { sync: syncState } : {}),
    ...(config.openLogin ? { canOpenLogin: true } : {}),
    via: me.machineName ?? config.machineName ?? hostname(),
    ...(phase === "ready" && (me.name || me.email) ? { user: { name: me.name ?? me.email!, ...(me.email ? { email: me.email } : {}) } } : {}),
    ...(signin?.url ? { url: signin.url } : {}),
    ...(signin?.code ? { code: signin.code } : {}),
    ...(signin?.qr ? { qr: signin.qr } : {}),
    ...(signin?.expiresAt ? { expiresAt: signin.expiresAt } : {}),
    ...(phase !== "ready" && config.machineName ? { machine: config.machineName } : {}),
    ...(ownAccount() ? { ownAccount: true } : {}),
    ...(detail ? { detail } : {}),
  });

  // --- Worker process lifecycle & NDJSON RPC --------------------------------

  let child: ChildProcess | null = null;
  let workerReady = false;
  let restartTimer: ReturnType<typeof setTimeout> | undefined;
  let restartBackoff = 1000;
  let rpcSeq = 0;
  const pendingRpc = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  let bootPromise: Promise<void> | null = null;
  let activeSessionId: string | null = null;

  function ensureWorkerScript() {
    mkdirSync(cacheDir, { recursive: true, mode: 0o700 });
    const existing = existsSync(workerPath) ? readFileSync(workerPath, "utf8") : "";
    if (existing !== LIVE_WORKER_SOURCE) writeFileSync(workerPath, LIVE_WORKER_SOURCE, { mode: 0o644 });
  }

  function workerEnv(): NodeJS.ProcessEnv {
    const nodeOptions = `${process.env.NODE_OPTIONS ?? ""} --network-family-autoselection-attempt-timeout=5000`.trim();
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      NO_COLOR: "1",
      FORCE_COLOR: "0",
      NODE_OPTIONS: nodeOptions,
      POCKET_LODY_DIST: distDir,
      POCKET_LODY_CACHE: cacheDir,
      ...(config.dataDir ? { LODY_DATA_DIR: config.dataDir } : {}),
    };
    for (const key of SCRUBBED_ENV) delete env[key];
    return env;
  }

  function rpc<T = unknown>(method: string, params: Record<string, unknown> = {}, timeoutMs = RPC_TIMEOUT_MS): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      if (closed) return reject(new Error("The Lody live bridge is shutting down."));
      if (!child || !child.stdin || child.killed) return reject(new Error("The Lody live sync worker is reconnecting."));
      const id = ++rpcSeq;
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        reject(new Error(`Lody live ${method} timed out after ${Math.round(timeoutMs / 1000)}s.`));
      }, timeoutMs);
      pendingRpc.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        child.stdin.write(`${JSON.stringify({ id, method, params })}\n`);
      } catch (error) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  function handleWorkerMessage(msg: Json) {
    // RPC response
    if (typeof msg.id === "number") {
      const pending = pendingRpc.get(msg.id);
      if (!pending) return;
      pendingRpc.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.ok === true) pending.resolve(msg.result);
      else pending.reject(new Error(cleanError(typeof msg.error === "string" ? msg.error : "Lody refused that action.")));
      return;
    }

    const event = typeof msg.event === "string" ? msg.event : "";
    switch (event) {
      case "ready": {
        workerReady = true;
        restartBackoff = 1000;
        void triggerBoot();
        break;
      }
      case "fatal": {
        phase = "unavailable";
        detail = cleanError(typeof msg.error === "string" ? msg.error : "Live sync worker could not start.");
        log(`lody live fatal: ${detail}`);
        changes.snapshot();
        break;
      }
      case "auth": {
        if (msg.signedIn !== true) {
          phase = signin ? "signing-in" : "signed-out";
          detail =
            ownAccount() && config.machineName
              ? `${config.machineName} is not signed in to Lody. Sign in to see your sessions.`
              : "This bridge is not signed in to Lody. Sign in here to connect your workspace.";
          workspaces = [];
          workspaceId = undefined;
          metas.clear();
          transcripts.clear();
          changes.snapshot();
          return;
        }
        const user = msg.user as { id?: string; name?: string; email?: string } | undefined;
        const machine = msg.machine as { id?: string; name?: string } | undefined;
        if (user) me = { ...me, id: user.id ?? me.id, name: user.name ?? me.name, email: user.email ?? me.email };
        if (machine) me = { ...me, machineId: machine.id ?? me.machineId, machineName: machine.name ?? me.machineName };
        workspaces = mapWorkspaces({ workspaces: msg.workspaces });
        phase = "ready";
        detail = undefined;
        signin = undefined;
        changes.snapshot();
        break;
      }
      case "sync": {
        const st = msg.state;
        if (st === "live" || st === "syncing" || st === "cached" || st === "reconnecting") syncState = st;
        if (typeof msg.workspaceId === "string" && msg.workspaceId) workspaceId = msg.workspaceId;
        changes.snapshot();
        break;
      }
      case "sessions": {
        if (typeof msg.workspaceId === "string" && msg.workspaceId) workspaceId = msg.workspaceId;
        const list = Array.isArray(msg.sessions) ? (msg.sessions as Json[]) : [];
        const fresh = new Map<string, Json>();
        for (const entry of list) if (entry && typeof entry.id === "string") fresh.set(entry.id, entry);
        for (const [id, patch] of patches) {
          const entry = fresh.get(id);
          const landed = entry !== undefined && Object.entries(patch.fields).every(([k, v]) => (entry[k] ?? false) === v);
          if (!entry || landed || Date.now() - patch.at > 30_000) patches.delete(id);
          else Object.assign(entry, patch.fields);
        }
        for (const [id, meta] of metas) {
          if (meta.provisional === true && !fresh.has(id) && Date.now() - Number(meta.lastMessageAt ?? 0) < 90_000) {
            fresh.set(id, meta);
          }
        }
        metas.clear();
        for (const [id, meta] of fresh) metas.set(id, meta);
        changes.snapshot();
        break;
      }
      case "catalog": {
        const mapped = mapMachines({ machines: msg.machines }, { userId: me.id, machineId: me.machineId });
        machines = mapped.machines;
        agents = mapped.agents;
        projects = mapProjects({ projects: msg.projects });
        roles = mapRoles({ roles: msg.roles });
        changes.snapshot();
        for (const id of transcripts.keys()) changes.session(id);
        break;
      }
      case "transcript": {
        const sid = typeof msg.sessionId === "string" ? msg.sessionId : "";
        if (!sid) return;
        // The worker sends the turns that changed, and the ids of all of them.
        const known = transcripts.get(sid)?.byId;
        const changed = new Map(Array.isArray(msg.changed) ? (msg.changed as [string, Json][]) : []);
        const byId = new Map<string, Json>();
        for (const id of Array.isArray(msg.ids) ? (msg.ids as string[]) : []) {
          const turn = changed.get(id) ?? known?.get(id);
          if (turn) byId.set(id, turn);
        }
        const turns = [...byId.values()];
        const total = typeof msg.total === "number" ? msg.total : turns.length;
        const hasMore = msg.hasMore === true;
        const meta = msg.meta && typeof msg.meta === "object" ? (msg.meta as Json) : undefined;
        if (meta && typeof meta.id === "string") metas.set(sid, { ...metas.get(sid), ...meta });
        const prev = transcripts.get(sid);
        transcripts.set(sid, {
          turns,
          total,
          hasMore,
          limit: prev?.limit ?? INITIAL_TURN_LIMIT,
          meta: meta ?? prev?.meta,
          touchedAt: Date.now(),
          opened: true,
          byId,
        });
        settleLocals(sid, turns);
        changes.session(sid);
        changes.snapshot();
        break;
      }
      case "closed": {
        // The worker follows a few sessions at a time; this one is asked for again when it is shown.
        if (typeof msg.sessionId === "string") transcripts.delete(msg.sessionId);
        break;
      }
      case "signin": {
        if (msg.phase === "pending") {
          const url = typeof msg.url === "string" ? msg.url : undefined;
          const code = typeof msg.code === "string" ? msg.code : undefined;
          const expiresAt = typeof msg.expiresAt === "number" ? msg.expiresAt : undefined;
          signin = { ...(url ? { url } : {}), ...(code ? { code } : {}), ...(url ? { qr: qrRows(url) } : {}), ...(expiresAt ? { expiresAt } : {}) };
          phase = "signing-in";
          detail = undefined;
          changes.snapshot();
        } else if (msg.phase === "completed") {
          signin = undefined;
          lastSignIn = signInText();
          readAccountMeta();
          changes.snapshot();
        } else if (msg.phase === "failed") {
          signin = undefined;
          phase = "signed-out";
          detail = cleanError(typeof msg.error === "string" ? msg.error : "Sign-in did not complete.");
          changes.snapshot();
        }
        break;
      }
    }
  }

  function settleLocals(sessionId: string, turns: Json[]) {
    const mine = locals.get(sessionId);
    if (!mine) return;
    const present = new Set(turns.map((t) => String(t.id ?? t.turnId ?? "")));
    const remaining = mine.filter((entry) => !(entry.userTurnId && present.has(entry.userTurnId)));
    if (remaining.length) locals.set(sessionId, remaining);
    else locals.delete(sessionId);
  }

  function spawnWorker() {
    if (closed) return;
    if (!existsSync(config.node)) {
      phase = "unavailable";
      detail = `Node is not at ${config.node}.`;
      changes.snapshot();
      return;
    }
    try {
      ensureWorkerScript();
    } catch (error) {
      phase = "unavailable";
      detail = `Could not prepare Lody live worker: ${(error as Error).message}`;
      changes.snapshot();
      return;
    }

    workerReady = false;
    const proc = spawn(config.node, [workerPath], { env: workerEnv(), stdio: ["pipe", "pipe", "pipe"] });
    child = proc;
    log(`lody live: worker spawned (pid ${proc.pid})`);

    // One message a line; a session of long turns is many megabytes in one.
    let parts: string[] = [];
    proc.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
      const lines = chunk.split("\n");
      parts.push(lines[0]!);
      for (let at = 1; at < lines.length; at++) {
        const line = parts.join("");
        parts = [lines[at]!];
        if (!line.startsWith("{")) continue;
        let message: Json;
        try {
          message = JSON.parse(line) as Json;
        } catch {
          log(`lody live: a message of ${line.length} bytes could not be read`);
          continue;
        }
        handleWorkerMessage(message);
      }
    });

    let stderrBuf = "";
    proc.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
      stderrBuf += chunk;
      for (let nl = stderrBuf.indexOf("\n"); nl >= 0; nl = stderrBuf.indexOf("\n")) {
        const line = stderrBuf.slice(0, nl).trim();
        stderrBuf = stderrBuf.slice(nl + 1);
        if (line && line.includes("[pocket-lody-live]")) log(line);
      }
      if (stderrBuf.length > 16384) stderrBuf = stderrBuf.slice(-4096);
    });

    const onExit = (code: number | null) => {
      if (child !== proc) return;
      child = null;
      workerReady = false;
      for (const [id, pending] of pendingRpc) {
        clearTimeout(pending.timer);
        pending.reject(new Error("The Lody live sync worker restarted."));
        pendingRpc.delete(id);
      }
      if (closed) return;
      log(`lody live: worker exited (${code ?? "signal"}), restarting in ${restartBackoff}ms`);
      if (phase === "ready") {
        syncState = "reconnecting";
        changes.snapshot();
      }
      restartTimer = setTimeout(() => {
        restartTimer = undefined;
        spawnWorker();
      }, restartBackoff);
      restartBackoff = Math.min(15_000, restartBackoff * 2);
    };

    proc.on("close", onExit);
    proc.on("error", () => onExit(1));
  }

  let lastBootAttempt = 0;
  function triggerBoot(): Promise<void> {
    if (bootPromise) return bootPromise;
    lastBootAttempt = Date.now();
    readAccountMeta();
    const preferred = saved.workspaceId ?? config.workspace;
    bootPromise = (async () => {
      try {
        const res = await rpc<{ signedIn?: boolean; workspaceId?: string }>("boot", { ...(preferred ? { workspace: preferred } : {}) }, 45_000);
        if (res?.signedIn && res.workspaceId) {
          workspaceId = res.workspaceId;
          if (activeSessionId) {
            const held = transcripts.get(activeSessionId);
            void rpc("openSession", { sessionId: activeSessionId, limit: held?.limit ?? INITIAL_TURN_LIMIT }).catch(() => {});
          }
        }
      } catch (error) {
        const reason = cleanError((error as Error).message);
        if (isSignedOutError(reason)) {
          phase = "signed-out";
          detail = reason;
        } else {
          phase = "unavailable";
          detail = `Could not connect to Lody: ${reason}`;
        }
        changes.snapshot();
      } finally {
        bootPromise = null;
      }
    })();
    return bootPromise;
  }

  // Follow a sign-in, sign-out or change of account made outside, and recover when the network returns
  const credWatch = setInterval(() => {
    if (closed || !workerReady) return;
    const signIn = signInText();
    if (signIn !== lastSignIn && !bootPromise) {
      lastSignIn = signIn;
      log("lody live: the account's sign-in changed, connecting");
      void triggerBoot();
      return;
    }
    if (phase === "unavailable" && !bootPromise && Date.now() - lastBootAttempt > 10_000) {
      void triggerBoot();
    } else if (phase === "ready" && (syncState === "cached" || syncState === "reconnecting") && Date.now() - lastBootAttempt > 15_000) {
      lastBootAttempt = Date.now();
      void rpc("refresh").catch(() => {});
    }
  }, 2000);
  (credWatch as { unref?: () => void }).unref?.();

  // Start immediately!
  readAccountMeta();
  spawnWorker();

  // --- Helpers for snapshot & transcript projection -------------------------

  function previewOf(sessionId: string): string | undefined {
    const cached = transcripts.get(sessionId);
    if (!cached?.turns.length) return undefined;
    for (let i = cached.turns.length - 1; i >= 0; i--) {
      const turn = cached.turns[i]!;
      const parts = Array.isArray(turn.items) ? (turn.items as Json[]) : [];
      for (let j = parts.length - 1; j >= 0; j--) {
        const part = parts[j];
        if (part?.type === "text" && typeof part.text === "string" && part.text.trim()) {
          return oneLine(part.text);
        }
      }
    }
    return undefined;
  }

  function rowOf(meta: Json): SessionRow | undefined {
    const id = typeof meta.id === "string" ? meta.id : "";
    if (!id) return undefined;
    const preview = previewOf(id);
    const cached = transcripts.get(id);
    const row = mapSessionRow(meta, {
      userId: me.id,
      readAt: saved.readAt[id],
      ...(preview ? { preview } : {}),
      projectName: (local) => projects.find((p) => p.id === `local:${local}`)?.name,
    });
    if (!row) return undefined;
    // Live CRDT turns are the source of truth for waiting permissions when open
    if (cached) {
      const items = projectItems(id, cached, meta);
      if (items.some((item) => item.k === "ask" && item.outcome === undefined)) {
        return { ...row, state: "waiting" };
      }
    }
    return row;
  }

  function projectItems(sessionId: string, cached: SessionStateCache, meta: Json | undefined): Item[] {
    const baseState = meta ? sessionState(meta, undefined, Date.now()) : "idle";
    const lastTurn = cached.turns[cached.turns.length - 1];
    const lastUnfinished = lastTurn?.role === "assistant" && lastTurn?.finished === false;
    const busy = lastUnfinished || baseState === "running" || baseState === "starting" || baseState === "waiting";
    const items = mapExportTranscript(
      { turns: cached.turns },
      {
        userId: me.id,
        userName: me.name,
        ownerId: typeof meta?.userId === "string" ? meta.userId : undefined,
        busy,
      },
      mapped,
    );
    const mine = locals.get(sessionId) ?? [];
    for (const local of mine) {
      items.push(local.item);
      if (local.error) items.push({ k: "notice", id: `${local.item.id}:error`, turn: local.item.turn, at: local.item.at, tone: "error", text: local.error });
    }
    return items;
  }

  // --- LodyBackend implementation -------------------------------------------

  let firstSnapshot = true;

  return {
    driver: "live",

    async snapshot(): Promise<BackendSnapshot> {
      if (firstSnapshot) {
        firstSnapshot = false;
        // Wait briefly for initial boot/SQLite load so the first paint has sessions immediately
        const waitStart = Date.now();
        while (!closed && metas.size === 0 && phase === "ready" && Date.now() - waitStart < 4000) {
          await new Promise((r) => setTimeout(r, 80));
        }
      } else if (phase === "unavailable" && workerReady && !bootPromise && Date.now() - lastBootAttempt > 4000) {
        void triggerBoot();
      }
      if (phase !== "ready") {
        return { link: buildLink(), workspaces: [], machines: [], sessions: [] };
      }
      const rows: SessionRow[] = [];
      for (const meta of metas.values()) {
        const row = rowOf(meta);
        if (row) rows.push(row);
      }
      return {
        link: buildLink(),
        workspaces: workspaces.map(({ id, name, locked }) => ({ id, name, ...(locked ? { locked } : {}) })),
        ...(workspaceId ? { workspaceId } : {}),
        machines,
        sessions: capRows(rows, config.sessionLimit ?? SESSIONS_MAX, ARCHIVED_MAX),
      };
    },

    async transcript(sessionId: string): Promise<BackendTranscript | null> {
      if (phase !== "ready") return null;
      const meta = metas.get(sessionId);
      if (!meta && !transcripts.has(sessionId)) return null;
      activeSessionId = sessionId;
      let cached = transcripts.get(sessionId);
      if (!cached) {
        cached = { turns: [], total: 0, hasMore: false, limit: INITIAL_TURN_LIMIT, meta, touchedAt: Date.now(), opened: false, byId: new Map() };
        transcripts.set(sessionId, cached);
        // Trigger live CRDT doc open & subscribe in worker!
        void rpc("openSession", { sessionId, limit: cached.limit, whole: true }).catch((error) => {
          log(`lody live openSession(${sessionId}): ${(error as Error).message}`);
        });
        // Wait up to 4s for first cached/synced payload so opening a session jumps straight to its transcript
        const start = Date.now();
        while (!closed && !transcripts.get(sessionId)?.opened && Date.now() - start < 4000) {
          await new Promise((r) => setTimeout(r, 50));
        }
        cached = transcripts.get(sessionId) ?? cached;
      } else {
        cached.touchedAt = Date.now();
      }

      const items = projectItems(sessionId, cached, meta ?? cached.meta);
      const pendingAsk = items.some((item) => item.k === "ask" && item.outcome === undefined);
      const lastTurn = cached.turns[cached.turns.length - 1];
      const lastUnfinished = lastTurn?.role === "assistant" && lastTurn?.finished === false;
      const baseState = meta ? sessionState(meta, undefined, Date.now()) : "idle";
      const state: SessionState = pendingAsk
        ? "waiting"
        : lastUnfinished
          ? "running"
          : locals.has(sessionId) && baseState === "idle"
            ? "starting"
            : baseState;
      const machineId = typeof meta?.machineId === "string" ? meta.machineId : undefined;
      const machine = machineId ? machines.find((m) => m.id === machineId) : undefined;
      const offline = machine !== undefined && !machine.online;
      const working = state === "running" || state === "starting" || state === "waiting";
      const activeTurn = lastUnfinished ? String(lastTurn.id ?? lastTurn.turnId ?? "") || undefined : undefined;

      return {
        state,
        can: {
          send: !offline && meta?.isArchived !== true,
          cancel: working,
          answer: pendingAsk,
        },
        ...(activeTurn ? { activeTurn } : {}),
        items,
        complete: !cached.hasMore,
      };
    },

    async older(sessionId: string): Promise<boolean> {
      const cached = transcripts.get(sessionId);
      if (!cached || !cached.hasMore) return false;
      const nextLimit = cached.limit + TURN_STEP;
      cached.limit = nextLimit;
      try {
        await rpc("openSession", { sessionId, limit: nextLimit });
        return true;
      } catch {
        return false;
      }
    },

    async send(request: BackendSend): Promise<ActionResponse> {
      if (phase !== "ready") return refuse("Sign in to Lody before sending a message.");
      const text = mentionText(request.text, request.mentions, {
        workspaceId,
        sessionTitle: (id) => {
          const t = metas.get(id)?.title;
          return typeof t === "string" ? t : undefined;
        },
        roleName: (id) => roles.find((r) => r.id === id)?.label,
      });
      const localId = `local:${Date.now()}:${++localSeq}`;
      const local: LocalSend = {
        item: {
          k: "user",
          id: localId,
          turn: localId,
          at: Date.now(),
          text: request.text,
          ...(me.name ? { author: me.name } : {}),
          mine: true,
          delivery: "sending",
        },
      };
      const list = locals.get(request.session) ?? [];
      list.push(local);
      locals.set(request.session, list);
      changes.session(request.session);

      try {
        const res = await rpc<{ ok: boolean; userTurnId?: string }>("send", {
          sessionId: request.session,
          text,
          ...(request.steer ? { steer: true } : {}),
        });
        local.userTurnId = res?.userTurnId;
        local.item = { ...local.item, delivery: undefined };
        const cached = transcripts.get(request.session);
        if (cached) settleLocals(request.session, cached.turns);
        changes.session(request.session);
        return OK;
      } catch (error) {
        const why = cleanError((error as Error).message);
        local.item = { ...local.item, delivery: "failed" };
        local.error = why;
        changes.session(request.session);
        return refuse(why);
      }
    },

    async create(request: BackendCreate): Promise<ActionResponse> {
      if (phase !== "ready") return refuse("Sign in to Lody before starting a session.");
      try {
        const res = await rpc<{ ok: boolean; sessionId?: string }>("create", {
          machine: request.machine,
          agent: request.agent,
          ...(request.project ? { project: request.project } : {}),
          ...(request.branch ? { branch: request.branch } : {}),
          ...(request.worktree ? { worktree: true } : {}),
          ...(request.title ? { title: request.title } : {}),
          text: request.text,
        });
        const sessionId = res?.sessionId;
        if (sessionId) {
          const now = Date.now();
          if (!metas.has(sessionId)) {
            metas.set(sessionId, {
              id: sessionId,
              title: request.title || oneLine(request.text, 60) || "New session",
              machineId: request.machine,
              userId: me.id,
              createdAt: now,
              lastMessageAt: now,
              status: { type: "initializing" },
              provisional: true,
            });
          }
          changes.snapshot();
        }
        return { ok: true, ...(sessionId ? { session: sessionId } : {}) };
      } catch (error) {
        return refuse(cleanError((error as Error).message));
      }
    },

    async cancel(sessionId: string): Promise<ActionResponse> {
      if (phase !== "ready") return refuse("Sign in to Lody first.");
      try {
        await rpc("cancel", { sessionId });
        return OK;
      } catch (error) {
        return refuse(cleanError((error as Error).message));
      }
    },

    async answer(request): Promise<ActionResponse> {
      if (phase !== "ready") return refuse("Sign in to Lody first.");
      try {
        const res = await rpc<{ ok: boolean; error?: string }>("answer", {
          sessionId: request.session,
          requestId: request.requestId,
          option: request.option,
          ...(request.text ? { text: request.text } : {}),
        });
        return res?.ok ? OK : refuse(res?.error || "That permission request could not be answered.");
      } catch (error) {
        return refuse(cleanError((error as Error).message));
      }
    },

    async archive(sessionId: string, archived: boolean): Promise<ActionResponse> {
      if (phase !== "ready") return refuse("Sign in to Lody first.");
      const prev = metas.get(sessionId);
      const prevArchived = prev?.isArchived;
      if (prev) prev.isArchived = archived;
      patches.set(sessionId, { fields: { isArchived: archived }, at: Date.now() });
      changes.snapshot();
      try {
        await rpc("archive", { sessionId, archived });
        return OK;
      } catch (error) {
        if (prev) prev.isArchived = prevArchived;
        patches.delete(sessionId);
        changes.snapshot();
        return refuse(cleanError((error as Error).message));
      }
    },

    async rename(sessionId: string, title: string): Promise<ActionResponse> {
      if (phase !== "ready") return refuse("Sign in to Lody first.");
      const prev = metas.get(sessionId);
      const prevTitle = prev?.title;
      if (prev) prev.title = title;
      patches.set(sessionId, { fields: { title }, at: Date.now() });
      changes.snapshot();
      try {
        await rpc("rename", { sessionId, title });
        return OK;
      } catch (error) {
        if (prev) prev.title = prevTitle;
        patches.delete(sessionId);
        changes.snapshot();
        return refuse(cleanError((error as Error).message));
      }
    },

    async read(sessionId: string): Promise<ActionResponse> {
      const now = Date.now();
      saved.readAt[sessionId] = now;
      saveState();
      const meta = metas.get(sessionId);
      if (meta) meta.lastReadAt = now;
      changes.snapshot();
      void rpc("read", { sessionId }).catch(() => {});
      return OK;
    },

    async mentions(query: MentionQuery): Promise<MentionRow[]> {
      if (query.kind === "file") return [];
      return roles;
    },

    async options(machineId?: string): Promise<CreateOptions> {
      const seen = new Map<string, CliProject>();
      for (const p of [...projects, ...projectsOfSessions(metas.values())]) {
        if (!seen.has(p.id)) seen.set(p.id, p);
      }
      const filteredAgents = machineId ? agents.filter((a) => !a.machineId || a.machineId === machineId) : agents;
      const filteredProjects: CreateOptions["projects"] = [
        { id: "chat", name: "Plain chat (no project)", kind: "chat" },
        ...[...seen.values()].filter((p) => !machineId || !p.machineId || p.machineId === machineId),
      ];
      return { machines, agents: filteredAgents, projects: filteredProjects };
    },

    async workspace(id: string): Promise<ActionResponse> {
      if (phase !== "ready") return refuse("Sign in to Lody first.");
      if (id === workspaceId) return OK;
      const found = workspaces.find((w) => w.id === id);
      if (!found) return refuse("That workspace is not on this account.");
      if (found.locked) return refuse("End-to-end encrypted workspaces cannot be opened here yet.");
      try {
        saved.workspaceId = id;
        saveState();
        metas.clear();
        transcripts.clear();
        locals.clear();
        activeSessionId = null;
        await rpc("switchWorkspace", { workspaceId: id }, 45_000);
        return OK;
      } catch (error) {
        return refuse(cleanError((error as Error).message));
      }
    },

    async signin(): Promise<ActionResponse> {
      if (phase === "ready") return OK;
      try {
        const res = await rpc<{ url?: string; code?: string; expiresAt?: number }>("signin", {
          machineName: config.machineName ?? hostname(),
        });
        if (res?.url) {
          signin = { url: res.url, code: res.code, qr: qrRows(res.url), expiresAt: res.expiresAt };
          phase = "signing-in";
          detail = undefined;
          changes.snapshot();
        }
        return OK;
      } catch (error) {
        return refuse(cleanError((error as Error).message));
      }
    },

    async openLogin(): Promise<ActionResponse> {
      if (!config.openLogin) return refuse("This device cannot open a sign-in browser directly.");
      if (!signin?.url) {
        const started = await this.signin();
        if (!started.ok) return started;
      }
      if (!signin?.url) return refuse("No sign-in link is ready yet; try again.");
      try {
        await config.openLogin(signin.url);
        return OK;
      } catch (error) {
        return refuse(cleanError((error as Error).message));
      }
    },

    async signout(): Promise<ActionResponse> {
      if (phase === "signing-in") {
        signin = undefined;
        phase = "signed-out";
        changes.snapshot();
        void rpc("cancelSignin").catch(() => {});
        return OK;
      }
      if (!ownAccount()) return refuse("Sign out from Lody on the computer that holds this account.");
      try {
        await rpc("signout", { clearCredentials: true });
        lastSignIn = ""; // the computer's, if it has one, is news again
        return OK;
      } catch (error) {
        return refuse(cleanError((error as Error).message));
      }
    },

    subscribe: changes.subscribe,

    close() {
      if (closed) return;
      closed = true;
      clearInterval(credWatch);
      if (restartTimer) clearTimeout(restartTimer);
      for (const [id, pending] of pendingRpc) {
        clearTimeout(pending.timer);
        pending.reject(new Error("The bridge closed."));
        pendingRpc.delete(id);
      }
      if (child) {
        try {
          child.stdin?.write(`${JSON.stringify({ id: ++rpcSeq, method: "shutdown", params: {} })}\n`);
          child.stdin?.end();
        } catch {}
        const proc = child;
        setTimeout(() => {
          try { proc.kill("SIGTERM"); } catch {}
        }, 300).unref?.();
        child = null;
      }
      changes.clear();
    },
  };
}
