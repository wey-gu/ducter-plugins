// T3 Code history reader for Ducter's `ducter-import/1` format.
//
// The store is opened read only and never written. A live T3 Code store is in WAL mode, so a
// read-only connection can need the -shm file; when the store's -wal exists (or the read-only
// open fails), the database and its sidecars are copied into DUCTER_PLUGIN_TMP and the copy is
// read. The person's store is never opened for writing and no sidecar is created next to it.
//
// V2 is `orchestration_v2_projection_threads` / `orchestration_v2_projection_messages` with
// `payload_json`; V1 is `projection_threads` / `projection_thread_messages`. Every row is
// guarded on its own: a malformed row is skipped (and counted) so the rest of the run goes on.

import { Database } from "bun:sqlite";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";

const APP = "T3 Code";
const ACCOUNT = "t3code";
const READER = "t3code";
const READER_VERSION = "0.1.0";
const FORMAT = "ducter-import/1";

const TITLE_MAX = 200;
const ID_MAX = 200;
const TEXT_MAX_BYTES = 256 * 1024;
const MESSAGES_MAX = 20_000;

type Row = Record<string, unknown>;

interface Counts {
  threads: number;
  messages: number;
}

let tempDir: string | undefined;

function emit(record: Row): void {
  process.stdout.write(`${JSON.stringify(record)}\n`);
}

function stop(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function userDataDir(): string {
  const home = process.env.HOME?.trim() || homedir();
  return join(home, ".t3", "userdata");
}

function tryParseObject(value: unknown): Row | undefined {
  if (typeof value !== "string" || !value.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Row) : undefined;
  } catch {
    return undefined;
  }
}

function parseObject(value: unknown): Row {
  return tryParseObject(value) ?? {};
}

function objectOf(value: unknown): Row | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Row) : undefined;
}

function stringOf(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function hasValue(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0) return false;
  return typeof value === "string" ? value.trim() !== "" : true;
}

function clampTitle(value: string | undefined): string {
  const chars = [...(value ?? "").trim()];
  return chars.slice(0, TITLE_MAX).join("") || "Untitled";
}

function parseTime(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    const milliseconds = value < 1_000_000_000_000 ? value * 1000 : value;
    return Number.isFinite(milliseconds) ? milliseconds : undefined;
  }
  if (typeof value !== "string" || !value.trim()) return undefined;
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) ? milliseconds : undefined;
}

function isStreaming(column: unknown, payload: Row): boolean {
  if (typeof column === "number") return column !== 0;
  if (typeof column === "string") return column === "1" || column.toLowerCase() === "true";
  return payload.streaming === true;
}

function normalizeRepo(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  let repo = value.trim();
  if (!repo) return undefined;

  const scp = /^[^@\s]+@([^:\s]+):(.+)$/.exec(repo);
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(repo)) {
    repo = `${scp[1]}/${scp[2]}`;
  } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(repo)) {
    try {
      const url = new URL(repo);
      repo = `${url.hostname}${url.pathname}`;
    } catch {
      return undefined;
    }
  }

  repo = repo
    .replace(/\/pull\/\d+.*$/i, "")
    .replace(/\/-\/merge_requests\/\d+.*$/i, "")
    .replace(/\/tree\/.*$/i, "")
    .replace(/\/blob\/.*$/i, "")
    .replace(/\.git$/i, "")
    .replace(/\/+$/g, "");

  if (!repo || /\s/.test(repo) || !repo.includes("/")) return undefined;
  return repo.slice(0, 300);
}

