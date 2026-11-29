# Agent Instructions

Work is tracked in breakdown itself, not beads. See the Work Tracking section below and `CLAUDE.md`.

## Non-Interactive Shell Commands

**ALWAYS use non-interactive flags** with file operations to avoid hanging on confirmation prompts.

Shell commands like `cp`, `mv`, and `rm` may be aliased to include `-i` (interactive) mode on some systems, causing the agent to hang indefinitely waiting for y/n input.

**Use these forms instead:**
```bash
# Force overwrite without prompting
cp -f source dest           # NOT: cp source dest
mv -f source dest           # NOT: mv source dest
rm -f file                  # NOT: rm file

# For recursive operations
rm -rf directory            # NOT: rm -r directory
cp -rf source dest          # NOT: cp -r source dest
```

**Other commands that may prompt:**
- `scp` - use `-o BatchMode=yes` for non-interactive
- `ssh` - use `-o BatchMode=yes` to fail instead of prompting
- `apt-get` - use `-y` flag
- `brew` - use `HOMEBREW_NO_AUTO_UPDATE=1` env var

## Work Tracking

Work is tracked in breakdown itself, as `work_item` nodes (contract: `packages/core/src/work-items.ts`), through the brain MCP tools. Beads is retired in this repo (2026-11-25): don't run `bd`, and never `bd init`.

- Find work: `brain_ready` (pass `specId` to scope it to one OpenSpec change), or `brain_list` with `nodeTypes: ["work_item"]` and a `project` predicate.
- Create: `brain_write` with `nodeType: "work_item"`, `externalId: "breakdown:<change-name>"` (one item per OpenSpec change or task group), metadata `{status, priority, project, spec_id, assignee}`.
- Order and hierarchy: `brain_link` with `blocks` (source must close before target can be worked) or `child_of` (source is a child of target).
- Change status, priority or assignee with `brain_update_work_item`, never by re-sending the node. Close with a `closed_reason`.
- Don't use TodoWrite, TaskCreate or markdown TODO lists for project work.
- Work items are per machine. Breakdown is developed on more than one laptop, each with its own database and its own feature focus; git and OpenSpec are the only shared surface. An OpenSpec change with no work item in this machine's brain is being driven from another machine: leave it alone unless asked.

## Session Completion

Subordinate to explicit user and orchestrator instructions.

1. **File work items** for anything that needs follow-up.
2. **Run quality gates** if code changed: `pnpm check`.
3. **Update work item status:** close finished work, update in-progress items.
4. **Git:** don't commit or push unless the user asks. At handoff, report `git status` and the commands you'd run.
5. **Hand off:** changes, validation, work item status, and anything blocked.
