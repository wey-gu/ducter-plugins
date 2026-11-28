// Fixtures are built in a temporary HOME from the upstream migrations' CREATE TABLE statements.
// The reader never sees ~/.t3 on the machine running the tests.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const pluginDir = join(import.meta.dir, "..");
const mainPath = join(pluginDir, "main.ts");

const V2_SCHEMA = `
  CREATE TABLE projection_projects (
    project_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    default_model_selection_json TEXT,
    scripts_json TEXT NOT NULL,
    default_thread_env_mode TEXT,
    auto_pull INTEGER NOT NULL DEFAULT 0,
    favicon_path TEXT,
    project_icon_json TEXT,
    tracked_folders_json TEXT NOT NULL DEFAULT '[]',
    pinned_at TEXT,
    archived_at TEXT,
    has_custom_title INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  );

  CREATE TABLE orchestration_v2_projection_threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    default_provider TEXT NOT NULL,
    runtime_mode TEXT NOT NULL,
    interaction_mode TEXT NOT NULL,
    active_provider_thread_id TEXT,
    provider_instance_id TEXT,
    fork_run_ids_json TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    deleted_at TEXT,
    payload_json TEXT NOT NULL
  );

  CREATE TABLE orchestration_v2_projection_messages (
    message_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    run_id TEXT,
    node_id TEXT,
    role TEXT NOT NULL,
    streaming INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    search_text TEXT,
    payload_json TEXT NOT NULL
  );
`;

const V1_SCHEMA = `
  CREATE TABLE projection_projects (
    project_id TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    workspace_root TEXT NOT NULL,
    default_model_selection_json TEXT,
    scripts_json TEXT NOT NULL,
    default_thread_env_mode TEXT,
    auto_pull INTEGER NOT NULL DEFAULT 0,
    favicon_path TEXT,
    project_icon_json TEXT,
    tracked_folders_json TEXT NOT NULL DEFAULT '[]',
    pinned_at TEXT,
    archived_at TEXT,
    has_custom_title INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    deleted_at TEXT
  );

  CREATE TABLE projection_threads (
    thread_id TEXT PRIMARY KEY,
    project_id TEXT NOT NULL,
    title TEXT NOT NULL,
    model_selection_json TEXT,
    branch TEXT,
    worktree_path TEXT,
    latest_turn_id TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    archived_at TEXT,
    deleted_at TEXT
  );

  CREATE TABLE projection_thread_messages (
    message_id TEXT PRIMARY KEY,
    thread_id TEXT NOT NULL,
    turn_id TEXT,
    role TEXT NOT NULL,
    text TEXT NOT NULL,
    attachments_json TEXT,
    is_streaming INTEGER NOT NULL,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
`;

type Bind = string | number | null;

function openStore(path: string, schema: string): Database {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA wal_autocheckpoint = 0;");
  db.exec(schema);
  return db;
}

function insertProject(
  db: Database,
  project: { id: string; title: string; root: string; createdAt: string; updatedAt: string },
): void {
  db.run(
    `INSERT INTO projection_projects
      (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (?, ?, ?, '[]', ?, ?)`,
    project.id,
    project.title,
    project.root,
    project.createdAt,
    project.updatedAt,
  );
}

function insertV2Thread(
  db: Database,
  thread: {
    id: string;
    project: string;
    title: string;
    createdAt: string;
    updatedAt: string;
    archivedAt?: string | null;
    deletedAt?: string | null;
    payload: Record<string, unknown>;
  },
): void {
  db.run(
    `INSERT INTO orchestration_v2_projection_threads
      (thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
       provider_instance_id, fork_run_ids_json, created_at, updated_at, archived_at, deleted_at,
       payload_json)
      VALUES (?, ?, ?, 'codex', 'full-access', 'default', 'codex', NULL, ?, ?, ?, ?, ?)`,
    thread.id,
    thread.project,
    thread.title,
    thread.createdAt,
    thread.updatedAt,
    thread.archivedAt ?? null,
    thread.deletedAt ?? null,
    JSON.stringify(thread.payload),
  );
}