/** The repository the thread's payload knows, as a Git address or owner/name. */
function repoFromPayload(payload: Row): string | undefined {
  const values: unknown[] = [];
  for (const key of [
    "repository",
    "repo",
    "repositoryWebUrl",
    "repositoryUrl",
    "repoUrl",
    "remoteUrl",
    "gitUrl",
    "gitRemote",
    "gitRemoteUrl",
  ]) {
    values.push(payload[key]);
    const asObject = objectOf(payload[key]);
    if (asObject) {
      values.push(
        asObject.repository,
        asObject.repositoryWebUrl,
        asObject.remoteUrl,
        asObject.url,
        asObject.webUrl,
      );
      if (typeof asObject.owner === "string" && typeof asObject.name === "string") {
        values.push(`${asObject.owner}/${asObject.name}`);
      }
    }
  }

  const identity = objectOf(payload.repositoryIdentity);
  if (identity) {
    values.push(identity.webUrl, identity.canonicalKey, identity.displayName);
    const origin = objectOf(identity.origin);
    if (origin) values.push(origin.canonicalKey, origin.remoteUrl, origin.displayName);
    const locator = objectOf(identity.locator);
    if (locator) values.push(locator.remoteUrl);
    if (typeof identity.owner === "string" && typeof identity.name === "string") {
      values.push(`${identity.owner}/${identity.name}`);
    }
  }

  for (const key of ["linkedPullRequest", "branchPullRequest"]) {
    const pullRequest = objectOf(payload[key]);
    if (pullRequest) {
      values.push(pullRequest.repository, pullRequest.repositoryWebUrl, pullRequest.url);
    }
  }
  if (Array.isArray(payload.pullRequests)) {
    for (const item of payload.pullRequests) {
      const pullRequest = objectOf(item);
      if (pullRequest) {
        values.push(pullRequest.repository, pullRequest.repositoryWebUrl, pullRequest.url);
      }
    }
  }

  const repositories = values
    .map(normalizeRepo)
    .filter((repo): repo is string => !!repo);
  // Prefer the app's own owner/name over a web URL when it offers both.
  return (
    repositories.find((repo) => repo.split("/").filter(Boolean).length === 2) ?? repositories[0]
  );
}

function tempCopy(source: string): string {
  const root = process.env.DUCTER_PLUGIN_TMP?.trim() || tmpdir();
  mkdirSync(root, { recursive: true });
  tempDir = mkdtempSync(join(root, "t3code-"));
  const copy = join(tempDir, basename(source));
  copyFileSync(source, copy);
  chmodSync(copy, 0o600);
  for (const suffix of ["-wal", "-shm"]) {
    const sidecar = source + suffix;
    if (existsSync(sidecar)) {
      copyFileSync(sidecar, copy + suffix);
      chmodSync(copy + suffix, 0o600);
    }
  }
  return copy;
}

function uriPath(path: string): string {
  return path
    .split("/")
    .map((part) => encodeURIComponent(part))
    .join("/");
}

/** Force SQLite to open the file now: a lazy read-only handle can look open and fail later. */
function ensureReadable(db: Database): void {
  db.run("PRAGMA query_only = ON");
  db.query("SELECT name FROM sqlite_master LIMIT 1").get();
}

function openCopy(copy: string): Database {
  const hasWal = existsSync(`${copy}-wal`);
  let db: Database | undefined;
  try {
    db = new Database(copy, { readonly: true });
    ensureReadable(db);
    return db;
  } catch {
    try {
      db?.close();
    } catch {
      // already closed
    }
  }

  if (hasWal) {
    // A copied WAL without a usable -shm: SQLite may rebuild the temp shm. This is the copy in
    // DUCTER_PLUGIN_TMP, never the person's store, and query_only keeps it read only.
    const writable = new Database(copy, { readonly: false });
    try {
      ensureReadable(writable);
      return writable;
    } catch (error) {
      writable.close();
      throw error;
    }
  }

  // A WAL-mode file whose sidecars are gone cannot be opened read only by SQLite (it wants a
  // -shm). immutable=1 reads the main file, which holds every committed row that was
  // checkpointed; there is no -wal here to hold later ones.
  const immutable = new Database(`file:${uriPath(copy)}?immutable=1`, { readonly: true });
  try {
    ensureReadable(immutable);
    return immutable;
  } catch (error) {
    immutable.close();
    throw error;
  }
}

/**
 * Open a store without writing beside it. A -wal means a copy, because SQLite may otherwise
 * need to create a -shm next to the person's file. A clean WAL-mode file also falls back to a
 * copy when SQLite refuses the read-only open.
 */
function openReadOnly(source: string): Database {
  if (existsSync(`${source}-wal`) || existsSync(`${source}-shm`)) {
    return openCopy(tempCopy(source));
  }
  let db: Database | undefined;
  try {
    db = new Database(source, { readonly: true });
    ensureReadable(db);
    return db;
  } catch {
    try {
      db?.close();
    } catch {
      // already closed
    }
    return openCopy(tempCopy(source));
  }
}

function hasTable(db: Database, name: string): boolean {
  return !!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
}

function columnsOf(db: Database, table: string): Set<string> {
  if (!hasTable(db, table)) return new Set();
  const rows = db.query(`PRAGMA table_info(${table})`).all() as { name?: unknown }[];
  return new Set(rows.map((row) => String(row.name ?? "")));
}

