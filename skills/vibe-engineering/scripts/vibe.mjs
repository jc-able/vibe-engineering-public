#!/usr/bin/env node
/**
 * vibe-engineering: one command-line tool for the skill.
 *
 *   install    set up both MCP servers, the workspace and the skill for every agent on this computer
 *   configure  save the printer's address, serial, model and LAN access code (typed privately)
 *   discover   find Bambu Lab printers on the local network
 *   doctor     check every piece (add --live for read-only printer calls)
 *   test       read-only end-to-end test: printer status, camera, a SolidCraft part, slicing
 *   queue      the print queue an agent works through while you clear the plate
 *   watch      announce when a print finishes, fails or pauses
 *   ui         the local dashboard: live camera, job, temperatures, AMS, time-lapses (desktop and phone)
 *   paths      print the workspace, queue and settings locations
 *   mcp        start an MCP server (agents run this; people don't need to)
 *   uninstall  remove what install added
 *
 * No dependencies. Node.js 20 or newer.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import dgram from 'node:dgram';
import crypto from 'node:crypto';
import readline from 'node:readline';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const VERSION = '0.1.0';
export const SKILL_NAME = 'vibe-engineering';
export const PINNED = { bambuPrinterMcp: '1.1.108', solidcraft: '0.54.1' };
export const SERVER_NAMES = { bambu: 'bambu-printer', solidcraft: 'solidcraft', queue: 'vibe-queue' };

const SCRIPT_PATH = fileURLToPath(import.meta.url);
const SCRIPT_DIR = path.dirname(SCRIPT_PATH);

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** The user's home folder. VIBE_TEST_HOME lets the tests use a throwaway home. */
export function homeDir() {
  return process.env.VIBE_TEST_HOME || os.homedir();
}

export function vibeHome() {
  return process.env.VIBE_ENGINEERING_HOME || path.join(homeDir(), '.vibe-engineering');
}

export function paths() {
  const h = vibeHome();
  return {
    home: h,
    env: path.join(h, 'printer.env'),
    config: path.join(h, 'config.json'),
    bin: path.join(h, 'bin'),
    cli: path.join(h, 'bin', 'vibe.mjs'),
    runtime: path.join(h, 'runtime'),
    backups: path.join(h, 'backups'),
    skillZip: path.join(h, `${SKILL_NAME}-skill.zip`),
  };
}

export function defaultWorkspace() {
  return process.env.VIBE_WORKSPACE || path.join(homeDir(), 'VibeEngineering');
}

function workspaceOf(cfg) {
  return cfg.workspace || defaultWorkspace();
}

function appSupportDir() {
  const h = homeDir();
  if (process.platform === 'darwin') return path.join(h, 'Library', 'Application Support');
  if (process.platform === 'win32') return process.env.APPDATA || path.join(h, 'AppData', 'Roaming');
  return process.env.XDG_CONFIG_HOME || path.join(h, '.config');
}

function xdgConfigDir() {
  return process.env.XDG_CONFIG_HOME || path.join(homeDir(), '.config');
}

function codexHome() {
  return process.env.CODEX_HOME || path.join(homeDir(), '.codex');
}

/** Folders that GUI apps often leave out of PATH (Claude Desktop, Cursor, Antigravity start servers with a short PATH). */
export function extraBinDirs() {
  const h = homeDir();
  const dirs = [
    path.dirname(process.execPath),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(h, '.local', 'bin'),
    path.join(h, '.volta', 'bin'),
    path.join(h, '.cargo', 'bin'),
    '/usr/bin',
    '/bin',
  ];
  return unique(dirs);
}

// ---------------------------------------------------------------------------
// Printer models
// ---------------------------------------------------------------------------

/** Model codes as Bambu Studio 02.09.02.62 names them, mapped to bambu-printer-mcp's BAMBU_MODEL values. */
export const MODELS = {
  'BL-P001': { name: 'X1 Carbon', mcp: 'x1c' },
  'BL-P002': { name: 'X1', mcp: 'x1c' },
  C11: { name: 'P1P', mcp: 'p1p' },
  C12: { name: 'P1S', mcp: 'p1s' },
  C13: { name: 'X1E', mcp: 'x1e' },
  N1: { name: 'A1 mini', mcp: 'a1mini' },
  N2S: { name: 'A1', mcp: 'a1' },
  N6: { name: 'X2D', mcp: 'x2d' },
  N7: { name: 'P2S', mcp: 'p2s' },
  N9: { name: 'A2L', mcp: null },
  N10: { name: 'H3C', mcp: null },
  N11: { name: 'P3C', mcp: null },
  O1C: { name: 'H2C', mcp: 'h2c' },
  O1C2: { name: 'H2C', mcp: 'h2c' },
  O1D: { name: 'H2D', mcp: 'h2d' },
  O1E: { name: 'H2D Pro', mcp: 'h2dpro' },
  O1S: { name: 'H2S', mcp: 'h2s' },
};

/** BAMBU_MODEL value -> the name Bambu Studio uses in its machine presets ("Bambu Lab X2D 0.4 nozzle"). */
export const MODEL_PRESET_NAMES = {
  x1c: 'X1 Carbon', x1e: 'X1E', p1s: 'P1S', p1p: 'P1P', p2s: 'P2S', a1: 'A1', a1mini: 'A1 mini',
  h2d: 'H2D', h2dpro: 'H2D Pro', h2s: 'H2S', h2c: 'H2C', x2d: 'X2D',
};

/** Models whose prints go through Bambu's networking plug-in via a helper compiled on this computer. */
export const NATIVE_MODELS = new Set(['x2d']);

export const BED_TYPES = ['textured_plate', 'cool_plate', 'engineering_plate', 'hot_plate', 'supertack_plate'];

/** Accept a model code (N6), a name (X2D, "A1 mini") or a BAMBU_MODEL value (x2d). Returns the BAMBU_MODEL value or null. */
export function normalizeModel(input) {
  if (!input) return null;
  const raw = String(input).trim();
  if (MODELS[raw]) return MODELS[raw].mcp;
  const upper = raw.toUpperCase();
  for (const [code, m] of Object.entries(MODELS)) if (code.toUpperCase() === upper) return m.mcp;
  const squash = s => s.toLowerCase().replace(/^bambu\s*lab\s*/, '').replace(/[\s_-]+/g, '');
  const want = squash(raw);
  for (const value of Object.keys(MODEL_PRESET_NAMES)) if (value === want) return value;
  for (const [value, name] of Object.entries(MODEL_PRESET_NAMES)) if (squash(name) === want) return value;
  if (want === 'x1carbon' || want === 'x1') return 'x1c';
  return null;
}

export function modelLabel(value) {
  return MODEL_PRESET_NAMES[value] || value || 'unknown model';
}

export function cameraPort(model) {
  return ['a1', 'a1mini', 'p1s', 'p1p'].includes(model) ? 6000 : 322;
}

// ---------------------------------------------------------------------------
// Agents
// ---------------------------------------------------------------------------

/**
 * Every agent this skill knows (paths checked against each tool's documentation, December 2026).
 * `mcp.style` picks the entry shape. `skills` is the user-level folder to link the skill into;
 * agents that read the shared ~/.agents/skills folder (Codex, Cursor, OpenCode, Gemini CLI, Devin)
 * point there, so one copy serves them all. Claude Desktop has no local folder: it takes a zip.
 */
export function agentDefs() {
  const h = homeDir();
  const as = appSupportDir();
  const xdg = xdgConfigDir();
  const shared = path.join(h, '.agents', 'skills');
  const vscodeUser = path.join(as, 'Code', 'User');
  const antigravityNew = path.join(h, '.gemini', 'config');
  const antigravityLegacy = path.join(h, '.gemini', 'antigravity');
  const antigravityDir = exists(antigravityNew) || !exists(antigravityLegacy) ? antigravityNew : antigravityLegacy;
  return {
    'claude-code': {
      label: 'Claude Code',
      detect: [path.join(h, '.claude.json'), path.join(h, '.claude')],
      mcp: { kind: 'claude-code', file: path.join(h, '.claude.json'), key: 'mcpServers', style: 'claude-code' },
      skills: path.join(h, '.claude', 'skills'),
      restart: 'Start a new Claude Code session (or run /mcp to reconnect).',
    },
    'claude-desktop': {
      label: 'Claude Desktop',
      detect: [path.join(as, 'Claude')],
      mcp: { kind: 'json', file: path.join(as, 'Claude', 'claude_desktop_config.json'), key: 'mcpServers', style: 'standard' },
      skills: null,
      skillNote: 'no local skills folder: upload the zip in Customize → Skills → + → Upload a skill',
      restart: 'Quit Claude Desktop completely and open it again.',
    },
    codex: {
      label: 'Codex (CLI, IDE extension, ChatGPT/Codex app)',
      detect: [codexHome()],
      mcp: { kind: 'toml', file: path.join(codexHome(), 'config.toml') },
      skills: shared,
      restart: 'Restart the ChatGPT/Codex app or start a new Codex session.',
    },
    antigravity: {
      label: 'Antigravity',
      detect: [antigravityNew, antigravityLegacy],
      mcp: { kind: 'json', file: path.join(antigravityDir, 'mcp_config.json'), key: 'mcpServers', style: 'antigravity' },
      skills: path.join(antigravityDir, 'skills'),
      restart: 'Restart Antigravity (or restart the servers under Customizations → MCP Servers).',
    },
    'gemini-cli': {
      label: 'Gemini CLI',
      detect: [path.join(h, '.gemini', 'settings.json')],
      mcp: { kind: 'json', file: path.join(h, '.gemini', 'settings.json'), key: 'mcpServers', style: 'gemini' },
      skills: shared,
      restart: 'Start a new Gemini CLI session.',
    },
    cursor: {
      label: 'Cursor',
      detect: [path.join(h, '.cursor')],
      mcp: { kind: 'json', file: path.join(h, '.cursor', 'mcp.json'), key: 'mcpServers', style: 'standard' },
      skills: shared,
      restart: 'Restart Cursor (or toggle the servers in Settings → MCP).',
    },
    opencode: {
      label: 'OpenCode',
      detect: [path.join(xdg, 'opencode')],
      mcp: { kind: 'json', file: opencodeConfigFile(xdg), key: 'mcp', style: 'opencode' },
      skills: shared,
      restart: 'Restart OpenCode.',
    },
    devin: {
      label: 'Devin Desktop (formerly Windsurf)',
      detect: [path.join(xdg, 'devin')],
      mcp: { kind: 'json', file: path.join(xdg, 'devin', 'mcp_config.json'), key: 'mcpServers', style: 'standard' },
      skills: shared,
      restart: 'Restart Devin Desktop.',
    },
    windsurf: {
      label: 'Windsurf (legacy Cascade settings)',
      detect: [path.join(h, '.codeium', 'windsurf')],
      mcp: { kind: 'json', file: path.join(h, '.codeium', 'windsurf', 'mcp_config.json'), key: 'mcpServers', style: 'standard' },
      skills: shared,
      restart: 'Restart Windsurf.',
    },
    copilot: {
      label: 'GitHub Copilot (VS Code agent and Copilot CLI)',
      detect: [path.join(h, '.copilot'), vscodeUser],
      mcp: { kind: 'json', file: path.join(h, '.copilot', 'mcp-config.json'), key: 'mcpServers', style: 'copilot' },
      skills: path.join(h, '.copilot', 'skills'),
      restart: 'Reload VS Code, or start a new Copilot CLI session.',
    },
    vscode: {
      label: 'VS Code (older Local agent settings)',
      detect: [vscodeUser],
      mcp: { kind: 'json', file: path.join(vscodeUser, 'mcp.json'), key: 'servers', style: 'vscode' },
      skills: path.join(h, '.copilot', 'skills'),
      restart: 'Reload VS Code and start the servers from the MCP view.',
    },
  };
}

function opencodeConfigFile(xdg) {
  const jsonc = path.join(xdg, 'opencode', 'opencode.jsonc');
  return exists(jsonc) ? jsonc : path.join(xdg, 'opencode', 'opencode.json');
}

export function detectAgents() {
  return Object.entries(agentDefs())
    .filter(([, a]) => a.detect.some(exists))
    .map(([id]) => id);
}

