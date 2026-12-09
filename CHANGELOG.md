# Changelog

## Unreleased

### Time-lapse: one picture per layer

Time-lapses now take one camera picture each time the printer starts a new layer, the way Bambu's own time-lapse does, plus one opening and one closing picture. Before, the dashboard saved a picture every 6 seconds and the `timelapse` command one every 8, so a video grew with the print's length: about 11 MB per hour of printing, with about 33 MB of pictures on disk per hour while it printed. Per layer, a 160-layer print is about 160 pictures however long it runs.

- Dashboard: new setting `timelapseMode` (`layer`, the default, or `interval`), shown under Me › Settings › Time-lapse as "Each layer" or "On a timer". In layer mode it asks the camera for single pictures, so the camera connection is only open around each layer change.
- `vibe.mjs timelapse` records per layer by default; `--interval N` keeps the old picture-every-N-seconds behaviour.
- A flat print with few layers makes a very short video (26 layers is under a second at 30 fps). The timer is the better choice for those.
- Found on the first live run (X2D, firmware 01.03.00.00): while a new job prepares, the printer still reports the layer the last job ended on (26, then 0, 1, 2, ...). The recorder waited to pass that number and took no pictures, and the history counted it as this job's progress. Both now follow the printer's number down as well as up.

### Local dashboard (`vibe.mjs ui`)

A web app for desktop and phone that replaces Bambu Handy, so the printer can stay in LAN Only + Developer Mode:

- Devices page: live camera (RTSP through ffmpeg, or the A1/P1 camera port), the current job with its thumbnail, Pause/Resume/Stop, temperatures for both X2D nozzles, bed and chamber, speed, light, the AMS (colours, remaining, humidity) and the queue.
- Files: time-lapses and print files from this computer, the printer's USB drive (FTPS) and the printer's own storage (Bambu's local file link through a small helper built on first use). Play, download and print again.
- Models: your designs; upload a `.3mf` or `.stl` from the phone or computer and slice it with Bambu Studio for your printer.
- Me: printing history (kept locally), queue, filament, device and firmware, alerts, settings, notifications, phone access with a QR code, away-from-home access through Tailscale, and a LAN Only vs. cloud guide.
- An automatic time-lapse of every print, and notifications when a print finishes, fails, stops or pauses or the printer raises an alert: macOS Notification Center, the ntfy phone app, webhooks and the open page.
- `ui service install` keeps it running as a launchd agent (macOS) or systemd user service (Linux).
- Print dialog: live "check the build plate" picture, a plate-empty tick that clears whenever the printer's state changes, a Filament choice (auto-match, external spool, or a tray per filament), plate choice, and plain sentences when the AMS doesn't hold the sliced filament.
- Safety questions from bambu-printer-mcp (MCP elicitation) are shown to the person and answered only on their yes; Stop goes out at once, even while another command runs.
- Security: this computer only unless `--lan`; other devices need a private link; host allow-list, CSRF checks, no CORS; the access code and serial never reach the browser. "Sign out other devices" (or `ui rotate-token`) replaces the key and closes open streams; `--require-token` for setups behind a proxy; `ui link` prints the current link.
- `vibe.mjs uninstall` removes the dashboard's background service, and `install` restarts it so it runs the new files.
- Reviewed by two rounds of independent agents (security, back end, files, printing, web app), with every finding verified before it was fixed.
- Original name, logo, icons and printer drawings; not affiliated with Bambu Lab.
- Tests: `node --test tests/*.test.mjs` (CI runs all of them).

### Second live test: the dashboard in LAN Only mode

On an X2D with firmware 01.03.00.00 in LAN Only + Developer Mode, the dashboard ran as a background service and drove a real print. It started the print, turned the light off and on, paused, changed the speed, resumed and stopped. The printer confirmed each one within a few seconds. Fixed during the test:

- `ui service install` wrote the launchd agent but never started it (the commands' arguments were passed the wrong way). Installing over a running copy then failed with launchd error 5, because `bootout` finishes in the background. The installer now waits for the old copy to go and retries.
- When the background copy on macOS can't reach the printer, it now points to the Local Network privacy setting.
- The left nozzle showed a phantom "EXT-R" spool. Firmware 01.03 marks an empty left extruder as `0xFEFF`. Slots are now decoded the way Bambu Studio does (`ams_id << 8 | slot`, slot 255 = none, external spool 254 = left, 255 = right). A slot is shown only while the extruder holds filament.
- Names for print stages 36–77 from newer firmware, for example "Checking the bed for objects".
- A stopped print was recorded, and notified, as failed. The X2D sends FAILED one report before the "stopped" code. The history now waits up to 15 s for that code, reads its short form (16396 in `mc_print_error_code`), and counts a FAILED right after Stop on the dashboard as stopped. The Devices page reads "Stopped" instead of "Failed" for such a print.
- The print dialog now picks trays itself when Auto would refuse. It keeps every tray Auto would match exactly, picks the closest tray for each filament left, and says why in a note. Auto needs the exact Bambu filament and colour, and an STL sliced in the dashboard asks for the slicer's default green PLA. This also applies to queued jobs saved with Auto. Trays, sliced plates and files in the printer's own storage now carry the filament's product code (`tray_info_idx`).
- An independent review of these fixes found 8 problems, all fixed:
  - a late "Stop ok" event could mark the next print's real failure as stopped;
  - a Stop pressed after a failure relabelled that failure;
  - a restart during the 15-second wait lost the failure;
  - the Local Network hint now appears only on macOS 15 and later, and only for the "no route to host" error;
  - queued jobs, files in the printer's storage, and the dialog's notes needed the filament-matching changes too.

### Earlier in this release

First live end-to-end test passed. A snowman was designed live in SolidCraft (each stage's volume matched the planned value), sliced with Bambu Studio for an X2D, queued, camera-checked and printed from Claude Code over the X2D's native route. The printer was on firmware 01.01.00.80 in LAN Only + Developer Mode. Cloud mode, and LAN Only without Developer Mode, both refuse the print with `result=-26`.

Found during that test:

- `bambu-printer` now runs behind a small relay. When `printer.env` changes (for example, `configure` runs after an agent is already open), the next tool call restarts the server with the new settings, so agents don't need restarting.
- New `status` command: compact state, progress and temperatures, with each HMS alert explained. The raw report is about 10 KB.
- New `hms <code>` command: explains alert codes, using bambu-printer-mcp's Bambu Studio tables and Bambu Studio's own local tables, and recognises the codes Bambu hides.
- New `clear-alerts` command: clears printer alerts after a person confirms in the terminal, for apps that can't show the server's confirmation dialogs. The CLI's MCP client can now answer elicitation forms interactively.
- New `live` command: opens SolidCraft with its agent channel, so the agent builds in the window while you watch.
- New `timelapse` command: saves chamber-camera frames during a print and builds an MP4 with ffmpeg when the job ends. The printer's own time-lapse is off unless `print_3mf` gets `timelapse: true`, and on the X2D it stays in internal storage agents can't reach.
- The installer prefers a Node.js path that survives upgrades (Homebrew's, or PATH's) for agent configs.
- Docs: always pass `save_path` to `camera_snapshot` and open the file (the inline image can exceed agent output limits); how to handle maintenance reminders such as "Threaded rods need lubrication now" (`0501-0400-0003-0002`); the correct SolidCraft preference path; exporting with `lay_on_print_faces`.

## 0.1.0 (2026-12-03)

First version.

- Agent Skill `vibe-engineering`: workflows for designing (SolidCraft), slicing (Bambu Studio via bambu-printer-mcp), queueing and printing. Includes safety rules and reference pages for setup, tools, the queue, printers and troubleshooting.
- `vibe.mjs` CLI with no dependencies: `install`, `configure` (hidden access-code entry), `discover` (SSDP), `doctor`, read-only `test`, `queue`, `watch`, `paths`, `uninstall`.
- Installer for Claude Code, Claude Desktop, Codex, Antigravity, Cursor, OpenCode (1.x and 2.x), GitHub Copilot / VS Code, Gemini CLI, Devin / Windsurf. It backs up every config, writes only its own entries, and running it again changes nothing.
- `vibe-queue` MCP server, so agents without a shell (Claude Desktop chat, Cowork) can run the queue.
- Pins bambu-printer-mcp 1.1.108 and applies its required dependency patch that new npm versions skip. Builds the X2D native print helper.