function projectJoin(columns: Set<string>): string {
  return columns.has("workspace_root")
    ? "LEFT JOIN projection_projects p ON p.project_id = t.project_id"
    : "";
}

function workspaceExpression(columns: Set<string>): string {
  return columns.has("workspace_root") ? "p.workspace_root" : "NULL";
}

function threadRecord(input: {
  id: string;
  title: string;
  folder?: string;
  repo?: string;
  branch?: string;
  model?: string;
  createdAt: string;
  updatedAt: string;
  archived: boolean;
}): Row {
  return {
    t: "thread",
    id: input.id,
    title: input.title,
    ...(input.folder ? { folder: input.folder } : {}),
    ...(input.repo ? { repo: input.repo } : {}),
    ...(input.branch ? { branch: input.branch } : {}),
    ...(input.model ? { model: input.model } : {}),
    createdAt: input.createdAt,
    updatedAt: input.updatedAt,
    archived: input.archived,
  };
}

function messageRecord(thread: string, id: string, role: string, text: string, at: string): Row {
  return { t: "msg", thread, id, role, text, at };
}

function writeSkipped(thread: string, what: string, n: number): void {
  if (n > 0) emit({ t: "skipped", thread, what, n });
}

function readV2(db: Database): Counts {
  const threadColumns = columnsOf(db, "orchestration_v2_projection_threads");
  const messageColumns = columnsOf(db, "orchestration_v2_projection_messages");
  const projectColumns = columnsOf(db, "projection_projects");

  const threadSql = `
    SELECT
      t.thread_id AS thread_id,
      t.project_id AS project_id,
      t.title AS title,
      t.created_at AS created_at,
      t.updated_at AS updated_at,
      ${threadColumns.has("archived_at") ? "t.archived_at" : "NULL"} AS archived_at,
      ${threadColumns.has("deleted_at") ? "t.deleted_at" : "NULL"} AS deleted_at,
      ${threadColumns.has("payload_json") ? "t.payload_json" : "NULL"} AS payload_json,
      ${workspaceExpression(projectColumns)} AS workspace_root
    FROM orchestration_v2_projection_threads t
    ${projectJoin(projectColumns)}
    ORDER BY t.updated_at ASC, t.thread_id ASC
  `;

  const messageSql = `
    SELECT
      message_id,
      role,
      ${messageColumns.has("streaming") ? "streaming" : "NULL"} AS streaming,
      ${messageColumns.has("created_at") ? "created_at" : "NULL"} AS created_at,
      ${messageColumns.has("updated_at") ? "updated_at" : "NULL"} AS updated_at,
      ${messageColumns.has("payload_json") ? "payload_json" : "NULL"} AS payload_json
    FROM orchestration_v2_projection_messages
    WHERE thread_id = ?
    ORDER BY ${messageColumns.has("created_at") ? "created_at" : "rowid"}, message_id
  `;

  const counts: Counts = { threads: 0, messages: 0 };
  const seenThreads = new Set<string>();
  const now = Date.now();

  for (const row of db.query(threadSql).all() as Row[]) {
    try {
      const threadId = stringOf(row.thread_id);
      if (!threadId || threadId.length > ID_MAX || seenThreads.has(threadId)) continue;

      const payload = parseObject(row.payload_json);
      if (hasValue(row.deleted_at) || hasValue(payload.deletedAt)) continue;

      const title = clampTitle(stringOf(row.title) ?? stringOf(payload.title));
      let createdMs =
        parseTime(row.created_at) ?? parseTime(payload.createdAt) ?? parseTime(row.updated_at);
      let updatedMs =
        parseTime(row.updated_at) ?? parseTime(payload.updatedAt) ?? createdMs;
      if (createdMs === undefined) createdMs = now;
      if (updatedMs === undefined) updatedMs = createdMs;
      createdMs = Math.min(createdMs, now);
      updatedMs = Math.min(updatedMs, now);
      if (updatedMs < createdMs) updatedMs = createdMs;

      const selection =
        objectOf(payload.modelSelection) ??
        tryParseObject(payload.modelSelection) ??
        parseObject(row.model_selection_json);
      const folder =
        stringOf(payload.worktreePath) ??
        stringOf(row.worktree_path) ??
        stringOf(row.workspace_root);
      const archived = hasValue(row.archived_at) || hasValue(payload.archivedAt);

      let messageRows: Row[];
      try {
        messageRows = db.query(messageSql).all(threadId) as Row[];
      } catch {
        continue;
      }

      seenThreads.add(threadId);
      emit(
        threadRecord({
          id: threadId,
          title,
          folder,
          repo: repoFromPayload(payload),
          branch: stringOf(payload.branch) ?? stringOf(row.branch),
          model: stringOf(selection?.model),
          createdAt: new Date(createdMs).toISOString(),
          updatedAt: new Date(updatedMs).toISOString(),
          archived,
        }),
      );
      counts.threads++;

      let attachments = 0;
      let skippedMessages = 0;
      let emittedMessages = 0;
      const seenMessages = new Set<string>();

      for (const message of messageRows) {
        try {
          const parsedPayload = tryParseObject(message.payload_json);
          if (!parsedPayload && hasValue(message.payload_json)) {
            skippedMessages++;
            continue;
          }
          const messagePayload = parsedPayload ?? {};
          const knownAttachments = Array.isArray(messagePayload.attachments)
            ? messagePayload.attachments.length
            : 0;
          attachments += knownAttachments;

          const role = stringOf(message.role) ?? stringOf(messagePayload.role);
          if (role !== "user" && role !== "assistant") continue;
          if (isStreaming(message.streaming, messagePayload)) continue;

          const text = stringOf(messagePayload.text);
          if (!text || !text.trim()) continue;

          const messageId = stringOf(message.message_id);
          if (!messageId || messageId.length > ID_MAX || seenMessages.has(messageId)) {
            skippedMessages++;
            continue;
          }
          if (new TextEncoder().encode(text).length > TEXT_MAX_BYTES) {
            skippedMessages++;
            continue;
          }
          if (emittedMessages >= MESSAGES_MAX) {
            skippedMessages++;
            continue;
          }

          const atMs =
            parseTime(message.created_at) ??
            parseTime(messagePayload.createdAt) ??
            updatedMs;
          seenMessages.add(messageId);
          emit(messageRecord(threadId, messageId, role, text, new Date(Math.min(atMs, now)).toISOString()));
          emittedMessages++;
          counts.messages++;
        } catch {
          skippedMessages++;
        }
      }

      writeSkipped(threadId, "attachment", attachments);
      writeSkipped(threadId, "message", skippedMessages);
    } catch {
      continue;
    }
  }

  return counts;
}

