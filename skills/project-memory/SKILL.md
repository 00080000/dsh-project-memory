---
name: project-memory
description: Recall and maintain this project's long-term memory — indexed docs and code symbols, lessons, decisions, procedures, and cross-session tasks. Use it before re-deriving project context or repeating a past mistake.
---

# Project memory

This repository keeps a memory store at `.dsh-project-memory/` (path configurable). It holds three
kinds of things:

1. **Indexed corpus** — documents (Markdown / PDF / text) and code symbols, with `path:line`
   citations.
2. **Insights** — lessons (`problem → fix`), decisions (`choice + reason`), procedures (steps), and
   experience notes. These are written by agents, across sessions.
3. **Tasks** — cross-session work records with steps and hot files. A session can be bound to one.

Query it before re-deriving; write to it only after something has been verified.

## When to query

- Before asking the human to re-explain the project, a past decision, or "what were we doing".
- Before changing a subsystem: there may be a lesson about its failure modes.
- Before an irreversible action (commit / publish / release / push / deploy / migrate): the store may
  know a prerequisite you would otherwise miss.
- When resuming: call `list_tasks`, then `select_task` if one matches the current work. In a team,
  bind the host team task (`select_task task-<n>`) so the lead and teammates share its task-level
  memory (the returned memory task id starts with `team:`; use that id with the other tools).
  A team task's memory stays inside that team: another team's sessions see no such task in
  `list_tasks` / the panel and cannot read or write it by id.
  Binding is still what drives automatic injection (task card + task-level memories), todo sync
  and the default task scope; for one-off access, `query_memory` / `save_lesson` also accept
  `task_id` (local id or host `task-<n>`) to reach the same task-level memory directly.

## Workflow

1. **Locate context**
   - `query_memory` with `query` = what you actually need ("how are shards written", "why store
     scope", "where is X implemented"). Use it before grepping for orientation, a spec constraint,
     or a past decision.
   - `type`: `all` (default) / `doc` / `symbol` / `experience` / `insight` / `task`.
   - `task_id` (optional): read one task's task-level memory by id — local `tsk_…` or host team
     `task-<n>` — without binding the session. `type: 'task'` lists task records instead; do not
     combine it with `task_id`.
   - `limit`: per layer, default 8, max 20; `type: all` can return up to 3x (docs/symbols, insights,
     experience).
   - Results carry ids and citations. Treat them as evidence: read the cited file when the answer
     matters. If a result is stale or wrong, update that entry in place (`save_lesson` with its id).
2. **Refresh the index if it looks empty or stale**
   - `index_repo root:"<project>"` — incremental; unchanged files are skipped.
   - `index_doc file_path:"…"` — one document, even outside the corpus.
   - `pm_stats` — counts, last index time, per-file list.
3. **Write back what will still be true next session**
   - `save_lesson` — one insight. Give `kind` (`lesson` / `decision` / `procedure`), a one-line
     `title`, and the body: `pattern` + `fix`, or `choice` + `reason`, or `steps`.
   - `remember problem solution` — shorthand for `kind: experience`; it always writes project
     scope, so use `save_lesson` with `scope: 'task'` + `task_id` for task-level experience.
   - `files`: project-relative paths the conclusion is about.
   - Similar entries are merged or overwritten automatically; a near match returns its id instead
     of creating a duplicate.
   - `trigger.when`: when this should be recalled. `ops` (action names: `file-write` / `file-delete` /
     `shell-run` / `git-commit` / `git-push` / `release` / `npm-publish` / `go-public` / `deploy` /
     `migrate` / `render-doc` / `index-doc` / `read-image` / `fetch-web` / `run-bench` / `query-memory`),
     `writes` (project-relative paths about to change; `*` wildcards allowed), `intents` (words the
     human would use; CJK ≥2 chars, latin ≥5 chars). **`when` is the only trigger surface: without
     it the entry is retrieval-only.** `guard` only narrows and all conditions must hold: `paths`
     (write target must match one), `not_paths`, `hosts` (e.g. `wsl`), `tags` (profile tag
     intersection). `prevents` records what breaks without it. Do **not** write a trigger you have
     not seen fire.
   - `scope`: `task` (bound task, or pass `task_id` — a host `task-<n>` gets its memory anchor on
     first task-scope write, no `select_task` needed), `project` (the default when there is no
     bound task and no `task_id`), `global` (rarely).
4. **Correct or delete**
   - Same `id` + new fields = in-place update (old value kept in `prev`).
   - `forget id_or_query` is a real delete, no undo. Prefer ids. Keyword matching is query-side
     coverage (matched query terms ÷ query terms); over the cap (default 10) nothing is deleted and
     candidates are listed. The 5 most recently deleted entries are kept in that layer's
     `deleted.json` (the result prints the path) — read it and save again to recover a mis-delete.

## Rules

- Memory is evidence, not authority. Re-check the file before acting on a citation.
- Do not save: progress narration, temporary state, secrets/credentials, anything derivable from the
  code in one read.
- One durable entry beats five observations. Merge by updating the existing id.
- Keep the criterion and the command; run-specific values (versions, counts, branch names) stay
  out of the entry.
- Write in the same language the project uses; keep titles short and searchable.
- The store self-ignores in git; do not commit it unless the human explicitly wants memory in the repo.

## Diagnostics

Run from a shell (no dsh required):

```bash
node <this-skill-dir>/scripts/pm-digest.mjs <project-root>
node <this-skill-dir>/scripts/pm-digest.mjs <project-root> --json
node <this-skill-dir>/scripts/pm-digest.mjs <project-root> --memory-dir <name>
```

It prints store size, insight/task counts, trigger coverage, and staleness. Use it when memory looks
empty, suspiciously large, or when you need to explain what is stored. The store directory is usually
`.dsh-project-memory`; if the project configures another `memoryDir`, pass it with `--memory-dir`
(or `DSH_PROJECT_MEMORY_DIR`) — without either, a single store-shaped directory directly under the
root is picked up and reported as `auto-detected`, and the "no memory store" message says how to pass it.
