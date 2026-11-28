// The Lody reader, as a standalone Ducter plugin (ported from the in-tree reader, D655).
//
// Lody keeps its sessions on its own service, not in a local file, and its workspaces may be
// end-to-end encrypted. So the reader runs the person's own `lody` CLI, already signed in on this
// computer:
//
//   lody workspace list --json                      which workspaces this login can read
//   lody session list --workspace <w> --all --json  the sessions, paging by nextCursor
//   lody session show <id> --json                   the binding the list didn't carry
//   lody session history <id> --all --jsonl         the visible transcript
//
// It prints `ducter-import/1` records on standard output: one source, one thread per session,
// visible user and assistant words, attachment counts as skipped, and one end. Tool calls,
// thinking, plans, system messages and unfinished (streaming) replies never become words. A
// workspace this computer may not read because it is encrypted is skipped; the readable ones
// still come in. A signed-out or absent CLI prints no stream at all and says so on stderr.
//
// The command is `lody` on PATH; `DUCTER_LODY_BIN` names another binary for tests. The real
// binary is never run by this file's tests.
import { execFile } from "node:child_process";

const IMPORT_FORMAT = "ducter-import/1";
const LODY_BIN = "lody";
/** An encrypted workspace's CLI refusal, verbatim. */
const LODY_ENCRYPTED = "Update the owner machine to access encrypted Roost history.";
/** The CLI when there is no stored login, and when the stored one was revoked. */
const SIGNED_OUT = [/not logged in/i, /login again/i, /invalid or expired/i, /unauthorized/i];
const MAX_PAGES = 200;

interface LodyResult {
  /** The process's exit code; -1 when it could not start (ENOENT and friends). */
  code: number;
  stdout: string;
  stderr: string;
  /** The OS error's code when it could not start. */
  spawnError?: string;
}

/** Runs `lody` with these arguments. */
type LodyExec = (args: string[]) => Promise<LodyResult>;

interface LodyWorkspace {
  id: string;
  name: string;
  slug?: string;
}

interface LodyDetect {
  present: boolean;
  signedIn: boolean;
  signedOut?: boolean;
  workspaces: LodyWorkspace[];
  error?: string;
}

interface LodySession {
  id: string;
  title?: string;
  createdAt?: string;
  updatedAt?: string;
  isArchived?: boolean;
  repoFullName?: string;
  project?: { kind?: string; repoFullName?: string; githubRepoFullName?: string; branch?: string };
  branchName?: string;
  baseBranch?: string;
  agentType?: string;
  cliType?: string;
  lastModel?: { modelId?: string; name?: string };
  lastMessageAt?: number;
}

interface LodyHistoryEntry {
  id?: string;
  role?: string;
  timestamp?: string;
  items?: { type?: string; text?: string }[];
  finished?: boolean;
  status?: string;
  streaming?: boolean;
  endedAt?: number;
}

interface LodyWorkspaceRead {
  slug: string;
  name: string;
  state: "ready" | "needs_authorization" | "failed";
  sessions: number;
  error?: string;
}

interface LodyRead {
  present: boolean;
  signedIn: boolean;
  signedOut?: boolean;
  /** Why the CLI refused, when it was not a plain signed-out login. */
  error?: string;
  stream: string;
  total: number;
  waiting: string[];
  workspaces: LodyWorkspaceRead[];
  threads: number;
  messages: number;
  skipped: number;
}

const trimmed = (s: string) => s.replace(/\s+/g, " ").trim();
const isSignedOut = (s: string) => SIGNED_OUT.some((re) => re.test(s));

function parseJson<T>(text: string): T | undefined {
  try {
    return JSON.parse(text) as T;
  } catch {
    return undefined;
  }
}

/** The default runner: one `lody` process, a timeout, no shell, the person's own environment. */
function lodyRunner(opts: { bin?: string; timeoutMs?: number; maxBytes?: number } = {}): LodyExec {
  const bin = opts.bin ?? process.env.DUCTER_LODY_BIN ?? LODY_BIN;
  return (args) =>
    new Promise((resolve) => {
      execFile(
        bin,
        args,
        {
          timeout: opts.timeoutMs ?? 180_000,
          maxBuffer: opts.maxBytes ?? 512 * 1024 * 1024,
          env: process.env,
          encoding: "utf8",
        },
        (err, stdout, stderr) => {
          const e = err as { code?: number | string; killed?: boolean } | null;
          const code = e ? (typeof e.code === "number" ? e.code : e.killed ? -2 : -1) : 0;
          resolve({
            code,
            stdout: stdout ?? "",
            stderr: stderr ?? "",
            ...(e && typeof e.code === "string" ? { spawnError: e.code } : {}),
          });
        },
      );
    });
}