function readV1(db: Database): Counts {
  const threadColumns = columnsOf(db, "projection_threads");
  const messageColumns = columnsOf(db, "projection_thread_messages");
  const projectColumns = columnsOf(db, "projection_projects");

  const threadSql = `
    SELECT
      t.thread_id AS thread_id,
      t.project_id AS project_id,
      t.title AS title,
      t.created_at AS created_at,
      t.updated_at AS updated_at,
      ${threadColumns.has("archived_at") ? "t.archived_at" : "NULL"} AS archived_at,
      ${threadColumns.has("deleted_at") ? "t.deleted_at" : "NULL"} AS deleted_at,
      ${threadColumns.has("branch") ? "t.branch" : "NULL"} AS branch,
      ${threadColumns.has("worktree_path") ? "t.worktree_path" : "NULL"} AS worktree_path,
      ${threadColumns.has("model_selection_json") ? "t.model_selection_json" : "NULL"} AS model_selection_json,
      ${workspaceExpression(projectColumns)} AS workspace_root
    FROM projection_threads t
    ${projectJoin(projectColumns)}
    ORDER BY t.updated_at ASC, t.thread_id ASC
  `;

  const messageSql = `
    SELECT
      message_id,
      role,
      ${messageColumns.has("text") ? "text" : "NULL"} AS text,
      ${messageColumns.has("is_streaming") ? "is_streaming" : "NULL"} AS is_streaming,
      ${messageColumns.has("created_at") ? "created_at" : "NULL"} AS created_at,
      ${messageColumns.has("updated_at") ? "updated_at" : "NULL"} AS updated_at,
      ${messageColumns.has("attachments_json") ? "attachments_json" : "NULL"} AS attachments_json
    FROM projection_thread_messages
    WHERE thread_id = ?
    ORDER BY ${messageColumns.has("created_at") ? "created_at" : "rowid"}, message_id
  `;

  const counts: Counts = { threads: 0, messages: 0 };
  const seenThreads = new Set<string>();
  const now = Date.now();

  for (const row of db.query(threadSql).all() as Row[]) {
    try {
      const threadId = stringOf(row.thread_id);
      if (!threadId || threadId.length > ID_MAX || seenThreads.has(threadId)) continue;
      if (hasValue(row.deleted_at)) continue;

      const title = clampTitle(stringOf(row.title));
      let createdMs = parseTime(row.created_at) ?? parseTime(row.updated_at);
      let updatedMs = parseTime(row.updated_at) ?? createdMs;
      if (createdMs === undefined) createdMs = now;
      if (updatedMs === undefined) updatedMs = createdMs;
      createdMs = Math.min(createdMs, now);
      updatedMs = Math.min(updatedMs, now);
      if (updatedMs < createdMs) updatedMs = createdMs;

      const selection = parseObject(row.model_selection_json);
      const folder = stringOf(row.worktree_path) ?? stringOf(row.workspace_root);

      let messageRows: Row[];
      try {
        messageRows = db.query(messageSql).all(threadId) as Row[];
      } catch {
        continue;
      }

      seenThreads.add(threadId);
      emit(
        threadRecord({
          id: threadId,
          title,
          folder,
          branch: stringOf(row.branch),
          model: stringOf(selection.model),
          createdAt: new Date(createdMs).toISOString(),
          updatedAt: new Date(updatedMs).toISOString(),
          archived: hasValue(row.archived_at),
        }),
      );
      counts.threads++;

      let attachments = 0;
      let skippedMessages = 0;
      let emittedMessages = 0;
      const seenMessages = new Set<string>();

      for (const message of messageRows) {
        try {
          if (typeof message.attachments_json === "string") {
            try {
              const parsed: unknown = JSON.parse(message.attachments_json);
              if (Array.isArray(parsed)) attachments += parsed.length;
            } catch {
              // A broken attachments column is not the message's text; keep the message.
            }
          }

          const role = stringOf(message.role);
          if (role !== "user" && role !== "assistant") continue;
          if (isStreaming(message.is_streaming, {})) continue;

          const text = stringOf(message.text);
          if (!text || !text.trim()) continue;

          const messageId = stringOf(message.message_id);
          if (!messageId || messageId.length > ID_MAX || seenMessages.has(messageId)) {
            skippedMessages++;
            continue;
          }
          if (new TextEncoder().encode(text).length > TEXT_MAX_BYTES) {
            skippedMessages++;
            continue;
          }
          if (emittedMessages >= MESSAGES_MAX) {
            skippedMessages++;
            continue;
          }

          const atMs =
            parseTime(message.created_at) ?? parseTime(message.updated_at) ?? updatedMs;
          seenMessages.add(messageId);
          emit(messageRecord(threadId, messageId, role, text, new Date(Math.min(atMs, now)).toISOString()));
          emittedMessages++;
          counts.messages++;
        } catch {
          skippedMessages++;
        }
      }

      writeSkipped(threadId, "attachment", attachments);
      writeSkipped(threadId, "message", skippedMessages);
    } catch {
      continue;
    }
  }

  return counts;
}