function insertV2Message(
  db: Database,
  message: {
    id: string;
    thread: string;
    role: string;
    text?: string;
    streaming?: number;
    createdAt: string;
    updatedAt?: string;
    payloadCreatedAt?: string;
    attachments?: unknown[];
    rawPayload?: string;
  },
): void {
  const payload =
    message.rawPayload ??
    JSON.stringify({
      id: message.id,
      threadId: message.thread,
      runId: "run_1",
      nodeId: "node_1",
      role: message.role,
      text: message.text ?? "",
      attachments: message.attachments ?? [],
      streaming: message.streaming === 1,
      createdAt: message.payloadCreatedAt ?? message.createdAt,
      updatedAt: message.updatedAt ?? message.createdAt,
    });
  db.run(
    `INSERT INTO orchestration_v2_projection_messages
      (message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, search_text,
       payload_json)
      VALUES (?, ?, 'run_1', 'node_1', ?, ?, ?, ?, NULL, ?)`,
    message.id,
    message.thread,
    message.role,
    message.streaming ?? 0,
    message.createdAt,
    message.updatedAt ?? message.createdAt,
    payload,
  );
}

function insertV1Thread(
  db: Database,
  thread: {
    id: string;
    project: string;
    title: string;
    branch: string | null;
    worktreePath: string | null;
    createdAt: string;
    updatedAt: string;
    archivedAt?: string | null;
    deletedAt?: string | null;
  },
): void {
  db.run(
    `INSERT INTO projection_threads
      (thread_id, project_id, title, model_selection_json, branch, worktree_path, latest_turn_id,
       created_at, updated_at, archived_at, deleted_at)
      VALUES (?, ?, ?, '{"provider":"codex","model":"gpt-5.5"}', ?, ?, NULL, ?, ?, ?, ?)`,
    thread.id,
    thread.project,
    thread.title,
    thread.branch,
    thread.worktreePath,
    thread.createdAt,
    thread.updatedAt,
    thread.archivedAt ?? null,
    thread.deletedAt ?? null,
  );
}

function insertV1Message(
  db: Database,
  message: {
    id: string;
    thread: string;
    role: string;
    text: string;
    streaming?: number;
    createdAt: string;
    updatedAt?: string;
    attachments?: unknown[];
  },
): void {
  db.run(
    `INSERT INTO projection_thread_messages
      (message_id, thread_id, turn_id, role, text, attachments_json, is_streaming, created_at,
       updated_at)
      VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?)`,
    message.id,
    message.thread,
    message.role,
    message.text,
    message.attachments ? JSON.stringify(message.attachments) : null,
    message.streaming ?? 0,
    message.createdAt,
    message.updatedAt ?? message.createdAt,
  );
}

function makeHome(): string {
  const root = mkdtempSync(join(tmpdir(), "t3code-plugin-"));
  roots.push(root);
  return root;
}

function userdata(home: string): string {
  const dir = join(home, ".t3", "userdata");
  mkdirSync(dir, { recursive: true });
  return dir;
}

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface Snapshot {
  files: string[];
  bytes: Map<string, { hash: string; size: number }>;
}

function snapshot(dir: string): Snapshot {
  const files = readdirSync(dir).sort();
  const bytes = new Map<string, { hash: string; size: number }>();
  for (const name of files) {
    const path = join(dir, name);
    if (!statSync(path).isFile()) continue;
    const data = readFileSync(path);
    bytes.set(name, {
      hash: createHash("sha256").update(data).digest("hex"),
      size: data.byteLength,
    });
  }
  return { files, bytes };
}

/** The fixture's bytes and file list must be exactly as they were before the reader ran. */
function expectStoreUnchanged(before: Snapshot, dir: string): void {
  const after = snapshot(dir);
  expect(after.files).toEqual(before.files);
  for (const [name, value] of before.bytes) {
    expect(after.bytes.get(name)).toEqual(value);
  }
}

interface RunResult {
  code: number;
  stdout: string;
  stderr: string;
}

