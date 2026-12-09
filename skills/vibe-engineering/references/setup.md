# Setup and agent configuration

## One command

From the repository (or from wherever this skill folder was installed):

```bash
node skills/vibe-engineering/scripts/vibe.mjs install
node ~/.vibe-engineering/bin/vibe.mjs configure
node ~/.vibe-engineering/bin/vibe.mjs doctor --live
```

`install` does the following:

1. Copies the CLI to `~/.vibe-engineering/bin/vibe.mjs`. Every agent's MCP entry runs that copy, so moving the repository later doesn't break anything. `--link` makes it a symlink instead, for development.
2. Installs `bambu-printer-mcp` (pinned version) into `~/.vibe-engineering/runtime`. Newer npm versions skip install scripts, so it also runs the package's required dependency patch. If the configured printer is an X2D (or with `--native`), it compiles the native print helper.
3. Creates the workspace `~/VibeEngineering` (`--workspace DIR` changes it).
4. Adds three MCP servers to every agent it finds (`--agents a,b` picks agents, `--agents all` covers every known one):
   `bambu-printer`, `solidcraft` and `vibe-queue`, each run as `node ~/.vibe-engineering/bin/vibe.mjs mcp <name>`.
5. Puts one copy of the skill in `~/.agents/skills/vibe-engineering` and links each agent's skills folder to it. For Claude Desktop it builds `~/.vibe-engineering/vibe-engineering-skill.zip` to upload.

Every config file is backed up to `~/.vibe-engineering/backups/` before it's changed. Only our own entries are touched, and running it again changes nothing. `--dry-run` shows the plan without writing. `uninstall` removes our entries and links (`--purge` also deletes `~/.vibe-engineering`).

The `bambu-printer` entry runs the server behind a small relay. If `printer.env` changes later (say you run `configure` again after a new IP), agents that are already open restart the server with the new settings on their next printer call.

`configure` finds the printer on the network, then asks you to confirm its IP, serial and model. You type the **LAN access code with hidden input**. Everything goes into `~/.vibe-engineering/printer.env` (mode 600). Only the `bambu-printer` server gets those values. SolidCraft never sees them, because it is limited to the workspace.

## Where each agent keeps things (macOS paths, December 2026)

| Agent | MCP servers | Skill |
|---|---|---|
| Claude Code | `claude mcp add-json --scope user` (stored in `~/.claude.json`) | `~/.claude/skills/vibe-engineering` |
| Claude Desktop (Chat, Cowork, Code tab) | `~/Library/Application Support/Claude/claude_desktop_config.json` | Upload the zip: Customize → Skills → + → Upload a skill |
| Codex (CLI, IDE extension, ChatGPT/Codex app) | `~/.codex/config.toml`, `[mcp_servers.<name>]` | `~/.agents/skills` (shared) |
| Antigravity | `~/.gemini/config/mcp_config.json` (older installs: `~/.gemini/antigravity/`) | `~/.gemini/config/skills/` |
| Cursor | `~/.cursor/mcp.json` | `~/.agents/skills` (shared) |
| OpenCode | `~/.config/opencode/opencode.json` (`mcp`; 2.x uses `mcp.servers`) | `~/.agents/skills` (shared) |
| Gemini CLI | `~/.gemini/settings.json` | `~/.agents/skills` (shared) |
| Devin Desktop / Windsurf | `~/.config/devin/mcp_config.json` / `~/.codeium/windsurf/mcp_config.json` | `~/.agents/skills` (shared) |
| GitHub Copilot (VS Code agent, Copilot CLI) | `~/.copilot/mcp-config.json`; VS Code's older Local agent: `Code/User/mcp.json` | `~/.copilot/skills/` |

## Entries, if you add them by hand

Replace `NODE` with the full path of `node` (`which node`) and `HOME` with your home folder. GUI apps don't use your shell's PATH, so always use full paths.

**JSON (Claude Desktop, Cursor, Antigravity, Devin, Windsurf, Gemini CLI):**

```json
{
  "mcpServers": {
    "bambu-printer": { "command": "NODE", "args": ["HOME/.vibe-engineering/bin/vibe.mjs", "mcp", "bambu"] },
    "solidcraft":    { "command": "NODE", "args": ["HOME/.vibe-engineering/bin/vibe.mjs", "mcp", "solidcraft"] },
    "vibe-queue":    { "command": "NODE", "args": ["HOME/.vibe-engineering/bin/vibe.mjs", "mcp", "queue"] }
  }
}
```

Antigravity also accepts `"timeoutSeconds": 900`, and Gemini CLI `"timeout": 900000`.

**Codex `config.toml`:**

```toml
[mcp_servers.bambu-printer]
command = "NODE"
args = ["HOME/.vibe-engineering/bin/vibe.mjs", "mcp", "bambu"]
startup_timeout_sec = 60
tool_timeout_sec = 900
```

(Add the same block for `solidcraft` and `vibe-queue`.)

**OpenCode 1.x `opencode.json`:**

```json
{ "mcp": { "bambu-printer": { "type": "local", "command": ["NODE", "HOME/.vibe-engineering/bin/vibe.mjs", "mcp", "bambu"], "enabled": true, "timeout": 30000 } } }
```

**Claude Code:**

```bash
claude mcp add-json bambu-printer '{"type":"stdio","command":"NODE","args":["HOME/.vibe-engineering/bin/vibe.mjs","mcp","bambu"],"timeout":900000}' --scope user
```

## Time limits

Slicing a large model can take minutes:
- **Codex**: stops waiting on a tool after 60 s by default. The installer sets `tool_timeout_sec = 900`.
- **Antigravity**: 180 s by default. The installer sets `timeoutSeconds: 900`.
- **Claude Code**: the installer sets `timeout: 900000` (ms).
- **Claude Desktop chat and Cowork**: each tool call is capped (180 s in current versions, 60 s in older ones) and there's no user setting. Keep Claude Desktop up to date. For very large slices, use Claude Code or Codex.

## After installing

Restart each agent:
- **Claude Desktop**: quit it completely, then reopen.
- **Claude Code**: start a new session.
- **Cursor, Antigravity, OpenCode, the Codex app**: restart the app.

Then ask the agent: "what printer tools do you have?"

## Watching SolidCraft build models live

Install the SolidCraft desktop app. Then run `node ~/.vibe-engineering/bin/vibe.mjs live`, which opens it with its agent channel on port 27878. To make that permanent, turn on **Preferences → Assistant → Agents through MCP → Let AI agents connect** (off for a new install). With the app accepting agents, the `solidcraft` server drives the app window instead of a hidden session, so you watch the part being built. A server that already built something headless stays headless until it's restarted.

The app also offers to add its own `solidcraft` entry to your AI apps. It leaves entries it didn't write alone, so the workspace-restricted entry from this installer stays in place.

## Updating

Pull the repository and run `install` again. To move to a newer bambu-printer-mcp, raise `PINNED.bambuPrinterMcp` in `vibe.mjs` and run `install --force-runtime`. That reinstalls the package and rebuilds the X2D helper, which must match the package version.