/** The folder every agent's skill link points to (the shared Agent Skills location many tools read). */
export function canonicalSkillDir() {
  return path.join(homeDir(), '.agents', 'skills', SKILL_NAME);
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const useColor = process.stdout.isTTY && !process.env.NO_COLOR;
const paint = (code, s) => (useColor ? `\x1b[${code}m${s}\x1b[0m` : s);
const out = {
  ok: s => console.log(`${paint(32, '✓')} ${s}`),
  warn: s => console.log(`${paint(33, '!')} ${s}`),
  bad: s => console.log(`${paint(31, '✗')} ${s}`),
  info: s => console.log(`  ${s}`),
  head: s => console.log(`\n${paint(1, s)}`),
};

export function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function unique(list) {
  return [...new Set(list.filter(Boolean))];
}

function ensureDir(dir, mode) {
  fs.mkdirSync(dir, { recursive: true, ...(mode ? { mode } : {}) });
  if (mode) {
    try {
      fs.chmodSync(dir, mode);
    } catch {}
  }
}

export function writeFileAtomic(file, data, mode) {
  ensureDir(path.dirname(file));
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`);
  let finalMode = mode;
  if (finalMode === undefined) {
    try {
      finalMode = fs.statSync(file).mode & 0o777;
    } catch {}
  }
  fs.writeFileSync(tmp, data, finalMode !== undefined ? { mode: finalMode } : undefined);
  if (finalMode !== undefined) fs.chmodSync(tmp, finalMode);
  fs.renameSync(tmp, file);
}

function backupFile(file, label) {
  if (!exists(file)) return null;
  const dir = paths().backups;
  ensureDir(dir, 0o700);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const dest = path.join(dir, `${label}--${path.basename(file)}--${stamp}.bak`);
  fs.copyFileSync(file, dest);
  fs.chmodSync(dest, 0o600);
  const mine = fs.readdirSync(dir).filter(f => f.startsWith(`${label}--${path.basename(file)}--`)).sort();
  for (const old of mine.slice(0, Math.max(0, mine.length - 10))) fs.rmSync(path.join(dir, old), { force: true });
  return dest;
}

export function which(cmd, extraDirs = []) {
  const exts = process.platform === 'win32' ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : [''];
  const dirs = unique([...(process.env.PATH || '').split(path.delimiter), ...extraDirs]);
  for (const d of dirs) {
    for (const e of exts) {
      const p = path.join(d, cmd + e);
      try {
        fs.accessSync(p, fs.constants.X_OK);
        if (fs.statSync(p).isFile()) return p;
      } catch {}
    }
  }
  return null;
}

function tilde(p) {
  if (!p) return p;
  const h = homeDir();
  return p === h ? '~' : p.startsWith(h + path.sep) ? '~' + p.slice(h.length) : p;
}

export function maskSerial(s) {
  if (!s) return s;
  return s.length < 8 ? s : `${s.slice(0, 3)}…${s.slice(-3)}`;
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function die(message, code = 1) {
  console.error(`vibe-engineering: ${message}`);
  process.exit(code);
}

// ---------------------------------------------------------------------------
// Config and printer settings
// ---------------------------------------------------------------------------

export function loadConfig() {
  try {
    return readJson(paths().config);
  } catch {
    return {};
  }
}

export function saveConfig(cfg) {
  const next = { ...cfg, version: VERSION, updatedAt: new Date().toISOString() };
  writeFileAtomic(paths().config, JSON.stringify(next, null, 2) + '\n', 0o600);
  return next;
}

export function parseEnvText(text) {
  const result = {};
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    const key = line.slice(0, i).trim();
    let value = line.slice(i + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    result[key] = value;
  }
  return result;
}

export function formatEnv(values) {
  const lines = [
    '# vibe-engineering printer settings.',
    '# Private: holds the printer\'s LAN access code. Keep this file at mode 600 and never commit or share it.',
    '# Change it with: node ~/.vibe-engineering/bin/vibe.mjs configure',
    '# Any other bambu-printer-mcp setting added here is passed to that server only.',
  ];
  for (const [k, v] of Object.entries(values)) {
    if (v === undefined || v === null || v === '') continue;
    const s = String(v);
    lines.push(`${k}=${/[\s#"'$`\\]/.test(s) ? JSON.stringify(s) : s}`);
  }
  return lines.join('\n') + '\n';
}

export function readPrinterEnv() {
  try {
    return parseEnvText(fs.readFileSync(paths().env, 'utf8'));
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Tool detection
// ---------------------------------------------------------------------------

export function detectSlicer() {
  const candidates = [];
  if (process.platform === 'darwin') {
    candidates.push(['bambustudio', '/Applications/BambuStudio.app/Contents/MacOS/BambuStudio']);
    candidates.push(['orcaslicer', '/Applications/OrcaSlicer.app/Contents/MacOS/OrcaSlicer']);
  } else if (process.platform === 'win32') {
    candidates.push(['bambustudio', 'C:\\Program Files\\Bambu Studio\\bambu-studio.exe']);
    candidates.push(['orcaslicer', 'C:\\Program Files\\OrcaSlicer\\orca-slicer.exe']);
  } else {
    const b = which('bambu-studio', extraBinDirs());
    if (b) candidates.push(['bambustudio', b]);
    const o = which('orca-slicer', extraBinDirs());
    if (o) candidates.push(['orcaslicer', o]);
  }
  for (const [type, p] of candidates) if (exists(p)) return { type, path: p, version: appVersion(p) };
  return null;
}

function appVersion(executable) {
  if (process.platform !== 'darwin') return null;
  const m = executable.match(/^(.*\.app)\//);
  if (!m) return null;
  const r = spawnSync('defaults', ['read', path.join(m[1], 'Contents', 'Info.plist'), 'CFBundleShortVersionString'], { encoding: 'utf8' });
  return r.status === 0 ? r.stdout.trim() : null;
}

export function slicerPresetDir(slicer) {
  if (!slicer) return null;
  const vendorRoot = slicer.type === 'orcaslicer' ? 'OrcaSlicer' : 'BambuStudio';
  if (process.platform === 'darwin') return path.join(homeDir(), 'Library', 'Application Support', vendorRoot, 'system', 'BBL', 'machine');
  if (process.platform === 'win32') return path.join(appSupportDir(), vendorRoot, 'system', 'BBL', 'machine');
  return path.join(xdgConfigDir(), vendorRoot, 'system', 'BBL', 'machine');
}

export function detectSolidcraft() {
  const fromEnv = process.env.SOLIDCRAFT_CLI;
  if (fromEnv && exists(fromEnv)) return { kind: 'cli', path: fromEnv };
  const app =
    process.platform === 'darwin'
      ? '/Applications/SolidCraft.app/Contents/MacOS/solidcraft-cli'
      : process.platform === 'win32'
        ? 'C:\\Program Files\\SolidCraft\\solidcraft-cli.exe'
        : null;
  if (app && exists(app)) return { kind: 'cli', path: app };
  const onPath = which('solidcraft-cli', extraBinDirs());
  if (onPath) return { kind: 'cli', path: onPath };
  const uvx = which('uvx', extraBinDirs());
  if (uvx) return { kind: 'uvx', path: uvx, args: [`solidcraft@${PINNED.solidcraft}`] };
  return null;
}

function solidcraftVersion(sc) {
  if (!sc || sc.kind !== 'cli') return null;
  const r = spawnSync(sc.path, ['--version'], { encoding: 'utf8', timeout: 15000 });
  const m = `${r.stdout || ''}`.match(/(\d+\.\d+\.\d+)/);
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------
// bambu-printer-mcp runtime
// ---------------------------------------------------------------------------

export function runtimePackageDir() {
  return path.join(paths().runtime, 'node_modules', 'bambu-printer-mcp');
}

export function runtimeVersion() {
  try {
    return readJson(path.join(runtimePackageDir(), 'package.json')).version;
  } catch {
    return null;
  }
}

export function nativeHelperPath() {
  return path.join(runtimePackageDir(), 'native', 'bambu-native-print');
}

function nodeMajor(bin) {
  const r = spawnSync(bin, ['--version'], { encoding: 'utf8', timeout: 10000 });
  const m = r.status === 0 && /^v(\d+)\./.exec(r.stdout.trim());
  return m ? Number(m[1]) : 0;
}

/**
 * The Node.js that agent configs should run. Prefer a path that survives upgrades (Homebrew's
 * /opt/homebrew/bin/node, then whatever `node` is on PATH, unresolved, so a version manager's
 * symlink keeps working) over this process's own binary, which may live inside another tool.
 * VIBE_NODE overrides it.
 */
export function preferredNode() {
  const candidates = unique([process.env.VIBE_NODE, '/opt/homebrew/bin/node', which('node'), '/usr/local/bin/node', process.execPath]);
  for (const c of candidates) if (exists(c) && nodeMajor(c) >= 20) return c;
  return process.execPath;
}

function npmCommand() {
  const local = path.join(path.dirname(process.execPath), process.platform === 'win32' ? 'npm.cmd' : 'npm');
  return exists(local) ? local : which('npm', extraBinDirs());
}

function childPath() {
  return unique([...extraBinDirs(), ...(process.env.PATH || '').split(path.delimiter)]).join(path.delimiter);
}

export function installRuntime({ version = PINNED.bambuPrinterMcp, force = false, dryRun = false } = {}) {
  const runtime = paths().runtime;
  const current = runtimeVersion();
  if (current === version && !force) {
    out.ok(`bambu-printer-mcp ${version} is already installed`);
  } else if (dryRun) {
    out.info(`would install bambu-printer-mcp@${version} into ${tilde(runtime)}`);
    return;
  } else {
    const npm = npmCommand();
    if (!npm) throw new Error('npm was not found next to Node.js or on PATH');
    ensureDir(runtime);
    const pkg = path.join(runtime, 'package.json');
    if (!exists(pkg)) {
      fs.writeFileSync(pkg, JSON.stringify({ name: 'vibe-engineering-runtime', private: true, description: 'Pinned MCP servers used by the vibe-engineering skill' }, null, 2) + '\n');
    }
    out.info(`installing bambu-printer-mcp@${version} (about 100 MB with dependencies)…`);
    const r = spawnSync(npm, ['install', '--no-audit', '--no-fund', '--omit=dev', `bambu-printer-mcp@${version}`], {
      cwd: runtime,
      encoding: 'utf8',
      env: { ...process.env, PATH: childPath() },
      shell: process.platform === 'win32',
    });
    if (r.status !== 0) throw new Error(`npm install failed:\n${(r.stderr || r.stdout || '').slice(-2000)}`);
    out.ok(`installed bambu-printer-mcp ${runtimeVersion()}`);
  }
  // Newer npm versions ask before running install scripts. The package's own script applies a patch its
  // MQTT dependency needs; running it again is safe (it reports "already applied").
  const patch = path.join(runtimePackageDir(), 'scripts', 'install-patches.mjs');
  if (exists(patch)) {
    const r = spawnSync(process.execPath, [patch], { cwd: runtimePackageDir(), encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`bambu-printer-mcp's compatibility patch failed:\n${(r.stderr || r.stdout || '').trim()}`);
  }
}

/** X2D (and an opt-in X1C route) print through Bambu's networking plug-in using a helper compiled locally. */
export function buildNativeHelper({ force = false } = {}) {
  const pkg = runtimePackageDir();
  if (process.platform === 'darwin') {
    if (exists(nativeHelperPath()) && !force) {
      out.ok('X2D print helper is already built');
      return true;
    }
    const r = spawnSync('sh', [path.join(pkg, 'scripts', 'build-bambu-native.sh')], { cwd: pkg, encoding: 'utf8' });
    if (r.status !== 0) {
      out.bad(`could not build the X2D print helper: ${(r.stderr || r.stdout || '').trim().slice(-600)}`);
      out.info('It needs Apple\'s command-line developer tools: run `xcode-select --install`, then `vibe.mjs install` again.');
      return false;
    }
    out.ok('built the X2D print helper');
    return true;
  }
  if (process.platform === 'linux') {
    const setup = path.join(pkg, 'scripts', 'setup-bambu-native.mjs');
    const r = spawnSync(process.execPath, [setup], { cwd: pkg, stdio: 'inherit' });
    return r.status === 0;
  }
  out.warn('X2D printing from this MCP needs macOS or x86-64 Linux; status and slicing still work here.');
  return false;
}

// ---------------------------------------------------------------------------
// MCP launchers (agents run these; stdout belongs to the MCP protocol)
// ---------------------------------------------------------------------------

export function buildLaunchEnv(cfg, printer) {
  const ws = workspaceOf(cfg);
  const env = { ...process.env, PATH: unique([...(cfg.pathExtras || []), ...extraBinDirs(), ...(process.env.PATH || '').split(path.delimiter)]).join(path.delimiter) };
  if (printer) Object.assign(env, printer);
  if (cfg.slicer && cfg.slicer.path) {
    env.SLICER_TYPE = env.SLICER_TYPE || cfg.slicer.type;
    env.SLICER_PATH = env.SLICER_PATH || cfg.slicer.path;
  }
  if (cfg.ffmpeg && !env.FFMPEG_PATH) env.FFMPEG_PATH = cfg.ffmpeg;
  env.TEMP_DIR = env.TEMP_DIR || path.join(ws, 'work');
  env.CAD_OUTPUT_DIRS = env.CAD_OUTPUT_DIRS || ws;
  env.BAMBU_TEMPLATE_DIR = env.BAMBU_TEMPLATE_DIR || path.join(ws, 'templates');
  env.VIBE_WORKSPACE = ws;
  return env;
}

export function bambuServerCommand(cfg = loadConfig()) {
  const entry = path.join(runtimePackageDir(), 'dist', 'index.js');
  if (!exists(entry)) throw new Error('bambu-printer-mcp is not installed. Run: node ~/.vibe-engineering/bin/vibe.mjs install');
  const env = buildLaunchEnv(cfg, readPrinterEnv() || {});
  return { command: process.execPath, args: [entry], env };
}

export function solidcraftServerCommand(cfg = loadConfig()) {
  const sc = (cfg.solidcraft && cfg.solidcraft.path && exists(cfg.solidcraft.path) && cfg.solidcraft) || detectSolidcraft();
  if (!sc) throw new Error('SolidCraft was not found. Install it from https://github.com/tangency-labs/solidcraft/releases, or install uv so `uvx solidcraft` works.');
  const ws = workspaceOf(cfg);
  ensureWorkspace(ws);
  // SolidCraft only saves and exports inside folders it is allowed to use: name the workspace.
  // The printer settings (with the access code) live in a hidden folder outside it on purpose.
  const env = buildLaunchEnv(cfg, null);
  return { command: sc.path, args: [...(sc.kind === 'uvx' ? sc.args : []), 'mcp', '--allow-path', ws], env };
}

function passthrough({ command, args, env }) {
  const child = spawn(command, args, { stdio: 'inherit', env });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      try {
        child.kill(sig);
      } catch {}
    });
  }
  child.on('error', e => die(`could not start ${command}: ${e.message}`));
  child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
}

// The queue as MCP tools, so agents without a shell (Claude Desktop chat, Cowork) can run it too.
const obj = (properties = {}, required = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export const QUEUE_TOOLS = [
  {
    name: 'workspace_info',
    description: 'Folders for models, sliced files and camera snapshots, plus the queue file. Save and export designs, and slice into, these folders.',
    inputSchema: obj(),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'queue_list',
    description: 'List print-queue jobs: waiting and printing, or every job with all=true.',
    inputSchema: obj({ all: { type: 'boolean', description: 'Include finished jobs' } }),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'queue_next',
    description: 'The job marked as printing (if any) and the next job waiting. Use it when the person says the plate is clear.',
    inputSchema: obj(),
    annotations: { readOnlyHint: true },
  },
  {
    name: 'queue_add',
    description: 'Add a sliced print file to the queue. This does not start a print.',
    inputSchema: obj(
      {
        file: { type: 'string', description: 'Absolute path of the sliced .gcode.3mf/.3mf file' },
        name: { type: 'string', description: 'Short name to say out loud, e.g. "headphone hook"' },
        copies: { type: 'integer', minimum: 1, maximum: 999, description: 'How many to print, one plate at a time' },
        plate: { type: 'integer', minimum: 1, description: '1-based plate number in the file (print_3mf takes plate_index = plate - 1)' },
        ams: { type: 'string', description: '"auto" (match by filament) or the AMS slots to use, e.g. "2" or "0,3"' },
        notes: { type: 'string', description: 'Material, colour or anything to remember' },
      },
      ['file'],
    ),
  },
  {
    name: 'queue_mark',
    description: 'Record a job event: "started" right after print_3mf succeeds; "finished" or "failed" once the print ends. A failed copy goes back in the queue.',
    inputSchema: obj(
      {
        id: { type: 'string', description: 'Job id (or its unique name)' },
        event: { type: 'string', enum: ['started', 'finished', 'failed'] },
        note: { type: 'string' },
      },
      ['id', 'event'],
    ),
  },
  {
    name: 'queue_move',
    description: 'Move a job to a new 1-based position in the queue.',
    inputSchema: obj({ id: { type: 'string' }, position: { type: 'integer', minimum: 1 } }, ['id', 'position']),
  },
  {
    name: 'queue_remove',
    description: 'Remove a job that is not printing.',
    inputSchema: obj({ id: { type: 'string' } }, ['id']),
    annotations: { destructiveHint: true },
  },
  {
    name: 'queue_clear_done',
    description: 'Remove finished jobs from the queue.',
    inputSchema: obj(),
    annotations: { destructiveHint: true },
  },
];

export function runQueueTool(name, args = {}, cfg = loadConfig()) {
  const ws = workspaceOf(cfg);
  const file = queueFile(cfg);
  if (name === 'workspace_info') {
    ensureWorkspace(ws);
    return { workspace: ws, models: path.join(ws, 'models'), sliced: path.join(ws, 'sliced'), snapshots: path.join(ws, 'snapshots'), templates: path.join(ws, 'templates'), queue: file };
  }
  const q = loadQueue(file);
  const save = result => {
    saveQueue(file, q);
    return result;
  };
  switch (name) {
    case 'queue_list':
      return { jobs: q.jobs.filter(j => args.all || j.status !== 'done') };
    case 'queue_next':
      return queueNext(q);
    case 'queue_add':
      return save(queueAdd(q, args));
    case 'queue_mark':
      if (args.event === 'started') return save(queueStart(q, args.id));
      if (args.event === 'finished' || args.event === 'failed') return save(queueFinish(q, args.id, { failed: args.event === 'failed', note: args.note || '' }));
      throw new Error('event must be started, finished or failed');
    case 'queue_move':
      return save(queueMove(q, args.id, args.position));
    case 'queue_remove':
      return save(queueRemove(q, args.id));
    case 'queue_clear_done':
      return save({ removed: queueClear(q) });
    default:
      throw new Error(`unknown tool ${name}`);
  }
}

function serveQueueMcp() {
  const send = msg => process.stdout.write(JSON.stringify(msg) + '\n');
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', line => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id === undefined || msg.id === null) return; // notifications need no reply
    const reply = result => send({ jsonrpc: '2.0', id: msg.id, result });
    const error = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: (msg.params && msg.params.protocolVersion) || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAMES.queue, version: VERSION },
          instructions: 'Print queue for the vibe-engineering skill. Adding or marking jobs never prints by itself: printing is the bambu-printer server\'s print_3mf, after the person says the plate is clear and a camera picture confirms it.',
        });
      case 'ping':
        return reply({});
      case 'tools/list':
        return reply({ tools: QUEUE_TOOLS });
      case 'tools/call': {
        const { name, arguments: a } = msg.params || {};
        try {
          const result = runQueueTool(name, a || {});
          return reply({ content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], structuredContent: result });
        } catch (e) {
          return reply({ content: [{ type: 'text', text: e.message }], isError: true });
        }
      }
      default:
        return error(-32601, `method ${msg.method} not found`);
    }
  });
  rl.on('close', () => process.exit(0));
}

