/**
 * Run the dashboard in the background, started at login and restarted if it stops:
 *   macOS  a launchd agent: ~/Library/LaunchAgents/com.vibe-engineering.ui.plist
 *   Linux  a systemd user service: ~/.config/systemd/user/vibe-engineering-ui.service
 * Other systems answer supported:false with a plain message.
 *
 * Every function takes the shared ctx (only ctx.vibe and ctx.files.log are used; both are optional)
 * and is synchronous.
 * dryRun returns what would happen and writes or runs nothing.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as vibeModule from '../vibe.mjs';

export const LABEL = 'com.vibe-engineering.ui';
export const UNIT = 'vibe-engineering-ui.service';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_CLI = path.resolve(HERE, '..', 'vibe.mjs');

// Settings that move the dashboard's folders; the background copy must see the same ones.
const PASS_ENV = ['VIBE_ENGINEERING_HOME', 'VIBE_WORKSPACE', 'VIBE_NODE'];

function platformKind() {
  if (process.platform === 'darwin') return 'launchd';
  if (process.platform === 'linux') return 'systemd';
  return null;
}

function serviceFile(vibe, kind = platformKind()) {
  const home = vibe.homeDir();
  if (kind === 'launchd') return path.join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
  if (kind === 'systemd') return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'systemd', 'user', UNIT);
  return null;
}

const vibeOf = ctx => (ctx && ctx.vibe) || vibeModule;

function logFile(ctx) {
  return (ctx && ctx.files && ctx.files.log) || path.join(vibeOf(ctx).vibeHome(), 'ui', 'ui.log');
}

/** node + the installed CLI (or this checkout's vibe.mjs) + ui --serve [--lan] [--port N] [--require-token]. */
export function programArguments(ctx, { lan = false, port, requireToken = false } = {}) {
  const vibe = vibeOf(ctx);
  let node = process.execPath;
  try {
    node = vibe.preferredNode() || process.execPath;
  } catch {}
  // The installed CLI, when the dashboard's files sit next to it (a linked install); a copied
  // vibe.mjs has no ui/ folder beside it, so use the vibe.mjs that ships with this module instead.
  const installed = vibe.paths().cli;
  let cli = REPO_CLI;
  try {
    if (fs.existsSync(path.join(path.dirname(fs.realpathSync(installed)), 'ui', 'server.mjs'))) cli = installed;
  } catch {}
  const args = [node, cli, 'ui', '--serve'];
  if (lan) args.push('--lan');
  const p = Number(port);
  if (port !== undefined && port !== null && port !== '') {
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error('The port must be a whole number from 1 to 65535.');
    args.push('--port', String(p));
  }
  if (requireToken) args.push('--require-token');
  return args;
}

function serviceEnv(vibe) {
  const dirs = [...vibe.extraBinDirs(), ...(process.env.PATH || '').split(path.delimiter)].filter(Boolean);
  const env = { PATH: [...new Set(dirs)].join(path.delimiter) };
  for (const k of PASS_ENV) if (process.env[k]) env[k] = process.env[k];
  env.VIBE_UI_SERVICE = '1'; // printer.mjs: explain macOS's Local Network setting when the printer is unreachable
  return env;
}

const xml = s =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** The launchd agent definition. */
export function launchdPlist({ args, env, log }) {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>Label</key>',
    `  <string>${LABEL}</string>`,
    '  <key>ProgramArguments</key>',
    '  <array>',
    ...args.map(a => `    <string>${xml(a)}</string>`),
    '  </array>',
    '  <key>RunAtLoad</key>',
    '  <true/>',
    '  <key>KeepAlive</key>',
    '  <true/>',
    '  <key>ThrottleInterval</key>',
    '  <integer>10</integer>',
    '  <key>StandardOutPath</key>',
    `  <string>${xml(log)}</string>`,
    '  <key>StandardErrorPath</key>',
    `  <string>${xml(log)}</string>`,
    '  <key>EnvironmentVariables</key>',
    '  <dict>',
    ...Object.entries(env).flatMap(([k, v]) => [`    <key>${xml(k)}</key>`, `    <string>${xml(v)}</string>`]),
    '  </dict>',
    '</dict>',
    '</plist>',
    '',
  ];
  return lines.join('\n');
}

