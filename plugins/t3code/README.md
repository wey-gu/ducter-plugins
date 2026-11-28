# T3 Code reader

For people leaving T3 Code who want their past conversations kept in Ducter's **Past tasks**,
read only.

## What it reads

It reads T3 Code's local history from `~/.t3/userdata/statev2.sqlite`. When that store is
absent it reads the older `~/.t3/userdata/state.sqlite`. In the V2 store it reads the project,
thread and message projection tables. In the V1 store it reads the older `projection_threads`
and `projection_thread_messages` tables. It reads a thread's title, branch, worktree path and
model selection, and each visible message's role, text, time and attachment count. It reads
only those stores and the temporary copies it makes of them. It does not go online.

## Read only

The store is opened read only, and every connection sets `PRAGMA query_only`. A live T3 Code
store uses WAL, so when a `-wal` file is present the database and its `-wal` and `-shm` files
are copied into Ducter's temporary folder and the copy is read. The original database, WAL and
shared-memory files are never written. No `-wal` or `-shm` file is created beside them.

## What it brings

One thread per T3 Code thread, with its title, its own day, its project folder, its repository
when the thread knows one, its branch and its model. User and assistant messages with text are
brought. Archived threads are brought and marked archived. Deleted threads are left out.
Attachments are counted in a skipped record instead of being brought.

## What it never brings

Tool calls and their output, thinking, system messages, unfinished streaming messages, and the
bytes of attachments or images. It never changes T3 Code, never continues a conversation, and
never sends anything.

## Version and author

Version 0.1.0. Author: the Ducter authors. T3 Code is made by T3 Tools Inc.; this reader is
independent and is not endorsed by them.