/** Changes whenever printer.env is written (configure), so a running server can notice. */
function envFingerprint() {
  try {
    const st = fs.statSync(paths().env);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return 'missing';
  }
}

/**
 * Run bambu-printer-mcp behind a thin line relay. If printer.env changes while an agent is open
 * (say `configure` ran after the agent started), the next tool call restarts the server with the
 * new settings and replays the agent's initialize, so nobody has to restart their agent.
 */
function superviseBambu() {
  let child = null;
  let initParams = null;
  let initialized = false;
  let stamp = envFingerprint();
  const inFlight = new Set(); // ids of agent requests still waiting for the server's reply
  const swallow = new Set(); // ids of our own replayed initialize requests
  const start = () => {
    const spec = bambuServerCommand(loadConfig());
    const proc = spawn(spec.command, spec.args, { env: spec.env, stdio: ['pipe', 'pipe', 'inherit'] });
    let buffer = '';
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', d => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i);
        buffer = buffer.slice(i + 1);
        let msg = null;
        try {
          msg = JSON.parse(line);
        } catch {}
        if (msg && msg.id !== undefined && !msg.method) {
          if (swallow.delete(msg.id)) continue;
          inFlight.delete(msg.id);
        }
        process.stdout.write(line + '\n');
      }
    });
    proc.on('error', e => die(`could not start bambu-printer-mcp: ${e.message}`));
    proc.on('exit', (code, signal) => {
      if (proc === child) process.exit(code ?? (signal ? 1 : 0));
    });
    return proc;
  };
  const restart = () => {
    const old = child;
    child = start(); // replace first, so the old process's exit doesn't end the relay
    try {
      old.kill('SIGTERM');
    } catch {}
    if (initParams) {
      const id = `vibe-reinit-${Date.now()}`;
      swallow.add(id);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'initialize', params: initParams }) + '\n');
      if (initialized) child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    }
  };
  child = start();
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', line => {
    let msg = null;
    try {
      msg = JSON.parse(line);
    } catch {}
    if (msg && msg.method === 'initialize') initParams = msg.params;
    if (msg && msg.method === 'notifications/initialized') initialized = true;
    if (msg && msg.method === 'tools/call' && inFlight.size === 0) {
      const now = envFingerprint();
      if (now !== stamp) {
        stamp = now;
        process.stderr.write('vibe-engineering: printer settings changed; restarting bambu-printer-mcp\n');
        restart();
      }
    }
    if (msg && msg.method && msg.id !== undefined) inFlight.add(msg.id);
    child.stdin.write(line + '\n');
  });
  rl.on('close', () => {
    try {
      child.stdin.end();
    } catch {}
  });
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => {
      try {
        child.kill(sig);
      } catch {}
      process.exit(0);
    });
  }
}

function cmdMcp(args) {
  const which_ = args._[1];
  try {
    if (which_ === 'bambu') return superviseBambu();
    if (which_ === 'solidcraft') return passthrough(solidcraftServerCommand());
    if (which_ === 'queue') return serveQueueMcp();
  } catch (e) {
    die(e.message, 3);
  }
  die('usage: vibe.mjs mcp <bambu|solidcraft|queue>', 2);
}

// ---------------------------------------------------------------------------
// Agent configuration writers
// ---------------------------------------------------------------------------

export function serverSpecs(cfg = loadConfig()) {
  const command = cfg.node || process.execPath;
  const cli = paths().cli;
  return {
    [SERVER_NAMES.bambu]: { command, args: [cli, 'mcp', 'bambu'] },
    [SERVER_NAMES.solidcraft]: { command, args: [cli, 'mcp', 'solidcraft'] },
    [SERVER_NAMES.queue]: { command, args: [cli, 'mcp', 'queue'] },
  };
}

/** Slicing a large model can take minutes; these are the per-tool time limits each agent accepts. */
export const TOOL_TIMEOUT_MS = 900000;

export function entryForStyle(style, spec) {
  switch (style) {
    case 'opencode':
      // OpenCode 1.x shape (2.x still accepts it); `timeout` is how long to wait for the tool list.
      return { type: 'local', command: [spec.command, ...spec.args], enabled: true, timeout: 30000 };
    case 'opencode-v2':
      return { type: 'local', command: [spec.command, ...spec.args], timeout: { execution: TOOL_TIMEOUT_MS } };
    case 'vscode':
      return { type: 'stdio', command: spec.command, args: spec.args };
    case 'gemini':
      return { command: spec.command, args: spec.args, timeout: TOOL_TIMEOUT_MS };
    case 'antigravity':
      return { command: spec.command, args: spec.args, timeoutSeconds: TOOL_TIMEOUT_MS / 1000 };
    case 'copilot':
      return { type: 'local', command: spec.command, args: spec.args, tools: ['*'] };
    case 'claude-code':
      return { type: 'stdio', command: spec.command, args: spec.args, env: {}, timeout: TOOL_TIMEOUT_MS };
    default:
      return { command: spec.command, args: spec.args };
  }
}

/** OpenCode 2.x keeps servers under mcp.servers; 1.x directly under mcp. Write whichever the file uses. */
export function upsertOpencodeServers(text, specs) {
  const data = String(text || '').trim() ? JSON.parse(text) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('the file\'s top level is not a JSON object');
  const v2 = data.mcp && typeof data.mcp === 'object' && data.mcp.servers && typeof data.mcp.servers === 'object';
  const entries = Object.fromEntries(Object.entries(specs).map(([n, s]) => [n, entryForStyle(v2 ? 'opencode-v2' : 'opencode', s)]));
  if (!v2) return upsertJsonServers(text, 'mcp', entries);
  const changed = [];
  for (const [name, entry] of Object.entries(entries)) {
    if (JSON.stringify(data.mcp.servers[name]) !== JSON.stringify(entry)) {
      data.mcp.servers[name] = entry;
      changed.push(name);
    }
  }
  return { text: JSON.stringify(data, null, detectIndent(text)) + '\n', changed };
}

/** True for an entry this installer wrote (it runs our vibe.mjs launcher). */
export function isOurEntry(entry) {
  const s = JSON.stringify(entry || {});
  return s.includes('vibe.mjs') && s.includes('"mcp"');
}