// systemd: "%" starts a specifier, so double it; quote words with spaces, quotes or backslashes.
const unitWord = s => {
  const v = String(s).replace(/%/g, '%%');
  return /[\s"'\\;]/.test(v) ? `"${v.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"` : v;
};

/** The systemd user unit. */
export function systemdUnit({ args, env, log }) {
  return [
    '[Unit]',
    'Description=Vibe Engineering dashboard',
    'After=network-online.target',
    'Wants=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `ExecStart=${args.map(unitWord).join(' ')}`,
    'Restart=always',
    'RestartSec=5',
    ...Object.entries(env).map(([k, v]) => `Environment=${unitWord(`${k}=${v}`)}`),
    `StandardOutput=append:${String(log).replace(/%/g, '%%')}`,
    `StandardError=append:${String(log).replace(/%/g, '%%')}`,
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** Run one command given as [program, ...arguments]. */
function sh(argv) {
  const [cmd, ...args] = argv;
  const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 20000 });
  return { ok: r.status === 0, status: r.status, out: (r.stdout || '').trim(), err: (r.stderr || r.error?.message || '').trim() };
}

const uid = () => (typeof process.getuid === 'function' ? process.getuid() : 0);

/** Block for `ms` (install runs synchronously; this is a few hundred milliseconds at a time). */
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * launchctl bootout returns before launchd has removed the job; a bootstrap in that moment fails
 * with "5: Input/output error". Wait (up to ~5 s) until the old job is gone, then bootstrap, trying
 * again a few times if launchd still answers error 5.
 */
function launchdRestart(bootout, bootstrap, target) {
  sh(bootout); // stop an older copy first; "not loaded" is fine
  for (let i = 0; i < 20 && sh(['launchctl', 'print', target]).ok; i++) pause(250);
  let r = sh(bootstrap);
  for (let i = 0; i < 4 && !r.ok && /\b5\b|Input\/output error/i.test(`${r.err} ${r.out}`); i++) {
    pause(1000);
    r = sh(bootstrap);
  }
  return r;
}

function unsupported() {
  return `Running in the background is set up for macOS (launchd) and Linux (systemd). On ${process.platform}, keep \`vibe.mjs ui\` open in a terminal instead.`;
}

/** {supported, installed, running, file, label} */
export function serviceStatus(ctx) {
  const vibe = vibeOf(ctx);
  const kind = platformKind();
  if (!kind) return { supported: false, installed: false, running: false, file: null, label: LABEL, message: unsupported() };
  const file = serviceFile(vibe, kind);
  const installed = fs.existsSync(file);
  let running = false;
  if (installed) {
    if (kind === 'launchd') {
      const r = sh(['launchctl', 'print', `gui/${uid()}/${LABEL}`]);
      running = r.ok && /\bstate = running\b/.test(r.out);
    } else {
      const r = sh(['systemctl', '--user', 'is-active', UNIT]);
      running = r.out === 'active';
    }
  }
  return { supported: true, installed, running, file, label: kind === 'launchd' ? LABEL : UNIT };
}

/** Write the service file and start it now (and at every login). */
export function installService(ctx, { lan = false, port, requireToken = false, dryRun = false } = {}) {
  const vibe = vibeOf(ctx);
  const kind = platformKind();
  if (!kind) return { ok: false, supported: false, message: unsupported(), file: null };
  const file = serviceFile(vibe, kind);
  const log = logFile(ctx);
  let args;
  try {
    args = programArguments(ctx, { lan, port, requireToken });
  } catch (e) {
    return { ok: false, message: e.message, file };
  }
  const env = serviceEnv(vibe);
  const content = kind === 'launchd' ? launchdPlist({ args, env, log }) : systemdUnit({ args, env, log });
  const domain = `gui/${uid()}`;
  const commands =
    kind === 'launchd'
      ? [
          ['launchctl', 'bootout', `${domain}/${LABEL}`],
          ['launchctl', 'bootstrap', domain, file],
        ]
      : [
          ['systemctl', '--user', 'daemon-reload'],
          ['systemctl', '--user', 'enable', UNIT],
          ['systemctl', '--user', 'restart', UNIT],
        ];
  const where = lan ? 'on this computer and your phone' : 'on this computer';
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      file,
      content,
      commands: commands.map(c => c.join(' ')),
      message: `Would write ${file} and start the dashboard in the background (${where}).`,
    };
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.mkdirSync(path.dirname(log), { recursive: true });
  vibe.writeFileAtomic(file, content, 0o644);
  if (kind === 'launchd') {
    const r = launchdRestart(commands[0], commands[1], `${domain}/${LABEL}`);
    if (!r.ok) return { ok: false, file, message: `launchd didn't start the dashboard: ${r.err || r.out || `launchctl exited with ${r.status}`}` };
  } else {
    for (const c of commands) {
      const r = sh(c);
      if (!r.ok) return { ok: false, file, message: `systemd didn't start the dashboard (${c.slice(2).join(' ')}): ${r.err || r.out || `exit ${r.status}`}` };
    }
  }
  const linger = kind === 'systemd' ? ' To keep it running after you log out, run `loginctl enable-linger`.' : '';
  const link = requireToken ? ' Every device needs the private link, this computer included: run `node vibe.mjs ui link` to see it.' : '';
  return { ok: true, file, message: `The dashboard now runs in the background ${where}, and starts again when you log in.${linger}${link}` };
}

/**
 * Restart the background copy if it is set up, so it runs the files `install` just copied.
 * {ok, restarted, file, commands?, message}
 */
export function restartService(ctx, { dryRun = false } = {}) {
  const vibe = vibeOf(ctx);
  const kind = platformKind();
  if (!kind) return { ok: true, restarted: false, file: null, message: '' };
  const file = serviceFile(vibe, kind);
  if (!fs.existsSync(file)) return { ok: true, restarted: false, file, message: '' };
  const command = kind === 'launchd' ? ['launchctl', 'kickstart', '-k', `gui/${uid()}/${LABEL}`] : ['systemctl', '--user', 'restart', UNIT];
  if (dryRun) return { ok: true, restarted: false, dryRun: true, file, commands: [command.join(' ')], message: 'Would restart the background dashboard so it runs the new files.' };
  const r = sh(command);
  if (!r.ok) return { ok: false, restarted: false, file, message: `The background dashboard didn't restart (${r.err || r.out || `exit ${r.status}`}). Run: node vibe.mjs ui service install` };
  return { ok: true, restarted: true, file, message: 'Restarted the background dashboard so it runs the new files.' };
}

/** Stop the background copy and remove its service file. */
export function uninstallService(ctx, { dryRun = false } = {}) {
  const vibe = vibeOf(ctx);
  const kind = platformKind();
  if (!kind) return { ok: false, supported: false, message: unsupported() };
  const file = serviceFile(vibe, kind);
  const commands =
    kind === 'launchd'
      ? [['launchctl', 'bootout', `gui/${uid()}/${LABEL}`]]
      : [
          ['systemctl', '--user', 'disable', '--now', UNIT],
          ['systemctl', '--user', 'daemon-reload'],
        ];
  const present = fs.existsSync(file);
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      file,
      commands: present ? commands.map(c => c.join(' ')) : [],
      message: present ? `Would stop the background dashboard and remove ${file}.` : 'The dashboard is not set up to run in the background.',
    };
  }
  if (!present) return { ok: true, file, message: 'The dashboard is not set up to run in the background.' };
  if (kind === 'launchd') {
    sh(commands[0]);
    fs.rmSync(file, { force: true });
  } else {
    sh(commands[0]);
    fs.rmSync(file, { force: true });
    sh(commands[1]);
  }
  return { ok: true, file, message: 'The dashboard no longer runs in the background.' };
}