function runReader(home: string): RunResult {
  const env: Record<string, string | undefined> = {
    ...process.env,
    HOME: home,
    DUCTER_PLUGIN_TMP: join(home, "tmp"),
  };
  delete env.T3CODE_HOME;
  const result = spawnSync(process.execPath, [mainPath], {
    cwd: pluginDir,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
  return {
    code: result.status ?? -1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

function records(stdout: string): Record<string, unknown>[] {
  return stdout
    .split(/\r?\n/)
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function ofType(all: Record<string, unknown>[], type: string): Record<string, unknown>[] {
  return all.filter((record) => record.t === type);
}

function threadById(all: Record<string, unknown>[], id: string): Record<string, unknown> {
  const thread = ofType(all, "thread").find((row) => row.id === id);
  if (!thread) throw new Error(`missing thread ${id}`);
  return thread;
}

function messagesOf(all: Record<string, unknown>[], thread: string): Record<string, unknown>[] {
  return ofType(all, "msg").filter((row) => row.thread === thread);
}

function skippedOf(all: Record<string, unknown>[], thread: string): Record<string, unknown>[] {
  return ofType(all, "skipped").filter((row) => row.thread === thread);
}

function buildV2Fixture(home: string): { db: Database; dir: string; path: string } {
  const dir = userdata(home);
  const path = join(dir, "statev2.sqlite");
  const db = openStore(path, V2_SCHEMA);

  insertProject(db, {
    id: "p_web",
    title: "Hawdb",
    root: "/Users/me/src/hawdb",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-02T05:40:12.000Z",
  });
  insertProject(db, {
    id: "p_zh",
    title: "中文项目",
    root: "/Users/me/src/中文项目",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T09:30:00.000Z",
  });

  insertV2Thread(db, {
    id: "t_active",
    project: "p_web",
    title: "Fix the flaky WAL test",
    createdAt: "2026-10-02T03:11:00.000Z",
    updatedAt: "2026-10-02T05:40:12.000Z",
    payload: {
      id: "t_active",
      projectId: "p_web",
      title: "Fix the flaky WAL test",
      branch: "fix-wal",
      worktreePath: "/Users/me/src/hawdb/.worktrees/fix-wal",
      modelSelection: { provider: "codex", model: "gpt-5.5" },
      pullRequests: [
        {
          host: "github.com",
          repository: "acme/hawdb",
          number: 12,
          url: "https://github.com/acme/hawdb/pull/12",
          repositoryWebUrl: "https://github.com/acme/hawdb",
        },
      ],
      createdAt: "2026-10-02T03:11:00.000Z",
      updatedAt: "2026-10-02T05:40:12.000Z",
      archivedAt: null,
      deletedAt: null,
    },
  });
  insertV2Thread(db, {
    id: "t_archived",
    project: "p_zh",
    title: "归档的中文会话",
    createdAt: "2026-10-01T09:00:00.000Z",
    updatedAt: "2026-10-01T09:30:00.000Z",
    archivedAt: "2026-10-03T00:00:00.000Z",
    payload: {
      id: "t_archived",
      projectId: "p_zh",
      title: "归档的中文会话",
      branch: null,
      worktreePath: null,
      modelSelection: { provider: "codex", model: "gpt-5.5" },
      createdAt: "2026-10-01T09:00:00.000Z",
      updatedAt: "2026-10-01T09:30:00.000Z",
      archivedAt: "2026-10-03T00:00:00.000Z",
      deletedAt: null,
    },
  });
  insertV2Thread(db, {
    id: "t_deleted",
    project: "p_web",
    title: "Deleted thread",
    createdAt: "2026-10-04T00:00:00.000Z",
    updatedAt: "2026-10-04T00:10:00.000Z",
    deletedAt: "2026-10-04T00:20:00.000Z",
    payload: {
      id: "t_deleted",
      projectId: "p_web",
      title: "Deleted thread",
      branch: null,
      worktreePath: null,
      createdAt: "2026-10-04T00:00:00.000Z",
      updatedAt: "2026-10-04T00:10:00.000Z",
      archivedAt: null,
      deletedAt: "2026-10-04T00:20:00.000Z",
    },
  });

  insertV2Message(db, {
    id: "m_u1",
    thread: "t_active",
    role: "user",
    text: "The WAL test fails one run in five…",
    createdAt: "2026-10-02T03:11:00.000Z",
  });
  insertV2Message(db, {
    id: "m_a1",
    thread: "t_active",
    role: "assistant",
    text: "It races the checkpoint…",
    createdAt: "2026-10-02T03:14:31.000Z",
    payloadCreatedAt: "2026-10-02T03:14:30.000Z",
  });
  insertV2Message(db, {
    id: "m_system",
    thread: "t_active",
    role: "system",
    text: "You are a helpful assistant.",
    createdAt: "2026-10-02T03:15:00.000Z",
  });
  insertV2Message(db, {
    id: "m_streaming",
    thread: "t_active",
    role: "assistant",
    text: "Partial answer",
    streaming: 1,
    createdAt: "2026-10-02T03:16:00.000Z",
  });
  insertV2Message(db, {
    id: "m_empty",
    thread: "t_active",
    role: "assistant",
    text: "   ",
    createdAt: "2026-10-02T03:17:00.000Z",
  });
  insertV2Message(db, {
    id: "m_attach",
    thread: "t_active",
    role: "user",
    text: "看看这张图 / see this",
    createdAt: "2026-10-02T03:20:00.000Z",
    attachments: [
      { id: "a1", name: "shot.png", mimeType: "image/png" },
      { id: "a2", name: "notes.md", mimeType: "text/markdown" },
    ],
  });
  insertV2Message(db, {
    id: "m_cjk",
    thread: "t_active",
    role: "user",
    text: "修复 WAL 测试的竞态",
    createdAt: "2026-10-02T03:22:00.000Z",
  });
  insertV2Message(db, {
    id: "m_cjk_a",
    thread: "t_active",
    role: "assistant",
    text: "先看 checkpoint 的时机。",
    createdAt: "2026-10-02T03:23:00.000Z",
  });
  insertV2Message(db, {
    id: "m_bad",
    thread: "t_active",
    role: "user",
    createdAt: "2026-10-02T03:24:00.000Z",
    rawPayload: "{ not json",
  });
  insertV2Message(db, {
    id: "m_future",
    thread: "t_active",
    role: "user",
    text: "A message from the future",
    createdAt: "2999-01-01T00:00:00.000Z",
  });
  insertV2Message(db, {
    id: "m_deleted",
    thread: "t_deleted",
    role: "user",
    text: "should not appear",
    createdAt: "2026-10-04T00:05:00.000Z",
  });

  insertV2Message(db, {
    id: "m_arch_u",
    thread: "t_archived",
    role: "user",
    text: "归档里的中文提问",
    createdAt: "2026-10-01T09:05:00.000Z",
  });
  insertV2Message(db, {
    id: "m_arch_a",
    thread: "t_archived",
    role: "assistant",
    text: "归档里的中文回答",
    createdAt: "2026-10-01T09:06:00.000Z",
  });

  return { db, dir, path };
}

describe("T3 Code V2 store", () => {
  test("prints source, active and archived threads, visible messages and skipped attachments", () => {
    const home = makeHome();
    const fixture = buildV2Fixture(home);
    fixture.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    fixture.db.close();
    // A cleanly closed WAL-mode store has no sidecars. SQLite then needs a copy for a read-only
    // open; the reader must still see every committed row.
    rmSync(`${fixture.path}-wal`, { force: true });
    rmSync(`${fixture.path}-shm`, { force: true });

    const before = snapshot(fixture.dir);
    const run = runReader(home);

    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    expectStoreUnchanged(before, fixture.dir);

    const all = records(run.stdout);
    expect(all[0]).toEqual({
      t: "source",
      format: "ducter-import/1",
      app: "T3 Code",
      account: "t3code",
      reader: "t3code",
      readerVersion: "0.1.0",
    });
    expect(all.at(-1)).toEqual({ t: "end", threads: 2, messages: 8 });

    const threads = ofType(all, "thread");
    expect(threads.map((thread) => thread.id).sort()).toEqual(["t_active", "t_archived"]);
    expect(ofType(all, "thread").find((thread) => thread.id === "t_deleted")).toBeUndefined();

    const active = threadById(all, "t_active");
    expect(active.title).toBe("Fix the flaky WAL test");
    expect(active.folder).toBe("/Users/me/src/hawdb/.worktrees/fix-wal");
    expect(active.repo).toBe("acme/hawdb");
    expect(active.branch).toBe("fix-wal");
    expect(active.model).toBe("gpt-5.5");
    expect(active.createdAt).toBe("2026-10-02T03:11:00.000Z");
    expect(active.updatedAt).toBe("2026-10-02T05:40:12.000Z");
    expect(active.archived).toBe(false);

    const archived = threadById(all, "t_archived");
    expect(archived.title).toBe("归档的中文会话");
    expect(archived.folder).toBe("/Users/me/src/中文项目");
    expect(archived.repo).toBeUndefined();
    expect(archived.archived).toBe(true);

    const activeMessages = messagesOf(all, "t_active");
    expect(activeMessages.map((message) => message.id)).toEqual([
      "m_u1",
      "m_a1",
      "m_attach",
      "m_cjk",
      "m_cjk_a",
      "m_future",
    ]);
    expect(activeMessages.every((message) => message.role === "user" || message.role === "assistant"))
      .toBe(true);
    expect(activeMessages.some((message) => message.text === "You are a helpful assistant.")).toBe(
      false,
    );
    expect(activeMessages.some((message) => message.text === "Partial answer")).toBe(false);
    expect(activeMessages.some((message) => String(message.text).trim() === "")).toBe(false);
    expect(activeMessages.some((message) => message.text === "should not appear")).toBe(false);

    expect(activeMessages.find((message) => message.id === "m_u1")?.at).toBe(
      "2026-10-02T03:11:00.000Z",
    );
    // The column wins over payload.createdAt.
    expect(activeMessages.find((message) => message.id === "m_a1")?.at).toBe(
      "2026-10-02T03:14:31.000Z",
    );
    const future = activeMessages.find((message) => message.id === "m_future");
    expect(future).toBeDefined();
    expect(Date.parse(String(future?.at))).toBeLessThanOrEqual(Date.now());
    expect(future?.at).not.toBe("2999-01-01T00:00:00.000Z");

    expect(activeMessages.find((message) => message.id === "m_cjk")?.text).toBe(
      "修复 WAL 测试的竞态",
    );
    expect(activeMessages.find((message) => message.id === "m_cjk_a")?.text).toBe(
      "先看 checkpoint 的时机。",
    );

    const archivedMessages = messagesOf(all, "t_archived");
    expect(archivedMessages.map((message) => message.text)).toEqual([
      "归档里的中文提问",
      "归档里的中文回答",
    ]);

    expect(skippedOf(all, "t_active")).toEqual([
      { t: "skipped", thread: "t_active", what: "attachment", n: 2 },
      { t: "skipped", thread: "t_active", what: "message", n: 1 },
    ]);
    expect(skippedOf(all, "t_archived")).toEqual([]);

    expect(run.stdout).not.toContain("Deleted thread");
    expect(run.stdout).not.toContain("should not appear");
  });
});

describe("T3 Code V1 store", () => {
  test("falls back to state.sqlite and maps projection_threads / projection_thread_messages", () => {
    const home = makeHome();
    const dir = userdata(home);
    const path = join(dir, "state.sqlite");
    const db = new Database(path);
    db.exec(V1_SCHEMA);

    insertProject(db, {
      id: "p_notes",
      title: "Notes",
      root: "/Users/me/src/notes",
      createdAt: "2026-09-01T00:00:00.000Z",
      updatedAt: "2026-09-02T10:00:00.000Z",
    });
    insertV1Thread(db, {
      id: "v1_thread",
      project: "p_notes",
      title: "旧版会话",
      branch: "main",
      worktreePath: "/Users/me/src/notes/wt",
      createdAt: "2026-09-02T09:00:00.000Z",
      updatedAt: "2026-09-02T09:30:00.000Z",
    });
    insertV1Thread(db, {
      id: "v1_gone",
      project: "p_notes",
      title: "Deleted V1 thread",
      branch: null,
      worktreePath: null,
      createdAt: "2026-09-03T00:00:00.000Z",
      updatedAt: "2026-09-03T00:10:00.000Z",
      deletedAt: "2026-09-03T00:20:00.000Z",
    });

    insertV1Message(db, {
      id: "v1_m1",
      thread: "v1_thread",
      role: "user",
      text: "旧版的第一条",
      createdAt: "2026-09-02T09:00:00.000Z",
    });
    insertV1Message(db, {
      id: "v1_m2",
      thread: "v1_thread",
      role: "assistant",
      text: "旧版的回答",
      createdAt: "2026-09-02T09:05:00.000Z",
    });
    insertV1Message(db, {
      id: "v1_system",
      thread: "v1_thread",
      role: "system",
      text: "system prompt",
      createdAt: "2026-09-02T09:06:00.000Z",
    });
    insertV1Message(db, {
      id: "v1_stream",
      thread: "v1_thread",
      role: "assistant",
      text: "unfinished",
      streaming: 1,
      createdAt: "2026-09-02T09:07:00.000Z",
    });
    insertV1Message(db, {
      id: "v1_attach",
      thread: "v1_thread",
      role: "user",
      text: "附件消息",
      createdAt: "2026-09-02T09:08:00.000Z",
      attachments: [{ id: "x1" }, { id: "x2" }],
    });
    db.close();

    const before = snapshot(dir);
    const run = runReader(home);
    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    expectStoreUnchanged(before, dir);

    const all = records(run.stdout);
    expect(all.at(-1)).toEqual({ t: "end", threads: 1, messages: 3 });
    const thread = threadById(all, "v1_thread");
    expect(thread.title).toBe("旧版会话");
    expect(thread.folder).toBe("/Users/me/src/notes/wt");
    expect(thread.branch).toBe("main");
    expect(thread.model).toBe("gpt-5.5");
    expect(thread.createdAt).toBe("2026-09-02T09:00:00.000Z");
    expect(thread.updatedAt).toBe("2026-09-02T09:30:00.000Z");
    expect(thread.archived).toBe(false);
    expect(ofType(all, "thread").find((row) => row.id === "v1_gone")).toBeUndefined();

    expect(messagesOf(all, "v1_thread").map((message) => message.id)).toEqual([
      "v1_m1",
      "v1_m2",
      "v1_attach",
    ]);
    expect(skippedOf(all, "v1_thread")).toEqual([
      { t: "skipped", thread: "v1_thread", what: "attachment", n: 2 },
    ]);
  });
});

describe("T3 Code WAL store", () => {
  test("reads a live -wal without changing the store or creating sidecars beside it", () => {
    const home = makeHome();
    const dir = userdata(home);
    const path = join(dir, "statev2.sqlite");
    const db = openStore(path, V2_SCHEMA);

    insertProject(db, {
      id: "p_wal",
      title: "WAL",
      root: "/Users/me/src/wal",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:10:00.000Z",
    });
    insertV2Thread(db, {
      id: "wal_thread",
      project: "p_wal",
      title: "Live WAL thread",
      createdAt: "2026-10-01T00:00:00.000Z",
      updatedAt: "2026-10-01T00:10:00.000Z",
      payload: {
        id: "wal_thread",
        projectId: "p_wal",
        title: "Live WAL thread",
        branch: "main",
        worktreePath: "/Users/me/src/wal",
        createdAt: "2026-10-01T00:00:00.000Z",
        updatedAt: "2026-10-01T00:10:00.000Z",
      },
    });
    insertV2Message(db, {
      id: "wal_msg",
      thread: "wal_thread",
      role: "user",
      text: "WAL 里的已提交消息",
      createdAt: "2026-10-01T00:05:00.000Z",
    });

    expect(existsSync(`${path}-wal`)).toBe(true);
    expect(statSync(`${path}-wal`).size).toBeGreaterThan(0);

    const before = snapshot(dir);
    const run = runReader(home);

    expect(run.code).toBe(0);
    expect(run.stderr).toBe("");
    expect(messagesOf(records(run.stdout), "wal_thread")[0]?.text).toBe("WAL 里的已提交消息");
    expectStoreUnchanged(before, dir);
    expect(existsSync(`${path}-wal`)).toBe(true);
    expect(existsSync(`${path}-shm`)).toBe(true);

    db.close();
  });
});

describe("T3 Code missing store", () => {
  test("prints no stream and one plain sentence", () => {
    const home = makeHome();
    userdata(home);

    const run = runReader(home);
    expect(run.code).not.toBe(0);
    expect(run.stdout).toBe("");
    expect(run.stderr.trim()).toBe(
      "T3 Code's conversation history was not found at ~/.t3/userdata/statev2.sqlite.",
    );
  });
});
