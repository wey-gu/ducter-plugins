// The one writer of index.json: every plugin folder's content hash, its version, its app name,
// its icon and the repository commit it is pinned to.
//
// The hash is the same one Ducter's plugin host computes (D668/D-PENDING): every file's path
// (relative to the plugin folder, `/` separators, sorted) and bytes, each followed by a NUL byte.
// A `.git` folder and `.DS_Store` are the only things left out. Ducter checks this hash again at
// install and before every run, so a plugin repository's index is a promise about exact bytes.
//
//   bun scripts/index.ts            # write index.json
//   bun scripts/index.ts --check    # exit 1 when index.json is out of date (for a pre-commit hook)
//   bun scripts/index.ts --commit <sha>   # pin to a commit other than HEAD
//
// Commit the plugin files first, then run this and commit index.json. The pinned commit is the
// commit that contains the plugin bytes, which is the parent of the index-only commit.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, lstatSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { execFileSync } from "node:child_process";

const root = join(import.meta.dir, "..");
const args = process.argv.slice(2);
const check = args.includes("--check");
const commitAt = args.indexOf("--commit");

function commit(pluginPath?: string): string {
  if (commitAt >= 0 && args[commitAt + 1]) return args[commitAt + 1]!;
  if (process.env.DUCTER_PLUGINS_COMMIT) return process.env.DUCTER_PLUGINS_COMMIT;
  try {
    // The commit that last changed this plugin's bytes — not HEAD once index.json is committed
    // in its own commit. That is the commit an install checks out.
    const args = pluginPath ? ["log", "-1", "--format=%H", "--", pluginPath] : ["rev-parse", "HEAD"];
    const out = execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim();
    if (out) return out;
    return execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    // Before the first commit there is no pin; the lead's real repository always has one.
    return "0000000";
  }
}

function files(dir: string, base = dir, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === ".git" || e.name === ".DS_Store") continue;
    const p = join(dir, e.name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) throw new Error(`a plugin may not contain a symlink: ${relative(root, p)}`);
    if (st.isDirectory()) files(p, base, out);
    else if (st.isFile()) out.push(relative(base, p));
  }
  return out;
}

function contentHash(dir: string): string {
  const h = createHash("sha256");
  for (const f of files(dir).sort()) {
    h.update(f.split(/[\\/]/).join("/"));
    h.update("\0");
    h.update(readFileSync(join(dir, f)));
    h.update("\0");
  }
  return h.digest("hex");
}

interface Manifest {
  id?: unknown;
  version?: unknown;
  kind?: unknown;
  app?: { name?: unknown; icon?: unknown };
  ducter?: unknown;
}

const plugins: {
  id: string;
  path: string;
  version: string;
  commit: string;
  hash: string;
  app?: string;
  kind?: "theme";
  icon?: string;
}[] = [];

for (const name of readdirSync(join(root, "plugins"), { withFileTypes: true })) {
  if (!name.isDirectory()) continue;
  const dir = join(root, "plugins", name.name);
  const raw = JSON.parse(readFileSync(join(dir, "ducter-plugin.json"), "utf8")) as Manifest;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const version = typeof raw.version === "string" ? raw.version.trim() : "";
  const kind = typeof raw.kind === "string" ? raw.kind.trim() : "";
  if (!id || id !== name.name) throw new Error(`plugins/${name.name}/ducter-plugin.json: id must be ${name.name}`);
  if (!version) throw new Error(`plugins/${id}: version is required`);
  if (kind === "theme") {
    // D-PENDING: a theme has no app; its name comes from its token file.
    plugins.push({ id, path: `plugins/${id}`, version, commit: commit(`plugins/${id}`), hash: contentHash(dir), kind: "theme" });
    continue;
  }
  const app = typeof raw.app?.name === "string" ? raw.app.name.trim() : "";
  const icon = typeof raw.app?.icon === "string" ? raw.app.icon.trim() : "";
  if (!app) throw new Error(`plugins/${id}: app.name is required for an importer`);
  plugins.push({ id, path: `plugins/${id}`, version, commit: commit(`plugins/${id}`), hash: contentHash(dir), app, ...(icon ? { icon } : {}) });
}

plugins.sort((a, b) => a.id.localeCompare(b.id));
const text = `${JSON.stringify({ format: "ducter-plugins/1", plugins }, null, 2)}\n`;
const file = join(root, "index.json");
const before = (() => {
  try {
    return readFileSync(file, "utf8");
  } catch {
    return "";
  }
})();
if (check) {
  if (before !== text) {
    console.error("index.json is out of date: run `bun scripts/index.ts` and commit it");
    process.exit(1);
  }
  console.log(`index.json is current (${plugins.length} plugins)`);
} else {
  writeFileSync(file, text);
  console.log(`wrote index.json (${plugins.length} plugins)`);
}
