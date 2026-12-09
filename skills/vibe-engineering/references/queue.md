# The print queue

The queue is how the person ends up only clearing the plate. It is a JSON file in the workspace (`queue.json`). Agents use it through the `vibe-queue` MCP tools, or the CLI when they have a shell. **Nothing in the queue prints by itself**: a print starts only when an agent calls `print_3mf`, after the plate-clear check.

## Job fields

```json
{
  "id": "jmilk3x2f1a", "name": "headphone hook",
  "file": "/Users/me/VibeEngineering/sliced/headphone-hook.gcode.3mf",
  "plate": 1, "copies": 2, "printed": 1, "failed": 0,
  "ams": "auto", "notes": "black PETG",
  "status": "queued", "added": "2026-12-03T22:10:00.000Z",
  "history": [{ "at": "…", "event": "started", "copy": 1 }, { "at": "…", "event": "finished" }]
}
```

`status` is `queued` → `printing` → `queued` again (until every copy is printed) → `done`. A failed copy adds 1 to `failed` and goes back to `queued`.

## Tools and commands

| MCP tool (`vibe-queue`) | CLI (`node ~/.vibe-engineering/bin/vibe.mjs queue …`) |
|---|---|
| `workspace_info` | `paths --json` |
| `queue_add {file, name, copies, plate, ams, notes}` | `add <file> --name X --copies N --plate N --ams auto --notes "…"` |
| `queue_list {all}` | `list [--all] [--json]` |
| `queue_next` | `next [--json]` |
| `queue_mark {id, event: started}` | `start <id>` |
| `queue_mark {id, event: finished}` | `done <id>` |
| `queue_mark {id, event: failed, note}` | `fail <id> --notes "…"` |
| `queue_move {id, position}` | `move <id> <position>` |
| `queue_remove {id}` | `remove <id>` |
| `queue_clear_done` | `clear` |

Jobs can be named by id, a unique id prefix, or their exact name.

## The plate-clear protocol

When the person says "plate's clear", "next", "start the next one" or similar:

1. `get_printer_status`. If it's `RUNNING` or `PAUSE`, say so and stop. If it's `FINISH` or `FAILED` and a job is marked printing, first ask how that print came out and mark it `finished` or `failed`.
2. `camera_snapshot` (turn the chamber light on with `set_light` if the picture is dark), then **look at it**. Continue only if the build plate is clearly empty. Otherwise describe what you see ("there's still something at the front left") and wait.
3. `queue_next`. With nothing waiting, say so and offer to queue something.
4. `print_3mf` with `three_mf_path: job.file`, `bambu_model`, `plate_index: job.plate - 1`, and `auto_match_ams: true` when `job.ams` is `auto`, otherwise `ams_slots` from it.
5. If it reports `started`, call `queue_mark started`. If it's "unconfirmed", check `get_printer_status` before doing anything else. Never send the same job twice blind.
6. Tell the person in one line: "Starting the headphone hook, copy 2 of 3, about 1 h 10 min."

When a print ends (the person tells you, `watch` announces it, or status shows `FINISH`), mark the job and tell them what's next.

## Being told when a print finishes

`node ~/.vibe-engineering/bin/vibe.mjs watch` polls the printer every 30 seconds (`--interval`). When a print finishes, fails or pauses, it posts a macOS notification and says it out loud (`--quiet` keeps it silent). Run it in a terminal tab that stays open. It only reads status: it never starts a print.