function detectIndent(text) {
  const m = String(text).match(/\n([ \t]+)"/);
  return m ? (m[1].includes('\t') ? '\t' : m[1].length) : 2;
}

/** Add or replace servers under `key` in a JSON config. Throws on files that are not plain JSON (comments). */
export function upsertJsonServers(text, key, entries) {
  const data = String(text || '').trim() ? JSON.parse(text) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('the file\'s top level is not a JSON object');
  if (!data[key] || typeof data[key] !== 'object' || Array.isArray(data[key])) data[key] = {};
  const changed = [];
  for (const [name, entry] of Object.entries(entries)) {
    if (JSON.stringify(data[key][name]) !== JSON.stringify(entry)) {
      data[key][name] = entry;
      changed.push(name);
    }
  }
  return { text: JSON.stringify(data, null, detectIndent(text)) + '\n', changed };
}

export function removeJsonServers(text, key, names, predicate = isOurEntry) {
  const data = JSON.parse(text);
  const removed = [];
  for (const name of names) {
    if (data[key] && data[key][name] && predicate(data[key][name])) {
      delete data[key][name];
      removed.push(name);
    }
  }
  return { text: JSON.stringify(data, null, detectIndent(text)) + '\n', removed };
}

function tomlKey(name) {
  return /^[A-Za-z0-9_-]+$/.test(name) ? name : JSON.stringify(name);
}

const tomlString = s => JSON.stringify(String(s));

function normalizeTomlTable(name) {
  return name.replace(/\s+/g, '').replace(/"([A-Za-z0-9_-]+)"/g, '$1');
}

/** Remove a TOML table and its sub-tables (for example [mcp_servers.x] and [mcp_servers.x.env]). */
export function removeTomlTable(text, table) {
  const target = normalizeTomlTable(table);
  const kept = [];
  let skipping = false;
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\[\[?\s*([^\[\]]+?)\s*\]\]?\s*(#.*)?$/);
    if (m) {
      const name = normalizeTomlTable(m[1]);
      skipping = name === target || name.startsWith(target + '.');
      if (skipping) continue;
    }
    if (!skipping) kept.push(line);
  }
  return kept.join('\n');
}

/** The text of one TOML table (with its sub-tables), or '' when it is absent. */
export function tomlTableText(text, table) {
  const target = normalizeTomlTable(table);
  const kept = [];
  let inside = false;
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\[\[?\s*([^\[\]]+?)\s*\]\]?\s*(#.*)?$/);
    if (m) {
      const name = normalizeTomlTable(m[1]);
      inside = name === target || name.startsWith(target + '.');
    }
    if (inside) kept.push(line);
  }
  return kept.join('\n');
}

export function hasTomlTable(text, table) {
  const target = normalizeTomlTable(table);
  return String(text)
    .split('\n')
    .some(line => {
      const m = line.match(/^\[\[?\s*([^\[\]]+?)\s*\]\]?\s*(#.*)?$/);
      return m && normalizeTomlTable(m[1]) === target;
    });
}

export function tomlServerBlock(name, spec) {
  return [
    `[mcp_servers.${tomlKey(name)}]`,
    '# Added by vibe-engineering; `node ~/.vibe-engineering/bin/vibe.mjs uninstall` removes it.',
    `command = ${tomlString(spec.command)}`,
    `args = [${spec.args.map(tomlString).join(', ')}]`,
    'startup_timeout_sec = 60',
    'tool_timeout_sec = 900',
    '',
  ].join('\n');
}

/** Add or replace [mcp_servers.<name>] tables in a Codex config.toml, leaving everything else as it was. */
export function upsertTomlServers(text, servers) {
  let next = String(text || '');
  for (const name of Object.keys(servers)) next = removeTomlTable(next, `mcp_servers.${name}`);
  next = next.replace(/\s*$/, '');
  for (const [name, spec] of Object.entries(servers)) next += `${next ? '\n\n' : ''}${tomlServerBlock(name, spec)}`;
  return next.endsWith('\n') ? next : next + '\n';
}

function claudeBinary() {
  if (process.env.VIBE_CLAUDE_BIN !== undefined) return process.env.VIBE_CLAUDE_BIN && exists(process.env.VIBE_CLAUDE_BIN) ? process.env.VIBE_CLAUDE_BIN : null;
  return which('claude', extraBinDirs());
}

function writeAgentMcp(id, agent, specs, { dryRun }) {
  const { mcp } = agent;
  if (mcp.kind === 'claude-code') {
    const bin = claudeBinary();
    if (bin) {
      if (dryRun) return { action: `would run \`claude mcp add-json --scope user\` for ${Object.keys(specs).join(', ')}` };
      for (const [name, spec] of Object.entries(specs)) {
        spawnSync(bin, ['mcp', 'remove', name, '--scope', 'user'], { stdio: 'ignore' });
        const r = spawnSync(bin, ['mcp', 'add-json', name, JSON.stringify(entryForStyle('claude-code', spec)), '--scope', 'user'], { encoding: 'utf8' });
        if (r.status !== 0) throw new Error(`claude mcp add-json ${name} failed: ${(r.stderr || r.stdout || '').trim()}`);
      }
      return { action: 'added with `claude mcp add-json --scope user`' };
    }
    // No claude command: edit ~/.claude.json the same way (user-scope mcpServers).
  }
  const file = mcp.file;
  if (mcp.kind === 'toml') {
    const before = exists(file) ? fs.readFileSync(file, 'utf8') : '';
    const after = upsertTomlServers(before, specs);
    if (after === before) return { action: 'already up to date', file };
    if (dryRun) return { action: 'would update', file };
    const backup = backupFile(file, id);
    writeFileAtomic(file, after);
    return { action: 'updated', file, backup };
  }
  const before = exists(file) ? fs.readFileSync(file, 'utf8') : '';
  const entries = Object.fromEntries(Object.entries(specs).map(([n, s]) => [n, entryForStyle(mcp.style, s)]));
  let result;
  try {
    result = mcp.style === 'opencode' ? upsertOpencodeServers(before, specs) : upsertJsonServers(before, mcp.key, entries);
  } catch (e) {
    return { action: 'skipped', file, error: `could not read it as plain JSON (${e.message}); add the entries by hand (see references/setup.md)` };
  }
  if (!result.changed.length) return { action: 'already up to date', file };
  if (dryRun) return { action: `would update (${result.changed.join(', ')})`, file };
  const backup = backupFile(file, id);
  writeFileAtomic(file, result.text);
  return { action: `updated (${result.changed.join(', ')})`, file, backup };
}

function removeAgentMcp(id, agent, { dryRun }) {
  const names = Object.values(SERVER_NAMES);
  const { mcp } = agent;
  if (mcp.kind === 'claude-code') {
    const bin = claudeBinary();
    if (bin) {
      const removed = [];
      for (const name of names) {
        const got = spawnSync(bin, ['mcp', 'get', name], { encoding: 'utf8' });
        if (got.status === 0 && /vibe\.mjs/.test(got.stdout)) {
          if (!dryRun) spawnSync(bin, ['mcp', 'remove', name, '--scope', 'user'], { stdio: 'ignore' });
          removed.push(name);
        }
      }
      return removed;
    }
  }
  const file = mcp.file;
  if (!exists(file)) return [];
  const before = fs.readFileSync(file, 'utf8');
  if (mcp.kind === 'toml') {
    let after = before;
    const removed = [];
    for (const name of names) {
      if (tomlTableText(after, `mcp_servers.${name}`).includes('vibe.mjs')) {
        after = removeTomlTable(after, `mcp_servers.${name}`);
        removed.push(name);
      }
    }
    if (removed.length && !dryRun) {
      backupFile(file, id);
      writeFileAtomic(file, after.replace(/\n{3,}/g, '\n\n'));
    }
    return removed;
  }
  try {
    let r = removeJsonServers(before, mcp.key, names);
    if (!r.removed.length && mcp.style === 'opencode') {
      const data = JSON.parse(before);
      const removed = [];
      for (const name of names) {
        if (data.mcp && data.mcp.servers && isOurEntry(data.mcp.servers[name])) {
          delete data.mcp.servers[name];
          removed.push(name);
        }
      }
      r = { text: JSON.stringify(data, null, detectIndent(before)) + '\n', removed };
    }
    if (r.removed.length && !dryRun) {
      backupFile(file, id);
      writeFileAtomic(file, r.text);
    }
    return r.removed;
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Skill installation
// ---------------------------------------------------------------------------

export function skillSourceDir() {
  const candidates = unique([process.env.VIBE_SKILL_DIR, path.dirname(SCRIPT_DIR)]);
  for (const d of candidates) if (exists(path.join(d, 'SKILL.md'))) return d;
  return null;
}

function isOurSkillDir(dir) {
  try {
    return /^name:\s*vibe-engineering\s*$/m.test(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf8'));
  } catch {
    return false;
  }
}

function lstatOrNull(p) {
  try {
    return fs.lstatSync(p);
  } catch {
    return null;
  }
}

/** Point `dest` at `target` with a symlink (a junction on Windows), replacing only our own earlier install. */
function placeLink(dest, target, { dryRun }) {
  const st = lstatOrNull(dest);
  if (st) {
    if (st.isSymbolicLink()) {
      const current = path.resolve(path.dirname(dest), fs.readlinkSync(dest));
      if (current === path.resolve(target)) return 'already linked';
      if (!isOurSkillDir(dest) && exists(current)) return `skipped: ${tilde(dest)} links somewhere else`;
    } else if (!isOurSkillDir(dest)) {
      return `skipped: ${tilde(dest)} already exists and is not this skill`;
    }
    if (dryRun) return 'would replace';
    fs.rmSync(dest, { recursive: true, force: true });
  } else if (dryRun) {
    return 'would link';
  }
  ensureDir(path.dirname(dest));
  const rel = path.relative(path.dirname(dest), target);
  fs.symlinkSync(process.platform === 'win32' ? target : rel, dest, process.platform === 'win32' ? 'junction' : 'dir');
  return 'linked';
}

/**
 * Put one copy of the skill in ~/.agents/skills/vibe-engineering (or a link to a working copy with
 * --link, for development) and link every agent's skills folder to it.
 */
export function installSkill(agentIds, { link = false, dryRun = false } = {}) {
  const src = skillSourceDir();
  if (!src) throw new Error('could not find the skill folder (SKILL.md) next to this script');
  const canon = canonicalSkillDir();
  const results = [];
  const realSrc = fs.realpathSync(src);
  const canonSt = lstatOrNull(canon);
  if (link) {
    results.push(['shared copy', placeLink(canon, realSrc, { dryRun })]);
  } else if (canonSt && !canonSt.isSymbolicLink() && path.resolve(canon) === realSrc) {
    results.push(['shared copy', 'is the source folder']);
  } else if (canonSt && !isOurSkillDir(canon)) {
    throw new Error(`${tilde(canon)} exists and is not this skill; move it aside first`);
  } else if (dryRun) {
    results.push(['shared copy', `would copy to ${tilde(canon)}`]);
  } else {
    fs.rmSync(canon, { recursive: true, force: true });
    ensureDir(path.dirname(canon));
    fs.cpSync(realSrc, canon, { recursive: true, dereference: true, filter: f => !/(^|[\\/])\.DS_Store$/.test(f) });
    results.push(['shared copy', `copied to ${tilde(canon)}`]);
  }
  const defs = agentDefs();
  const done = new Set([path.dirname(canon)]);
  for (const id of agentIds) {
    const a = defs[id];
    if (!a) continue;
    if (!a.skills) {
      results.push([a.label, a.skillNote || 'no local skills folder']);
      continue;
    }
    if (done.has(a.skills)) {
      results.push([a.label, 'uses the shared copy']);
      continue;
    }
    done.add(a.skills);
    results.push([a.label, placeLink(path.join(a.skills, SKILL_NAME), canon, { dryRun })]);
  }
  return results;
}

function removeSkill(agentIds, { dryRun }) {
  const canon = canonicalSkillDir();
  const removed = [];
  for (const id of agentIds) {
    const a = agentDefs()[id];
    if (!a || !a.skills) continue;
    const dest = path.join(a.skills, SKILL_NAME);
    const st = lstatOrNull(dest);
    if (st && (st.isSymbolicLink() || isOurSkillDir(dest))) {
      if (!dryRun) fs.rmSync(dest, { recursive: true, force: true });
      removed.push(tilde(dest));
    }
  }
  const st = lstatOrNull(canon);
  if (st && (st.isSymbolicLink() || isOurSkillDir(canon))) {
    if (!dryRun) fs.rmSync(canon, { recursive: true, force: true });
    removed.push(tilde(canon));
  }
  return removed;
}

/** A zip of the skill for apps that take uploads (Claude Desktop and claude.ai). */
function buildSkillZip({ dryRun }) {
  const src = skillSourceDir();
  if (!src) return null;
  const zip = paths().skillZip;
  if (dryRun) return zip;
  const realSrc = fs.realpathSync(src);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'vibe-skill-'));
  const staged = path.join(stage, SKILL_NAME);
  fs.cpSync(realSrc, staged, { recursive: true, dereference: true, filter: f => !/(^|[\\/])\.DS_Store$/.test(f) });
  fs.rmSync(zip, { force: true });
  let r;
  // Plain zip without macOS resource forks or extended attributes (no __MACOSX/ entries for uploads).
  if (which('zip')) r = spawnSync('zip', ['-qrX', zip, SKILL_NAME], { cwd: stage });
  else if (process.platform === 'darwin') r = spawnSync('ditto', ['-c', '-k', '--norsrc', '--noextattr', '--keepParent', staged, zip]);
  fs.rmSync(stage, { recursive: true, force: true });
  return r && r.status === 0 ? zip : null;
}

// ---------------------------------------------------------------------------
// Workspace
// ---------------------------------------------------------------------------

const WORKSPACE_README = `Vibe Engineering workspace
==========================

Agents using the vibe-engineering skill keep their files here:

  models/     designs and meshes (SolidCraft .sc files, STL, 3MF, STEP)
  sliced/     sliced print files (.gcode.3mf) ready to print
  snapshots/  chamber-camera pictures
  templates/  saved slicing templates
  work/       scratch files for the printer server (safe to empty)
  queue.json  the print queue (edit it with: node ~/.vibe-engineering/bin/vibe.mjs queue)

The printer's access code is NOT stored here. It lives in ~/.vibe-engineering/printer.env.
`;

export function ensureWorkspace(ws) {
  for (const d of ['', 'models', 'sliced', 'snapshots', 'templates', 'work']) ensureDir(path.join(ws, d));
  const q = path.join(ws, 'queue.json');
  if (!exists(q)) writeFileAtomic(q, JSON.stringify({ version: 1, jobs: [] }, null, 2) + '\n');
  const readme = path.join(ws, 'README.txt');
  if (!exists(readme)) fs.writeFileSync(readme, WORKSPACE_README);
}

// ---------------------------------------------------------------------------
// Print queue
// ---------------------------------------------------------------------------

export function queueFile(cfg = loadConfig()) {
  return path.join(workspaceOf(cfg), 'queue.json');
}

export function loadQueue(file) {
  try {
    const q = readJson(file);
    if (!Array.isArray(q.jobs)) q.jobs = [];
    return q;
  } catch (e) {
    if (e.code === 'ENOENT') return { version: 1, jobs: [] };
    throw new Error(`could not read ${file}: ${e.message}`);
  }
}

export function saveQueue(file, q) {
  writeFileAtomic(file, JSON.stringify(q, null, 2) + '\n');
}

const nowIso = () => new Date().toISOString();

export function findJob(q, ref) {
  if (!ref) throw new Error('name a job by its id or name');
  const r = String(ref).toLowerCase();
  const exact = q.jobs.filter(j => j.id.toLowerCase() === r);
  if (exact.length) return exact[0];
  const matches = q.jobs.filter(j => j.id.toLowerCase().startsWith(r) || (j.name || '').toLowerCase() === r);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new Error(`"${ref}" matches ${matches.length} jobs; use the id`);
  throw new Error(`no job "${ref}" in the queue`);
}

/** Short ids that are easy to say and type ("j7k2m"); no 0/o, 1/l/i. Unique within the queue. */
export function newJobId(q) {
  const alphabet = 'abcdefghjkmnpqrstuvwxyz23456789';
  for (;;) {
    const bytes = crypto.randomBytes(4);
    const id = 'j' + [...bytes].map(b => alphabet[b % alphabet.length]).join('');
    if (!q.jobs.some(j => j.id === id || j.id.startsWith(id) || id.startsWith(j.id))) return id;
  }
}

export function queueAdd(q, { file, name, copies = 1, plate = 1, ams = 'auto', notes = '' }) {
  if (!file) throw new Error('give the sliced file to queue');
  const abs = path.resolve(file);
  if (!exists(abs)) throw new Error(`file not found: ${abs}`);
  if (!/\.3mf$/i.test(abs) && !/\.gcode$/i.test(abs)) throw new Error('queue a sliced .3mf (or .gcode.3mf) file');
  const n = Number.parseInt(copies, 10);
  const p = Number.parseInt(plate, 10);
  if (!Number.isInteger(n) || n < 1 || n > 999) throw new Error('copies must be a whole number from 1 to 999');
  if (!Number.isInteger(p) || p < 1) throw new Error('plate is 1-based: use 1 for the first plate');
  const job = {
    id: newJobId(q),
    name: name || path.basename(abs).replace(/(\.gcode)?\.3mf$/i, ''),
    file: abs,
    plate: p,
    copies: n,
    printed: 0,
    failed: 0,
    ams: ams || 'auto',
    notes: notes || '',
    status: 'queued',
    added: nowIso(),
    history: [],
  };
  q.jobs.push(job);
  return job;
}

export function queueNext(q) {
  return {
    printing: q.jobs.find(j => j.status === 'printing') || null,
    next: q.jobs.find(j => j.status === 'queued') || null,
    waiting: q.jobs.filter(j => j.status === 'queued').length,
  };
}

export function queueStart(q, ref) {
  const job = findJob(q, ref);
  if (job.status !== 'queued') throw new Error(`job ${job.id} is ${job.status}, not queued`);
  const busy = q.jobs.find(j => j.status === 'printing' && j !== job);
  if (busy) throw new Error(`job ${busy.id} (${busy.name}) is still marked printing: mark it done or failed first`);
  job.status = 'printing';
  job.history.push({ at: nowIso(), event: 'started', copy: job.printed + 1 });
  return job;
}

export function queueFinish(q, ref, { failed = false, note = '' } = {}) {
  const job = findJob(q, ref);
  if (job.status !== 'printing') throw new Error(`job ${job.id} is ${job.status}, not printing`);
  if (failed) job.failed += 1;
  else job.printed += 1;
  job.history.push({ at: nowIso(), event: failed ? 'failed' : 'finished', ...(note ? { note } : {}) });
  job.status = job.printed >= job.copies ? 'done' : 'queued';
  if (job.status === 'done') job.finished = nowIso();
  return job;
}

export function queueRemove(q, ref) {
  const job = findJob(q, ref);
  if (job.status === 'printing') throw new Error(`job ${job.id} is printing: mark it done or failed before removing it`);
  q.jobs = q.jobs.filter(j => j !== job);
  return job;
}

export function queueMove(q, ref, position) {
  const job = findJob(q, ref);
  const pos = Number.parseInt(position, 10);
  if (!Number.isInteger(pos) || pos < 1) throw new Error('position is 1-based');
  q.jobs = q.jobs.filter(j => j !== job);
  q.jobs.splice(Math.min(pos - 1, q.jobs.length), 0, job);
  return job;
}

export function queueClear(q) {
  const before = q.jobs.length;
  q.jobs = q.jobs.filter(j => j.status !== 'done');
  return before - q.jobs.length;
}

function printQueue(q, { all = false } = {}) {
  const rows = q.jobs.filter(j => all || j.status !== 'done');
  if (!rows.length) {
    console.log(all ? 'The queue is empty.' : 'Nothing waiting. (Use --all to include finished jobs.)');
    return;
  }
  rows.forEach((j, i) => {
    const copies = j.copies > 1 ? ` ${j.printed}/${j.copies} printed` : '';
    const failed = j.failed ? `, ${j.failed} failed` : '';
    console.log(`${String(i + 1).padStart(2)}. [${j.status}] ${j.name} (${j.id})${copies}${failed}`);
    console.log(`    ${tilde(j.file)}${j.plate !== 1 ? ` · plate ${j.plate}` : ''}${j.ams !== 'auto' ? ` · AMS ${j.ams}` : ''}`);
    if (j.notes) console.log(`    ${j.notes}`);
  });
}

function cmdQueue(args) {
  const sub = args._[1] || 'list';
  const file = queueFile();
  const q = loadQueue(file);
  const json = !!args.flags.json;
  const emit = (obj, text) => (json ? console.log(JSON.stringify(obj, null, 2)) : text());
  switch (sub) {
    case 'list':
      return emit({ file, jobs: q.jobs.filter(j => args.flags.all || j.status !== 'done') }, () => printQueue(q, { all: !!args.flags.all }));
    case 'next': {
      const n = queueNext(q);
      return emit(n, () => {
        if (n.printing) console.log(`Printing now: ${n.printing.name} (${n.printing.id})`);
        if (n.next) console.log(`Next: ${n.next.name} (${n.next.id}) · ${tilde(n.next.file)}${n.next.plate !== 1 ? ` · plate ${n.next.plate}` : ''}`);
        else console.log('Nothing waiting in the queue.');
      });
    }
    case 'add': {
      const job = queueAdd(q, { file: args._[2], name: args.flags.name, copies: args.flags.copies || 1, plate: args.flags.plate || 1, ams: args.flags.ams, notes: args.flags.notes });
      saveQueue(file, q);
      return emit(job, () => console.log(`Queued ${job.name} (${job.id})${job.copies > 1 ? ` × ${job.copies}` : ''}. ${queueNext(q).waiting} waiting.`));
    }
    case 'start': {
      const job = queueStart(q, args._[2]);
      saveQueue(file, q);
      return emit(job, () => console.log(`Marked ${job.name} (${job.id}) as printing.`));
    }
    case 'done':
    case 'fail': {
      const job = queueFinish(q, args._[2], { failed: sub === 'fail' || !!args.flags.failed, note: args.flags.notes || args.flags.note || '' });
      saveQueue(file, q);
      return emit(job, () => console.log(`${job.name}: ${job.status === 'done' ? 'all copies done' : `${job.printed}/${job.copies} printed, back in the queue`}.`));
    }
    case 'remove': {
      const job = queueRemove(q, args._[2]);
      saveQueue(file, q);
      return emit(job, () => console.log(`Removed ${job.name} (${job.id}).`));
    }
    case 'move': {
      const job = queueMove(q, args._[2], args._[3] || args.flags.position);
      saveQueue(file, q);
      return emit(job, () => printQueue(q));
    }
    case 'clear': {
      const n = queueClear(q);
      saveQueue(file, q);
      return emit({ removed: n }, () => console.log(`Removed ${n} finished job(s).`));
    }
    default:
      die('usage: vibe.mjs queue <list|next|add|start|done|fail|remove|move|clear> [...]', 2);
  }
}

// ---------------------------------------------------------------------------
// Printer discovery (SSDP)
// ---------------------------------------------------------------------------

export function parseSsdp(text, fallbackIp) {
  if (!/bambu/i.test(text)) return null;
  const headers = {};
  for (const line of String(text).split(/\r?\n/).slice(1)) {
    const i = line.indexOf(':');
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  const code = headers['devmodel.bambu.com'] || null;
  return {
    ip: headers.location || fallbackIp,
    serial: headers.usn || null,
    code,
    model: code && MODELS[code] ? MODELS[code].mcp : null,
    modelName: code && MODELS[code] ? MODELS[code].name : code,
    name: headers['devname.bambu.com'] || null,
    connection: headers['devconnect.bambu.com'] || null,
    bind: headers['devbind.bambu.com'] || null,
    firmware: headers['devversion.bambu.com'] || null,
  };
}

export async function discoverPrinters({ timeoutMs = 6000 } = {}) {
  const found = new Map();
  const onMessage = (msg, rinfo) => {
    const p = parseSsdp(msg.toString('utf8'), rinfo.address);
    if (p) found.set(p.serial || p.ip, p);
  };
  const sockets = [];
  const open = port =>
    new Promise(resolve => {
      const s = dgram.createSocket({ type: 'udp4', reuseAddr: true });
      s.on('message', onMessage);
      s.once('error', () => resolve(null));
      s.bind(port, () => {
        s.on('error', () => {});
        resolve(s);
      });
    });
  // Printers announce on UDP 2021; Bambu Studio may already hold that port, which is fine.
  for (const port of [2021, 1990]) {
    const s = await open(port);
    if (s) sockets.push(s);
  }
  const query = await open(0);
  if (query) {
    sockets.push(query);
    query.setBroadcast(true);
    const msg = Buffer.from('M-SEARCH * HTTP/1.1\r\nHOST: 239.255.255.250:1990\r\nMAN: "ssdp:discover"\r\nMX: 1\r\nST: urn:bambulab-com:device:3dprinter:1\r\n\r\n');
    const send = () => {
      for (const [host, port] of [['239.255.255.250', 1990], ['255.255.255.255', 2021]]) query.send(msg, port, host, () => {});
    };
    send();
    setTimeout(send, Math.min(2000, timeoutMs / 2));
  }
  await sleep(timeoutMs);
  for (const s of sockets) {
    try {
      s.close();
    } catch {}
  }
  return [...found.values()];
}

function cmdDiscover(args) {
  return discoverPrinters({ timeoutMs: Number(args.flags.timeout) || 6000 }).then(list => {
    if (args.flags.json) return console.log(JSON.stringify(list.map(p => ({ ...p, serial: args.flags['full-serial'] ? p.serial : maskSerial(p.serial) })), null, 2));
    if (!list.length) return console.log('No Bambu Lab printer answered. Check that it is on and on the same network as this computer.');
    for (const p of list) {
      console.log(`${p.name || 'Bambu printer'}: Bambu Lab ${p.modelName || '?'} at ${p.ip}, serial ${maskSerial(p.serial)}, ${p.connection === 'lan' ? 'LAN-only mode' : 'cloud mode'}${p.firmware ? `, firmware ${p.firmware}` : ''}`);
    }
  });
}

// ---------------------------------------------------------------------------
// Interactive prompts
// ---------------------------------------------------------------------------

function ask(question, def) {
  return new Promise(resolve => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(`${question}${def !== undefined && def !== '' ? ` [${def}]` : ''}: `, answer => {
      rl.close();
      resolve(answer.trim() || (def ?? ''));
    });
  });
}

async function confirm(question, def = true) {
  const a = (await ask(`${question} (${def ? 'Y/n' : 'y/N'})`, '')).toLowerCase();
  return a ? a.startsWith('y') : def;
}

/** Read a secret without echoing it. */
function askHidden(question) {
  if (!process.stdin.isTTY) return Promise.reject(new Error('the access code has to be typed in an interactive terminal (or piped with --access-code-stdin)'));
  process.stdout.write(question);
  return new Promise((resolve, reject) => {
    const stdin = process.stdin;
    let value = '';
    const cleanup = () => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.removeListener('data', onData);
    };
    const onData = chunk => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n' || ch === '\u0004') {
          cleanup();
          process.stdout.write('\n');
          return resolve(value);
        }
        if (ch === '\u0003') {
          cleanup();
          process.stdout.write('\n');
          return reject(new Error('cancelled'));
        }
        if (ch === '\u007f' || ch === '\b') value = value.slice(0, -1);
        else if (ch >= ' ') value += ch;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    stdin.on('data', onData);
  });
}

function readStdin() {
  return new Promise(resolve => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', c => (data += c));
    process.stdin.on('end', () => resolve(data));
  });
}

// ---------------------------------------------------------------------------
// configure
// ---------------------------------------------------------------------------

export function validateAccessCode(code) {
  if (!code) return 'the access code is empty';
  if (/\s/.test(code)) return 'the access code has spaces in it';
  if (code.length < 6 || code.length > 32) return 'that does not look like a printer access code (usually 8 characters)';
  return null;
}

async function cmdConfigure(args) {
  const f = args.flags;
  const existing = readPrinterEnv() || {};
  let host = f.host;
  let serial = f.serial;
  let model = normalizeModel(f.model);
  let name = f['printer-name'] || existing.PRINTER_NAME;
  const interactive = process.stdin.isTTY && !f['access-code-stdin'];

  if (!host || !serial || !model) {
    if (!interactive) die('without a terminal, pass --host, --serial and --model', 2);
    console.log('Looking for Bambu Lab printers on your network…');
    const found = await discoverPrinters({ timeoutMs: 6000 });
    let pick = null;
    if (found.length === 1) {
      const p = found[0];
      console.log(`Found ${p.name || 'a printer'}: Bambu Lab ${p.modelName || '?'} at ${p.ip} (serial ${maskSerial(p.serial)}).`);
      if (await confirm('Use this printer?', true)) pick = p;
    } else if (found.length > 1) {
      found.forEach((p, i) => console.log(`  ${i + 1}. ${p.name || 'printer'}: Bambu Lab ${p.modelName || '?'} at ${p.ip} (serial ${maskSerial(p.serial)})`));
      const n = Number.parseInt(await ask('Which printer? (number, or Enter to type it in)', ''), 10);
      if (n >= 1 && n <= found.length) pick = found[n - 1];
    } else {
      console.log('No printer answered; you can type its details instead (printer screen: Settings → Network / Device).');
    }
    if (pick) {
      host = host || pick.ip;
      serial = serial || pick.serial;
      model = model || pick.model;
      name = name || pick.name;
      if (pick.code && !pick.model) out.warn(`The ${pick.modelName} is recognised but bambu-printer-mcp can only read its status, not print to it yet.`);
    }
    host = host || (await ask('Printer IP address', existing.PRINTER_HOST));
    serial = serial || (await ask('Printer serial number', existing.BAMBU_SERIAL));
    while (!model) {
      model = normalizeModel(await ask(`Printer model (${Object.values(MODEL_PRESET_NAMES).join(', ')})`, existing.BAMBU_MODEL));
      if (!model) out.warn('Not a model bambu-printer-mcp can print to; try again.');
    }
  }
  if (!host || !serial || !model) die('the printer IP, serial and model are all needed', 2);

  let code;
  if (f['access-code-stdin']) code = (await readStdin()).trim();
  else if (process.env.VIBE_ACCESS_CODE) code = process.env.VIBE_ACCESS_CODE.trim();
  else if (existing.BAMBU_TOKEN && existing.BAMBU_SERIAL === serial && (await confirm('Keep the access code that is already saved?', true))) code = existing.BAMBU_TOKEN;
  else {
    console.log('The LAN access code is on the printer\'s screen (Settings → Network on most models; on the X2D/H2 series look under the network or LAN settings).');
    code = await askHidden('Access code (hidden as you type): ');
  }
  const problem = validateAccessCode(code);
  if (problem) die(problem, 2);

  const nozzle = f.nozzle || existing.NOZZLE_DIAMETER || (interactive ? await ask('Nozzle diameter in mm', '0.4') : '0.4');
  let bed = f.bed || existing.BED_TYPE || (interactive ? await ask(`Build plate (${BED_TYPES.join(', ')})`, 'textured_plate') : 'textured_plate');
  if (!BED_TYPES.includes(bed)) {
    out.warn(`Unknown plate "${bed}"; using textured_plate.`);
    bed = 'textured_plate';
  }

  const keep = Object.fromEntries(Object.entries(existing).filter(([k]) => !['PRINTER_HOST', 'BAMBU_SERIAL', 'BAMBU_TOKEN', 'BAMBU_MODEL', 'NOZZLE_DIAMETER', 'BED_TYPE', 'PRINTER_NAME'].includes(k)));
  const values = { PRINTER_NAME: name || '', PRINTER_HOST: host, BAMBU_SERIAL: serial, BAMBU_MODEL: model, BAMBU_TOKEN: code, NOZZLE_DIAMETER: nozzle, BED_TYPE: bed, ...keep };
  ensureDir(vibeHome(), 0o700);
  writeFileAtomic(paths().env, formatEnv(values), 0o600);
  out.ok(`Saved ${tilde(paths().env)} (private, mode 600): Bambu Lab ${modelLabel(model)} at ${host}.`);

  if (NATIVE_MODELS.has(model) && runtimeVersion() && !exists(nativeHelperPath())) buildNativeHelper();

  const reach = await tcpCheck(host, 8883);
  if (reach) out.ok(`The printer answers at ${host}.`);
  else out.bad(`Could not reach ${host} on port 8883. Is the printer on, and on this network?`);
  if (reach && !f['no-test']) await liveStatusCheck();
}

// ---------------------------------------------------------------------------
// MCP client (for doctor, test and watch)
// ---------------------------------------------------------------------------

export class McpClient {
  /** `interactive: true` shows the server's confirmation forms in this terminal for a person to answer. */
  constructor({ command, args, env, cwd, interactive = false }) {
    this.spec = { command, args, env, cwd };
    this.interactive = interactive && process.stdin.isTTY;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = '';
  }

  async answerElicitation(msg) {
    const p = msg.params || {};
    console.log(`\n${paint(1, 'The printer server asks a person to confirm:')}\n${p.message || ''}\n`);
    const props = (p.requestedSchema && p.requestedSchema.properties) || {};
    const content = {};
    for (const [key, s] of Object.entries(props)) {
      if (s.type === 'boolean') content[key] = await confirm(s.title || key, false);
      else if (Array.isArray(s.oneOf) || Array.isArray(s.enum)) {
        const choices = s.oneOf ? s.oneOf.map(o => [o.const, o.title || o.const]) : s.enum.map(e => [e, e]);
        choices.forEach(([, title], i) => console.log(`  ${i + 1}. ${title}`));
        const n = Number.parseInt(await ask(s.title || key, ''), 10);
        if (!(n >= 1 && n <= choices.length)) return this.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'decline' } });
        content[key] = choices[n - 1][0];
      } else content[key] = await ask(s.title || key, s.default ?? '');
    }
    const refused = Object.entries(props).some(([k, s]) => s.type === 'boolean' && content[k] !== true);
    this.send({ jsonrpc: '2.0', id: msg.id, result: refused ? { action: 'decline' } : { action: 'accept', content } });
  }

  start(timeoutMs = 60000) {
    const { command, args, env, cwd } = this.spec;
    this.proc = spawn(command, args, { env, cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    let buffer = '';
    this.proc.stdout.setEncoding('utf8');
    this.proc.stdout.on('data', d => {
      buffer += d;
      let i;
      while ((i = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, i).trim();
        buffer = buffer.slice(i + 1);
        if (line) this.onLine(line);
      }
    });
    this.proc.stderr.setEncoding('utf8');
    this.proc.stderr.on('data', d => {
      this.stderr = (this.stderr + d).slice(-20000);
    });
    this.proc.on('exit', code => {
      for (const p of this.pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(`server exited (${code}). ${this.stderr.trim().split('\n').slice(-3).join(' ')}`));
      }
      this.pending.clear();
    });
    this.proc.on('error', e => {
      for (const p of this.pending.values()) p.reject(e);
      this.pending.clear();
    });
    const capabilities = this.interactive ? { elicitation: {} } : {};
    return this.request('initialize', { protocolVersion: '2025-06-18', capabilities, clientInfo: { name: SKILL_NAME, version: VERSION } }, timeoutMs).then(r => {
      this.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      this.serverInfo = r;
      return r;
    });
  }

  send(msg) {
    this.proc.stdin.write(JSON.stringify(msg) + '\n');
  }

  onLine(line) {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.id !== undefined && ('result' in msg || 'error' in msg) && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(msg.error.message || JSON.stringify(msg.error)));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method === 'elicitation/create' && msg.id !== undefined && this.interactive) {
      this.answerElicitation(msg).catch(() => this.send({ jsonrpc: '2.0', id: msg.id, result: { action: 'decline' } }));
      return;
    }
    if (msg.method && msg.id !== undefined) {
      const replies = { ping: {}, 'roots/list': { roots: [] }, 'elicitation/create': { action: 'decline' } };
      if (msg.method in replies) this.send({ jsonrpc: '2.0', id: msg.id, result: replies[msg.method] });
      else this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `${msg.method} is not supported by this client` } });
    }
  }

  request(method, params, timeoutMs = 120000) {
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  listTools() {
    return this.request('tools/list', {}).then(r => r.tools || []);
  }

  callTool(name, args = {}, timeoutMs = 120000) {
    return this.request('tools/call', { name, arguments: args }, timeoutMs);
  }

  close() {
    try {
      this.proc.stdin.end();
    } catch {}
    const p = this.proc;
    setTimeout(() => {
      try {
        p.kill('SIGTERM');
      } catch {}
    }, 1500).unref();
  }
}