/** Reads what is there without reading a conversation: `lody` on PATH, signed in or not. */
async function detectLody(run: LodyExec): Promise<LodyDetect> {
  const r = await run(["workspace", "list", "--json"]);
  if (r.spawnError === "ENOENT" || (r.code === -1 && /not found/i.test(r.stderr))) {
    return { present: false, signedIn: false, workspaces: [] };
  }
  const body = parseJson<{ ok?: boolean; workspaces?: unknown; error?: string }>(r.stdout);
  if (r.code !== 0 || body?.ok === false) {
    const why = trimmed(typeof body?.error === "string" ? body.error : (r.stderr ?? ""));
    return {
      present: true,
      signedIn: false,
      ...(isSignedOut(why) ? { signedOut: true } : {}),
      workspaces: [],
      ...(why ? { error: why } : {}),
    };
  }
  const list = Array.isArray(body?.workspaces) ? body.workspaces : [];
  const workspaces = list
    .map((w): LodyWorkspace | undefined => {
      const o = (w && typeof w === "object" ? w : {}) as Record<string, unknown>;
      const id = typeof o.id === "string" ? o.id.trim() : "";
      const name = typeof o.name === "string" ? o.name.trim() : "";
      const slug = typeof o.slug === "string" ? o.slug.trim() : "";
      return id || slug ? { id: id || slug, name: name || slug || id, ...(slug ? { slug } : {}) } : undefined;
    })
    .filter((w): w is LodyWorkspace => !!w);
  return { present: true, signedIn: true, workspaces };
}

const iso = (ms: number) => new Date(ms).toISOString();

function repoOf(s: LodySession): string | undefined {
  const p = s.project;
  const r = s.repoFullName ?? p?.repoFullName ?? p?.githubRepoFullName;
  return typeof r === "string" && r.trim() ? r.trim() : undefined;
}

function agentOf(s: LodySession): string | undefined {
  const a = s.agentType ?? s.cliType;
  return typeof a === "string" && a.trim() ? a.trim() : undefined;
}

function modelOf(s: LodySession): string | undefined {
  const model = s.lastModel;
  const m = model && typeof model === "object" ? (model.name ?? model.modelId) : undefined;
  return typeof m === "string" && m.trim() ? m.trim() : undefined;
}

/**
 * Lists one workspace's sessions, a page at a time (`items`/`sessions`, `hasMore`, `nextCursor`).
 * Returns the refusal as a state instead of throwing, so one encrypted workspace never stops the
 * others.
 */
async function listSessions(
  run: LodyExec,
  w: LodyWorkspace,
): Promise<{ sessions: LodySession[]; state: "ready" | "needs_authorization" | "failed"; error?: string }> {
  const all: LodySession[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    const args = ["session", "list", "--workspace", w.slug ?? w.id, "--all", "--json"];
    if (cursor) args.push("--cursor", cursor);
    const r = await run(args);
    if (r.code !== 0) {
      const why = trimmed(r.stderr || r.stdout);
      return { sessions: all, state: why.includes(LODY_ENCRYPTED) ? "needs_authorization" : "failed", error: why };
    }
    const body = parseJson<{
      ok?: boolean;
      items?: unknown;
      sessions?: unknown;
      hasMore?: boolean;
      nextCursor?: string;
      error?: string;
    }>(r.stdout);
    if (!body || body.ok === false) {
      const why = trimmed(typeof body?.error === "string" ? body.error : (r.stderr ?? ""));
      return { sessions: all, state: why.includes(LODY_ENCRYPTED) ? "needs_authorization" : "failed", error: why };
    }
    const list = Array.isArray(body.items) ? body.items : Array.isArray(body.sessions) ? body.sessions : [];
    for (const raw of list) {
      const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
      const id =
        typeof o.id === "string" && o.id.trim()
          ? o.id.trim()
          : typeof o.sessionId === "string"
            ? o.sessionId.trim()
            : "";
      if (id) all.push({ ...(o as unknown as LodySession), id });
    }
    const next = typeof body.nextCursor === "string" && body.nextCursor.trim() ? body.nextCursor.trim() : undefined;
    if (!body.hasMore || !next) break;
    cursor = next;
  }
  return { sessions: all, state: "ready" };
}

/** The binding `session show` adds: repository and branch when the list didn't carry them. */
async function showSession(run: LodyExec, id: string): Promise<LodySession | undefined> {
  const r = await run(["session", "show", id, "--json"]);
  if (r.code !== 0) return undefined;
  const body = parseJson<{ ok?: boolean; session?: unknown }>(r.stdout);
  const s = body?.session;
  return s && typeof s === "object" && !Array.isArray(s) ? ({ ...(s as LodySession), id } as LodySession) : undefined;
}

