# Ducter plugins

Readers that bring another app's past conversations into Ducter's **做过的事 / Past tasks**, read
only. This repository is the official one Ducter knows. Every plugin here is listed in
[`index.json`](index.json) at a pinned commit and content hash, and that listing is what Ducter
shows as **Ducter 查过这个版本 / Ducter checked this version**.

The format is [`ducter-import/1`](https://github.com/wey-gu/ducter/blob/main/docs/import.md):
JSON lines on standard output. A reader is a program, not a module loaded into Ducter: it gets no
UI, no Log handle, no credential and (unless its manifest declares an online command) no network.
Ducter runs it inside the OS sandbox with only the paths the manifest declares, and core's import
service is the only writer.

## Use one

In Ducter, open **Settings › 导入 / Import**. The plugins in this repository appear under
**可以带进来的 / Available**; **带进来 / Bring them in** installs one at the pinned commit, then the
consent card names every path it reads and every command it starts.

From a terminal:

```sh
ducter plugin source list
# add someone else's repository, then open Settings › Import
ducter plugin source add https://github.com/someone/ducter-plugins
```

## Layout

```
index.json                     every plugin: id, path, version, commit, content hash, app, icon
plugins/<id>/ducter-plugin.json  the manifest
plugins/<id>/main.ts            the reader
plugins/<id>/icon.png           the app's icon (PNG or SVG, ≤ 256 KB)
plugins/<id>/README.md          who it is for, what it reads, what it does not bring
plugins/<id>/test/              `bun test` over a fake store
scripts/index.ts                computes every hash and writes index.json
```

## Write a plugin

1. Copy `plugins/t3code` as a start. Keep the reader dependency-free: it runs with Ducter's own
   Bun and `bun install` never runs.
2. Declare exactly what it opens in `ducter-plugin.json`:

```json
{
  "format": "ducter-plugin/1",
  "id": "acme-notes",
  "kind": "importer",
  "version": "0.1.0",
  "name": { "en": "Acme Notes", "zh": "Acme 笔记" },
  "app": { "name": "Acme Notes", "icon": "icon.png" },
  "author": { "name": "Your name" },
  "emits": "ducter-import/1",
  "run": ["bun", "main.ts"],
  "reads": ["~/Library/Application Support/AcmeNotes/**/*.sqlite*"],
  "starts": [],
  "uses": [],
  "detect": ["~/Library/Application Support/AcmeNotes/store.sqlite"],
  "ducter": "^0.1"
}
```

- `reads` is every path the reader opens, literally; `~` is the home folder and a glob grants only
  its static root. Nothing outside this list is readable, and only Ducter's temporary folder is
  writable.
- `uses` names a command the reader starts, and is the only way a run may go online. Each use has
  the literal words its consent card shows:

```json
"uses": [{
  "command": "lody",
  "online": true,
  "why": {
    "en": "It reads your conversations with the lody command already signed in on this computer, and goes online.",
    "zh": "它会用你电脑上已经登录的 lody 命令读你的对话，会联网。"
  }
}]
```

  A use that is not online gets no network. A plugin that declares `online` and is not listed in
  this repository at that exact version needs a second, explicit tick on its consent card before
  it can run (**它会联网，没有人替你检查过 / It will go online, and nobody has checked it for you**).
- `run` uses Ducter's own Bun for `bun`; any other command is resolved on the person's PATH.
- `detect` is checked by file existence only: it decides whether the plugin is offered first. Never
  read the store to detect it.
- `app.icon` and the index's `icon` name a PNG or SVG inside the plugin, at most 256 KB. Ducter
  shows it in the shared clay tile; without one the app's initial stays.
- The reader prints `ducter-import/1`: a `source` record, then each `thread` and its visible
  `msg` records, optional `skipped` counts, and one `end`. Visible user and assistant words only:
  no tool calls, thinking, system prompts or unfinished replies. Read the other app's store without
  changing it (a SQLite store with `?mode=ro` / a read-only connection, tolerating WAL).

3. Write a test that builds a small fake store in a temporary folder and asserts the printed
   threads and messages. `plugins/t3code/test` builds its SQLite fixture from the app's own
   migrations; `plugins/lody/test` puts a fake `lody` on a temporary PATH. Never read the person's
   real store in a test.
4. Run `bun test`, then commit the plugin files. Run `bun scripts/index.ts` and commit
   `index.json`: the pinned commit is the commit that contains the plugin bytes.

## Add your own repository

You do not need this repository. Any git repository with an `index.json` at its root works:

```json
{
  "format": "ducter-plugins/1",
  "plugins": [
    { "id": "acme-notes", "path": "plugins/acme-notes", "version": "0.1.0",
      "commit": "0123456789abcdef", "hash": "<sha256>", "app": "Acme Notes", "icon": "icon.png" }
  ]
}
```

- `hash` is the content hash of the plugin folder: every file's path (relative to the plugin
  folder, `/` separators, sorted) and bytes, each followed by a NUL byte, hashed with SHA-256.
  `scripts/index.ts` in this repository is the reference implementation; copy it.
- `commit` is the repository commit that contains those exact bytes. Ducter checks it out and
  verifies the hash before installing; a mismatch is refused.
- Add the repository in **Settings › 导入 › 插件仓库 › 加一个插件仓库 / Add a plugin repository**, or
  with `ducter plugin source add <git-url>`. Its plugins say **你加的 / Added by you**. Unless this
  official index lists the same id, version and hash, they also say **没有人替你检查过 / Nobody has
  checked it for you**.
- Updating a repository plugin is the same one tap as any other; a version that reads more asks
  again.

## What is here

| Plugin | App | Reads | Network |
|---|---|---|---|
| `lody` | Lody | `~/.lody/**`, `~/.lody-oss/**`, through the person's signed-in `lody` command | yes, through `lody` |
| `t3code` | T3 Code | `~/.t3/userdata/**` (SQLite, read only) | no |

## Credits

- The Lody icon is from [LodyAI/Lody](https://github.com/LodyAI/Lody) (Apache-2.0). See
  `plugins/lody/NOTICE`.
- The T3 Code icon is from [T3 Tools Inc.'s t3code](https://github.com/pingdotgg/t3code) (MIT). See
  `plugins/t3code/NOTICE`.
- The rest of this repository is Apache-2.0, copyright the Ducter authors. See [`LICENSE`](LICENSE).
