// A development check, not part of the published plugin contract: when this repository sits in a
// Ducter worktree, run both plugins through Ducter's own host (`createPluginRuntime`, the same
// `ducter plugin add <folder>` path) under the OS sandbox, and parse the stream into a temp Log.
// A standalone checkout skips it; a host that refuses a nested Seatbelt profile skips the live
// half with a warning.
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { chmodSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const CORE = join(import.meta.dir, "../../../packages/core/src/imports/plugins.ts");
const FORMAT = join(import.meta.dir, "../../../packages/core/src/imports/format.ts");
const HOST = existsSync(CORE);
const LIVE = (() => {
  if (process.platform !== "darwin") return false;
  try {
    return Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)", "/bin/echo", "ok"]).exitCode === 0;
  } catch {
    return false;
  }
})();
if (HOST && !LIVE) console.warn("plugin-repo host check skipped live: this host refused sandbox_apply");

async function core() {
  const plugins = (await import(CORE)) as typeof import("../../../packages/core/src/imports/plugins.ts");
  const format = (await import(FORMAT)) as typeof import("../../../packages/core/src/imports/format.ts");
  return { ...plugins, ...format };
}

test.skipIf(!HOST)("both plugins pass the host's manifest and content-hash checks", async () => {
  const { readManifest, contentHash } = await core();
  const index = JSON.parse(await Bun.file(join(ROOT, "index.json")).text()) as { plugins: { id: string; hash: string }[] };
  for (const entry of index.plugins) {
    const dir = join(ROOT, entry.path);
    expect(readManifest(dir).id).toBe(entry.id);
    expect(contentHash(dir)).toBe(entry.hash);
  }
});

test.skipIf(!HOST || !LIVE)("both plugins run through the host and their streams parse", async () => {
  const { createPluginRuntime, readManifest, parseImport } = await core();
  const t = await Bun.$`mktemp -d`.text();
  const dataDir = t.trim();
  try {
    // T3 Code: a temp home with a V2 store built from the migrations' columns.
    const home = join(dataDir, "home");
    mkdirSync(join(home, ".t3/userdata"), { recursive: true });
    const db = new Database(join(home, ".t3/userdata/statev2.sqlite"), { create: true });
    db.run("CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, workspace_root TEXT)");
    db.run("CREATE TABLE orchestration_v2_projection_threads (thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT)");
    db.run("CREATE TABLE orchestration_v2_projection_messages (message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, streaming INTEGER, created_at TEXT, updated_at TEXT, payload_json TEXT)");
    db.run("INSERT INTO projection_projects VALUES ('p1', '/Users/me/src/hawdb')");
    db.run("INSERT INTO orchestration_v2_projection_threads VALUES ('T-1', 'p1', 'Replaying the WAL', '2026-10-02T03:11:00Z', '2026-10-02T03:14:00Z', NULL, NULL, ?)", [JSON.stringify({ worktreePath: "/Users/me/src/hawdb" })]);
    db.run("INSERT INTO orchestration_v2_projection_messages VALUES ('m1', 'T-1', 'user', 0, '2026-10-02T03:11:00Z', '2026-10-02T03:11:00Z', ?)", [JSON.stringify({ text: "Why does it fail?" })]);
    db.run("INSERT INTO orchestration_v2_projection_messages VALUES ('m2', 'T-1', 'assistant', 0, '2026-10-02T03:14:00Z', '2026-10-02T03:14:00Z', ?)", [JSON.stringify({ text: "It races the checkpoint." })]);
    db.close();
    const rt = createPluginRuntime({ dataDir: join(dataDir, "t3"), now: Date.now, curated: [], home });
    expect((await rt.install(join(ROOT, "plugins/t3code"))).ok).toBe(true);
    rt.consent("t3code", readManifest(join(ROOT, "plugins/t3code")).reads);
    const t3 = await rt.run("t3code");
    expect(t3.error).toBeUndefined();
    const t3p = parseImport(t3.stream, { now: Date.now });
    expect([t3p.ok, t3p.counts.threads, t3p.counts.messages]).toEqual([true, 1, 2]);

    // Lody: a fake `lody` on a temp PATH, its state inside the declared ~/.lody.
    const lhome = join(dataDir, "lhome");
    mkdirSync(join(lhome, ".lody"), { recursive: true });
    const bin = join(dataDir, "bin");
    mkdirSync(bin, { recursive: true });
    const wrapper = join(bin, "lody");
    writeFileSync(wrapper, '#!/bin/sh\nexec "$DUCTER_TEST_BUN" "$DUCTER_FAKE_LODY_JS" "$@"\n');
    chmodSync(wrapper, 0o755);
    const state = join(lhome, ".lody/state.json");
    writeFileSync(
      state,
      JSON.stringify({
        signedIn: true,
        workspaces: [{ id: "w1", name: "Acme", slug: "acme" }],
        sessions: {
          acme: [
            {
              id: "S-1",
              title: "The old Lody thread",
              repoFullName: "acme/hawdb",
              createdAt: "2026-10-02T03:11:00Z",
              lastMessageAt: Date.parse("2026-10-02T03:14:00Z"),
              history: [
                { id: "m1", role: "user", timestamp: "2026-10-02T03:11:00Z", items: [{ type: "text", text: "Bring this over." }] },
                { id: "m2", role: "assistant", timestamp: "2026-10-02T03:14:00Z", finished: true, items: [{ type: "text", text: "It's in." }] },
              ],
            },
          ],
        },
      }),
    );
    const lrt = createPluginRuntime({
      dataDir: join(dataDir, "lody"),
      now: Date.now,
      curated: [],
      home: lhome,
      path: `${bin}:${process.env.PATH ?? ""}`,
      env: { DUCTER_TEST_BUN: process.execPath, DUCTER_FAKE_LODY_JS: join(ROOT, "plugins/lody/test/fake-lody.js"), DUCTER_FAKE_LODY_STATE: state },
    });
    expect((await lrt.install(join(ROOT, "plugins/lody"))).ok).toBe(true);
    lrt.consent("lody", readManifest(join(ROOT, "plugins/lody")).reads, true);
    const lody = await lrt.run("lody");
    expect(lody.error).toBeUndefined();
    const lp = parseImport(lody.stream, { now: Date.now });
    expect([lp.ok, lp.counts.threads, lp.counts.messages]).toEqual([true, 1, 2]);
  } finally {
    await Bun.$`rm -rf ${dataDir}`.quiet();
  }
});