/** Item types that are not words and not attachments: tool traffic, reasoning, plans, runtime. */
const INTERNAL_ITEM_TYPES = new Set([
  "approval",
  "checkpoint",
  "diff",
  "error",
  "function_call",
  "function_result",
  "plan",
  "plans",
  "reasoning",
  "runtime",
  "status",
  "system",
  "thinking",
  "tool",
  "tool-call",
  "tool-result",
  "tool-use",
  "tool_call",
  "tool_result",
  "tool_use",
]);

/** Item types the CLI uses for something it could not bring: its bytes are not words. */
const ATTACHMENT_ITEM_TYPES = new Set([
  "attachment",
  "attachments",
  "audio",
  "document",
  "documents",
  "file",
  "files",
  "image",
  "images",
  "media",
  "picture",
  "pictures",
  "video",
]);

/**
 * The visible words of one history entry: its text blocks, in order. An attachment is counted
 * (never carried); tool calls, thinking and plans are neither words nor attachments.
 */
function wordsOf(e: LodyHistoryEntry): { text: string; attachments: number } {
  let text = "";
  let attachments = 0;
  for (const it of Array.isArray(e.items) ? e.items : []) {
    if (!it || typeof it !== "object") continue;
    const type = typeof it.type === "string" ? it.type.toLowerCase() : "";
    if (type === "text") {
      if (typeof it.text === "string") {
        const t = it.text.trim();
        if (t) text += `${text ? "\n" : ""}${t}`;
      }
      continue;
    }
    if (!type) continue;
    if (ATTACHMENT_ITEM_TYPES.has(type) || type.includes("attach")) attachments++;
    else if (!INTERNAL_ITEM_TYPES.has(type)) {
      // The CLI's visible history only exposes text and attachments; an unknown non-text item is
      // most likely an attachment, so count it rather than drop it silently (as the in-tree
      // reader did).
      attachments++;
    }
  }
  return { text, attachments };
}

/** Reads one session's visible transcript, in source order (`--all`). */
async function historyOf(
  run: LodyExec,
  id: string,
): Promise<{ entries: LodyHistoryEntry[]; state: "ready" | "needs_authorization" | "failed"; error?: string }> {
  const r = await run(["session", "history", id, "--all", "--jsonl"]);
  if (r.code !== 0) {
    const why = trimmed(r.stderr || r.stdout);
    return { entries: [], state: why.includes(LODY_ENCRYPTED) ? "needs_authorization" : "failed", error: why };
  }
  const entries: LodyHistoryEntry[] = [];
  for (const line of r.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const o = parseJson<LodyHistoryEntry & { type?: string; error?: string }>(line);
    if (!o) continue;
    if (o.type === "error") return { entries, state: "failed", error: trimmed(typeof o.error === "string" ? o.error : "") };
    if (typeof o.id === "string" && typeof o.role === "string") entries.push(o);
  }
  return { entries, state: "ready" };
}

/**
 * Reads every workspace the login can read and returns `ducter-import/1` lines. Never throws for
 * one workspace's refusal or one session's bad history: the others still come in.
 */
