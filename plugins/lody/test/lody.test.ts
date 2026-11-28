// The Lody plugin's reader, checked against the fake `lody` on a temporary PATH.
//
// The fake prints the shapes the real CLI prints (workspace list, paged session list, session
// show, JSONL history). The real binary and the person's own ~/.lody are never read. Each test
// runs `bun main.ts` as a subprocess, parses its stdout as JSON lines, and checks what a person
// would actually get in Settings › Import.
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const PLUGIN = join(import.meta.dir, "..");
const MAIN = join(PLUGIN, "main.ts");
const FAKE = join(import.meta.dir, "fake-lody.js");
const BUN = process.execPath;
const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface FakeState {
  signedIn?: boolean;
  pageSize?: number;
  workspaces: { id: string; name: string; slug: string; encrypted?: boolean }[];
  sessions: Record<string, Record<string, unknown>[]>;
}

interface RunOptions {
  env?: Record<string, string | undefined>;
}

/** A temporary PATH with one `lody` wrapper that runs the fake with Bun, and one state file. */
function fake(state: FakeState) {
  const dir = mkdtempSync(join(tmpdir(), "ducter-lody-plugin-"));
  dirs.push(dir);
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const wrapper = join(bin, "lody");
  writeFileSync(wrapper, '#!/bin/sh\nexec "$DUCTER_TEST_BUN" "$DUCTER_FAKE_LODY_JS" "$@"\n');
  chmodSync(wrapper, 0o755);
  const stateFile = join(dir, "state.json");
  writeFileSync(stateFile, JSON.stringify({ signedIn: true, ...state }));
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    DUCTER_TEST_BUN: BUN,
    DUCTER_FAKE_LODY_JS: FAKE,
    DUCTER_FAKE_LODY_STATE: stateFile,
  };
  delete env.DUCTER_LODY_BIN;
  return { dir, stateFile, env };
}

/** Runs the reader as `bun main.ts` would run it, with this fake state. */
async function run(state: FakeState, o: RunOptions = {}) {
  const f = fake(state);
  const proc = Bun.spawn([BUN, MAIN], {
    cwd: PLUGIN,
    env: { ...f.env, ...o.env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code, dir: f.dir };
}

interface Line {
  t: string;
  [key: string]: unknown;
}

function lines(stdout: string): Line[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Line);
}

const BASE = Date.now() - 3_600_000;
const when = (i: number) => new Date(BASE + i * 60_000).toISOString();
const text = (zh: boolean, i: number) =>
  zh
    ? `第 ${i + 1} 段：WAL 测试五分之一会失败，看看 checkpoint 的时序。`
    : `Message ${i + 1}: the WAL test fails one run in five; look at the checkpoint timing.`;

function entry(id: string, role: "user" | "assistant" | "system", i: number, body: string, items?: Record<string, unknown>[]) {
  return {
    id,
    role,
    timestamp: when(i),
    items: items ?? [{ type: "text", text: body }],
    ...(role === "assistant" ? { finished: true, endedAt: Date.parse(when(i)) } : {}),
  };
}

function session(
  id: string,
  history: Record<string, unknown>[],
  o: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    title: `Fix the flaky WAL test ${id}`,
    repoFullName: "acme/hawdb",
    createdAt: when(0),
    lastMessageAt: Date.parse(when(1)),
    history,
    ...o,
  };
}