export function toolText(result) {
  return ((result && result.content) || [])
    .filter(c => c.type === 'text')
    .map(c => c.text)
    .join('\n');
}

export function toolJson(result) {
  if (result && result.structuredContent && typeof result.structuredContent === 'object') return result.structuredContent;
  const text = toolText(result);
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        return JSON.parse(m[0]);
      } catch {}
    }
  }
  return null;
}

/** Pull the fields people care about out of get_printer_status, whatever its exact shape. */
export function summarizeStatus(obj) {
  if (!obj) return null;
  const find = (o, keys, depth = 0) => {
    if (!o || typeof o !== 'object' || depth > 4) return undefined;
    for (const k of keys) if (o[k] !== undefined && o[k] !== null && typeof o[k] !== 'object') return o[k];
    for (const v of Object.values(o)) {
      const r = find(v, keys, depth + 1);
      if (r !== undefined) return r;
    }
    return undefined;
  };
  return {
    state: find(obj, ['gcode_state', 'gcodeState', 'status', 'state']),
    progress: find(obj, ['progress', 'mc_percent', 'percent']),
    remaining: find(obj, ['timeRemaining', 'mc_remaining_time', 'remaining_time']),
    layer: find(obj, ['currentLayer', 'layer_num']),
    totalLayers: find(obj, ['totalLayers', 'total_layer_num']),
    file: find(obj, ['subtask_name', 'gcode_file', 'fileName', 'file']),
  };
}

function startBambuClient() {
  const client = new McpClient(bambuServerCommand());
  return client.start().then(() => client);
}

function startSolidcraftClient() {
  const client = new McpClient(solidcraftServerCommand());
  return client.start().then(() => client);
}