async function readLody(run: LodyExec, o: { now?: () => number } = {}): Promise<LodyRead> {
  const now = o.now ?? Date.now;
  const detected = await detectLody(run);
  const lines: string[] = [];
  const workspaces: LodyWorkspaceRead[] = [];
  const waiting: string[] = [];
  let threads = 0;
  let messages = 0;
  let skipped = 0;
  let total = 0;
  if (!detected.present || !detected.signedIn) {
    return {
      present: detected.present,
      signedIn: detected.signedIn,
      ...(detected.signedOut ? { signedOut: true } : {}),
      ...(detected.error ? { error: detected.error } : {}),
      stream: "",
      total: 0,
      waiting,
      workspaces,
      threads: 0,
      messages: 0,
      skipped: 0,
    };
  }
  const at = now();
  const clamp = (value: string | undefined): string | undefined => {
    if (typeof value !== "string" || !value.trim()) return undefined;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? iso(Math.min(ms, at)) : undefined;
  };
  for (const w of detected.workspaces) {
    const listed = await listSessions(run, w);
    if (listed.state !== "ready") {
      workspaces.push({
        slug: w.slug ?? w.id,
        name: w.name,
        state: listed.state,
        sessions: 0,
        ...(listed.error ? { error: listed.error } : {}),
      });
      if (listed.state === "needs_authorization") waiting.push(w.name);
      continue;
    }
    total += listed.sessions.length;
    const counts = { threads: 0, messages: 0, skipped: 0 };
    let trouble: { state: "needs_authorization" | "failed"; error?: string } | undefined;
    for (const s of listed.sessions) {
      // The list's own metadata carries the repository most of the time; `show` is the honest
      // answer when it doesn't. Never for every session: that would be one network round trip each.
      let meta = s;
      if (!repoOf(s)) {
        const shown = await showSession(run, s.id).catch(() => undefined);
        if (shown) meta = { ...s, ...shown };
      }
      const hist = await historyOf(run, s.id);
      if (hist.state !== "ready") {
        // One session Ducter can't read is one row it can't decode, never a failed run.
        if (!trouble || hist.state === "needs_authorization") trouble = { state: hist.state, ...(hist.error ? { error: hist.error } : {}) };
        continue;
      }
      const msgs: { id: string; role: "user" | "assistant"; text: string; at: string }[] = [];
      let attachments = 0;
      for (const e of hist.entries) {
        if (e.role !== "user" && e.role !== "assistant") continue;
        // An assistant reply still arriving is not words yet: leave it for the next run, never
        // import a half answer.
        if (e.role === "assistant" && (e.finished === false || e.streaming === true || e.status === "processing" || e.status === "pending" || e.status === "streaming")) {
          continue;
        }
        const words = wordsOf(e);
        if (words.attachments) attachments += words.attachments;
        if (!words.text || typeof e.id !== "string" || !e.id) continue;
        const when = clamp(e.timestamp);
        if (!when) continue;
        msgs.push({ id: e.id, role: e.role, text: words.text, at: when });
      }
      if (!msgs.length) {
        if (attachments) skipped += attachments;
        continue;
      }
      msgs.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
      const created = clamp(meta.createdAt) ?? msgs[0]!.at;
      const updated =
        clamp(
          typeof meta.lastMessageAt === "number" && Number.isFinite(meta.lastMessageAt)
            ? iso(meta.lastMessageAt)
            : undefined,
        ) ??
        clamp(meta.updatedAt) ??
        msgs.at(-1)!.at;
      const title =
        (typeof meta.title === "string" ? meta.title.trim() : "") ||
        msgs.find((m) => m.role === "user")?.text.slice(0, 80) ||
        "Lody session";
      const repo = repoOf(meta);
      const agent = agentOf(meta);
      const model = modelOf(meta);
      const branch = meta.branchName ?? meta.project?.branch;
      lines.push(
        JSON.stringify({
          t: "thread",
          id: s.id,
          title,
          ...(repo ? { repo } : {}),
          ...(typeof branch === "string" && branch.trim() ? { branch } : {}),
          ...(agent ? { agent } : {}),
          ...(model ? { model } : {}),
          createdAt: created,
          updatedAt: updated,
          archived: meta.isArchived === true,
        }),
      );
      for (const m of msgs) lines.push(JSON.stringify({ t: "msg", thread: s.id, id: m.id, role: m.role, text: m.text, at: m.at }));
      if (attachments) lines.push(JSON.stringify({ t: "skipped", thread: s.id, what: "attachment", n: attachments }));
      counts.threads++;
      counts.messages += msgs.length;
      counts.skipped += attachments;
    }
    // A workspace that read something is ready; one that could read nothing says why.
    const state = trouble && !counts.threads ? trouble.state : "ready";
    if (state === "needs_authorization") waiting.push(w.name);
    workspaces.push({
      slug: w.slug ?? w.id,
      name: w.name,
      state,
      sessions: listed.sessions.length,
      ...(state !== "ready" && trouble?.error ? { error: trouble.error } : {}),
    });
    threads += counts.threads;
    messages += counts.messages;
    skipped += counts.skipped;
  }
  // One source across the workspaces this login can read. The account is stable across runs (the
  // app), so a thread's deterministic id never moves between workspaces.
  const source = { t: "source", format: IMPORT_FORMAT, app: "Lody", account: "lody", reader: "lody", readerVersion: "0.1.0" };
  lines.unshift(JSON.stringify(source));
  lines.push(JSON.stringify({ t: "end", threads, messages }));
  return { present: true, signedIn: true, stream: `${lines.join("\n")}\n`, total, waiting: [...new Set(waiting)], workspaces, threads, messages, skipped };
}

/** A plain sentence for stderr; never a stack trace and never a partial record on stdout. */
function failureSentence(r: LodyRead): string {
  if (!r.present) return "Lody is not installed on this computer.";
  if (r.signedOut) return "Lody is signed out. Run `lody login` on this computer, then try again.";
  if (r.error) return `Lody could not be read: ${r.error}`;
  return "Lody is not signed in on this computer. Run `lody login`, then try again.";
}

async function main(): Promise<number> {
  const read = await readLody(lodyRunner());
  if (!read.present || !read.signedIn) {
    process.stderr.write(`${failureSentence(read)}\n`);
    return 1;
  }
  process.stdout.write(read.stream);
  return 0;
}

if (import.meta.main) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`Lody could not be read: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 2;
    });
}