test("pages by nextCursor and prints only visible words, with attachments counted", async () => {
  const history = [
    entry("m1", "user", 0, text(true, 0)),
    entry("m2", "assistant", 1, text(false, 1), [
      { type: "text", text: text(false, 1) },
      { type: "tool_call", name: "Read", input: { path: "src/wal.ts" } },
      { type: "thinking", text: "the checkpoint races the write" },
      { type: "attachment", name: "trace.log" },
    ]),
    // A turn with only an attachment: no words, but it is still counted.
    entry("m3", "user", 2, "", [{ type: "attachment", name: "screenshot.png" }]),
    // An assistant reply still arriving is not words yet.
    { ...entry("m4", "assistant", 3, "half an answer"), finished: false },
    // A system message is never imported.
    entry("m5", "system", 4, "you are a helpful assistant"),
  ];
  const r = await run({
    pageSize: 2,
    workspaces: [{ id: "w1", name: "My Team", slug: "my-team" }],
    sessions: {
      "my-team": [
        session("S1", history),
        session("S2", [entry("m1", "user", 0, text(false, 0)), entry("m2", "assistant", 1, text(false, 1))], {
          title: "Write the release notes",
          repoFullName: "acme/docs",
          lastMessageAt: Date.parse(when(1)),
        }),
        session("S3", [entry("m1", "user", 0, text(true, 0)), entry("m2", "assistant", 1, text(true, 1))], {
          title: "Port the importer",
          repoFullName: "acme/web",
          lastMessageAt: Date.parse(when(1)),
        }),
      ],
    },
  });
  expect(r.code).toBe(0);
  expect(r.stderr).toBe("");

  const all = lines(r.stdout);
  expect(all[0]).toMatchObject({
    t: "source",
    format: "ducter-import/1",
    app: "Lody",
    account: "lody",
    reader: "lody",
    readerVersion: "0.1.0",
  });
  expect(all.at(-1)).toEqual({ t: "end", threads: 3, messages: 6 });

  const threads = all.filter((l) => l.t === "thread");
  expect(threads.map((t) => t.id)).toEqual(["S1", "S2", "S3"]);
  expect(threads[0]).toMatchObject({
    title: "Fix the flaky WAL test S1",
    repo: "acme/hawdb",
    createdAt: when(0),
    updatedAt: when(1),
    archived: false,
  });
  expect(threads[1]).toMatchObject({ title: "Write the release notes", repo: "acme/docs" });
  expect(threads[2]).toMatchObject({ title: "Port the importer", repo: "acme/web" });

  const s1 = all.filter((l) => l.t === "msg" && l.thread === "S1");
  expect(s1.map((m) => [m.id, m.role, m.at])).toEqual([
    ["m1", "user", when(0)],
    ["m2", "assistant", when(1)],
  ]);
  expect(s1[0]!.text).toBe(text(true, 0));
  expect(s1[1]!.text).toBe(text(false, 1));
  expect(r.stdout).not.toContain("half an answer");
  expect(r.stdout).not.toContain("helpful assistant");
  expect(r.stdout).not.toContain("the checkpoint races the write");
  expect(r.stdout).not.toContain("Read");

  expect(all.find((l) => l.t === "skipped" && l.thread === "S1")).toEqual({
    t: "skipped",
    thread: "S1",
    what: "attachment",
    n: 2,
  });
  expect(all.filter((l) => l.t === "skipped")).toHaveLength(1);
});

test("an encrypted workspace is skipped while the readable one still imports", async () => {
  const r = await run({
    workspaces: [
      { id: "w1", name: "My Team", slug: "my-team" },
      { id: "w2", name: "Secret Roost", slug: "secret", encrypted: true },
    ],
    sessions: {
      "my-team": [session("S1", [entry("m1", "user", 0, "Keep me."), entry("m2", "assistant", 1, "Kept.")])],
      secret: [],
    },
  });
  expect(r.code).toBe(0);
  expect(r.stderr).toBe("");
  const all = lines(r.stdout);
  expect(all.at(-1)).toEqual({ t: "end", threads: 1, messages: 2 });
  expect(all.filter((l) => l.t === "thread").map((t) => t.id)).toEqual(["S1"]);
  expect(all.some((l) => l.t === "source")).toBe(true);
});

test("signed out prints no stream and says so", async () => {
  const r = await run({ signedIn: false, workspaces: [], sessions: {} });
  expect(r.code).not.toBe(0);
  expect(r.stdout).toBe("");
  expect(r.stderr.toLowerCase()).toContain("signed out");
  expect(r.stderr).not.toContain("Error:");
});