function cleanup(): void {
  if (!tempDir) return;
  const dir = tempDir;
  tempDir = undefined;
  try {
    rmSync(dir, { recursive: true, force: true });
  } catch {
    // A leftover temp copy is not worth failing the import.
  }
}

function main(): void {
  const userdata = userDataDir();
  const candidates = [join(userdata, "statev2.sqlite"), join(userdata, "state.sqlite")].filter(
    (path) => existsSync(path) && statSync(path).isFile(),
  );

  if (candidates.length === 0) {
    stop("T3 Code's conversation history was not found at ~/.t3/userdata/statev2.sqlite.");
  }

  for (const candidate of candidates) {
    let db: Database;
    try {
      db = openReadOnly(candidate);
    } catch {
      cleanup();
      continue;
    }

    const isV2 = hasTable(db, "orchestration_v2_projection_threads");
    const isV1 = hasTable(db, "projection_threads");
    if (!isV2 && !isV1) {
      db.close();
      cleanup();
      continue;
    }

    emit({
      t: "source",
      format: FORMAT,
      app: APP,
      account: ACCOUNT,
      reader: READER,
      readerVersion: READER_VERSION,
    });

    let counts: Counts;
    try {
      counts = isV2 ? readV2(db) : readV1(db);
    } catch {
      try {
        db.close();
      } catch {
        // already closed
      }
      cleanup();
      stop("T3 Code's conversation history could not be read.");
    }

    emit({ t: "end", threads: counts.threads, messages: counts.messages });
    db.close();
    cleanup();
    return;
  }

  stop("T3 Code's conversation history was not found at ~/.t3/userdata/statev2.sqlite.");
}

try {
  main();
} catch {
  cleanup();
  stop("T3 Code's conversation history could not be read.");
}

