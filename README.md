# Vibe Engineering

**Talk to your AI agent; it designs the part, slices it and prints it on your Bambu Lab printer. You just clear the plate.**

Vibe Engineering is an [Agent Skill](https://agentskills.io) plus a one-command installer. It connects any MCP-capable AI agent on your computer to three local servers:

- **[bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp)**: printer status, chamber camera, slicing with your own Bambu Studio presets, printing, AMS filament matching, pause/resume/cancel.
- **[SolidCraft](https://github.com/tangency-labs/solidcraft)**: open-source parametric CAD (Rust), so the agent can design real, dimensioned parts.
- **vibe-queue** (included): a print queue. You clear the plate, say "next", and the agent checks the camera and starts the next job.

```
"Make me a hook for my headphones that clamps on a 30 mm desk, print two in black PETG."

  agent ─▶ solidcraft     designs the clamp hook, measures it, exports an STL
        ─▶ bambu-printer  slices it for your printer, finds black PETG in the AMS
        ─▶ vibe-queue     queues 2 copies
        ─▶ bambu-printer  status + camera check: plate empty? → prints copy 1

"Plate's clear."
  agent ─▶ camera check ─▶ prints copy 2
```

> **Status:** early (0.1.0). This is the source snapshot for the Wavewing build. Tested end to end on macOS with a Bambu Lab X2D (firmware 01.01.00.80, LAN Only + Developer Mode): a snowman designed live in SolidCraft, sliced, queued, camera-checked and printed from Claude Code. The dashboard's printing and controls were tested on the same printer on firmware 01.03.00.00. Every other model listed below is supported by the underlying servers, but hasn't been tested with this skill yet.

## Wavewing kinetic dragon

This is the public Vibe Engineering skill and installer shown in the [Kinetic Dragon video](https://youtu.be/fcn8CnvpEB0). Get both versions of the dragon, the editable files, and the illustrated build guide in the [AI Vice Community](https://aivicecommunity.com/?page=home&post=3a49cfa4-4692-85d1-8c40-35a82885bbac). You can build the hand-cranked version without installing the skill.

## Works with

| Agent | MCP servers | Skill |
|---|---|---|
| Claude Code | ✓ (`claude mcp`) | ✓ `~/.claude/skills` |
| Claude Desktop (Chat, Cowork, Code) | ✓ | upload the generated zip |
| Codex (CLI, IDE, ChatGPT/Codex app) | ✓ `~/.codex/config.toml` | ✓ `~/.agents/skills` |
| Antigravity | ✓ `~/.gemini/config/mcp_config.json` | ✓ `~/.gemini/config/skills` |
| Cursor | ✓ `~/.cursor/mcp.json` | ✓ `~/.agents/skills` |
| OpenCode | ✓ `opencode.json` (1.x and 2.x) | ✓ `~/.agents/skills` |
| GitHub Copilot (VS Code, CLI) | ✓ `~/.copilot/mcp-config.json` | ✓ `~/.copilot/skills` |
| Gemini CLI, Devin Desktop / Windsurf | ✓ | ✓ `~/.agents/skills` |

## Requirements

- macOS or Linux (Windows: the skill and servers work, but the installer is untested there).
- **Node.js 20+** (24+ recommended).
- **Bambu Studio** (its command-line slicer and printer presets are used for slicing). OrcaSlicer also works.
- **SolidCraft**: the [desktop app](https://github.com/tangency-labs/solidcraft/releases) (lets you watch the agent model live), or just [uv](https://docs.astral.sh/uv/) so `uvx solidcraft` works.
- **ffmpeg**, for camera pictures on X1, H2, P2S and X2D printers (`brew install ffmpeg`).
- The X2D needs Xcode's command-line tools (`xcode-select --install`) to compile its print helper.
- A Bambu Lab printer on the same network, plus its **LAN access code** (on the printer's screen).

## Install

```bash
git clone https://github.com/jc-able/vibe-engineering-public.git
cd vibe-engineering-public
./install.sh --dry-run
# After reviewing the changes:
./install.sh
```

The installer:
1. Finds every agent on the computer.
2. Installs bambu-printer-mcp (pinned version) into `~/.vibe-engineering/runtime`.
3. Adds the three servers to each agent, backing up every config file first.
4. Creates the workspace `~/VibeEngineering`.
5. Installs the skill.

Options: `--agents claude-code,cursor` (pick agents), `--dry-run` (show the plan, change nothing), `--link` (development mode). Run it again any time; it only touches its own entries.

Then save your printer's details. The access code is typed with hidden input and stored only in `~/.vibe-engineering/printer.env` (mode 600):

```bash
node ~/.vibe-engineering/bin/vibe.mjs configure
```

Check everything, including a live read-only call to the printer:

```bash
node ~/.vibe-engineering/bin/vibe.mjs doctor --live
```

Run a read-only end-to-end test. It reads the printer status, takes a camera picture, designs a 20 mm cube in SolidCraft and slices it. It never prints.

```bash
node ~/.vibe-engineering/bin/vibe.mjs test
```

Restart your agents (quit Claude Desktop completely, start a new Claude Code session, restart Cursor, Antigravity, OpenCode or the Codex app). For Claude Desktop, also upload `~/.vibe-engineering/vibe-engineering-skill.zip` under Customize → Skills.

Installing just the skill from GitHub also works with the [skills CLI](https://github.com/vercel-labs/skills) (`npx skills add jc-able/vibe-engineering-public --skill vibe-engineering -g`). The agent then runs the installer from the skill folder the first time it needs the printer.

### Printer settings

- **Printing from an agent needs LAN Only Mode + Developer Mode** (printer: Settings → Network). Bambu Handy and cloud printing stop while that's on. In cloud mode, agents can still read status, see the camera and slice. On an X2D, printing in cloud mode fails with a signing error (`result=-26`).
- On X1, H2, P2 and X2 printers, turn on **LAN Only Liveview** so agents can see the plate. See [printers.md](skills/vibe-engineering/references/printers.md).

## Using it

Talk to it the way you'd talk to someone standing at the printer:

- "Design a 40 mm cable clip for a 6 mm cable, print four in white PLA."
- "Here's a phone stand STL. Slice it and queue three."
- "What's in the AMS?" · "How long is left?" · "Show me the print." · "Pause it." · "Skip the part that came loose."
- "Plate's clear." / "Next." The agent looks through the camera, then starts the next job.

**Voice:** use Claude Code's `/voice` (hold Space; `/voice tap` sends when you tap again), voice mode in the Claude, ChatGPT and Codex apps, or macOS Dictation in any app.

**Watch the design happen:** run `node ~/.vibe-engineering/bin/vibe.mjs live` before asking for a part. SolidCraft opens, and the agent builds the model in its window while you watch.

**Time-lapse:** ask for one before the print starts. `node ~/.vibe-engineering/bin/vibe.mjs timelapse --name hook` saves one camera picture per layer to `~/VibeEngineering/timelapses/hook/`, as the printer's own time-lapse does, and builds `hook.mp4` when the print ends. `--interval 8` takes a picture every 8 seconds instead, which shows more of a flat print and makes a bigger video. The printer's own time-lapse (`timelapse: true` when printing) stays on the printer.

**Get told when it's done:** run `node ~/.vibe-engineering/bin/vibe.mjs watch` in a terminal you leave open. It posts a notification and says "Print finished, please clear the plate". It only reads the printer's status.

## The dashboard (works in LAN Only mode)

A local web app that does what the Bambu Handy app does, without Bambu's cloud, so you can leave the printer in **LAN Only + Developer Mode** all the time (that's the mode agents need to print). It runs on your computer and talks to the printer over your own network. It opens on desktop and phone.

```bash
node ~/.vibe-engineering/bin/vibe.mjs ui          # this computer only: opens http://127.0.0.1:7420
node ~/.vibe-engineering/bin/vibe.mjs ui --lan    # phones on your Wi-Fi too: prints a private link and a QR code
```

What it shows and does:

- **Devices**: live camera, the current job (thumbnail, progress, layer, time left), Pause/Resume/Stop, nozzle, bed and chamber temperatures, speed, chamber light, the AMS with filament colours and humidity, and the print queue.
- **Files**: time-lapses and print files from this computer, the printer's USB drive, and the printer's own storage, where its time-lapses and print history live (read over the printer's local file link, as Bambu Studio does; needs Bambu Studio and the Xcode Command Line Tools or another C++ compiler on this computer). Play, download, or **Print again**.
- **Models**: your own designs. **Upload** a `.3mf` or `.stl` from your phone or computer (for example a MakerWorld download), **slice it** with Bambu Studio on this computer for your printer, then print it.
- **Me**: printing history, the queue, filament, device and firmware details, alerts, settings and notifications.
- **Automatic time-lapse** of every print, saved to `~/VibeEngineering/timelapses/`. It takes one camera picture per layer, as the printer's own time-lapse does, so a video stays a few megabytes however long the print runs. Me › Settings can switch it to a picture every few seconds.
- **Notifications** when a print finishes, fails, stops or pauses, or the printer shows a new alert: in macOS Notification Center, on your phone through the free [ntfy](https://ntfy.sh) app (works anywhere), or to any webhook (Home Assistant, Discord, Slack). Set them up in Me › Notifications.
- **Away from home** without cloud mode: install [Tailscale](https://tailscale.com) on your computer and phone, then use the links in Me › Away from home.
- **Keep it running** after you close the terminal or log out: `node ~/.vibe-engineering/bin/vibe.mjs ui service install --lan` (a launchd agent on macOS, a systemd user service on Linux). `ui service uninstall` removes it. On macOS, allow node to find devices on your local network if asked. If the background dashboard says it can't reach the printer, turn on node in System Settings › Privacy & Security › Local Network.
- **Add to Home Screen** on the phone to use it like an app. After **Sign out other devices**, the icon shows a box: paste the new link there to sign it in again.

**When you still need cloud mode:** rarely. Firmware updates can stay in LAN Only (download the file from Bambu Lab's website and update from a USB drive on the printer), or you can switch to cloud, update and switch back. One-tap printing from MakerWorld or Handy needs the cloud: download the `.3mf` and upload it to the dashboard instead. Me › LAN Only and cloud has the full list.

**Tested so far** on an X2D. In cloud mode (firmware 01.01.00.80): status, camera, AMS, the printer's own time-lapses and files, uploads and slicing, and a 4.5-hour print recorded start to finish (history entry, automatic time-lapse and the "Print finished" notification). In LAN Only + Developer Mode (firmware 01.03.00.00), with the dashboard running as the background service: a print started from the dashboard, then the light off and on, Pause, a speed change, Resume and Stop. The printer confirmed each one within a few seconds, and the print was recorded in the history with its time-lapse. The external spool sides (254 left, 255 right) follow Bambu Studio's own code and match the printer's reports, but no print has fed from an external spool yet.

**Safety in the dashboard:** a print only starts after you tick "The build plate is empty" next to a live camera picture, and the tick clears whenever the printer's state changes. When the printer tools ask a safety question (for example after an error was cleared), the dashboard shows it to you instead of answering for you. Stop never waits behind another command. The print dialog lets you choose the filament: match the AMS automatically, use the external spool, or pick a tray for each filament.

**Privacy and access:** only this computer can open the dashboard unless you start it with `--lan`. Other devices then need the private link (it signs them in with a cookie). Requests from other websites are refused. The printer's access code and serial number never reach the browser. Notifications go to ntfy or a webhook only if you set one up, and carry just the print name and result. Lost a phone, or shared the link by mistake? Use **Sign out other devices** on Me › Open on your phone (or run `vibe.mjs ui rotate-token`): it makes a new private key, the old link stops working, and live views still open on other devices close. Two things to know: the dashboard uses plain HTTP on your network, so for phones away from home use Tailscale (it encrypts the connection) rather than opening a port on your router; and don't put it behind a reverse proxy or tunnel. Proxies that add an `X-Forwarded-For` header are treated as remote devices, but ones that don't (nginx's default `proxy_pass`, HAProxy without `option forwardfor`, socat, `ssh -R`, `tailscale serve --tcp`) look like this computer and give everyone full control without the link. If you need one anyway, start the dashboard with `--require-token` (also for `ui service install`): then this computer needs the private link too, and `vibe.mjs ui link` shows it. Like bambu-printer-mcp, the camera's ffmpeg process gets the access code in its arguments, so other user accounts on the same computer could see it in the process list. Not affiliated with Bambu Lab: the name, logo, icons and drawings are original.

## Safety

The agent never prints without a reason (your request, or the next job in a queue you built). Before every print it looks at a camera picture and won't start if the plate isn't clearly empty. It stops or pauses the moment you ask. It doesn't change temperatures, clear printer errors or send raw G-code unless you ask for that specifically. bambu-printer-mcp also checks the model, nozzle, materials and temperature limits before sending any job.

You still own the physical side: keep a smoke detector near the printer, and watch a few full cycles before leaving it alone. See [safety.md](skills/vibe-engineering/references/safety.md).

## Where things live

| Path | What |
|---|---|
| `~/VibeEngineering/` | Workspace: `models/`, `sliced/`, `snapshots/`, `templates/`, `timelapses/`, `queue.json`, `history.json` |
| `~/.vibe-engineering/printer.env` | Printer IP, serial, model and **access code** (private, mode 600) |
| `~/.vibe-engineering/bin/vibe.mjs` | The CLI every agent's server entry runs |
| `~/.vibe-engineering/runtime/` | Pinned bambu-printer-mcp (and the X2D helper) |
| `~/.vibe-engineering/backups/` | A copy of each agent config before it was changed |
| `~/.agents/skills/vibe-engineering/` | The installed skill (agents link to it) |
| `~/.vibe-engineering/ui/` | Dashboard settings, its private sign-in key (`auth.json`, mode 600), thumbnail cache and log |

Everything runs locally: nothing is exposed to the internet, and no data leaves your network except what your AI agent itself sends to its model, and dashboard notifications if you set up ntfy or a webhook.

## CLI reference

```
node ~/.vibe-engineering/bin/vibe.mjs <command>

install    [--agents …|all] [--link] [--workspace DIR] [--native] [--no-mcp] [--no-skill] [--dry-run]
configure  [--host IP --serial SN --model x2d --nozzle 0.4 --bed textured_plate]
discover   find printers on the network
doctor     [--live] [--json]
test       [--status] [--camera] [--design] [--slice] [--file model.stl]   (read-only)
queue      list | next | add <file> | start <id> | done <id> | fail <id> | move <id> <n> | remove <id> | clear
watch      [--interval 30] [--quiet]
status     compact printer status, alerts explained [--json]
timelapse  record the running print, one camera picture per layer, and build an MP4 [--name X] [--fps 30] [--build]
           [--interval N: a picture every N seconds instead]
hms        explain an alert code: hms 0501-0400-0003-0002
clear-alerts  clear printer alerts after you confirm in the terminal
live       open SolidCraft so agents build in its window
ui         the local dashboard [--lan] [--port 7420] [--no-open] [--require-token]
           ui service install [--lan] [--port N] [--require-token] | uninstall | status
           ui link           show the private sign-in links
           ui rotate-token   sign every phone and browser out (new private link)
paths      [--json]
uninstall  [--agents …] [--purge] [--dry-run]   also removes the background dashboard
```

## Updating and removing

- **Update**: `git pull && ./install.sh`. A dashboard running in the background restarts so it runs the new files.
- **Remove**: `node ~/.vibe-engineering/bin/vibe.mjs uninstall` stops the background dashboard and removes the server entries and skill links. Add `--purge` to also delete `~/.vibe-engineering`. Your workspace is never deleted.

## Development

```bash
node --test tests/*.test.mjs   # CLI, install/uninstall and dashboard tests in throwaway home folders
./install.sh --link    # agents use your working copy, so edits apply immediately
```

The skill follows the Agent Skills spec: `skills/vibe-engineering/SKILL.md` plus `references/` and `scripts/`. The CLI has no dependencies. The dashboard (`scripts/ui/`) is plain Node.js and browser JavaScript with no build step; it loads the same runtime packages the CLI installs (mqtt, basic-ftp) when it needs them.

## Credits

- [bambu-printer-mcp](https://github.com/DMontgomery40/bambu-printer-mcp) by DMontgomery40 and contributors (GPL-2.0): printer control, slicing and safety checks. It's installed from npm, not copied into this repository.
- [SolidCraft](https://github.com/tangency-labs/solidcraft) by Tangency Labs (MIT/Apache-2.0): the CAD.
- Printer protocol knowledge from the community [OpenBambuAPI](https://github.com/Doridian/OpenBambuAPI) project.

Not affiliated with or endorsed by Bambu Lab. "Bambu Lab" and printer names are their trademarks. Use at your own risk: you are responsible for your printer and what it prints.

## License

[MIT](LICENSE)
