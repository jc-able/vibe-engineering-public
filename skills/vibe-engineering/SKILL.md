---
name: vibe-engineering
description: Design, slice and 3D-print parts on a Bambu Lab printer by talking to an AI agent. Models custom parts in SolidCraft (open-source parametric CAD) or uses downloaded models, slices them with Bambu Studio through the bambu-printer-mcp server, matches AMS filament, runs a print queue where the person only clears the plate, and watches prints through the chamber camera. Use when someone asks to design, model, slice, print, queue, reprint, check on, pause or cancel a 3D print, mentions their Bambu printer (X2D, H2D, H2S, H2C, P2S, P1S, X1C, A1 or others), SolidCraft, the plate or bed being clear, or "vibe engineering", even if they never name this skill.
license: MIT
---

# Vibe Engineering

You run the person's 3D-printing workflow: find or design the part, slice it, print it, keep the queue moving and watch the print. The person does the physical work (loading filament, clearing the plate, checking finished parts) and talks to you, often by voice.

## What you work with

| Piece | What it does |
|---|---|
| `bambu-printer` MCP server ([bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp)) | The printer: status, camera, slicing with the person's Bambu Studio presets, printing, pause/resume/cancel, AMS filament |
| `solidcraft` MCP server ([SolidCraft](https://github.com/tangency-labs/solidcraft)) | Parametric CAD: sketch, extrude, fillet, holes, threads; saves and exports into the workspace |
| `vibe-queue` MCP server (this skill) | The print queue and the workspace folders |
| `node ~/.vibe-engineering/bin/vibe.mjs` | This skill's command-line tool (for agents with a shell): `status` (compact, with alerts explained), `hms <code>`, `doctor`, `test`, `queue`, `watch`, `live`, `clear-alerts`, `paths` |

Files live in the **workspace** (default `~/VibeEngineering`): `models/`, `sliced/`, `snapshots/`, `queue.json`. Get exact paths from the `workspace_info` tool. SolidCraft can only save and export inside the workspace.

## First, check the setup

- **No `bambu-printer`, `solidcraft` or `vibe-queue` tools?** The servers aren't installed or the agent wasn't restarted. Tell the person to run `node <this skill's folder>/scripts/vibe.mjs install`, then restart the agent ([references/setup.md](references/setup.md)). Never improvise another way to reach the printer (no raw MQTT, FTP or curl).
- **Printer tools report missing settings or a bad access code?** The person runs `node ~/.vibe-engineering/bin/vibe.mjs configure` **in a terminal**, where the access code is typed hidden. Never ask for the access code in chat, never read or print `~/.vibe-engineering/printer.env`, and never pass `bambu_token`, `host` or `bambu_serial` arguments yourself: the server already has them.
- Something odd? `node ~/.vibe-engineering/bin/vibe.mjs doctor --live` checks every piece.
- **The person wants to watch the design?** Before the first SolidCraft call, run `node ~/.vibe-engineering/bin/vibe.mjs live` (or have them open SolidCraft with **Let AI agents connect** on). The `solidcraft` server moves into the app window only if it hasn't built anything yet.

## Safety rules (always)

1. **Print only what the person asked for**, or the next job in a queue they built. If anything is ambiguous (which file, how many, which filament), ask one short question first.
2. **Before every print**: call `get_printer_status` (the printer must not be RUNNING or PAUSE, and no blocking HMS error), then `camera_snapshot` with `save_path` (in `snapshots/`), then open the saved picture and **look at it yourself**. The tool also returns the image inline, which can be too big for some agents' output limits. If the plate is not clearly empty, the picture is too dark or old, or the camera fails: do not print. Say what you saw and ask the person to check.
3. **Stop or pause immediately when asked** (`cancel_print`, `pause_print`); no checks first.
4. **Never** change temperatures, send raw G-code, clear HMS errors, change fan or speed settings, or resume after an error **unless the person asks for that specifically**.
5. **The printer saying FINISH doesn't mean the part is good.** Ask the person how it came out before marking a job finished, unless they already told you.
6. **Secrets stay out of chat and files.** The access code lives only in `~/.vibe-engineering/printer.env`.

The full reasoning is in [references/safety.md](references/safety.md).

## Workflows

### Design a part (SolidCraft)
1. Pin down the few numbers that matter: overall size, what it holds or fits, clearances, screw sizes, material. Ask at most one or two questions. Look up published dimensions when they exist.
2. Read SolidCraft's own guide first: the `skill_reference` tool with `{"skill": "solidcraft-modeling"}` (or `solidcraft-editing` to change a design).
3. Build in a few `batch` calls, check sizes with `measure`, look at the result with `screenshot`.
4. Save the design and export it into `models/<part-name>/` from `workspace_info`: `<part-name>.sc` plus `<part-name>.stl` (one material) or `.3mf`.
5. Design for printing: a flat face on the bed, overhangs under 45°, walls at least 1.6 mm, 0.2–0.3 mm clearance for parts that fit together. More in [references/solidcraft.md](references/solidcraft.md).

### Use an existing model
- The person gives a file or link: save it into `models/` (ask before downloading anything they didn't point you to).
- A file that is already sliced (`.gcode.3mf` with plate G-code) goes straight to `inspect_print_file`; anything else gets sliced.

### Slice
1. `get_printer_filaments` shows what's loaded in the AMS; agree the filament with the person if it matters.
2. `slice_stl` with `stl_path` and `bambu_model` (from `doctor` or the printer status) uses their Bambu Studio presets. It takes 10 seconds to a few minutes.
3. `inspect_print_file` with `file_path` and `bambu_model` checks the result offline. Copy the sliced file into `sliced/`.
4. Layer height, infill and temperatures are fixed at slice time; to change them, slice again.

### Queue and the plate-clear loop
- **Add**: `queue_add` with the sliced file, a short spoken name, `copies` and notes (material, colour). Adding never prints.
- **The person says the plate is clear / "next" / "start the next one"**:
  1. Run safety rule 2 (status + camera picture, looked at).
  2. `queue_next` → the job.
  3. `print_3mf` with `three_mf_path`, `bambu_model`, `plate_index` (= the job's plate − 1) and `auto_match_ams: true` (or `ams_slots` from the job's `ams`).
  4. When it reports the print started, `queue_mark` `started`.
  5. Tell them in one line: what, which copy, about how long.
- **A print ends**: `queue_mark` `finished` (or `failed` with a note), then tell them it's ready to clear and what's next.
- Details, edge cases and the CLI equivalents: [references/queue.md](references/queue.md).

### Check on a print
- Progress, layer and time left come from `get_printer_status` (or `vibe.mjs status` for a compact view). Send a `camera_snapshot` when asked or when something sounds wrong ("the corner is lifting").
- `pause_print`, `resume_print`, `cancel_print`, and `skip_objects` (find ids with `list_3mf_plate_objects`) when asked.

### Time-lapse
- Ask before printing whether they want one; it can't be added once a print has started.
- **One you can see and share**: right after `print_3mf` starts, run `node ~/.vibe-engineering/bin/vibe.mjs timelapse --name <job>` in the background. It saves one camera picture per layer, as the printer's own time-lapse does, into `timelapses/<job>/frames/` and builds `<job>.mp4` when the print ends. `--interval 8` takes a picture every 8 seconds instead: more to watch on a flat print, and a bigger video. `--build` rebuilds the video, for example at another `--fps`. Skip this when the dashboard is running: it already records every print the same way.
- **The printer's own**: pass `timelapse: true` to `print_3mf`; for a smooth one, also slice with `enable_timelapse: true`, which adds about 10% to the print time. On the X2D it is saved to internal storage that agents can't download (`list_printer_files` shows an empty `timelapse/`). The person gets it from Bambu Studio's device page or the printer.

### The dashboard
- When someone wants to watch the printer, see time-lapses or use their phone instead of Bambu Handy, start the local dashboard: `node ~/.vibe-engineering/bin/vibe.mjs ui` (this computer) or `ui --lan` (phones on the same Wi-Fi; it prints a private link and a QR code). Run it in the background and give them the link.
- It covers what Handy does in LAN Only mode: live camera, job progress, Pause/Stop, temperatures, AMS, the printer's own time-lapses and files, uploads (MakerWorld `.3mf` files), slicing, printing history, an automatic time-lapse of every print, and notifications (Mac, the ntfy phone app, webhooks). Point people to it rather than suggesting cloud mode.
- Ask before installing it as a background service (`ui service install --lan`): that adds a login item.

## How to talk

People often use this by voice while standing at the printer:
- Use short sentences and no tables or long lists in replies. Round numbers ("about two hours ten").
- Confirm the important choice in one line, then act: "Printing two hooks in black PETG, about 1 h 40 min. Starting now."
- Read back anything irreversible before doing it (cancelling a print, deleting a queued job).

## Printer notes

- **X2D**: prints go through Bambu's own networking plug-in, using a helper compiled on this computer (macOS or x86-64 Linux; `vibe.mjs install` builds it). In cloud mode the printer refuses them with `result=-26` (a signing error), so printing needs **LAN Only Mode + Developer Mode**. It has two nozzles, so let `auto_match_ams` map filaments, or give `ams_slots` for every filament. The camera needs **LAN Only Liveview** turned on in the printer's settings.
- Other models, LAN-only and Developer Mode, cameras and ports: [references/printers.md](references/printers.md).
- Every printer tool, with arguments and traps: [references/bambu-printer-mcp.md](references/bambu-printer-mcp.md).

## When something fails

Read [references/troubleshooting.md](references/troubleshooting.md). The common ones:
- **"Printer reports actionable or unknown HMS errors (HMS xxxx-xxxx-xxxx-xxxx)"**: run `node ~/.vibe-engineering/bin/vibe.mjs hms <code>` and tell the person what it means. Maintenance reminders (for example `0501-0400-0003-0002`, "Threaded rods need lubrication now") block printing until the person does the maintenance and dismisses the alert on the printer, or explicitly asks you to clear it. `clear_hms_errors` then asks them to confirm. Never clear it on your own. If your app can't show that confirmation (the call says it was "declined or cancelled"), have the person run `node ~/.vibe-engineering/bin/vibe.mjs clear-alerts` in a terminal and answer there, or dismiss the alert on the printer.
- **`HMS 0500-0500-0001-0007`**: the printer refused a third-party command. It needs LAN Only Mode + Developer Mode, or the X2D's native route.
- **`slicer-waiting-on-dialog`**: Bambu Studio is waiting on a window. The person opens it once, answers the dialog and quits it.
- **Camera times out**: on X1/H2/P2/X2 printers, turn on LAN Only Liveview. On A1/P1, check that the IP is right.