async function liveStatusCheck() {
  let client;
  try {
    client = await startBambuClient();
    const res = await client.callTool('get_printer_status', {}, 60000);
    if (res.isError) throw new Error(toolText(res).slice(0, 400));
    const s = summarizeStatus(toolJson(res)) || {};
    out.ok(`Printer status read over the LAN: ${s.state || 'state unknown'}${s.progress !== undefined ? `, ${s.progress}%` : ''}`);
    return true;
  } catch (e) {
    out.bad(`Reading the printer's status failed: ${e.message}`);
    out.info('Check the access code, then see references/troubleshooting.md in the skill.');
    return false;
  } finally {
    if (client) client.close();
  }
}

function tcpCheck(host, port, timeoutMs = 2500) {
  return new Promise(resolve => {
    const s = net.connect({ host, port });
    const t = setTimeout(() => {
      s.destroy();
      resolve(false);
    }, timeoutMs);
    s.on('connect', () => {
      clearTimeout(t);
      s.destroy();
      resolve(true);
    });
    s.on('error', () => {
      clearTimeout(t);
      resolve(false);
    });
  });
}

// ---------------------------------------------------------------------------
// install / uninstall
// ---------------------------------------------------------------------------

function selectAgents(flag) {
  const known = Object.keys(agentDefs());
  if (!flag || flag === 'detected') return detectAgents();
  if (flag === 'all') return known;
  const list = String(flag).split(',').map(s => s.trim()).filter(Boolean);
  const unknown = list.filter(a => !known.includes(a));
  if (unknown.length) die(`unknown agent(s): ${unknown.join(', ')}. Known: ${known.join(', ')}`, 2);
  return list;
}

function installCli({ link, dryRun }) {
  const dest = paths().cli;
  if (path.resolve(SCRIPT_PATH) === path.resolve(dest)) return 'running from the installed copy';
  if (dryRun) return link ? `would link ${tilde(dest)}` : `would copy to ${tilde(dest)}`;
  ensureDir(path.dirname(dest), 0o700);
  fs.rmSync(dest, { force: true });
  if (link) fs.symlinkSync(fs.realpathSync(SCRIPT_PATH), dest);
  else {
    fs.copyFileSync(SCRIPT_PATH, dest);
    fs.chmodSync(dest, 0o755);
  }
  return link ? `linked ${tilde(dest)} → ${tilde(fs.realpathSync(SCRIPT_PATH))}` : `copied to ${tilde(dest)}`;
}

async function cmdInstall(args) {
  const f = args.flags;
  const dryRun = !!f['dry-run'];
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) die(`Node.js 20 or newer is needed (this is ${process.versions.node})`);

  out.head(`vibe-engineering ${VERSION}: install${dryRun ? ' (dry run, nothing is changed)' : ''}`);
  if (!dryRun) {
    ensureDir(vibeHome(), 0o700);
    ensureDir(paths().backups, 0o700);
  }
  out.ok(`Command-line tool: ${installCli({ link: !!f.link, dryRun })}`);

  const cfg = loadConfig();
  cfg.workspace = f.workspace ? path.resolve(f.workspace) : workspaceOf(cfg);
  cfg.node = preferredNode();
  cfg.slicer = detectSlicer();
  cfg.ffmpeg = which('ffmpeg', extraBinDirs());
  const sc = detectSolidcraft();
  cfg.solidcraft = sc;
  cfg.pathExtras = unique([path.dirname(process.execPath), cfg.ffmpeg && path.dirname(cfg.ffmpeg), ...extraBinDirs()]);
  cfg.installedAt = cfg.installedAt || nowIso();

  out.head('Tools');
  out.ok(`Node.js for agents: ${tilde(cfg.node)} (v${nodeMajor(cfg.node)}.x)${cfg.node !== process.execPath ? `; installing with ${tilde(process.execPath)}` : ''}`);
  if (cfg.slicer) out.ok(`Slicer: ${cfg.slicer.type} ${cfg.slicer.version || ''} (${tilde(cfg.slicer.path)})`);
  else out.warn('No Bambu Studio or OrcaSlicer found: slicing will not work until one is installed (https://bambulab.com/en/download/studio).');
  if (cfg.ffmpeg) out.ok(`ffmpeg: ${tilde(cfg.ffmpeg)} (camera pictures on X1, H2, P2 and X2 printers)`);
  else out.warn('ffmpeg not found: camera pictures from X1, H2, P2S and X2D printers need it (`brew install ffmpeg`).');
  if (sc) out.ok(`SolidCraft: ${sc.kind === 'uvx' ? `uvx solidcraft@${PINNED.solidcraft} (downloads on first use)` : `${solidcraftVersion(sc) || ''} (${tilde(sc.path)})`}`);
  else out.warn('SolidCraft not found: install it from https://github.com/tangency-labs/solidcraft/releases or install uv.');

  out.head('Workspace');
  if (!dryRun) ensureWorkspace(cfg.workspace);
  out.ok(`${tilde(cfg.workspace)} (models, sliced files, snapshots, queue)`);

  out.head('Printer server');
  if (f['no-runtime']) out.info('skipped (--no-runtime)');
  else {
    installRuntime({ dryRun, force: !!f['force-runtime'] });
    const printer = readPrinterEnv();
    const model = printer && printer.BAMBU_MODEL;
    if (!dryRun && (f.native || (model && NATIVE_MODELS.has(model)))) buildNativeHelper({ force: !!f['force-runtime'] });
  }
  if (!dryRun) saveConfig(cfg);

  const agents = selectAgents(f.agents);
  const defs = agentDefs();
  const specs = serverSpecs(cfg);
  if (!f['no-mcp']) {
    out.head('MCP servers (bambu-printer, solidcraft, vibe-queue)');
    for (const id of agents) {
      try {
        const r = writeAgentMcp(id, defs[id], specs, { dryRun });
        if (r.error) out.warn(`${defs[id].label}: ${r.action}: ${r.error}`);
        else out.ok(`${defs[id].label}: ${r.action}${r.file ? ` (${tilde(r.file)})` : ''}`);
      } catch (e) {
        out.bad(`${defs[id].label}: ${e.message}`);
      }
    }
  }
  if (!f['no-skill']) {
    out.head('Skill');
    try {
      for (const [who, what] of installSkill(agents, { link: !!f.link, dryRun })) (String(what).startsWith('skipped') ? out.warn : out.ok)(`${who}: ${what}`);
      if (agents.includes('claude-desktop')) {
        const zip = buildSkillZip({ dryRun });
        if (zip) out.info(`Zip for Claude Desktop / claude.ai uploads: ${tilde(zip)}`);
      }
    } catch (e) {
      out.bad(e.message);
    }
  }

  // A dashboard running in the background still runs the old files until it restarts.
  const ds = await dashboardService();
  if (ds && typeof ds.svc.restartService === 'function') {
    try {
      const r = ds.svc.restartService(ds.ctx, { dryRun });
      if (r.dryRun || r.restarted) out.ok(`Dashboard: ${r.message}`);
      else if (!r.ok) out.warn(`Dashboard: ${r.message}`);
    } catch (e) {
      out.warn(`Dashboard: could not restart the background copy (${e.message}).`);
    }
  }

  out.head('Next');
  if (!readPrinterEnv()) out.info('1. Save your printer\'s details (the access code is typed privately):  node ~/.vibe-engineering/bin/vibe.mjs configure');
  out.info(`${readPrinterEnv() ? '1' : '2'}. Restart your agents so they load the servers:`);
  for (const id of agents) out.info(`   - ${defs[id].label}: ${defs[id].restart}`);
  out.info('Check everything any time with:  node ~/.vibe-engineering/bin/vibe.mjs doctor');
}

/** The dashboard's background-service helpers (scripts/ui/service.mjs), or null when this copy has none. */
async function dashboardService() {
  const file = [path.join(SCRIPT_DIR, 'ui', 'service.mjs'), path.join(canonicalSkillDir(), 'scripts', 'ui', 'service.mjs')].find(exists);
  if (!file) return null;
  try {
    const svc = await import(pathToFileURL(file).href);
    return { svc, ctx: { vibe: await import(import.meta.url) } };
  } catch {
    return null;
  }
}

async function cmdUninstall(args) {
  const f = args.flags;
  const dryRun = !!f['dry-run'];
  const agents = f.agents ? selectAgents(f.agents) : Object.keys(agentDefs());
  out.head(`vibe-engineering: uninstall${dryRun ? ' (dry run)' : ''}`);
  // First, while its files still exist: a login service left behind would restart a deleted script forever.
  const ds = await dashboardService();
  if (ds && typeof ds.svc.uninstallService === 'function') {
    try {
      // The dry run only looks: it says whether a service file is there.
      const plan = ds.svc.uninstallService(ds.ctx, { dryRun: true });
      if (plan && plan.ok && plan.commands && plan.commands.length) {
        if (dryRun) out.ok(`would stop the background dashboard and remove ${tilde(plan.file)}`);
        else {
          const r = ds.svc.uninstallService(ds.ctx, { dryRun: false });
          (r.ok ? out.ok : out.warn)(r.ok ? `stopped the background dashboard and removed ${tilde(r.file)}` : r.message);
        }
      }
    } catch (e) {
      out.warn(`The background dashboard could not be removed (${e.message}). Run: node vibe.mjs ui service uninstall`);
    }
  }
  for (const id of agents) {
    const removed = removeAgentMcp(id, agentDefs()[id], { dryRun });
    if (removed.length) out.ok(`${agentDefs()[id].label}: removed ${removed.join(', ')}`);
  }
  for (const p of removeSkill(agents, { dryRun })) out.ok(`removed skill ${p}`);
  if (f.purge) {
    if (!dryRun) fs.rmSync(vibeHome(), { recursive: true, force: true });
    out.ok(`removed ${tilde(vibeHome())} (printer settings, runtime and backups)`);
    out.info(`Your workspace ${tilde(workspaceOf(loadConfig()))} was left alone.`);
  } else {
    out.info(`Kept ${tilde(vibeHome())} (printer settings and runtime). Add --purge to delete it.`);
  }
}

// ---------------------------------------------------------------------------
// doctor
// ---------------------------------------------------------------------------

async function cmdDoctor(args) {
  const results = [];
  const record = (level, area, message, hint) => results.push({ level, area, message, ...(hint ? { hint } : {}) });
  const cfg = loadConfig();
  const printer = readPrinterEnv();
  const model = printer && printer.BAMBU_MODEL;

  const major = Number(process.versions.node.split('.')[0]);
  record(major >= 20 ? 'ok' : 'bad', 'node', `Node.js ${process.versions.node}`, major >= 20 ? undefined : 'Install Node.js 20 or newer (24+ recommended).');

  const cli = paths().cli;
  const cliSt = lstatOrNull(cli);
  record(cliSt ? 'ok' : 'bad', 'cli', cliSt ? `CLI at ${tilde(cli)}${cliSt.isSymbolicLink() ? ` → ${tilde(fs.realpathSync(cli))}` : ''}` : 'CLI not installed', cliSt ? undefined : 'Run install.sh (or vibe.mjs install).');

  const rv = runtimeVersion();
  record(rv ? (rv === PINNED.bambuPrinterMcp ? 'ok' : 'warn') : 'bad', 'runtime', rv ? `bambu-printer-mcp ${rv}${rv === PINNED.bambuPrinterMcp ? '' : ` (this skill pins ${PINNED.bambuPrinterMcp})`}` : 'bambu-printer-mcp not installed', rv ? undefined : 'Run vibe.mjs install.');
  if (model && NATIVE_MODELS.has(model)) {
    const built = exists(nativeHelperPath());
    record(built ? 'ok' : 'bad', 'native', built ? `${modelLabel(model)} print helper built` : `${modelLabel(model)} print helper missing`, built ? undefined : 'Run vibe.mjs install --native (needs Xcode command-line tools on macOS).');
  }

  const slicer = cfg.slicer && exists(cfg.slicer.path) ? cfg.slicer : detectSlicer();
  if (!slicer) record('bad', 'slicer', 'No Bambu Studio or OrcaSlicer found', 'Install Bambu Studio: https://bambulab.com/en/download/studio');
  else {
    record('ok', 'slicer', `${slicer.type} ${appVersion(slicer.path) || slicer.version || ''} (${tilde(slicer.path)})`);
    if (model && MODEL_PRESET_NAMES[model]) {
      const nozzle = (printer && printer.NOZZLE_DIAMETER) || '0.4';
      const preset = `Bambu Lab ${MODEL_PRESET_NAMES[model]} ${nozzle} nozzle`;
      const dir = slicerPresetDir(slicer);
      const found = dir && exists(path.join(dir, `${preset}.json`));
      record(found ? 'ok' : 'warn', 'preset', found ? `Slicer preset "${preset}" found` : `Slicer preset "${preset}" not found in ${tilde(dir)}`, found ? undefined : 'Open the slicer once, add this printer, then quit it.');
    }
  }

  const ffmpeg = cfg.ffmpeg && exists(cfg.ffmpeg) ? cfg.ffmpeg : which('ffmpeg', extraBinDirs());
  const needsFfmpeg = model ? cameraPort(model) === 322 : true;
  record(ffmpeg ? 'ok' : needsFfmpeg ? 'warn' : 'ok', 'ffmpeg', ffmpeg ? `ffmpeg ${tilde(ffmpeg)}` : 'ffmpeg not found', ffmpeg || !needsFfmpeg ? undefined : 'brew install ffmpeg (needed for camera pictures on this printer)');

  const sc = (cfg.solidcraft && cfg.solidcraft.path && exists(cfg.solidcraft.path) && cfg.solidcraft) || detectSolidcraft();
  record(sc ? 'ok' : 'bad', 'solidcraft', sc ? (sc.kind === 'uvx' ? `SolidCraft via uvx (solidcraft@${PINNED.solidcraft})` : `SolidCraft ${solidcraftVersion(sc) || ''} (${tilde(sc.path)})`) : 'SolidCraft not found', sc ? undefined : 'Install SolidCraft: https://github.com/tangency-labs/solidcraft/releases');

  const ws = workspaceOf(cfg);
  record(exists(ws) ? 'ok' : 'warn', 'workspace', `Workspace ${tilde(ws)}`, exists(ws) ? undefined : 'Run vibe.mjs install to create it.');

  if (!printer) record('bad', 'printer', 'No printer settings yet', 'Run: node ~/.vibe-engineering/bin/vibe.mjs configure');
  else {
    const mode = fs.statSync(paths().env).mode & 0o777;
    const missing = ['PRINTER_HOST', 'BAMBU_SERIAL', 'BAMBU_TOKEN', 'BAMBU_MODEL'].filter(k => !printer[k]);
    record(missing.length ? 'bad' : 'ok', 'printer', missing.length ? `printer.env is missing ${missing.join(', ')}` : `Printer: Bambu Lab ${modelLabel(model)} at ${printer.PRINTER_HOST} (serial ${maskSerial(printer.BAMBU_SERIAL)})`, missing.length ? 'Run vibe.mjs configure.' : undefined);
    if (process.platform !== 'win32' && mode & 0o077) record('warn', 'printer', `printer.env is readable by other users (mode ${mode.toString(8)})`, `chmod 600 ${tilde(paths().env)}`);
    if (printer.PRINTER_HOST) {
      const mqtt = await tcpCheck(printer.PRINTER_HOST, 8883);
      record(mqtt ? 'ok' : 'bad', 'network', mqtt ? `Printer reachable (MQTT ${printer.PRINTER_HOST}:8883)` : `Printer not reachable at ${printer.PRINTER_HOST}:8883`, mqtt ? undefined : 'Is it on and on this network? The IP may have changed: run vibe.mjs discover.');
      if (mqtt && model) {
        const port = cameraPort(model);
        const cam = await tcpCheck(printer.PRINTER_HOST, port);
        record(cam ? 'ok' : 'warn', 'camera', cam ? `Camera port ${port} open` : `Camera port ${port} closed`, cam ? undefined : port === 322 ? 'Turn on "LAN Only Liveview" in the printer\'s settings so agents can see the plate.' : 'Check the printer\'s camera settings.');
      }
    }
  }

  const defs = agentDefs();
  for (const id of detectAgents()) {
    const a = defs[id];
    const parts = [];
    let level = 'ok';
    try {
      if (a.mcp.kind === 'claude-code' && claudeBinary()) {
        const r = spawnSync(claudeBinary(), ['mcp', 'get', SERVER_NAMES.bambu], { encoding: 'utf8', timeout: 20000 });
        const has = r.status === 0 && /vibe\.mjs/.test(r.stdout);
        parts.push(has ? 'MCP servers added' : 'MCP servers missing');
        if (!has) level = 'warn';
      } else if (a.mcp.kind === 'toml') {
        const t = exists(a.mcp.file) ? fs.readFileSync(a.mcp.file, 'utf8') : '';
        const has = Object.values(SERVER_NAMES).every(n => hasTomlTable(t, `mcp_servers.${n}`));
        parts.push(has ? 'MCP servers added' : 'MCP servers missing');
        if (!has) level = 'warn';
      } else {
        const d = exists(a.mcp.file) ? readJson(a.mcp.file) : {};
        let block = d[a.mcp.key] || {};
        if (a.mcp.style === 'opencode' && block.servers && typeof block.servers === 'object') block = block.servers;
        const has = Object.values(SERVER_NAMES).every(n => isOurEntry(block[n]));
        parts.push(has ? 'MCP servers added' : 'MCP servers missing');
        if (!has) level = 'warn';
      }
    } catch (e) {
      parts.push(`config unreadable (${e.message})`);
      level = 'warn';
    }
    if (a.skills) {
      const has = exists(path.join(a.skills, SKILL_NAME, 'SKILL.md'));
      parts.push(has ? 'skill installed' : 'skill missing');
      if (!has) level = 'warn';
    } else parts.push('skill: upload the zip');
    record(level, 'agent', `${a.label}: ${parts.join(', ')}`, level === 'ok' ? undefined : 'Run vibe.mjs install.');
  }

  if (args.flags.live && printer && results.every(r => r.area !== 'network' || r.level === 'ok')) {
    try {
      const client = await startBambuClient();
      const tools = await client.listTools();
      record('ok', 'live', `bambu-printer MCP started (${tools.length} tools)`);
      const res = await client.callTool('get_printer_status', {}, 60000);
      const s = summarizeStatus(toolJson(res)) || {};
      record(res.isError ? 'bad' : 'ok', 'live', res.isError ? `get_printer_status failed: ${toolText(res).slice(0, 300)}` : `Printer state: ${s.state || 'unknown'}${s.progress !== undefined ? ` (${s.progress}%)` : ''}`);
      client.close();
    } catch (e) {
      record('bad', 'live', `bambu-printer MCP: ${e.message}`);
    }
    try {
      const client = await startSolidcraftClient();
      const tools = await client.listTools();
      record('ok', 'live', `solidcraft MCP started (${tools.length} tools)`);
      client.close();
    } catch (e) {
      record('bad', 'live', `solidcraft MCP: ${e.message}`);
    }
  }

  if (args.flags.json) {
    console.log(JSON.stringify({ version: VERSION, ok: results.every(r => r.level !== 'bad'), results }, null, 2));
  } else {
    out.head(`vibe-engineering ${VERSION}: doctor`);
    for (const r of results) {
      out[r.level](r.message);
      if (r.hint) out.info(`→ ${r.hint}`);
    }
    const bad = results.filter(r => r.level === 'bad').length;
    const warn = results.filter(r => r.level === 'warn').length;
    console.log(`\n${bad ? `${bad} problem(s)` : 'No problems'}${warn ? `, ${warn} warning(s)` : ''}.`);
  }
  process.exitCode = results.some(r => r.level === 'bad') ? 1 : 0;
}

