# Lody

This plugin is for people who are leaving Lody and want their past Lody conversations in
Ducter. It is a reader for Settings › Import. Ducter shows the conversations it brings in under
**做过的事 / Past tasks**, read only.

## What it reads

It reads your Lody conversations through the `lody` command that is already signed in on this
computer. The command may read Lody's own files under `~/.lody/**` and `~/.lody-oss/**`; the
reader itself opens no files and reads nothing else.

It starts only these commands:

```sh
lody workspace list --json
lody session list --workspace <workspace> --all --json
lody session show <session> --json
lody session history <session> --all --jsonl
```

The command goes online, because Lody keeps sessions on its service. The reader sends nothing to
Lody. It reads what your existing Lody login can already see.

## What it brings in

One conversation becomes one past task with its title, repository, branch and times. Only the
visible words come in: your messages and the assistant's finished replies. Tool calls, thinking,
plans and system messages are left out. An assistant reply that was still being written is left
out too, so a half answer is never imported. Attachments are counted as skipped, not copied.
Conversations from a workspace this computer is not authorized to read because it is encrypted
are skipped, and the readable workspaces still come in.

## Read only

Nothing in Lody changes. The reader never sends, answers or continues a Lody conversation, and it
writes no files. Bringing Lody in again adds only conversations and messages that are new.

If `lody` is not installed or is signed out, the reader prints no records and says so in one
plain sentence on stderr.

## Version and author

Version 0.1.0. Made by the Ducter authors,
https://github.com/wey-gu/ducter-plugins.
