# Troubleshooting

Run `node ~/.vibe-engineering/bin/vibe.mjs doctor --live` first. It checks every piece and says what to do next.

## Setup

| Symptom | Cause | Fix |
|---|---|---|
| The agent has no `bambu-printer` / `solidcraft` / `vibe-queue` tools | Not installed for that agent, or the agent wasn't restarted | `vibe.mjs install`, then restart the agent ([setup.md](setup.md)). In Claude Code, start a new session. |
| The servers show as failed in Claude Desktop or Cursor | The GUI app can't find `node` | The entries use node's full path. If node moved (an upgrade or version manager), run `install` again. |
| `bambu-printer-mcp is not installed` | No runtime | `vibe.mjs install` (needs network access once) |
| `bambu-printer-mcp's compatibility patch failed` | A dependency changed under the pinned package | `vibe.mjs install --force-runtime` |
| A config file was skipped as "not plain JSON" | The file has comments (JSONC) | Add the entries by hand from [setup.md](setup.md). The installer never rewrites a file it can't parse safely. |
| Codex gives errors about its binary | The `codex` CLI install is broken | Reinstall Codex (`npm i -g @openai/codex` or the app). `~/.codex/config.toml` is still correct. |

## Printer connection

| Symptom | Cause | Fix |
|---|---|---|
| `Printer not reachable … 8883` | Wrong IP, printer off, or a different network | `vibe.mjs discover`, then `configure`. Set a DHCP reservation. |
| Authentication or `Not authorized` errors | Wrong access code, or it was refreshed on the printer | `vibe.mjs configure` (type the new code). Agents that are already open pick up the new settings on their next printer call; there's no need to restart them. |
| `connected: false` from `get_printer_status` | The server can't reach the printer with its settings | `vibe.mjs doctor --live`. If the CLI works but an older agent session doesn't, restart that agent's `bambu-printer` server (in Claude Code: `/mcp`). |
| "Printer reports actionable or unknown HMS errors (HMS …)" | An alert is active on the printer. bambu-printer-mcp refuses to print, heat or resume past any alert that Bambu documents with text, including maintenance reminders | `vibe.mjs hms <code>` explains it. Tested on an X2D: `0501-0400-0003-0002` is "Threaded rods need lubrication now". The person does the maintenance, then dismisses the alert on the printer screen. Or they explicitly ask the agent to run `clear_hms_errors`, which asks them to confirm. Bambu's own lookup: https://wiki.bambulab.com/en/hms/home |
| `HMS 0500-0500-0001-0007`, "printer rejected the print command" | Firmware 01.08.05+ refuses third-party commands outside LAN Only + Developer Mode | Turn on LAN Only Mode and Developer Mode ([printers.md](printers.md)), then `clear_hms_errors` only when the person asks. On the X2D, check that the native helper is built (`doctor`). |
| `Bambu native local print failed (…): native_print result=-26` (X2D) | Bambu's signing error: the printer is in cloud mode and accepts only print commands signed with your Bambu account | Turn on LAN Only Mode **and** Developer Mode, then print again (LAN Only alone still gives -26). On the X2D: Settings → LAN Only, then tap "LAN Only" to open its page → Developer Mode (only for 3D printing). Status and the camera keep working. |
| `553 Could not create file` on upload (X1C) | The printer refuses FTPS uploads | `print_3mf` with `connection_mode: "bambu_native"` (needs the helper: `install --native`) |
| `-4030` from the native helper | Certificate exchange with the plug-in failed | The server retries once. If it keeps failing, restart the printer and rebuild the helper (`install --force-runtime`). |
| Dispatch "unconfirmed" | The printer didn't report the new job within 15 s | Check `get_printer_status` and the printer screen **before** resending, or it may print twice. |

## Camera

| Symptom | Cause | Fix |
|---|---|---|
| Timeout on X1/H2/P2/X2 | LAN Only Liveview is off, or ffmpeg is missing | Turn on LAN Only Liveview in the printer's settings. Install ffmpeg (`brew install ffmpeg`). |
| Timeout on A1/P1 | Wrong IP, or the camera is off | Check the IP and the printer's camera setting |
| A dark picture | The chamber light is off | `set_light` on, then take the picture again |

## Slicing

| Symptom | Cause | Fix |
|---|---|---|
| `slicer-waiting-on-dialog` | Bambu Studio is waiting on a window (an update, a crash-recovery question, a login) | Open Bambu Studio once, answer the dialog, quit it, slice again |
| Preset not found | Bambu Studio hasn't installed the printer's presets | Open Bambu Studio, add the printer (and nozzle size), quit, retry |
| The slice is very slow or times out in the agent | A large model, or the agent's tool time limit | Simplify or split the model. Use Claude Code or Codex for very large slices ([setup.md](setup.md#time-limits)). |
| A multi-colour file prints in one colour | AMS mapping missing | `resolve_3mf_ams_slots` then `print_3mf` with `auto_match_ams: true` or full `ams_slots` |

## SolidCraft

| Symptom | Cause | Fix |
|---|---|---|
| Export refused: path not allowed | The path is outside the workspace | Save into `workspace_info.models`. The server only gets `--allow-path` for the workspace. |
| The agent's design never shows in the app | The app isn't accepting agents (off by default), or the server built something before the app was listening | `vibe.mjs live` (opens SolidCraft with `--control 27878`), or SolidCraft → Preferences → Assistant → Agents through MCP → Let AI agents connect. Then restart the agent's `solidcraft` server if it already built something headless. |
| `SolidCraft was not found` | Not installed | Install the app (https://github.com/tangency-labs/solidcraft/releases) or uv (`uvx solidcraft`) |