// ---------------------------------------------------------------------------
// test (read-only: never starts a print or changes printer settings)
// ---------------------------------------------------------------------------

async function cmdTest(args) {
  const f = args.flags;
  const cfg = loadConfig();
  const ws = workspaceOf(cfg);
  const printer = readPrinterEnv();
  const model = (printer && printer.BAMBU_MODEL) || normalizeModel(f.model);
  const only = ['design', 'slice', 'camera', 'status'].filter(k => f[k]);
  const want = k => !only.length || only.includes(k);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  let failures = 0;
  const fail = m => {
    failures += 1;
    out.bad(m);
  };
  let stl = f.file ? path.resolve(f.file) : null;

  out.head('vibe-engineering test (read-only: nothing is printed)');

  if (want('design') && !stl) {
    out.head('SolidCraft: design and export a 20 mm test cube');
    let sc;
    try {
      sc = await startSolidcraftClient();
      const tools = await sc.listTools();
      out.ok(`solidcraft MCP started (${tools.length} tools listed)`);
      const dir = path.join(ws, 'models', 'vibe-test');
      ensureDir(dir);
      const res = await sc.callTool('batch', { commands: [{ command: 'solid.box', params: { width: '20 mm', length: '20 mm', height: '20 mm', body_name: 'VibeTestCube' } }] }, 120000);
      if (res.isError) throw new Error(`batch: ${toolText(res).slice(0, 400)}`);
      out.ok('built the cube');
      const target = path.join(dir, `vibe-test-cube-${stamp}.stl`);
      const ex = await sc.callTool('export', { path: target, format: 'stl' }, 120000);
      if (ex.isError || !exists(target)) throw new Error(`export: ${toolText(ex).slice(0, 400)}`);
      stl = target;
      out.ok(`exported ${tilde(target)} (${fs.statSync(target).size} bytes)`);
    } catch (e) {
      fail(`SolidCraft: ${e.message}`);
    } finally {
      if (sc) sc.close();
    }
  }

  const needBambu = want('status') || want('camera') || want('slice');
  if (!needBambu) return finish();
  let bambu;
  try {
    bambu = await startBambuClient();
    const tools = (await bambu.listTools()).map(t => t.name);
    out.head('bambu-printer MCP');
    out.ok(`started (${tools.length} tools)`);
    for (const t of ['get_printer_status', 'print_3mf', 'camera_snapshot', 'slice_stl', 'inspect_print_file']) if (!tools.includes(t)) fail(`missing tool ${t}`);
  } catch (e) {
    fail(`bambu-printer MCP did not start: ${e.message}`);
    return finish();
  }

  try {
    if (want('status')) {
      if (!printer) out.warn('No printer settings: skipping the status check (run vibe.mjs configure).');
      else {
        const res = await bambu.callTool('get_printer_status', {}, 60000);
        if (res.isError) fail(`get_printer_status: ${toolText(res).slice(0, 500)}`);
        else {
          const s = summarizeStatus(toolJson(res)) || {};
          out.ok(`status: ${s.state || 'unknown'}${s.progress !== undefined ? `, ${s.progress}%` : ''}${s.file ? `, file ${s.file}` : ''}`);
        }
      }
    }
    if (want('camera') && printer) {
      const target = path.join(ws, 'snapshots', `test-${stamp}.jpg`);
      const res = await bambu.callTool('camera_snapshot', { save_path: target, timeout_ms: 15000, bambu_model: model }, 60000);
      if (res.isError || !exists(target)) fail(`camera_snapshot: ${toolText(res).slice(0, 500)}`);
      else out.ok(`camera picture saved: ${tilde(target)} (${fs.statSync(target).size} bytes)`);
    }
    if (want('slice')) {
      if (!stl) out.warn('No model to slice (the design step failed or was skipped; pass --file model.stl).');
      else if (!model) out.warn('No printer model known: pass --model x2d (or configure the printer) to slice.');
      else {
        out.head(`Slicing ${path.basename(stl)} for the ${modelLabel(model)}`);
        const res = await bambu.callTool('slice_stl', { stl_path: stl, bambu_model: model }, 900000);
        const text = toolText(res);
        if (res.isError) fail(`slice_stl: ${text.slice(0, 800)}`);
        else {
          const m = text.match(/(\/[^\s"']+\.(?:gcode\.)?3mf)/);
          const sliced = (toolJson(res) || {}).output_path || (m && m[1]);
          if (!sliced || !exists(sliced)) fail(`slice_stl returned no file: ${text.slice(0, 400)}`);
          else {
            const dest = path.join(ws, 'sliced', path.basename(sliced));
            if (path.resolve(sliced) !== path.resolve(dest)) fs.copyFileSync(sliced, dest);
            out.ok(`sliced: ${tilde(dest)}`);
            const insp = await bambu.callTool('inspect_print_file', { file_path: dest, bambu_model: model }, 120000);
            if (insp.isError) fail(`inspect_print_file: ${toolText(insp).slice(0, 600)}`);
            else out.ok('inspect_print_file accepted the sliced file');
          }
        }
      }
    }
  } finally {
    bambu.close();
  }
  return finish();

  function finish() {
    console.log(`\n${failures ? `${failures} check(s) failed.` : 'All checks passed.'}`);
    process.exitCode = failures ? 1 : 0;
  }
}

// ---------------------------------------------------------------------------
// watch: announce finished, failed and paused prints
// ---------------------------------------------------------------------------

function notify(title, message, { speak }) {
  if (process.platform === 'darwin') {
    spawnSync('osascript', ['-e', `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)} sound name "Glass"`]);
    if (speak) spawnSync('say', [message]);
  } else if (process.platform === 'linux' && which('notify-send')) {
    spawnSync('notify-send', [title, message]);
  }
  console.log(`[${new Date().toLocaleTimeString()}] ${title}: ${message}`);
}

async function cmdWatch(args) {
  const interval = Math.max(10, Number(args.flags.interval) || 30) * 1000;
  const speak = !args.flags.quiet;
  let client = await startBambuClient();
  let last = null;
  console.log(`Watching the printer every ${interval / 1000} s. Ctrl-C stops.`);
  for (;;) {
    try {
      const res = await client.callTool('get_printer_status', {}, 60000);
      const s = summarizeStatus(toolJson(res));
      const state = s && s.state ? String(s.state).toUpperCase() : null;
      if (state && last && state !== last) {
        const qn = queueNext(loadQueue(queueFile()));
        if (state === 'FINISH') notify('Print finished', `Print finished. Please clear the plate${qn.next || qn.printing ? '; the next job is ready when you say so' : ''}.`, { speak });
        else if (state === 'FAILED') notify('Print failed', 'The print failed. Check the printer.', { speak });
        else if (state === 'PAUSE') notify('Print paused', 'The print is paused and needs attention.', { speak });
      }
      if (state) last = state;
    } catch (e) {
      console.error(`status check failed: ${e.message}; restarting the connection`);
      try {
        client.close();
      } catch {}
      await sleep(5000);
      try {
        client = await startBambuClient();
      } catch {}
    }
    if (args.flags.once) break;
    await sleep(interval);
  }
  client.close();
}

// ---------------------------------------------------------------------------
// hms: explain a printer alert code
// ---------------------------------------------------------------------------

/** "0501-0400-0003-0002", "0501_0400_0003_0002" or "0501040000030002" → "0501040000030002" (or null). */
export function normalizeHmsCode(code) {
  const hex = String(code || '').replace(/[\s_-]/g, '').toUpperCase();
  return /^[0-9A-F]{16}$/.test(hex) ? hex : null;
}

export function formatHmsCode(hex) {
  return hex.match(/.{4}/g).join('-');
}

/** Look a code up in bambu-printer-mcp's table (from Bambu Studio), then in Bambu Studio's own newer tables. */
export async function lookupHms(code, serialPrefix) {
  const hex = normalizeHmsCode(code);
  if (!hex) throw new Error('an HMS code has 16 hex digits, e.g. 0501-0400-0003-0002');
  const pick = v => (v && typeof v === 'object' ? (serialPrefix && v[serialPrefix]) || v['*'] : v);
  const table = path.join(runtimePackageDir(), 'dist', 'safety', 'hms-messages.js');
  let documentedBlank = false;
  if (exists(table)) {
    const mod = await import(pathToFileURL(table).href);
    const entry = mod.HMS_MESSAGES && mod.HMS_MESSAGES[hex];
    const text = pick(entry);
    if (text) return { code: formatHmsCode(hex), text, source: 'bambu-printer-mcp' };
    documentedBlank = entry !== undefined;
    const hiddenTable = path.join(runtimePackageDir(), 'dist', 'safety', 'hidden-hms.js');
    if (exists(hiddenTable)) {
      const hidden = (await import(pathToFileURL(hiddenTable).href)).HIDDEN_HMS || {};
      const lists = serialPrefix ? [hidden[serialPrefix] || []] : Object.values(hidden);
      if (lists.some(list => list.includes(hex))) documentedBlank = true;
    }
  }
  const dirs = [path.join(homeDir(), 'Library', 'Application Support', 'BambuStudio', 'hms', 'local'), '/Applications/BambuStudio.app/Contents/Resources/hms'];
  for (const dir of dirs) {
    const files = serialPrefix ? [`hms_en_${serialPrefix}.json`] : exists(dir) ? fs.readdirSync(dir).filter(f => /^hms_en_/.test(f)) : [];
    for (const f of files) {
      try {
        const text = (function find(o) {
          if (Array.isArray(o)) for (const x of o) { const r = find(x); if (r) return r; }
          else if (o && typeof o === 'object') {
            if (String(o.ecode || '').toUpperCase() === hex && o.intro) return o.intro;
            for (const v of Object.values(o)) { const r = find(v); if (r) return r; }
          }
          return null;
        })(readJson(path.join(dir, f)));
        if (text) return { code: formatHmsCode(hex), text, source: f };
      } catch {}
    }
  }
  if (documentedBlank) return { code: formatHmsCode(hex), text: 'Bambu documents this code with no text: the printer screen and Bambu Studio hide it (usually harmless).', source: 'bambu-printer-mcp', hidden: true };
  return { code: formatHmsCode(hex), text: null, source: null };
}

async function cmdHms(args) {
  const printer = readPrinterEnv() || {};
  const prefix = args.flags.prefix || (printer.BAMBU_SERIAL ? printer.BAMBU_SERIAL.slice(0, 3) : undefined);
  const r = await lookupHms(args._[1], prefix);
  if (args.flags.json) return console.log(JSON.stringify(r, null, 2));
  console.log(r.text ? `HMS ${r.code}: ${r.text}` : `HMS ${r.code}: no description in the bundled tables (see https://wiki.bambulab.com/en/hms/home).`);
}

/** HMS entries from a raw status report as "0501-0400-0003-0002" codes. */
export function hmsCodesFromStatus(status) {
  const list = (status && status.raw && Array.isArray(status.raw.hms) && status.raw.hms) || [];
  const hex8 = n => (Number(n) >>> 0).toString(16).toUpperCase().padStart(8, '0');
  return list.map(h => formatHmsCode(hex8(h.attr) + hex8(h.code)));
}

/** A compact status (state, progress, alerts with meanings) instead of the ~10 KB raw report. */
async function cmdStatus(args) {
  const printer = readPrinterEnv() || {};
  const prefix = printer.BAMBU_SERIAL ? printer.BAMBU_SERIAL.slice(0, 3) : undefined;
  const client = await startBambuClient();
  try {
    const res = await client.callTool('get_printer_status', {}, 60000);
    const st = toolJson(res) || {};
    const s = summarizeStatus(st) || {};
    const alerts = [];
    for (const code of hmsCodesFromStatus(st)) {
      const r = await lookupHms(code, prefix);
      alerts.push({ code, text: r.text, hidden: !!r.hidden });
    }
    const result = {
      connected: st.connected !== false,
      state: s.state || null,
      progress: s.progress ?? null,
      remaining_min: st.print && st.print.timeRemaining !== undefined ? st.print.timeRemaining : null,
      layer: st.print ? `${st.print.currentLayer ?? '?'}/${st.print.totalLayers ?? '?'}` : null,
      file: (st.print && st.print.filename) || null,
      nozzle_c: st.temperatures && st.temperatures.nozzle ? st.temperatures.nozzle.actual : null,
      bed_c: st.temperatures && st.temperatures.bed ? st.temperatures.bed.actual : null,
      alerts,
      blocking_alerts: alerts.filter(a => !a.hidden).length,
    };
    if (args.flags.json) return console.log(JSON.stringify(result, null, 2));
    if (!result.connected) return out.bad(`Printer not connected${st.error ? `: ${st.error}` : ''}`);
    console.log(`${result.state || 'unknown'}${result.progress !== null ? ` · ${result.progress}%` : ''}${result.layer ? ` · layer ${result.layer}` : ''}${result.remaining_min ? ` · ${result.remaining_min} min left` : ''}${result.file ? ` · ${result.file}` : ''}`);
    console.log(`nozzle ${result.nozzle_c ?? '?'} °C · bed ${result.bed_c ?? '?'} °C`);
    for (const a of alerts) console.log(`${a.hidden ? '  (hidden)' : '!'} HMS ${a.code}: ${a.text || 'no description'}`);
  } finally {
    client.close();
  }
}

/** Show the printer's alerts and clear them, with the confirmation answered here by a person. */
async function cmdClearAlerts() {
  if (!process.stdin.isTTY) die('run this in a terminal: a person has to confirm at the printer before alerts are cleared', 2);
  const printer = readPrinterEnv() || {};
  const prefix = printer.BAMBU_SERIAL ? printer.BAMBU_SERIAL.slice(0, 3) : undefined;
  const client = new McpClient({ ...bambuServerCommand(), interactive: true });
  await client.start();
  try {
    const codes = hmsCodesFromStatus(toolJson(await client.callTool('get_printer_status', {}, 60000)));
    if (!codes.length) return out.ok('The printer reports no alerts.');
    console.log('Alerts on the printer:');
    for (const code of codes) console.log(`  HMS ${code}: ${(await lookupHms(code, prefix)).text || 'no description'}`);
    console.log('Look at the printer before you confirm: clearing an alert only hides it if the cause is still there.');
    const res = await client.callTool('clear_hms_errors', {}, 15 * 60000);
    if (res.isError) out.bad(toolText(res));
    else out.ok(toolText(res).slice(0, 400) || 'Alerts cleared.');
  } finally {
    client.close();
  }
}

// ---------------------------------------------------------------------------
// timelapse: frames from the chamber camera, built into an MP4 with ffmpeg
// ---------------------------------------------------------------------------

export function timelapseFfmpegArgs(framesDir, outFile, fps = 30) {
  return ['-y', '-loglevel', 'error', '-framerate', String(fps), '-i', path.join(framesDir, 'frame_%05d.jpg'), '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', outFile];
}

function buildTimelapse(dir, fps) {
  const ffmpeg = loadConfig().ffmpeg || which('ffmpeg', extraBinDirs());
  const frames = path.join(dir, 'frames');
  const count = exists(frames) ? fs.readdirSync(frames).filter(f => /^frame_\d{5}\.jpg$/.test(f)).length : 0;
  if (!count) return out.warn('No frames were captured, so there is no video to build.');
  if (!ffmpeg) return out.warn(`ffmpeg not found: ${count} frames are in ${tilde(frames)} (brew install ffmpeg, then run timelapse --build).`);
  const video = path.join(dir, `${path.basename(dir)}.mp4`);
  const r = spawnSync(ffmpeg, timelapseFfmpegArgs(frames, video, fps), { encoding: 'utf8' });
  if (r.status !== 0) return out.bad(`ffmpeg failed: ${(r.stderr || '').trim().slice(-400)}`);
  out.ok(`Time-lapse: ${tilde(video)} (${count} frames, ${(count / fps).toFixed(1)} s at ${fps} fps)`);
}

/**
 * Per layer: whether a picture is due now, and the layer to remember ({due, lastLayer}). The first
 * look always takes one; after that, one each time the layer number goes up while printing. A number
 * that goes down is followed without a picture: when a job starts, the printer can still show the
 * layer the last job ended on.
 */
export function timelapseLayerStep(lastLayer, state, layer) {
  const known = Number.isFinite(layer);
  if (lastLayer === null) return { due: true, lastLayer: known ? layer : -1 };
  if (!known || layer === lastLayer) return { due: false, lastLayer };
  if (layer < lastLayer) return { due: false, lastLayer: layer };
  const printing = String(state).toUpperCase() === 'RUNNING';
  return { due: printing, lastLayer: printing ? layer : lastLayer };
}

/**
 * Save a chamber-camera picture each time the printer starts a new layer, as its own time-lapse does
 * (or, with --interval N, one every N seconds) while it runs a job, then build an MP4.
 * Read-only: it never controls the printer. Ends by itself when the job finishes or fails.
 */
async function cmdTimelapse(args) {
  const f = args.flags;
  const fps = Math.max(1, Number(f.fps) || 30);
  const ws = workspaceOf(loadConfig());
  const name = String(f.name || `print-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}`).replace(/[^\w.-]+/g, '-');
  const dir = path.join(ws, 'timelapses', name);
  if (f.build) return buildTimelapse(dir, fps);
  const timed = f.interval !== undefined;
  // Per layer, the layer number is looked at every 5 s; a picture is only taken when it has gone up.
  const interval = (timed ? Math.max(3, Number(f.interval) || 8) : 5) * 1000;
  const model = (readPrinterEnv() || {}).BAMBU_MODEL;
  const frames = path.join(dir, 'frames');
  ensureDir(frames);
  let n = fs.readdirSync(frames).filter(x => /^frame_\d{5}\.jpg$/.test(x)).length;
  let client = await startBambuClient();
  let seenRunning = false;
  let lastLayer = null; // per layer: the layer the newest picture belongs to
  let looks = 0;
  let stop = false;
  process.on('SIGINT', () => (stop = true));
  console.log(`Saving a camera ${timed ? `frame every ${interval / 1000} s` : 'picture for each layer'} to ${tilde(frames)}; it ends when the print finishes (Ctrl-C ends early).`);
  while (!stop) {
    try {
      const s = summarizeStatus(toolJson(await client.callTool('get_printer_status', {}, 60000))) || {};
      const state = String(s.state || '').toUpperCase();
      looks += 1;
      if (state === 'RUNNING' || state === 'PREPARE') seenRunning = true;
      const step = timed ? { due: true, lastLayer } : timelapseLayerStep(lastLayer, state, Number(s.layer));
      lastLayer = step.lastLayer;
      if (step.due) {
        const file = path.join(frames, `frame_${String(n + 1).padStart(5, '0')}.jpg`);
        const res = await client.callTool('camera_snapshot', { save_path: file, bambu_model: model, timeout_ms: 15000 }, 60000);
        if (!res.isError && exists(file)) {
          n += 1;
          if (n % 25 === 0) console.log(`[${new Date().toLocaleTimeString()}] ${n} frames · ${state || '?'}${s.progress !== undefined ? ` ${s.progress}%` : ''}${s.layer !== undefined ? ` · layer ${s.layer}/${s.totalLayers}` : ''}`);
        }
      }
      if (seenRunning && ['FINISH', 'FAILED', 'IDLE'].includes(state)) {
        console.log(`Print ${state.toLowerCase()}; taking a last frame.`);
        await sleep(5000);
        const last = path.join(frames, `frame_${String(n + 1).padStart(5, '0')}.jpg`);
        const lr = await client.callTool('camera_snapshot', { save_path: last, bambu_model: model, timeout_ms: 15000 }, 60000).catch(() => null);
        if (lr && !lr.isError && exists(last)) n += 1;
        break;
      }
      if (!seenRunning && f['wait-start'] === undefined && ['FINISH', 'FAILED', 'IDLE'].includes(state) && looks > 3) {
        console.log('The printer is not printing; stopping.');
        break;
      }
    } catch (e) {
      console.error(`frame failed: ${e.message}; reconnecting`);
      try {
        client.close();
      } catch {}
      await sleep(3000);
      try {
        client = await startBambuClient();
      } catch {}
    }
    await sleep(interval);
  }
  client.close();
  buildTimelapse(dir, fps);
}

// ---------------------------------------------------------------------------
// live: open SolidCraft so agents build in its window
// ---------------------------------------------------------------------------

function cmdLive(args) {
  const port = String(Number(args.flags.port) || 27878);
  if (process.platform === 'darwin') {
    const r = spawnSync('open', ['-a', 'SolidCraft', '--args', '--control', port], { encoding: 'utf8' });
    if (r.status !== 0) die(`could not open SolidCraft: ${(r.stderr || '').trim() || 'is it installed in /Applications?'}`);
  } else {
    const sc = detectSolidcraft();
    const app = sc && sc.kind === 'cli' ? path.join(path.dirname(sc.path), process.platform === 'win32' ? 'solidcraft.exe' : 'solidcraft') : null;
    if (!app || !exists(app)) die('could not find the SolidCraft desktop app next to solidcraft-cli');
    spawn(app, ['--control', port], { detached: true, stdio: 'ignore' }).unref();
  }
  out.ok(`SolidCraft is opening and accepts agent connections on 127.0.0.1:${port}.`);
  out.info('An agent\'s solidcraft server moves into the window on its next call if it hasn\'t built anything yet;');
  out.info('otherwise restart that agent\'s solidcraft server (in Claude Code: /mcp).');
  out.info('To make it permanent: SolidCraft → Preferences → Assistant → Agents through MCP → Let AI agents connect.');
}

// ---------------------------------------------------------------------------
// paths / version / help
// ---------------------------------------------------------------------------

function cmdPaths(args) {
  const cfg = loadConfig();
  const ws = workspaceOf(cfg);
  const info = {
    workspace: ws,
    models: path.join(ws, 'models'),
    sliced: path.join(ws, 'sliced'),
    snapshots: path.join(ws, 'snapshots'),
    queue: path.join(ws, 'queue.json'),
    settings: paths().env,
    config: paths().config,
    cli: paths().cli,
    skill: canonicalSkillDir(),
  };
  if (args.flags.json) console.log(JSON.stringify(info, null, 2));
  else for (const [k, v] of Object.entries(info)) console.log(`${k.padEnd(10)} ${v}`);
}

const HELP = `vibe-engineering ${VERSION}: design, slice and print on a Bambu Lab printer from any AI agent.

Usage: node vibe.mjs <command> [options]

  install     Set up the MCP servers, workspace and skill for every agent found
              --agents claude-code,cursor|all   --link (development)   --workspace DIR
              --native (build the X2D print helper)   --no-mcp   --no-skill   --dry-run
  configure   Save printer details; the access code is typed privately
              --host IP --serial SN --model x2d [--nozzle 0.4] [--bed textured_plate]
  discover    Find Bambu Lab printers on this network [--json]
  doctor      Check everything [--live] [--json]
  test        Read-only end-to-end test [--status] [--camera] [--design] [--slice] [--file model.stl]
  queue       list | next | add <file> [--copies N --plate N --name X --notes "..."] |
              start <id> | done <id> | fail <id> | remove <id> | move <id> <pos> | clear   [--json]
  watch       Announce when a print finishes, fails or pauses [--interval 30] [--quiet] [--once]
  status      Compact printer status with alerts explained [--json]
  timelapse   Record the running print, one camera picture per layer, and build an MP4 [--name X] [--fps 30] [--build]
              [--interval N: a picture every N seconds instead]
  hms         Explain a printer alert: hms 0501-0400-0003-0002 [--json]
  clear-alerts  Show the printer's alerts and clear them after you confirm in the terminal
  live        Open SolidCraft so agents build in its window (you watch) [--port 27878]
  ui          Local dashboard in the browser [--lan (phones too)] [--port 7420] [--no-open] [--serve]
              [--require-token (this computer needs the private link too)]
              ui service install [--lan] [--port N] [--require-token] | uninstall | status   (keep it running)
              ui link   (show the private sign-in links)   ui rotate-token   (sign other phones and browsers out)
  paths       Show the workspace, queue and settings locations [--json]
  mcp         mcp bambu | mcp solidcraft | mcp queue (agents start these)
  uninstall   Remove the MCP entries, skill links and background dashboard [--agents ...] [--purge] [--dry-run]
  version     Print the version
`;

const VALUE_FLAGS = new Set(['agents', 'workspace', 'host', 'serial', 'model', 'nozzle', 'bed', 'name', 'copies', 'plate', 'ams', 'notes', 'note', 'interval', 'timeout', 'position', 'file', 'printer-name', 'prefix', 'port', 'fps']);

export function parseArgs(argv) {
  const res = { _: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 0) res.flags[a.slice(2, eq)] = a.slice(eq + 1);
      else {
        const key = a.slice(2);
        if (VALUE_FLAGS.has(key) && i + 1 < argv.length && !argv[i + 1].startsWith('--')) res.flags[key] = argv[++i];
        else res.flags[key] = true;
      }
    } else res._.push(a);
  }
  return res;
}

export async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const cmd = args._[0];
  try {
    switch (cmd) {
      case 'install':
        return await cmdInstall(args);
      case 'configure':
        return await cmdConfigure(args);
      case 'discover':
        return await cmdDiscover(args);
      case 'doctor':
        return await cmdDoctor(args);
      case 'test':
        return await cmdTest(args);
      case 'queue':
        return cmdQueue(args);
      case 'watch':
        return await cmdWatch(args);
      case 'paths':
        return cmdPaths(args);
      case 'hms':
        return await cmdHms(args);
      case 'clear-alerts':
        return await cmdClearAlerts(args);
      case 'status':
        return await cmdStatus(args);
      case 'timelapse':
        return await cmdTimelapse(args);
      case 'live':
        return cmdLive(args);
      case 'ui': {
        // The installed CLI may be a lone copy of this file: then the dashboard comes from the installed skill.
        const file = [path.join(SCRIPT_DIR, 'ui', 'server.mjs'), path.join(canonicalSkillDir(), 'scripts', 'ui', 'server.mjs')].find(exists);
        if (!file) die('the dashboard files are missing: run install again from the skill folder');
        return await (await import(pathToFileURL(file).href)).cli(args);
      }
      case 'mcp':
        return cmdMcp(args);
      case 'uninstall':
        return await cmdUninstall(args);
      case 'version':
      case '--version':
        return console.log(VERSION);
      case undefined:
      case 'help':
      case '--help':
      case '-h':
        return console.log(HELP);
      default:
        die(`unknown command "${cmd}". Run with --help.`, 2);
    }
  } catch (e) {
    die(e.message);
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(fs.realpathSync(process.argv[1])).href === pathToFileURL(fs.realpathSync(SCRIPT_PATH)).href;
if (invokedDirectly) main();