test("no lody on this computer prints no stream and says so", async () => {
  const state = { workspaces: [{ id: "w1", name: "My Team", slug: "my-team" }], sessions: {} };
  const f = fake(state);
  const r = await run(state, { env: { DUCTER_LODY_BIN: join(f.dir, "missing-lody") } });
  expect(r.code).not.toBe(0);
  expect(r.stdout).toBe("");
  expect(r.stderr).toContain("not installed");
});

test("session show supplies the repository and branch the index did not carry", async () => {
  const r = await run({
    workspaces: [{ id: "w1", name: "My Team", slug: "my-team" }],
    sessions: {
      "my-team": [
        session("S1", [entry("m1", "user", 0, "Where is this?")], {
          repoFullName: undefined,
          show: { repoFullName: "acme/from-show", branchName: "fix/wal" },
        }),
      ],
    },
  });
  expect(r.code).toBe(0);
  const thread = lines(r.stdout).find((l) => l.t === "thread");
  expect(thread).toMatchObject({ id: "S1", repo: "acme/from-show", branch: "fix/wal" });
});

test("messages are sorted by time and a future time is clamped to now", async () => {
  const future = new Date(Date.now() + 86_400_000).toISOString();
  const r = await run({
    workspaces: [{ id: "w1", name: "My Team", slug: "my-team" }],
    sessions: {
      "my-team": [
        session(
          "S1",
          [
            entry("m1", "user", 0, "First."),
            entry("m3", "assistant", 2, "Third."),
            entry("m2", "user", 1, "Second."),
            { ...entry("m4", "assistant", 3, "From tomorrow."), timestamp: future },
          ],
          { createdAt: future, lastMessageAt: Date.parse(future) },
        ),
      ],
    },
  });
  expect(r.code).toBe(0);
  const all = lines(r.stdout);
  const msgs = all.filter((l) => l.t === "msg");
  expect(msgs.map((m) => m.id)).toEqual(["m1", "m2", "m3", "m4"]);
  const now = Date.now();
  expect(Date.parse(String(msgs[3]!.at))).toBeLessThanOrEqual(now);
  const thread = all.find((l) => l.t === "thread")!;
  expect(Date.parse(String(thread.createdAt))).toBeLessThanOrEqual(now);
  expect(Date.parse(String(thread.updatedAt))).toBeLessThanOrEqual(now);
  expect(all.at(-1)).toEqual({ t: "end", threads: 1, messages: 4 });
});

test("a malformed or failed session is left out without crashing the run", async () => {
  const errorLine = { type: "error", error: "history was cut off" };
  const r = await run({
    workspaces: [{ id: "w1", name: "My Team", slug: "my-team" }],
    sessions: {
      "my-team": [
        session("S-bad", [errorLine, entry("m0", "user", 0, "never reached")], { title: "Broken" }),
        session("S-good", [entry("m1", "user", 0, "Still here."), entry("m2", "assistant", 1, "Still read.")]),
      ],
    },
  });
  expect(r.code).toBe(0);
  expect(r.stderr).toBe("");
  const all = lines(r.stdout);
  expect(all.filter((l) => l.t === "thread").map((t) => t.id)).toEqual(["S-good"]);
  expect(all.at(-1)).toEqual({ t: "end", threads: 1, messages: 2 });

  // Nothing readable at all: a closed source and end, with no threads, is still a safe stream.
  const none = await run({
    workspaces: [{ id: "w1", name: "My Team", slug: "my-team" }],
    sessions: { "my-team": [session("S-bad", [errorLine])] },
  });
  expect(none.code).toBe(0);
  expect(lines(none.stdout).map((l) => l.t)).toEqual(["source", "end"]);
  expect(lines(none.stdout).at(-1)).toEqual({ t: "end", threads: 0, messages: 0 });
});
