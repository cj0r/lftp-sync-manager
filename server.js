const express = require('express');
const http = require('http');
const WebSocket = require('ws');
const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn, execFile, execFileSync } = require('child_process');
const helmet = require('helmet');
const chokidar = require('chokidar');
const crypto = require('crypto');
const net = require('net');
const rateLimit = require('express-rate-limit');

// Core application and server initialization
const app = express();
const server = http.createServer(app);
const wss = new WebSocket.Server({
  server,
  verifyClient: (info, callback) => {
    // Reject cross-site WebSocket handshakes (a malicious page on another origin
    // opening a WS connection here to piggyback on a logged-in browser's cookies,
    // or — when authEnabled is off — simply connecting from anywhere on the
    // internet). Browsers always send an Origin header for WS handshakes; only
    // skip this check for non-browser clients that omit it entirely.
    if (isCrossOriginRequest(info.req)) {
      return callback(false, 403, 'Forbidden: origin mismatch');
    }

    const currentConfig = getConfig();
    if (!currentConfig.authEnabled) {
      return isAllowedWithoutAuth(info.req) ? callback(true) : callback(false, 403, 'Forbidden: set a password first');
    }

    const cookieHeader = info.req.headers.cookie || '';
    const token = parseCookie(cookieHeader, 'lftp_session');
    const username = verifyToken(token);

    if (username && username === currentConfig.authUser) {
      return callback(true);
    }

    callback(false, 401, 'Unauthorized');
  }
});

const PORT = process.env.PORT || 9342;
const CONFIG_DIR = process.env.CONFIG_DIR || path.join(__dirname, 'config');
const CONFIG_FILE = path.join(CONFIG_DIR, 'config.json');
const HISTORY_FILE = path.join(CONFIG_DIR, 'history.json');
const PUSH_LOG_FILE = path.join(CONFIG_DIR, 'push-sync.log');
const PULL_LOG_FILE = path.join(CONFIG_DIR, 'pull-sync.log');

// The container starts as root; this fixes the owner and modes of /config, creates the private SSH runtime
// directory, applies UMASK and then drops to PUID:PGID (default 99:100) before anything else is created or
// any lftp/ssh process starts. See permissions.js.
const permissionsState = require('./permissions').bootstrap({
  configDir: CONFIG_DIR,
  runtimeDir: process.env.SSH_RUNTIME_DIR || '/run/lftp'
});

// Ensure directories and default files exist
if (!fs.existsSync(CONFIG_DIR)) {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
}

const defaultConfig = {
  host: '',
  port: '22',
  login: '',
  pass: '',
  localPushDir: '/local-push',
  remotePullDir: '/remote-pull',
  remotePushDir: '/remote-push',
  localPullDir: '/local-pull',
  nfile: '2',
  nsegment: '16',
  minchunk: '1',
  pushEnabled: true,
  pushCronEnabled: false,
  pushCronSchedule: '0 * * * *',
  pushWatchEnabled: false,
  pullEnabled: true,
  pullCronEnabled: false,
  pullCronSchedule: '0 * * * *',
  maxLogLines: 5000,
  logLevel: 2,
  throttleEnabled: false,
  throttleDownloadLimit: 1024,
  throttleUploadLimit: 512,
  throttleScheduleStart: '09:00',
  throttleScheduleEnd: '17:00',
  throttleScheduleDays: [1, 2, 3, 4, 5],
  excludePatterns: '',
  includePatterns: '',
  syncDelete: false,
  syncDryRun: false,
  syncOnlyMissing: false,
  averageSpeedDays: 7,
  authEnabled: false,
  authUser: '',
  authPass: '',
  mfaEnabled: false,
  mfaSecret: ''
};

// config.json holds the session-signing key, the MFA secret, and every profile's
// plaintext SFTP password, so it must not be world-readable: /config is normally
// a bind-mounted host directory (e.g. Unraid appdata) that other containers or
// local users can read, and sessionSecret alone is enough to forge an admin
// session cookie. Created 0600, and existing installs are tightened on boot.
if (!fs.existsSync(CONFIG_FILE)) {
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(defaultConfig, null, 2), { mode: 0o600 });
} else {
  try {
    fs.chmodSync(CONFIG_FILE, 0o600);
  } catch (err) {
    console.error('Could not restrict permissions on config file:', err.message);
  }
}

if (!fs.existsSync(HISTORY_FILE)) {
  fs.writeFileSync(HISTORY_FILE, JSON.stringify([], null, 2));
}

if (!fs.existsSync(PUSH_LOG_FILE)) {
  fs.writeFileSync(PUSH_LOG_FILE, '');
}

if (!fs.existsSync(PULL_LOG_FILE)) {
  fs.writeFileSync(PULL_LOG_FILE, '');
}

// --- SSH key material and tagged binaries, kept off the /config share ---
//
// Every lftp connection starts an ssh that opens id_rsa and known_hosts. With
// those under /config, every sync (and every 3-minute pull pre-check) reads
// files on whatever /config is mounted from - on Unraid often a ZFS dataset,
// and in the field a ZFS panic first hit exactly such an ssh opening a file
// under /config. At startup both are copied into the container's own
// filesystem (/run/lftp, mode 700/600) and ssh is pointed at the copies.
// known_hosts is written back to /config only when ssh actually changes it
// (a new host key accepted), so the hot path never touches the share.
const SSH_CONFIG_KEY = '/config/id_rsa';
const SSH_CONFIG_KNOWN_HOSTS = '/config/known_hosts';
const SSH_RUNTIME_DIR = process.env.SSH_RUNTIME_DIR || '/run/lftp';
let SSH_KEY_PATH = SSH_CONFIG_KEY;
let SSH_KNOWN_HOSTS = SSH_CONFIG_KNOWN_HOSTS;
let sshRuntimeKeyPresent = false;
let knownHostsSyncedContent = null;

// Writes a file that only root may read, replacing it atomically so ssh never
// sees a half-written key.
function writePrivateFile(file, content) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function prepareSshRuntimeCopies() {
  // Never lose a host key accepted since the last copy.
  persistKnownHostsIfChanged();
  try {
    fs.mkdirSync(SSH_RUNTIME_DIR, { recursive: true, mode: 0o700 });
    fs.chmodSync(SSH_RUNTIME_DIR, 0o700);
    const runtimeKey = path.join(SSH_RUNTIME_DIR, 'id_rsa');
    const runtimeHosts = path.join(SSH_RUNTIME_DIR, 'known_hosts');

    if (fs.existsSync(SSH_CONFIG_KEY)) {
      writePrivateFile(runtimeKey, fs.readFileSync(SSH_CONFIG_KEY));
      sshRuntimeKeyPresent = true;
    } else {
      fs.rmSync(runtimeKey, { force: true });
      sshRuntimeKeyPresent = false;
    }

    let hosts = '';
    try {
      hosts = fs.readFileSync(SSH_CONFIG_KNOWN_HOSTS, 'utf8');
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
    }
    writePrivateFile(runtimeHosts, hosts);
    knownHostsSyncedContent = hosts;

    SSH_KEY_PATH = runtimeKey;
    SSH_KNOWN_HOSTS = runtimeHosts;
    console.log(`[SSH] Using private copies of the SSH key and known_hosts in ${SSH_RUNTIME_DIR}.`);
  } catch (err) {
    SSH_KEY_PATH = SSH_CONFIG_KEY;
    SSH_KNOWN_HOSTS = SSH_CONFIG_KNOWN_HOSTS;
    knownHostsSyncedContent = null;
    console.error(`[SSH] Could not copy SSH files to ${SSH_RUNTIME_DIR} (${err.message}); ssh will read them from /config.`);
  }
}

function hasSshKey() {
  if (SSH_KEY_PATH === SSH_CONFIG_KEY) return fs.existsSync(SSH_CONFIG_KEY);
  return sshRuntimeKeyPresent;
}

// Copies known_hosts back to /config if ssh has added or changed a host key
// since the last copy. Reads only the private copy unless something changed.
function persistKnownHostsIfChanged() {
  if (SSH_KNOWN_HOSTS === SSH_CONFIG_KNOWN_HOSTS || knownHostsSyncedContent === null) return;
  let current;
  try {
    current = fs.readFileSync(SSH_KNOWN_HOSTS, 'utf8');
  } catch (e) {
    return;
  }
  if (current === knownHostsSyncedContent) return;
  try {
    writePrivateFile(SSH_CONFIG_KNOWN_HOSTS, current);
    knownHostsSyncedContent = current;
    console.log('[SSH] Saved a new or changed host key to /config/known_hosts.');
  } catch (err) {
    console.error('[SSH] Could not save known_hosts to /config:', err.message);
  }
}

// Before files are pushed, raise any local entry below ug+rwX,o+rX (files 664, directories 775) so that lftp's
// mirror -R gives the remote copy modes the seedbox's torrent client can read, move and delete. Only entries
// that are wrong are touched (find reads the inodes, chmod runs only where needed). Bounded and best effort:
// a failure here is logged and the push goes ahead. A dry run never changes anything.
function normalizeLocalModesSync(dir, workflow) {
  try {
    if (!dir || !fs.existsSync(dir)) return;
    const own = typeof process.getuid === 'function' && process.getuid() !== 0 ? ['-user', String(process.getuid())] : [];
    execFileSync('find', buildModeFixArgs(dir, own), { stdio: 'ignore', timeout: 30000 });
  } catch (err) {
    const msg = `[Permissions] Could not normalize modes in ${dir} before the push: ${err.message.split('\n')[0]}\n`;
    appendLog(workflow, msg);
  }
}

// After a push, set group-writable modes on what was pushed. lftp's mirror -R does not carry the local modes to the
// remote side (the seedbox's own umask decides, typically 644/755), so the pushed top-level items get an explicit
// chmod. Only the names found in the local push folder before the run are touched, never the whole remote folder.
// `|| echo -n` keeps a failed chmod (an item that was excluded or not owned) from becoming the script's exit status.
const REMOTE_CHMOD_MODE = 'ug+rwX,o+rX';
function remoteModeCommands(localDir, remoteRootRaw) {
  // The items to chmod -R: a top-level file itself, and for a top-level folder (typically a category such as tv/ or
  // misc/ that already exists remotely) each item inside it, so an existing remote category is not walked in full.
  const rels = [];
  const visible = (n) => !n.startsWith('.') && !n.endsWith('.lftp');
  try {
    for (const entry of fs.readdirSync(localDir, { withFileTypes: true })) {
      if (!visible(entry.name) || entry.isSymbolicLink()) continue;
      if (!entry.isDirectory()) { rels.push(entry.name); continue; }
      let inner = [];
      try { inner = fs.readdirSync(path.join(localDir, entry.name)).filter(visible); } catch (e) { /* unreadable: skip */ }
      for (const child of inner) rels.push(`${entry.name}/${child}`);
    }
  } catch (e) { return ''; }
  const root = trimTrailing(remoteRootRaw, '/');
  // chmod -R changes the files, but a pushed folder keeps the server's umask (755), so folders get an explicit mode too.
  const files = rels.slice(0, 600).map((r) => `chmod -f -R ${REMOTE_CHMOD_MODE} "${escapeLftpArg(`${root}/${r}`)}" || echo -n\n`).join('');
  return files + remoteDirModeCommands(localDir, root);
}

// Explicit folder modes (775) for every folder under localDir, as lftp chmod lines relative to remoteRoot.
function remoteDirModeCommands(localDir, remoteRoot, includeRoot = false) {
  const dirs = require('./permissions').listDirsForChmod(localDir, { includeRoot });
  const root = trimTrailing(remoteRoot, '/');
  return dirs.map((d) => `chmod -f 775 "${escapeLftpArg(d ? `${root}/${d}` : root)}" || echo -n\n`).join('');
}

// Every process a push or pull sync starts is launched through a symlink
// named after its workflow (lftp-push, ssh-pull, ...). The kernel names a
// process after the file it was started from, so these names show in
// /proc/<pid>/stat for as long as the process lives - even after lftp moves
// itself to the background or its parent is gone and it has been handed to
// PID 1. That is what lets the run guard below see a previous sync that is
// still alive, which is how 22 runs could pile up in two hours before.
const RUN_TAG_DIR = path.join(SSH_RUNTIME_DIR, 'bin');
const SYNC_WORKFLOWS = ['push', 'pull'];
let runTagsReady = false;

function findExecutable(name) {
  for (const dir of (process.env.PATH || '/usr/local/bin:/usr/bin:/bin').split(':')) {
    const candidate = path.join(dir, name);
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch (e) { /* keep looking */ }
  }
  return null;
}

function prepareRunTags() {
  try {
    const lftp = findExecutable('lftp');
    const ssh = findExecutable('ssh');
    if (!lftp || !ssh) throw new Error('lftp or ssh not found on PATH');
    fs.mkdirSync(RUN_TAG_DIR, { recursive: true, mode: 0o700 });
    for (const workflow of SYNC_WORKFLOWS) {
      for (const [name, target] of [[`lftp-${workflow}`, lftp], [`ssh-${workflow}`, ssh]]) {
        const link = path.join(RUN_TAG_DIR, name);
        fs.rmSync(link, { force: true });
        fs.symlinkSync(target, link);
      }
    }
    runTagsReady = true;
  } catch (err) {
    runTagsReady = false;
    console.error(`[RunGuard] Could not create tagged lftp/ssh links (${err.message}); overlap detection falls back to the sync's own process tree.`);
  }
}

function lftpBinFor(workflow) {
  return runTagsReady ? path.join(RUN_TAG_DIR, `lftp-${workflow}`) : 'lftp';
}

function sshBinFor(workflow) {
  return runTagsReady ? path.join(RUN_TAG_DIR, `ssh-${workflow}`) : 'ssh';
}

// `script` arguments for running a workflow's tagged lftp under a pty.
function lftpPtyArgsFor(workflow) {
  return ['-q', '-e', '-f', '/dev/null', '-c', `stty cols 1000 2>/dev/null; exec ${lftpBinFor(workflow)}`];
}

prepareSshRuntimeCopies();
prepareRunTags();

let pushState = {
  isSyncing: false,
  status: 'idle',
  pausedAt: null,
  activeProcess: null,
  startTime: null,
  lastCompleted: null,
  pendingRun: false,
  startBytes: null,
  abortedByUser: false
};

let pullState = {
  isSyncing: false,
  status: 'idle',
  pausedAt: null,
  activeProcess: null,
  startTime: null,
  lastCompleted: null,
  startBytes: null,
  abortedByUser: false
};

// Network stats tracking state
let useNetworkStats = false;
let speedTicker = null;
let lastNetBytes = null;
let lastSpeedTime = null;

function getNetworkBytes() {
  try {
    const data = fs.readFileSync('/proc/net/dev', 'utf8');
    const lines = data.split('\n');
    let rxBytes = 0;
    let txBytes = 0;
    for (let i = 2; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      const parts = line.split(':');
      if (parts.length < 2) continue;
      const iface = parts[0].trim();
      if (iface === 'lo') continue;
      const stats = parts[1].trim().split(/\s+/);
      if (stats.length >= 9) {
        rxBytes += parseInt(stats[0], 10) || 0;
        txBytes += parseInt(stats[8], 10) || 0;
      }
    }
    return { rxBytes, txBytes };
  } catch (err) {
    return { rxBytes: 0, txBytes: 0 };
  }
}

// Start tracking speed using /proc/net/dev if supported
try {
  const initialStats = getNetworkBytes();
  if (initialStats.rxBytes > 0 || initialStats.txBytes > 0) {
    useNetworkStats = true;
    console.log('[System] Raw network tracking enabled using /proc/net/dev.');
  } else {
    console.log('[System] /proc/net/dev returned zero bytes. Falling back to LFTP transfer logs.');
  }
} catch (e) {
  console.log('[System] /proc/net/dev not readable. Falling back to LFTP transfer logs.');
}

function startSpeedTicker() {
  if (!useNetworkStats) return;
  if (speedTicker) return;
  
  lastNetBytes = getNetworkBytes();
  lastSpeedTime = Date.now();
  
  speedTicker = setInterval(() => {
    const now = Date.now();
    const currentNetBytes = getNetworkBytes();
    const durationSec = (now - lastSpeedTime) / 1000;
    
    if (durationSec > 0.1) {
      if (pushState.isSyncing) {
        const diffTx = Math.max(0, currentNetBytes.txBytes - lastNetBytes.txBytes);
        const speedMbps = parseFloat(((diffTx * 8) / (durationSec * 1000000)).toFixed(2));
        broadcast({ type: 'current_speed', workflow: 'push', speedMbps });
      }
      if (pullState.isSyncing) {
        const diffRx = Math.max(0, currentNetBytes.rxBytes - lastNetBytes.rxBytes);
        const speedMbps = parseFloat(((diffRx * 8) / (durationSec * 1000000)).toFixed(2));
        broadcast({ type: 'current_speed', workflow: 'pull', speedMbps });
      }
    }
    
    lastNetBytes = currentNetBytes;
    lastSpeedTime = now;
  }, 1000);
}

function stopSpeedTicker() {
  if (!pushState.isSyncing && !pullState.isSyncing && speedTicker) {
    clearInterval(speedTicker);
    speedTicker = null;
  }
}

let pushTransfers = {};
let pullTransfers = {};
let pushIndexToFilename = {};
let pullIndexToFilename = {};

function formatBytes(bytes) {
  if (isNaN(bytes) || bytes <= 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
}

function parseProgressLine(line) {
  const cleanLine = line.replace(/[\u001b\u009b][[()#;?]*(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-ORZcf-nqry=><]/g, '').trim();
  if (!cleanLine) return null;

  let index = null;
  let remaining = cleanLine;
  const indexMatch = remaining.match(/^\[(\d+)\]\s*/);
  if (indexMatch) {
    index = indexMatch[1];
    remaining = remaining.substring(indexMatch[0].length).trim();
  }

  // 1. Try Quote Pattern (Format A)
  const patternQuote = /^[`'\\]+(.+?)[`']+(?:\s+at\s+|,?\s+got\s+)([\d\w.]+)(?:(?:\/|\s+of\s+)([\d\w.]+))?\s+\((\d+)%\)(?:\s+([\d\w./]+))?(?:\s+eta:(\w+))?/i;
  let match = remaining.match(patternQuote);
  if (match) {
    let transferred = match[2];
    let total = match[3];
    if (/^\d+$/.test(transferred)) transferred = formatBytes(parseInt(transferred, 10));
    if (/^\d+$/.test(total)) total = formatBytes(parseInt(total, 10));
    return {
      index,
      filename: match[1],
      transferred: transferred,
      total: total || 'Unknown',
      percent: parseInt(match[4], 10),
      speed: match[5] || 'Unknown',
      eta: match[6] || 'Unknown'
    };
  }

  // 2. Try Progress Bar with Filename Pattern (Format C)
  const patternProgressWithFilename = /^([^:\s]+?):\s+(\d+)%\s+\|[^|]*\|\s+([\d\w.]+)?\s+([\d\w./]+)?\s+([\d\w.:]+)?/i;
  match = remaining.match(patternProgressWithFilename);
  if (match) {
    return {
      index,
      filename: match[1],
      transferred: match[3] || 'Unknown',
      total: 'Unknown',
      percent: parseInt(match[2], 10),
      speed: match[4] || 'Unknown',
      eta: match[5] || 'Unknown'
    };
  }

  // 3. Try Progress Bar without Filename Pattern (Format D)
  const patternProgressNoFilename = /^(\d+)%\s+\|[^|]*\|\s+([\d\w.]+)?\s+([\d\w./]+)?\s+([\d\w.:]+)?/i;
  match = remaining.match(patternProgressNoFilename);
  if (match) {
    return {
      index,
      filename: null,
      transferred: match[2] || 'Unknown',
      total: 'Unknown',
      percent: parseInt(match[1], 10),
      speed: match[3] || 'Unknown',
      eta: match[4] || 'Unknown'
    };
  }

  // 4. Try Stats Only Pattern (Format B)
  const patternStatsOnly = /^([\d\w.]+)(?:\/([\d\w.]+))?\s+\((\d+)%\)(?:\s+([\d\w./]+))?(?:\s+eta:(\w+))?/i;
  match = remaining.match(patternStatsOnly);
  if (match) {
    return {
      index,
      filename: null,
      transferred: match[1],
      total: match[2] || 'Unknown',
      percent: parseInt(match[3], 10),
      speed: match[4] || 'Unknown',
      eta: match[5] || 'Unknown'
    };
  }

  return null;
}

function updateActiveTransfer(workflow, progress) {
  const transfers = workflow === 'push' ? pushTransfers : pullTransfers;
  const indexToFilename = workflow === 'push' ? pushIndexToFilename : pullIndexToFilename;

  let resolvedFilename = progress.filename;

  // 1. Store index mapping if both are present
  if (progress.index && progress.filename) {
    indexToFilename[progress.index] = progress.filename;
  }

  // 2. Resolve filename from index mapping if name is missing but index is present
  if (!resolvedFilename && progress.index) {
    resolvedFilename = indexToFilename[progress.index];
  }

  // 3. Fallback to index or Unknown if we cannot resolve it
  if (!resolvedFilename) {
    if (progress.index) {
      resolvedFilename = progress.index;
    } else {
      resolvedFilename = 'Unknown';
    }
  }

  // Generate a unique key using filename and total size
  const uniqueKey = resolvedFilename + '_' + (progress.total || 'Unknown');

  transfers[uniqueKey] = {
    ...progress,
    filename: resolvedFilename,
    lastUpdate: Date.now()
  };
}

function broadcastTransfers(workflow) {
  const transfers = workflow === 'push' ? pushTransfers : pullTransfers;
  const state = workflow === 'push' ? pushState : pullState;
  // Same reason the sync path skips pruning while paused: a paused transfer
  // stops emitting progress, and without this its entries would age out of the
  // list after 20s and the UI would look like nothing is in flight.
  const explorerPaused = isExplorerPaused(workflow);
  if (state.status !== 'paused' && !explorerPaused) {
    const now = Date.now();
    for (const [key, val] of Object.entries(transfers)) {
      if (now - val.lastUpdate > 20000) {
        delete transfers[key];
      }
    }
  }
  broadcast({
    type: 'active_transfers',
    workflow,
    transfers: Object.values(transfers),
    // Lets the client show transfer controls only for Explorer jobs - the
    // sync's own Pause/Abort buttons already cover sync-driven transfers.
    explorerActive: explorerJobs[workflow].size > 0,
    explorerPaused
  });
}

// File Explorer per-item transfers run outside the push/pull sync state
// machine (no isSyncing, no activeProcess), but they still need their progress
// broadcast and protected from the cleanup branch below — which otherwise wipes
// the transfer list a second after it's populated. Counted rather than boolean
// so concurrent/batch Explorer transfers don't clear each other's entries.
let explorerActive = { push: 0, pull: 0 };

// Live Explorer transfer processes, so they can be paused/resumed/aborted the
// same way a sync can. A Map (not a single handle) because a batch push and a
// single pull can be in flight at once, and nothing stops a second browser tab
// starting another.
let explorerJobs = { push: new Map(), pull: new Map() };
let explorerJobSeq = 0;

// A workflow counts as paused only when every job in it is paused - a half-
// paused set would otherwise report a state neither button could act on.
function isExplorerPaused(workflow) {
  const jobs = explorerJobs[workflow];
  if (jobs.size === 0) return false;
  return [...jobs.values()].every(job => job.paused);
}

// Timestamp of the last abort. A batch is a client-side loop issuing one
// request per item, so killing the in-flight process alone would just let the
// next item start - the queued requests have to be refused too. Stored as a
// time rather than a boolean so it self-expires: the client stops its own loop
// on abort, and this only needs to outlive the requests already in flight,
// not block transfers the user starts afterwards.
const EXPLORER_ABORT_GRACE_MS = 10000;
let explorerAbortRequested = { push: 0, pull: 0 };

function explorerAbortActive(workflow) {
  return Date.now() - explorerAbortRequested[workflow] < EXPLORER_ABORT_GRACE_MS;
}

setInterval(() => {
  if (pushState.isSyncing || explorerActive.push > 0) {
    broadcastTransfers('push');
  } else if (Object.keys(pushTransfers).length > 0) {
    pushTransfers = {};
    pushIndexToFilename = {};
    broadcastTransfers('push');
  }

  if (pullState.isSyncing || explorerActive.pull > 0) {
    broadcastTransfers('pull');
  } else if (Object.keys(pullTransfers).length > 0) {
    pullTransfers = {};
    pullIndexToFilename = {};
    broadcastTransfers('pull');
  }
}, 1000);

let pushCronJob = null;
let pullCronJob = null;
let pushWatcher = null;
let pushWatchDebounceTimeout = null;

// After any sync fails, automatic retriggers (cron ticks, the push watcher,
// and its own pendingRun queue) back off for this long instead of hammering
// the remote host again right away — a failed sync is often a connection-rate
// soft-ban from a burst of parallel connections, and retrying immediately
// only extends it. Manual Start Upload/Download clicks are a deliberate user
// action and are intentionally NOT gated by this.
const CONNECTION_COOLDOWN_MS = 30 * 60 * 1000;
// Tracked per workflow. A push that can't reach the host says nothing about
// whether a pull can, and a single shared deadline meant one failed push
// silently suppressed every scheduled pull for the next 30 minutes.
const connectionCooldownUntil = { push: 0, pull: 0 };

function isInConnectionCooldown(workflow) {
  return Date.now() < (connectionCooldownUntil[workflow] || 0);
}

function startConnectionCooldown(workflow) {
  connectionCooldownUntil[workflow] = Date.now() + CONNECTION_COOLDOWN_MS;
  const msg = `[Cooldown] ${workflow} sync failed — automatic ${workflow} retries (scheduler/watcher) paused for 30 minutes to avoid repeatedly hitting the remote host.\n`;
  console.log(msg.trim());
  appendLog(workflow, msg);
  broadcast({ type: 'log', workflow, textRaw: msg, textClean: msg });
  dispatchNotification('cooldownActivated', { workflow });
}

function clearConnectionCooldown(workflow) {
  connectionCooldownUntil[workflow] = 0;
}

// A spawn() that never produced a process is a problem on THIS machine - no
// PIDs left, no memory, no file descriptors, binary missing - not the remote
// host refusing us. It must never start the connection cooldown, or the app
// locks itself out of a host that was never the problem. EAGAIN in particular
// is what a container out of process slots returns, and it is explicitly
// temporary, so it is worth retrying rather than failing the run outright.
const LOCAL_SPAWN_ERRNOS = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE', 'ENOENT']);
const RETRYABLE_SPAWN_ERRNOS = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE']);

function isLocalSpawnFailure(err) {
  return !!err && LOCAL_SPAWN_ERRNOS.has(err.code);
}

function isRetryableSpawnFailure(err) {
  return !!err && RETRYABLE_SPAWN_ERRNOS.has(err.code);
}

// Throughput tuning for every lftp script that moves file data.
//
// ssh: OpenSSH's client prefers chacha20-poly1305, which is several times
// slower per core than AES-GCM on any CPU with AES-NI - and each pget segment
// is its own ssh process doing its own encryption. This only reorders
// OpenSSH's default cipher list (same six ciphers), so any server that
// connected before still negotiates. Compression is off by default but a
// user ~/.ssh/config could turn it on; it only costs CPU on media files.
const LFTP_SSH_TRANSFER_OPTS = '-o Compression=no -c aes128-gcm@openssh.com,aes256-gcm@openssh.com,chacha20-poly1305@openssh.com,aes128-ctr,aes192-ctr,aes256-ctr';
// sftp: lftp's defaults (16 requests of 32 KiB in flight) cap each connection
// at 512 KiB per round trip - about 5 MiB/s at 100 ms - so a long-distance
// link can't be filled. 64 requests in flight lets OpenSSH's own 2 MiB channel
// window become the limit instead. Reads go up to 64 KiB, which servers clip
// to what they support. Writes stay at lftp's 32 KiB default: the SFTP spec
// only guarantees ~34000-byte packets, and a server that silently drops a
// larger write leaves the upload stuck at "Waiting for response" forever.
const LFTP_SFTP_TRANSFER_SETTINGS = `set sftp:max-packets-in-flight 64
set sftp:size-read 64k`;

// Backoff for retryable spawn failures. Deliberately short and finite: if the
// container is genuinely out of resources, spinning makes it worse.
const SPAWN_RETRY_DELAYS_MS = [5000, 15000, 45000];
// A failed or timed-out remote pre-check is retried once before the pull is
// reported as failed, so a single dropped connection does not raise an alert.
const PRECHECK_RETRY_DELAY_MS = 15000;
const PRECHECK_MAX_RETRIES = 1;

function describeSpawnFailure(err) {
  if (!isLocalSpawnFailure(err)) return err.message;
  if (err.code === 'ENOENT') {
    return `lftp could not be found in the container (ENOENT). This is a problem with the image, not the remote host.`;
  }
  return `Could not start the transfer — this container is out of local resources (${err.code}), so no new process could be created. This is a local limit, not a problem with the remote host. Check for accumulated processes with: docker exec <container> ps -eo pid,ppid,stat,comm`;
}

function buildWorkflowStatus(state) {
  return {
    isSyncing: state.isSyncing,
    status: state.status,
    pausedAt: state.pausedAt,
    startTime: state.startTime,
    lastCompleted: state.lastCompleted
  };
}

function broadcastSyncStatus() {
  broadcast({
    type: 'status',
    push: buildWorkflowStatus(pushState),
    pull: buildWorkflowStatus(pullState)
  });
}

// The push (*/36) and pull (*/3) crons line up at :00 and :36, and each sync
// opens up to nsegment x nfile ssh connections as it starts. Launching both in
// the same instant is what actually breached the container's process limit in
// the field - every observed EAGAIN landed on one of those two minutes - so an
// automatic start waits for the other direction's connection burst to settle
// rather than racing it. Manual Start Upload/Download is never delayed.
const SYNC_START_STAGGER_MS = 45 * 1000;
const lastSyncSpawnAt = { push: 0, pull: 0 };

function startStaggered(workflow, startFn) {
  const other = workflow === 'push' ? 'pull' : 'push';
  const sinceOther = Date.now() - lastSyncSpawnAt[other];
  if (sinceOther >= SYNC_START_STAGGER_MS) {
    startFn();
    return;
  }
  const wait = SYNC_START_STAGGER_MS - sinceOther;
  console.log(`[Scheduler] Delaying ${workflow} sync by ${Math.round(wait / 1000)}s so it does not open its connections at the same moment as the ${other} sync.`);
  setTimeout(startFn, wait);
}

// Shared handling for a sync whose process never started. Kept in one place
// because the push and pull paths must agree on the two things that matter:
// the run is marked as never-started (so the 'close' event that Node fires
// straight after 'error' can't run the whole completion path a second time),
// and the connection cooldown is never touched.
function handleSyncSpawnFailure(workflow, state, err, retry, attempt) {
  state.spawnFailed = true;
  state.isSyncing = false;
  state.status = 'idle';
  state.pausedAt = null;
  state.activeProcess = null;
  stopSpeedTicker();

  if (isRetryableSpawnFailure(err) && attempt < SPAWN_RETRY_DELAYS_MS.length) {
    const delay = SPAWN_RETRY_DELAYS_MS[attempt];
    const retryMsg = `[System] Could not start the ${workflow} sync (${err.code}) — this container has no free process slots. Retrying in ${Math.round(delay / 1000)}s (attempt ${attempt + 2} of ${SPAWN_RETRY_DELAYS_MS.length + 1}).\n`;
    console.warn(retryMsg.trim());
    appendLog(workflow, retryMsg);
    broadcast({ type: 'log', workflow, textRaw: retryMsg, textClean: retryMsg });
    broadcastSyncStatus();
    setTimeout(() => retry(attempt + 1), delay);
    return;
  }

  const detail = describeSpawnFailure(err);
  const failMsg = `[System] ${workflow === 'push' ? 'Push' : 'Pull'} sync could not start: ${detail}\n`;
  console.error(failMsg.trim());
  appendLog(workflow, failMsg);
  broadcast({ type: 'log', workflow, textRaw: failMsg, textClean: failMsg });
  dispatchNotification('syncFailure', { workflow, error: detail });

  state.lastCompleted = {
    timestamp: new Date().toISOString(),
    status: isLocalSpawnFailure(err) ? 'failed (local resources)' : 'failed'
  };

  // No startConnectionCooldown() on purpose. Nothing ever reached the remote
  // host, so backing off from it would punish the wrong machine - and that is
  // exactly the bug this path was written to fix.
  broadcastSyncStatus();
}

// --- Notification Channels (Discord, Telegram, Gotify, Ntfy, custom webhook) ---
//
// Channels are configured per-profile (config.profiles[i].notifications.channels),
// since a user may want different destinations notified for different remote
// connections. The one exception is auth_alert: login is a single global
// feature, not tied to any profile, so it dispatches through whichever
// profile happens to be active — the "currently relevant" configuration
// context, since there's no other reasonable place to hang a global event on
// a per-profile channel list.
//
// Dispatch is fire-and-forget from every call site (never awaited) so a slow
// or unreachable notification endpoint can never delay a sync's completion
// or the login response.

// Strips Markdown/Discord-formatting metacharacters from externally-influenced
// text (e.g. a login username, which is attacker-controlled and unauthenticated)
// before it's interpolated into a notification message. Telegram (parse_mode
// 'Markdown') and Discord embeds both render `[text](url)` as a clickable
// masked link, so without this an attacker could inject a phishing link into
// the admin's own notification channel via a crafted login attempt.
function sanitizeForNotification(text) {
  return String(text).replace(/[\[\]()_*`~]/g, '');
}

function buildEventContent(eventType, payload) {
  const workflowLabel = payload.workflow === 'push' ? 'Upload' : 'Download';
  switch (eventType) {
    case 'syncSuccess':
      return {
        title: `✅ ${workflowLabel} Sync Succeeded`,
        message: `Transferred ${payload.bytesTransferred ? formatBytes(payload.bytesTransferred) : 'data'} in ${payload.durationSeconds}s.`,
        color: 0x22c55e,
        priority: 'default'
      };
    case 'syncFailure':
      return {
        title: `❌ ${workflowLabel} Sync Failed`,
        message: payload.error || 'Sync exited with a non-zero status. Check the logs for details.',
        color: 0xef4444,
        priority: 'high'
      };
    case 'explorerSuccess':
      return {
        title: `📤 File Explorer Transfer Complete`,
        message: `${payload.workflow === 'push' ? 'Pushed' : 'Pulled'} "${sanitizeForNotification(payload.itemName)}".`,
        color: 0x22c55e,
        priority: 'default'
      };
    case 'explorerFailure':
      return {
        title: `⚠️ File Explorer Transfer Failed`,
        message: `Failed to ${payload.workflow === 'push' ? 'push' : 'pull'} "${sanitizeForNotification(payload.itemName)}": ${payload.error || 'unknown error'}`,
        color: 0xef4444,
        priority: 'high'
      };
    case 'syncStuck':
      return {
        title: `🛑 ${workflowLabel} Sync Stuck`,
        message: payload.error || 'A sync is stuck. Check the dashboard.',
        color: 0xef4444,
        priority: 'high'
      };
    case 'cooldownActivated':
      return {
        title: `⏳ Connection Cooldown Activated`,
        message: `${workflowLabel} sync failed — automatic retries are paused for 30 minutes to avoid repeatedly hitting the remote host.`,
        color: 0xf59e0b,
        priority: 'default'
      };
    case 'authAlert':
      return {
        title: `🔒 Failed Login Attempt`,
        message: `A failed login attempt was made for user "${sanitizeForNotification(payload.username)}".`,
        color: 0xef4444,
        priority: 'high'
      };
    default:
      return { title: '🔔 LFTP Sync Manager Test', message: 'This is a test notification — your channel is configured correctly.', color: 0x6366f1, priority: 'default' };
  }
}

// Fails fast with a clear message instead of letting fetch() throw its own
// cryptic "Failed to parse URL" (or, worse, quietly resolving against
// nothing) when a channel is saved with an empty/relative server URL.
function requireHttpUrl(url, label) {
  if (!url || !/^https?:\/\//i.test(url)) {
    throw new Error(`${label} must be a valid http:// or https:// URL`);
  }
  return url;
}

// Best-effort extraction of the provider's own error explanation, so a test
// failure reads as e.g. "Telegram API returned 400: can't parse entities"
// instead of just the bare status code. res.clone() lets us try JSON first
// and fall back to raw text without "body already consumed" errors.
async function describeHttpError(res) {
  try {
    const body = await res.clone().json();
    const detail = body.description || body.message || body.error || body.errorDescription;
    if (detail) return `: ${detail}`;
  } catch (_) { /* not JSON */ }
  try {
    const text = (await res.text()).trim();
    if (text) return `: ${text.slice(0, 200)}`;
  } catch (_) { /* no readable body */ }
  return '';
}

async function sendDiscordNotification(channel, eventType, payload) {
  const { title, message, color } = buildEventContent(eventType, payload);
  const res = await fetch(requireHttpUrl(channel.webhookUrl, 'Discord webhook URL'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ embeds: [{ title, description: message, color, timestamp: new Date().toISOString() }] })
  });
  if (!res.ok) throw new Error(`Discord webhook returned ${res.status}${await describeHttpError(res)}`);
}

// Escapes the three characters HTML parse mode treats as markup so plain
// path/error text can never be misparsed as a tag. Telegram's legacy
// 'Markdown' mode instead treats bare `_`/`*`/`[`/`]`/`` ` `` as formatting
// syntax, so any filename or error message containing them (e.g. an
// underscore in a path) trips "can't find end of entity" and the whole
// notification is silently dropped by Telegram — HTML mode has no such
// ambiguity for ordinary text.
function escapeTelegramHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function sendTelegramNotification(channel, eventType, payload) {
  const { title, message } = buildEventContent(eventType, payload);
  const url = `https://api.telegram.org/bot${encodeURIComponent(channel.botToken)}/sendMessage`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ chat_id: channel.chatId, text: `<b>${escapeTelegramHtml(title)}</b>\n${escapeTelegramHtml(message)}`, parse_mode: 'HTML' })
  });
  if (!res.ok) throw new Error(`Telegram API returned ${res.status}${await describeHttpError(res)}`);
}

async function sendGotifyNotification(channel, eventType, payload) {
  const { title, message, priority } = buildEventContent(eventType, payload);
  const gotifyPriority = priority === 'high' ? 8 : 5;
  const baseUrl = trimTrailing(requireHttpUrl(channel.serverUrl, 'Gotify server URL'), '/');
  const url = `${baseUrl}/message?token=${encodeURIComponent(channel.appToken)}`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title, message, priority: gotifyPriority })
  });
  if (!res.ok) throw new Error(`Gotify server returned ${res.status}${await describeHttpError(res)}`);
}

async function sendNtfyNotification(channel, eventType, payload) {
  const { title, message, priority } = buildEventContent(eventType, payload);
  // Publish via ntfy's JSON API rather than the Title/Priority headers: header
  // values must be ByteString (Latin-1 only), and titles here contain emoji
  // (e.g. "🔔 LFTP Sync Manager Test"), which throws when set as a header.
  const url = trimTrailing(requireHttpUrl(channel.serverUrl, 'Ntfy server URL'), '/');
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      topic: channel.topic,
      title,
      message,
      priority: priority === 'high' ? 4 : 3
    })
  });
  if (!res.ok) throw new Error(`Ntfy server returned ${res.status}${await describeHttpError(res)}`);
}

async function sendCustomWebhookNotification(channel, eventType, payload) {
  const res = await fetch(requireHttpUrl(channel.url, 'Webhook URL'), {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: eventType, timestamp: new Date().toISOString(), ...payload })
  });
  if (!res.ok) throw new Error(`Webhook returned ${res.status}${await describeHttpError(res)}`);
}

const NOTIFICATION_SENDERS = {
  discord: sendDiscordNotification,
  telegram: sendTelegramNotification,
  gotify: sendGotifyNotification,
  ntfy: sendNtfyNotification,
  webhook: sendCustomWebhookNotification
};

// Fire-and-forget: never awaited by callers, so a slow/unreachable channel
// can never delay a sync completion or the login response.
// Channels saved before an event type existed have no setting for it. A
// stuck or wedged sync is a kind of failure, so those channels get it if they
// already get sync failures.
function isSubscribed(events, eventType) {
  if (eventType === 'syncStuck' && events.syncStuck === undefined) return !!events.syncFailure;
  return !!events[eventType];
}

async function dispatchNotification(eventType, payload) {
  const config = getActiveConfig();
  const channels = (config.notifications && config.notifications.channels) || [];
  const relevantChannels = channels.filter(ch => ch && ch.enabled && ch.events && isSubscribed(ch.events, eventType));
  const workflow = payload && payload.workflow === 'pull' ? 'pull' : 'push';

  // Notification problems used to be visible only in the container's stdout,
  // which meant a channel that silently stopped delivering (rotated webhook
  // URL, revoked token, rate limit) looked identical to "no event fired" from
  // the UI. Route the outcome into the same log the user already reads.
  if (relevantChannels.length === 0) {
    if (channels.length > 0) {
      notifyLog(workflow, `[Notifications] Event "${eventType}" fired, but no enabled channel is subscribed to it.\n`);
    }
    return;
  }

  for (const channel of relevantChannels) {
    const label = channel.name || channel.type;
    const sender = NOTIFICATION_SENDERS[channel.type];
    if (!sender) {
      notifyLog(workflow, `[Notifications] Channel "${label}" has unknown type "${channel.type}" — skipped.\n`);
      continue;
    }
    try {
      await sender(channel, eventType, payload);
      notifyLog(workflow, `[Notifications] Sent "${eventType}" to "${label}".\n`);
    } catch (err) {
      console.error(`[Notifications] Failed to send "${eventType}" to channel "${label}":`, err.message);
      notifyLog(workflow, `[Notifications] FAILED to send "${eventType}" to "${label}": ${err.message}\n`);
    }
  }
}

// Writes a notification-dispatch line to the workflow's log and live view.
// Kept separate from appendLog so the intent is obvious at the call sites above.
function notifyLog(workflow, text) {
  appendLog(workflow, text);
  broadcast({ type: 'log', workflow, textRaw: text, textClean: text });
}

// Wires a spawned lftp process's output into the same logging and live
// per-file progress pipeline the full syncs use. Extracted so File Explorer
// transfers get identical treatment instead of a parallel implementation.
//
// Note this only produces progress at all when the process was spawned under
// the `script` pty wrapper: lftp suppresses its status/progress output
// entirely when it doesn't believe it's attached to a terminal, so a plain
// spawn('lftp') yields nothing to parse no matter how it's read.
function attachTransferOutput(proc, workflow, secrets) {
  let remainder = '';
  let collected = '';
  const onData = (data) => {
    const text = data.toString();
    const masked = maskSecrets(text, secrets);
    // `script` funnels the child's stderr into stdout, so a caller that only
    // listened on stderr for error detail would get nothing. Keep a bounded
    // copy of everything here and let the caller pull from it instead.
    collected = (collected + masked).slice(-8000);
    appendLog(workflow, masked);
    broadcast({
      type: 'log',
      workflow,
      textRaw: masked,
      textClean: filterLogText(masked, 1) || ''
    });

    const lines = (remainder + text).split(/[\r\n]+/);
    remainder = lines.pop();
    for (const line of lines) {
      const progress = parseProgressLine(line);
      if (progress) {
        updateActiveTransfer(workflow, progress);
      }
    }
  };
  if (proc.stdout) {
    proc.stdout.on('error', (err) => console.error(`${workflow} explorer stdout error:`, err));
    proc.stdout.on('data', onData);
  }
  if (proc.stderr) {
    proc.stderr.on('error', (err) => console.error(`${workflow} explorer stderr error:`, err));
    proc.stderr.on('data', onData);
  }
  // Picks the most useful-looking line for an error message: lftp reports the
  // actual cause ("Login failed", "No such file") on an ordinary output line,
  // not necessarily the last one, which is often a bare prompt.
  return {
    lastError() {
      const lines = collected.split(/[\r\n]+/).map(l => l.trim()).filter(Boolean);
      const meaningful = lines.filter(l => /fatal error|login failed|access failed|no such file|permission denied|not connected|error/i.test(l));
      return (meaningful.length ? meaningful[meaningful.length - 1] : '').slice(0, 300);
    },
    // True when lftp forked away to finish the transfer without us - see
    // LFTP_DETACH_MARKER. The exit code is 0 either way, so this is the only
    // signal that the run's real outcome is unknown.
    detached() {
      return detachedToBackground(collected);
    }
  };
}

try {
  const historyOnStart = getHistory();
  const pushRuns = historyOnStart.filter(r => r.workflow === 'push');
  if (pushRuns.length > 0) {
    pushState.lastCompleted = {
      timestamp: pushRuns[0].timestamp,
      status: pushRuns[0].status
    };
  }
  const pullRuns = historyOnStart.filter(r => r.workflow === 'pull' || !r.workflow);
  if (pullRuns.length > 0) {
    pullState.lastCompleted = {
      timestamp: pullRuns[0].timestamp,
      status: pullRuns[0].status
    };
  }
} catch (e) {
  console.error('Failed to initialize lastCompleted states:', e);
}

// Escape function to prevent command injections in LFTP scripts
function escapeLftpArg(val) {
  if (val === undefined || val === null) return '';
  const str = String(val);
  const noNewlines = str.replace(/[\r\n]/g, '');
  return noNewlines.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

// `script` arguments for running lftp under a pty. The pty starts with no
// size, so lftp assumes 80 columns and shortens every filename in its progress
// lines to "...end-of-name" - which is all the Active Transfers list ever saw.
// A wide pty keeps the full name (and the speed/eta fields after it) intact.
const LFTP_PTY_ARGS = ['-q', '-e', '-f', '/dev/null', '-c', 'stty cols 1000 2>/dev/null; exec lftp'];

// Hands an lftp script to an lftp running under `script` (the pty wrapper).
//
// The script is written to a private temp file and lftp is only sent a short
// `source` line, instead of piping the whole script into the pty. Long
// scripts piped in were being cut off part way through (a push hung forever
// on half a mirror command) once lftp stopped reading while it waited on a
// slow remote, so nothing the pty is fed may be longer than one short line.
// The file holds the password, so it is 0600 and removed when lftp exits.
function sendLftpScriptToPty(proc, commands) {
  let dir = null;
  let input = commands;
  try {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-lftp-'));
    const file = path.join(dir, 'script.lftp');
    fs.writeFileSync(file, commands, { mode: 0o600 });
    input = `source "${escapeLftpArg(file)}"\n`;
  } catch (e) {
    console.error('Could not write lftp script file, piping it instead:', e);
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  }
  if (dir) {
    const cleanup = () => fs.rm(dir, { recursive: true, force: true }, () => {});
    proc.once('close', cleanup);
    proc.once('error', cleanup);
  }
  proc.stdin.write(input);
  proc.stdin.end();
}

// Converts a simple glob (`*`/`?` wildcards, as already used for lftp's -X/-I
// filters) into an anchored, case-insensitive RegExp for basename matching.
function globToRegExp(glob) {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

// Used by the push directory watcher so partial/in-progress downloads (e.g. a
// torrent client's .torrent/.!qB/.part files) never trigger an automatic push
// sync just because the profile's excludePatterns already excludes them from
// the transfer itself — without this, the watcher would still open a full
// sync (and its connections) every time such a file is rewritten.
function isExcludedFilename(filename, excludePatternsCsv) {
  if (!excludePatternsCsv) return false;
  const patterns = excludePatternsCsv.split(',').map(p => p.trim()).filter(Boolean);
  return patterns.some(p => globToRegExp(p).test(filename));
}

// Confirms resolvedPath is actually inside baseDir. A plain resolvedPath.startsWith(baseDir)
// check is insufficient: baseDir="/local-push" would incorrectly match a sibling directory
// like "/local-push-evil" since it shares the same string prefix with no separator between them.
function isPathWithinBase(resolvedPath, baseDir) {
  return resolvedPath === baseDir || resolvedPath.startsWith(baseDir + path.sep);
}

// True when a browser says this request comes from a page on another origin.
// SameSite=Lax cookies already keep a signed-in session out of cross-site POSTs,
// but with authentication off there is no cookie to withhold: any web page the
// user visits could otherwise submit a form to http://<lan-ip>:9342/api/... and
// delete files or point Test Connection at its own server. Browsers always send
// Origin on cross-origin POSTs and WebSocket handshakes, and Sec-Fetch-Site on
// every request, so a request carrying neither is a non-browser client (curl, a
// script), which has no ambient credentials to abuse. X-Forwarded-Host is
// accepted alongside Host for reverse proxies that rewrite Host; a page can't
// set it on a cross-site request without a CORS preflight, which never succeeds.
function isCrossOriginRequest(req) {
  const origin = req.headers.origin;
  if (origin) {
    let originHost;
    try {
      originHost = new URL(origin).host;
    } catch (e) {
      return true; // includes the opaque "null" origin of sandboxed frames
    }
    const forwardedHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
    return originHost !== req.headers.host && originHost !== forwardedHost;
  }
  const fetchSite = req.headers['sec-fetch-site'];
  return !!fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none';
}

// Loopback, RFC 1918, link-local, CGNAT/Tailscale (100.64.0.0/10) and IPv6
// ULA/link-local: the addresses a browser on the user's own network connects from.
function isPrivateAddress(address) {
  if (!address) return false;
  const addr = address.startsWith('::ffff:') ? address.slice(7) : address;
  if (net.isIPv4(addr)) {
    const [a, b] = addr.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(addr)) {
    const lower = addr.toLowerCase();
    return lower === '::1' || /^f[cd]/.test(lower) || /^fe[89ab]/.test(lower);
  }
  return false;
}

// With web authentication off, anyone who reaches the port can read stored
// connections, delete files and run transfers. That's fine on a home network,
// not through a reverse proxy or a port forward to the internet - so until a
// password is set, only direct connections from a private address get in. The
// socket address is used rather than req.ip because forwarded headers are
// exactly what can't be trusted here, and any request that carries them came
// through a proxy and so may come from anywhere. Users who already put their
// own authentication in front (Authelia, Cloudflare Access, ...) can opt out.
const ALLOW_REMOTE_WITHOUT_AUTH = /^(1|true|yes)$/i.test(process.env.ALLOW_REMOTE_WITHOUT_AUTH || '');

function isAllowedWithoutAuth(req) {
  if (ALLOW_REMOTE_WITHOUT_AUTH) return true;
  const h = req.headers;
  if (h['x-forwarded-for'] || h['forwarded'] || h['x-real-ip'] || h['cf-connecting-ip']) return false;
  return isPrivateAddress(req.socket && req.socket.remoteAddress);
}

// Best-effort epoch (ms) for a remote directory listing's raw mtime display
// string, used only for client-side chronological sorting. `ls -l`-style
// output is ambiguous by design: recent files show a time with no year;
// files older than ~6 months show a year with no time. Disambiguated the same
// way most `ls -l` parsers do — assume the current year, then roll back one
// year if that would place the date in the future.
function parseRemoteMtimeEpoch(mtimeStr) {
  if (!mtimeStr) return null;

  const isoMatch = mtimeStr.match(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})$/);
  if (isoMatch) {
    const d = new Date(`${isoMatch[1]}T${isoMatch[2]}:00Z`);
    return isNaN(d.getTime()) ? null : d.getTime();
  }

  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
  const classicMatch = mtimeStr.match(/^([A-Za-z]{3})\s+(\d{1,2})\s+(\d{2}:\d{2}|\d{4})$/)
    || mtimeStr.match(/^(\d{1,2})\s+([A-Za-z]{3})\s+(\d{2}:\d{2}|\d{4})$/);
  if (!classicMatch) return null;

  let monthTok, dayTok, rest;
  if (months[classicMatch[1].toLowerCase()] !== undefined) {
    [, monthTok, dayTok, rest] = classicMatch;
  } else {
    [, dayTok, monthTok, rest] = classicMatch;
  }
  const month = months[monthTok.toLowerCase()];
  const day = parseInt(dayTok, 10);
  if (month === undefined || !day) return null;

  if (/^\d{4}$/.test(rest)) {
    const d = new Date(Date.UTC(parseInt(rest, 10), month, day));
    return isNaN(d.getTime()) ? null : d.getTime();
  }

  const [hh, mm] = rest.split(':').map(Number);
  const now = new Date();
  let d = new Date(Date.UTC(now.getUTCFullYear(), month, day, hh, mm));
  if (d.getTime() > now.getTime() + 24 * 60 * 60 * 1000) {
    d = new Date(Date.UTC(now.getUTCFullYear() - 1, month, day, hh, mm));
  }
  return isNaN(d.getTime()) ? null : d.getTime();
}

// Sanitizes a hostname/IP for safe use in an lftp script. Unlike escapeLftpArg,
// this value is embedded UNQUOTED in "sftp://"${host}"" (lftp's `open` command
// doesn't accept a quoted host), so escaping alone isn't enough — lftp treats
// ';' as a command separator and '!' as a shell-escape, so a crafted host value
// could otherwise inject additional lftp commands (including running arbitrary
// shell commands). A hostname/IPv4/IPv6 literal never legitimately needs anything
// outside this character set, so we strip everything else instead of trying to
// escape it.
function sanitizeLftpHost(val) {
  if (val === undefined || val === null) return '';
  return String(val).replace(/[^A-Za-z0-9.\-:_\[\]]/g, '');
}

// Strips trailing `ch` characters in linear time. `str.replace(/\/+$/, '')`
// retries the match from every position, so a value of thousands of slashes
// followed by another character takes quadratic time (a ReDoS).
function trimTrailing(str, ch) {
  let end = str.length;
  while (end > 0 && str[end - 1] === ch) end--;
  return str.slice(0, end);
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// lftp echoes the full command it just ran back to stdout whenever
// cmd:interactive is set (which the main sync paths always do), including
// "open -u \"login,pass\"" with the real password in plaintext. This strips
// any of the given secret values out of arbitrary output text before it's
// ever logged or broadcast, regardless of log level - 'dummy' is the
// placeholder used for key-based auth and is never actually secret.
function maskSecrets(text, secrets) {
  let masked = text;
  for (const secret of secrets) {
    if (secret && secret !== 'dummy') {
      masked = masked.replace(new RegExp(escapeRegExp(secret), 'g'), '***');
    }
  }
  return masked;
}

// Optional, opt-in redaction for exported/downloaded logs (never applied to
// the live GUI stream or the on-disk file, which stay full-fidelity for the
// account's own debugging - see maskSecrets for the always-on password case).
// Host/username aren't secrets on their own, but a user sharing a log
// snippet publicly (a support forum, a GitHub issue) may not want their
// seedbox host/account exposed. Redacts every saved profile's host/login,
// not just the currently active one, so old profiles get covered too.
function redactIdentifiers(text, fullConfig) {
  let redacted = text;
  const hosts = new Set();
  const logins = new Set();
  (fullConfig.profiles || []).forEach((p) => {
    if (p.host) hosts.add(p.host);
    if (p.login) logins.add(p.login);
  });
  for (const host of hosts) {
    redacted = redacted.replace(new RegExp(escapeRegExp(host), 'g'), '[host]');
  }
  for (const login of logins) {
    redacted = redacted.replace(new RegExp(escapeRegExp(login), 'g'), '[user]');
  }
  return redacted;
}

// Runs find + chown/chmod on targetDir via spawn() with argument arrays (no shell
// involved), so a user-controlled directory path can never be interpreted as shell
// syntax - unlike exec(), which passes the whole string through /bin/sh -c.
//
// Only entries whose owner/group or mode is actually wrong are touched: chown and
// chmod update ctime (a disk write) even when nothing changes, and on Unraid that
// wakes the sleeping array disk holding the folder, plus parity, after every sync.
// find's -user/-perm tests only read the inode, so a run where everything is
// already correct writes nothing.
function runFixStep(name, args, callback) {
  const proc = spawn('find', args);
  let stderr = '';
  proc.stderr.on('data', (d) => { stderr += d.toString(); });
  proc.on('error', (err) => callback(err));
  proc.on('close', (code) => {
    if (code !== 0) {
      // A non-zero exit here (even though this app runs as root) almost always
      // means the target dir is on a filesystem that doesn't support chown at
      // all regardless of privilege - most commonly an SMB/CIFS or NFS network
      // share. The tool's own stderr (e.g. "Operation not permitted") is the only
      // way to tell that apart from an actual bug, so surface the first line.
      const detail = stderr.trim().split('\n')[0];
      return callback(new Error(`${name} exited with code ${code}${detail ? `: ${detail}` : ''}`));
    }
    callback(null);
  });
}

// find arguments that chmod ug+rwX,o+rX only the entries whose mode is below that (see the notes in
// fixOwnershipAndPermissions). `ownOnly` restricts it to entries owned by the calling user.
function buildModeFixArgs(targetDir, ownOnly) {
  return [targetDir, ...ownOnly, '(',
    '(', '-type', 'd', '!', '-perm', '-775', ')', '-o',
    '(', '!', '-type', 'd', '!', '-type', 'l', '(',
      '!', '-perm', '-664', '-o', '-perm', '/111', '!', '-perm', '-111',
    ')', ')',
    ')', '-exec', 'chmod', 'ug+rwX,o+rX', '{}', '+'];
}

function fixOwnershipAndPermissions(targetDir, puid, pgid, callback) {
  const owner = `${puid}:${pgid}`;
  // Running as the unprivileged user (the normal case): chown is not possible, and everything the app
  // creates is already owned by it, so only modes are fixed, and only on entries this user owns.
  const isRoot = typeof process.getuid !== 'function' || process.getuid() === 0;
  const ownOnly = isRoot ? [] : ['-user', String(process.getuid())];
  // -h changes a symlink itself rather than whatever it points at, which may be
  // outside targetDir.
  const chownArgs = [targetDir,
    '(', '!', '-user', String(puid), '-o', '!', '-group', String(pgid), ')',
    '-exec', 'chown', '-h', owner, '{}', '+'];
  // ug+rwX,o+rX leaves a directory at least 775 and a file at least 664, plus
  // ug+x,o+x on a file that already has any execute bit (that's what X means).
  // Symlinks are skipped: chmod would follow them. The outer ( ) matters,
  // without it -exec would bind only to the last branch.
  const chmodArgs = buildModeFixArgs(targetDir, ownOnly);
  if (!isRoot) return runFixStep('chmod', chmodArgs, callback);
  runFixStep('chown', chownArgs, (err) => {
    if (err) return callback(err);
    runFixStep('chmod', chmodArgs, callback);
  });
}

// The log line after a successful permissions pass: the owner part only applies when the app is root.
function permissionsSuccessText(puid, pgid) {
  const root = typeof process.getuid !== 'function' || process.getuid() === 0;
  return root
    ? `[Permissions] Successfully set owner to ${puid}:${pgid} and permissions to ug+rwX,o+rX.\n`
    : `[Permissions] Permissions are ug+rwX,o+rX (running as ${process.getuid()}:${process.getgid()}, so new files are already owned by it).\n`;
}

function filterLogText(text, logLevel) {
  if (logLevel === 3) {
    return text;
  }
  if (logLevel === 2) {
    return text;
  }
  
  // lftp runs under a pty and repositions the cursor with carriage returns, so
  // one "line" of output routinely carries several unrelated segments - a live
  // progress bar and, appended after it, the mirror summary. Splitting on \r as
  // well as \n is what makes those segments individually classifiable; treating
  // a \r anywhere as proof of progress spam discarded the summary lines with it.
  const lines = text.split(/\r\n|[\r\n]/);
  const filteredLines = lines.filter(line => {
    const trimmed = line.trim();
    if (!trimmed) return false;

    // lftp's end-of-transfer byte accounting - the single most useful line in
    // the whole log. Checked before the speed filters below, since it carries
    // an average rate ("... in 458 seconds (4.14 MiB/s)") that reads as
    // progress spam to them.
    if (/\bbytes transferred\b/i.test(trimmed)) {
      return true;
    }

    if (trimmed.includes('%')) return false;
    if (/eta:/i.test(trimmed)) return false;
    if (/\b\d+(\.\d+)?[BKMGT]\/s\b/.test(trimmed)) return false;
    if (/\b\d+(\.\d+)?\s?[BKMGT]iB\/s\b/.test(trimmed)) return false;

    if (/copied:|moved:|transferring|failed|error|total:|skip/i.test(trimmed)) {
      return true;
    }

    // lftp's own mirror completion summary (e.g. "New: 1 file, 0 symlinks",
    // "To be removed: 1 directory, 1 file, 0 symlinks") - meaningful
    // what-changed signal that would otherwise be dropped as unrecognized text.
    if (/^(new|removed|to be removed|modified):/i.test(trimmed)) {
      return true;
    }

    if (trimmed.includes('====') || trimmed.includes('Sync started') || trimmed.includes('Sync completed') || trimmed.includes('Sync finished') || trimmed.includes('[Info]') || trimmed.includes('[Checking]') || trimmed.includes('[System]') || trimmed.includes('[Explorer]') || trimmed.includes('[Permissions]') || trimmed.includes('[Cooldown]') || trimmed.includes('[Notifications]')) {
      return true;
    }
    
    return false;
  });
  
  if (filteredLines.length === 0) return null;
  return filteredLines.join('\n') + '\n';
}

// A raw process exit code means nothing to a user reading the sync log - this
// turns it into the plain-language outcome the code above already computed
// (isSuccess/hasTransfer), so "finished" always says what actually happened
// instead of leaving the reader to guess what "Exit code: 0" implies.
function describeSyncOutcome(isSuccess, hasTransfer, code, wasAborted, wasDetached, timedOut = false) {
  if (timedOut) return `Stopped — ran longer than SYNC_MAX_RUNTIME_MINUTES (${SYNC_MAX_RUNTIME_MINUTES})`;
  // `script` exits 0 when SIGTERM'd mid-run, so an aborted sync would otherwise
  // be indistinguishable from a clean success here - check this first.
  if (wasAborted) return 'Aborted by user';
  // Also exits 0. Reporting "exit code 0" as an error would be nonsense, so say
  // what actually happened: we stopped being able to see the transfer.
  if (wasDetached) return 'Outcome unknown — lftp moved the transfer to the background';
  if (!isSuccess) return `Completed with errors (exit code ${code})`;
  return hasTransfer ? 'Completed successfully' : 'Completed successfully, no changes needed';
}

// Read config helper
function getConfig() {
  try {
    const data = fs.readFileSync(CONFIG_FILE, 'utf8');
    const parsed = JSON.parse(data);
    
    let migrated = false;
    const merged = { ...defaultConfig, ...parsed };
    
    if (parsed.remoteDir) {
      if (!parsed.remotePushDir) {
        merged.remotePushDir = parsed.remoteDir;
        migrated = true;
      }
      if (!parsed.remotePullDir) {
        merged.remotePullDir = parsed.remoteDir;
        migrated = true;
      }
    }
    if (parsed.localDir) {
      if (!parsed.localPushDir) {
        merged.localPushDir = parsed.localDir;
        migrated = true;
      }
      if (!parsed.localPullDir) {
        merged.localPullDir = parsed.localDir;
        migrated = true;
      }
    }
    if (!parsed.sessionSecret) {
      merged.sessionSecret = crypto.randomBytes(32).toString('hex');
      migrated = true;
    }

    if (!merged.profiles || !Array.isArray(merged.profiles) || merged.profiles.length === 0) {
      const defaultProfile = {
        id: 'default',
        name: 'Default Connection',
        host: parsed.host || '',
        port: parsed.port || '22',
        login: parsed.login || '',
        pass: parsed.pass || '',
        localPushDir: parsed.localPushDir || '/local-push',
        remotePullDir: parsed.remotePullDir || '/remote-pull',
        remotePushDir: parsed.remotePushDir || '/remote-push',
        localPullDir: parsed.localPullDir || '/local-pull',
        nfile: parsed.nfile || '2',
        nsegment: parsed.nsegment || '16',
        minchunk: parsed.minchunk || '1',
        pushEnabled: parsed.pushEnabled !== undefined ? parsed.pushEnabled : true,
        pushCronEnabled: !!parsed.pushCronEnabled,
        pushCronSchedule: parsed.pushCronSchedule || '0 * * * *',
        pushWatchEnabled: !!parsed.pushWatchEnabled,
        pullEnabled: parsed.pullEnabled !== undefined ? parsed.pullEnabled : true,
        pullCronEnabled: !!parsed.pullCronEnabled,
        pullCronSchedule: parsed.pullCronSchedule || '0 * * * *',
        throttleEnabled: !!parsed.throttleEnabled,
        throttleDownloadLimit: parsed.throttleDownloadLimit || 1024,
        throttleUploadLimit: parsed.throttleUploadLimit || 512,
        throttleScheduleStart: parsed.throttleScheduleStart || '09:00',
        throttleScheduleEnd: parsed.throttleScheduleEnd || '17:00',
        throttleScheduleDays: parsed.throttleScheduleDays || [1, 2, 3, 4, 5],
        excludePatterns: parsed.excludePatterns || '',
        includePatterns: parsed.includePatterns || '',
        syncDelete: !!parsed.syncDelete,
        syncDryRun: !!parsed.syncDryRun,
        syncOnlyMissing: !!parsed.syncOnlyMissing
      };
      merged.profiles = [defaultProfile];
      merged.activeProfileId = 'default';
      
      // Clean up old flat fields from root level of config file
      const cleanRootFields = [
        'host', 'port', 'login', 'pass', 'localPushDir', 'remotePullDir',
        'remotePushDir', 'localPullDir', 'nfile', 'nsegment', 'minchunk',
        'pushEnabled', 'pushCronEnabled', 'pushCronSchedule', 'pushWatchEnabled',
        'pullEnabled', 'pullCronEnabled', 'pullCronSchedule', 'throttleEnabled',
        'throttleDownloadLimit', 'throttleUploadLimit', 'throttleScheduleStart',
        'throttleScheduleEnd', 'throttleScheduleDays', 'excludePatterns',
        'includePatterns', 'syncDelete', 'syncDryRun', 'syncOnlyMissing',
        'remoteDir', 'localDir', 'cronSchedule', 'cronEnabled', 'subdirs',
        'syncMode', 'activeSubdirs'
      ];
      cleanRootFields.forEach(f => {
        delete merged[f];
      });

      migrated = true;
    }

    if (migrated) {
      try {
        fs.writeFileSync(CONFIG_FILE, JSON.stringify(merged, null, 2), { mode: 0o600 });
        console.log('[Migration] Migrated config.json successfully to multi-profile schema');
      } catch (saveErr) {
        console.error('[Migration] Failed to save migrated config:', saveErr);
      }
    }
    
    return merged;
  } catch (err) {
    console.error('Error reading config file:', err);
    return defaultConfig;
  }
}

// Get active profile config helper
function getActiveConfig() {
  const fullConfig = getConfig();
  const activeProfile = (fullConfig.profiles || []).find(p => p.id === fullConfig.activeProfileId) || (fullConfig.profiles || [])[0];
  if (!activeProfile) {
    return {
      ...defaultConfig,
      id: 'default',
      name: 'Default Connection',
      authEnabled: fullConfig.authEnabled,
      authUser: fullConfig.authUser,
      authPass: fullConfig.authPass,
      mfaEnabled: fullConfig.mfaEnabled,
      mfaSecret: fullConfig.mfaSecret,
      sessionSecret: fullConfig.sessionSecret,
      averageSpeedDays: fullConfig.averageSpeedDays,
      maxLogLines: fullConfig.maxLogLines
    };
  }
  return {
    ...activeProfile,
    authEnabled: fullConfig.authEnabled,
    authUser: fullConfig.authUser,
    authPass: fullConfig.authPass,
    mfaEnabled: fullConfig.mfaEnabled,
    mfaSecret: fullConfig.mfaSecret,
    sessionSecret: fullConfig.sessionSecret,
    averageSpeedDays: fullConfig.averageSpeedDays,
    maxLogLines: fullConfig.maxLogLines
  };
}

// Placeholder substituted for any stored secret on its way out to a client.
// Chosen to be visually obvious in a password field and effectively untypeable
// by accident; a client echoing it back on save means "keep what you have".
const SECRET_MASK = '••••••••';

function maskSecretValue(value) {
  return value ? SECRET_MASK : '';
}

// Notification channel fields that are bearer credentials in their own right —
// a Discord webhook URL or a Telegram bot token is enough on its own to post as
// the user. `topic` is included because on a public server like ntfy.sh the
// topic name IS the capability: anyone who knows it can publish and subscribe.
// chatId/serverUrl stay visible — they're identifiers, not secrets, and they
// keep channels distinguishable in the settings list.
const CHANNEL_SECRET_FIELDS = ['webhookUrl', 'botToken', 'appToken', 'url', 'topic'];

function sanitizeChannelsForClient(channels) {
  if (!Array.isArray(channels)) return channels;
  return channels.map(ch => {
    if (!ch || typeof ch !== 'object') return ch;
    const safe = { ...ch };
    for (const field of CHANNEL_SECRET_FIELDS) {
      if (field in safe) safe[field] = maskSecretValue(safe[field]);
    }
    return safe;
  });
}

// Replace stored SFTP passwords and notification credentials in a profiles array
// with the mask. Returns new objects so the caller's live config is never mutated.
function sanitizeProfilesForClient(profiles) {
  if (!Array.isArray(profiles)) return profiles;
  return profiles.map(p => {
    if (!p || typeof p !== 'object') return p;
    const safe = { ...p, pass: maskSecretValue(p.pass) };
    if (safe.notifications && Array.isArray(safe.notifications.channels)) {
      safe.notifications = {
        ...safe.notifications,
        channels: sanitizeChannelsForClient(safe.notifications.channels)
      };
    }
    return safe;
  });
}

// Strip server-internal secrets before any config object is sent to a client.
// sessionSecret is the HMAC key that signs session cookies and must never leave
// the server; authPass is a one-way hash with no legitimate client-side use.
// SFTP passwords and mfaSecret are replaced with SECRET_MASK rather than dropped:
// the settings form round-trips the whole config back on save, so a dropped value
// would read as "the user cleared this field". restoreMaskedSecrets() undoes this
// on the way back in. Accepts both the full config shape (nested `profiles`) and
// the flattened getActiveConfig() shape (top-level `pass`).
function sanitizeConfigForClient(config) {
  const { sessionSecret, authPass, ...safe } = config;
  if ('pass' in safe) safe.pass = maskSecretValue(safe.pass);
  if ('mfaSecret' in safe) safe.mfaSecret = maskSecretValue(safe.mfaSecret);
  if (safe.profiles) safe.profiles = sanitizeProfilesForClient(safe.profiles);
  // getActiveConfig() spreads the active profile, so its notification channels
  // land here at the top level rather than under `profiles` — masking only the
  // nested copy would leave every webhook URL and bot token exposed on
  // /api/status, the save response, and the profile-switch response.
  if (safe.notifications && Array.isArray(safe.notifications.channels)) {
    safe.notifications = {
      ...safe.notifications,
      channels: sanitizeChannelsForClient(safe.notifications.channels)
    };
  }
  return safe;
}

// Inverse of sanitizeConfigForClient for inbound saves. Any secret field still
// holding SECRET_MASK (or missing entirely) means the user never touched it, so
// the stored value is carried forward. An empty string is a real clear, and a
// genuinely new value passes through untouched. Profiles are matched by id, so
// renaming or reordering them cannot shuffle passwords between connections.
function restoreMaskedSecrets(incoming, stored) {
  if (incoming.mfaSecret === SECRET_MASK || incoming.mfaSecret === undefined) {
    incoming.mfaSecret = stored.mfaSecret || '';
  }
  if (Array.isArray(incoming.profiles)) {
    const storedById = new Map((stored.profiles || []).map(p => [p.id, p]));
    for (const profile of incoming.profiles) {
      if (!profile || typeof profile !== 'object') continue;
      const prior = storedById.get(profile.id);
      if (profile.pass === SECRET_MASK || profile.pass === undefined) {
        profile.pass = (prior && prior.pass) || '';
      }
      restoreMaskedChannelSecrets(profile, prior);
    }
  }
  return incoming;
}

// Same carry-forward rule as profile passwords, one level deeper. Channels are
// matched by their own id, so adding, removing or reordering channels can't move
// a webhook URL onto the wrong one.
function restoreMaskedChannelSecrets(profile, priorProfile) {
  const channels = profile.notifications && profile.notifications.channels;
  if (!Array.isArray(channels)) return;
  const priorChannels = (priorProfile && priorProfile.notifications && priorProfile.notifications.channels) || [];
  const priorById = new Map(priorChannels.filter(c => c && c.id).map(c => [c.id, c]));
  for (const channel of channels) {
    if (!channel || typeof channel !== 'object') continue;
    const prior = priorById.get(channel.id);
    for (const field of CHANNEL_SECRET_FIELDS) {
      if (channel[field] === SECRET_MASK) {
        channel[field] = (prior && prior[field]) || '';
      }
    }
  }
}

// Swap any masked credential on an inbound channel object for the stored value,
// looked up by channel id across every profile. Returns a copy; the caller's
// object is left alone.
function resolveMaskedChannelSecrets(channel) {
  const resolved = { ...channel };
  const needsLookup = CHANNEL_SECRET_FIELDS.some(f => resolved[f] === SECRET_MASK);
  if (!needsLookup) return resolved;

  let stored = null;
  for (const profile of getConfig().profiles || []) {
    const channels = (profile.notifications && profile.notifications.channels) || [];
    stored = channels.find(c => c && c.id === channel.id);
    if (stored) break;
  }
  for (const field of CHANNEL_SECRET_FIELDS) {
    if (resolved[field] === SECRET_MASK) {
      resolved[field] = (stored && stored[field]) || '';
    }
  }
  return resolved;
}

// The Test Connection and Authorize SSH Key buttons post whatever is currently
// in the settings form, which for an untouched password field is the mask. Look
// the real secret back up by the connection it belongs to, preferring an exact
// host+login match and falling back to the active profile.
function resolveMaskedPassword(pass, host, login) {
  if (pass !== SECRET_MASK) return pass;
  const fullConfig = getConfig();
  const profiles = fullConfig.profiles || [];
  // Only ever hand a stored password to the host it was saved for. Falling back
  // to the active profile regardless of host meant a request naming any other
  // server would send the active connection's real password to it.
  const active = profiles.find(p => p.id === fullConfig.activeProfileId);
  const match = profiles.find(p => p.host === host && p.login === login)
    || (active && active.host === host ? active : null);
  return (match && match.pass) || '';
}

// Get log file path helper
function getLogFilePath(workflow, profileId) {
  const suffix = profileId ? `-${profileId}` : '';
  return workflow === 'push' ? 
    path.join(CONFIG_DIR, `push-sync${suffix}.log`) : 
    path.join(CONFIG_DIR, `pull-sync${suffix}.log`);
}

// Write config helper
function saveConfig(config) {
  try {
    // mode only applies if the file has to be created (an existing file keeps
    // its current permissions), which covers the case where config.json was
    // removed between boots - see the 0600 rationale at the top of this file.
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
    return true;
  } catch (err) {
    console.error('Error saving config file:', err);
    return false;
  }
}

// Compares two strings without leaking how many leading characters matched.
// A plain === returns as soon as it hits a differing byte, so the time it takes
// correlates with how much of a guess was correct - which is exactly the signal
// an attacker iterating on a forged session signature would measure.
// timingSafeEqual requires equal-length buffers and throws otherwise, so the
// length check is done first (length is not secret here: these are all
// fixed-width hex digests or 6-digit codes).
function safeCompare(a, b) {
  const bufA = Buffer.from(String(a), 'utf8');
  const bufB = Buffer.from(String(b), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

// Hash password using Scrypt
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

// Verify password using Scrypt
function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, hash] = storedHash.split(':');
  const checkHash = crypto.scryptSync(password, salt, 64).toString('hex');
  return safeCompare(hash, checkHash);
}

// Generate signed session token
function generateSignedToken(username) {
  const currentConfig = getConfig();
  const expires = Date.now() + 30 * 24 * 60 * 60 * 1000; // 30 days
  const payload = JSON.stringify({ username, expires });
  const signature = crypto.createHmac('sha256', currentConfig.sessionSecret).update(payload).digest('hex');
  return Buffer.from(payload).toString('base64') + '.' + signature;
}

// Verify and decode signed session token
function verifyToken(token) {
  if (!token) return null;
  try {
    const currentConfig = getConfig();
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [payloadBase64, signature] = parts;
    const payloadStr = Buffer.from(payloadBase64, 'base64').toString('utf8');
    const expectedSignature = crypto.createHmac('sha256', currentConfig.sessionSecret).update(payloadStr).digest('hex');
    if (!safeCompare(signature, expectedSignature)) return null;
    
    const payload = JSON.parse(payloadStr);
    if (Date.now() > payload.expires) return null;
    return payload.username;
  } catch (err) {
    return null;
  }
}

// Decode base32 string to Buffer
function base32Decode(base32) {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const cleaned = trimTrailing(base32.toUpperCase(), '=');
  let val = 0;
  let count = 0;
  const bytes = [];
  
  for (let i = 0; i < cleaned.length; i++) {
    const idx = alphabet.indexOf(cleaned[i]);
    if (idx === -1) throw new Error('Invalid base32 character');
    val = (val << 5) | idx;
    count += 5;
    if (count >= 8) {
      bytes.push((val >>> (count - 8)) & 255);
      count -= 8;
    }
  }
  return Buffer.from(bytes);
}

// Verify TOTP 6-digit code
function verifyTOTP(token, secret, window = 1) {
  return matchTOTP(token, secret, window) !== -1;
}

// Returns the 30-second time step a valid code belongs to, or -1.
function matchTOTP(token, secret, window = 1) {
  try {
    const key = base32Decode(secret);
    const epoch = Math.floor(Date.now() / 1000);
    const counter = Math.floor(epoch / 30);
    
    for (let i = -window; i <= window; i++) {
      const cVal = counter + i;
      const buffer = Buffer.alloc(8);
      buffer.writeUInt32BE(0, 0);
      buffer.writeUInt32BE(cVal, 4);
      
      const hmac = crypto.createHmac('sha1', key).update(buffer).digest();
      const offset = hmac[hmac.length - 1] & 0xf;
      const codeVal = ((hmac[offset] & 0x7f) << 24) |
                      ((hmac[offset + 1] & 0xff) << 16) |
                      ((hmac[offset + 2] & 0xff) << 8) |
                      (hmac[offset + 3] & 0xff);
      
      const digits = 6;
      const mod = Math.pow(10, digits);
      const otp = String(codeVal % mod).padStart(digits, '0');
      
      if (safeCompare(otp, token)) {
        return cVal;
      }
    }
  } catch (err) {
    console.error('Error verifying TOTP:', err);
  }
  return -1;
}

// The time step of the last code used to sign in. A code stays valid for about
// 90 seconds (the window above), so without this a code read over someone's
// shoulder or out of a proxy log could be used a second time. In memory only:
// a restart forgets it, which at worst re-opens that one 90-second window.
let lastUsedTotpStep = -1;

// Parse single cookie value from Cookie header
function parseCookie(cookieHeader, name) {
  const list = {};
  if (cookieHeader) {
    cookieHeader.split(';').forEach(cookie => {
      const parts = cookie.split('=');
      list[parts.shift().trim()] = decodeURIComponent(parts.join('='));
    });
  }
  return list[name];
}

// Read history helper
function getHistory() {
  try {
    const data = fs.readFileSync(HISTORY_FILE, 'utf8');
    return JSON.parse(data);
  } catch (err) {
    console.error('Error reading history file:', err);
    return [];
  }
}

// Calculate average speed of actual transfers over user-configured days (default 7)
function getAverageSpeed30Days(workflow) {
  const history = getHistory();
  const currentConfig = getConfig();
  const days = parseInt(currentConfig.averageSpeedDays, 10) || 7;
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - days);
  
  // Filter for actual transfers within 30 days
  const activeRuns = history.filter(run => {
    const isMatchingWorkflow = workflow === 'push' ? run.workflow === 'push' : (run.workflow === 'pull' || !run.workflow);
    return run.bytesTransferred > 0 && new Date(run.timestamp) >= thirtyDaysAgo && isMatchingWorkflow;
  });
  
  if (activeRuns.length === 0) {
    return { speedMbps: 0, speedMBs: 0 };
  }
  
  const sumMbps = activeRuns.reduce((sum, run) => sum + (run.speedMbps || 0), 0);
  const sumMBs = activeRuns.reduce((sum, run) => sum + (run.speedMBs || 0), 0);
  
  return {
    speedMbps: parseFloat((sumMbps / activeRuns.length).toFixed(2)),
    speedMBs: parseFloat((sumMBs / activeRuns.length).toFixed(2))
  };
}

// Append log helper
function appendLog(workflow, text) {
  const logFile = workflow === 'push' ? PUSH_LOG_FILE : PULL_LOG_FILE;
  try {
    fs.appendFileSync(logFile, text);
  } catch (err) {
    console.error(`Error appending to ${workflow} log file:`, err);
  }
}

// Broadcast helper for WS clients
function broadcast(data) {
  const message = typeof data === 'string' ? data : JSON.stringify(data);
  wss.clients.forEach(client => {
    if (client.readyState === WebSocket.OPEN) {
      client.send(message);
    }
  });
}

// Returns [rootPid, ...allDescendantPids] by walking /proc directly (no
// dependency on `ps` being installed, or on its output format — Alpine's
// busybox `ps` doesn't support the GNU -eo syntax that GNU/procps does).
// This is necessary because `script` (the pty wrapper we spawn lftp inside)
// starts its child in a NEW session/process group rather than its own, so
// signaling just `activeProcess`'s pid/group misses lftp and its ssh workers
// entirely — the actual transfer would keep running right through a "pause".
function getDescendantPids(rootPid) {
  const childrenOf = {};
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch (e) {
    return [rootPid];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch (e) {
      continue; // process exited between readdir and read
    }
    // comm (2nd field) can contain spaces/parens, so split after the last ')'
    const closeParen = stat.lastIndexOf(')');
    const rest = stat.slice(closeParen + 2).split(' ');
    const ppid = parseInt(rest[1], 10);
    const pid = parseInt(entry, 10);
    if (!childrenOf[ppid]) childrenOf[ppid] = [];
    childrenOf[ppid].push(pid);
  }
  const result = [];
  const stack = [rootPid];
  while (stack.length) {
    const pid = stack.pop();
    result.push(pid);
    (childrenOf[pid] || []).forEach(c => stack.push(c));
  }
  return result;
}

function signalTree(pids, signal) {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch (e) {
      // Process already gone — fine.
    }
  }
}

// Resumes a paused sync process tree. `script` (the pty wrapper) mirrors its
// child's stop/continue state for correct terminal job-control semantics, and
// was observed in testing to occasionally re-enter a stopped state right after
// being continued (a brief self-correction as it notices its child's state
// changing) — sending SIGCONT a second time shortly after reliably settles it
// so log/progress output resumes flowing rather than appearing to hang.
function resumeSyncProcessTree(rootPid) {
  const tree = getDescendantPids(rootPid);
  signalTree(tree, 'SIGCONT');
  setTimeout(() => signalTree(tree, 'SIGCONT'), 300);
}

// Terminates the active sync process tree (script + lftp + any ssh children).
// If currently paused, the tree is continued first since a stopped process
// won't act on SIGTERM until resumed. SIGKILL follows after a grace period
// if it hasn't exited (SIGKILL always takes effect, even while stopped).
function killSyncProcessTree(state, workflow) {
  const proc = state.activeProcess;
  if (!proc || !proc.pid) return;
  // Only the user-facing stop endpoint calls this, so a kill here always means
  // a deliberate abort. The close handler needs to know that: `script` exits 0
  // when SIGTERM'd mid-run, which would otherwise be reported as a clean
  // "Completed successfully" - and an abort is neither a success worth
  // notifying about nor a remote-host failure worth starting a cooldown for.
  state.abortedByUser = true;
  // Include anything of this workflow's that has left the tree (a lftp that
  // moved itself to the background, an ssh handed to PID 1).
  const tree = [...new Set([
    ...getDescendantPids(proc.pid),
    ...runProcesses(workflow, readProcTable()).map(p => p.pid)
  ])];
  if (state.status === 'paused') {
    signalTree(tree, 'SIGCONT');
  }
  signalTree(tree, 'SIGTERM');
  setTimeout(() => {
    if (state.activeProcess === proc) {
      signalTree(tree, 'SIGKILL');
    }
  }, 5000);
}

// --- Run guard: one sync per workflow, a wall-clock limit, wedge detection ---
//
// A push or pull counts as running for as long as ANY process it started is
// alive - not just until `script` exits. lftp can move itself to the
// background and let `script` exit 0, and a timed-out pre-check can leave an
// ssh behind that no signal reaches (a process stuck in uninterruptible I/O,
// state D, ignores even SIGKILL). Releasing the lock on `script`'s exit is how
// a hung storage pool turned into 22 piled-up runs in two hours. Ticks that
// find the previous run alive are skipped; nothing is ever killed to make
// room for a new run.
//
// A run that outlives SYNC_MAX_RUNTIME_MINUTES is stopped (SIGTERM, then
// SIGKILL). If something still survives SIGKILL in state D, the workflow is
// marked wedged: scheduled and watcher-triggered syncs stop, the dashboard
// shows a red banner and a notification goes out. It clears on its own once
// that process is gone, or by Reset on the dashboard.
const SYNC_MAX_RUNTIME_MINUTES = (() => {
  const v = parseFloat(process.env.SYNC_MAX_RUNTIME_MINUTES);
  return Number.isFinite(v) && v >= 0 ? v : 240;
})();
const SYNC_MAX_RUNTIME_MS = SYNC_MAX_RUNTIME_MINUTES * 60 * 1000;
const RUN_GUARD_INTERVAL_MS = 5000;
const RUN_KILL_GRACE_MS = 15000;   // SIGTERM -> SIGKILL
const RUN_WEDGE_GRACE_MS = 30000;  // SIGKILL -> anything left in state D is wedged

function syncStateFor(workflow) {
  return workflow === 'push' ? pushState : pullState;
}

function newRunGuard() {
  return {
    tracked: new Map(),   // pid -> start time of every process seen in a run
    ignored: new Set(),   // `${pid}:${start}` released by a manual reset
    live: [],
    runStartedAt: null,
    lastTickAt: null,
    overdue: false,
    killStage: null,
    killAt: 0,
    skipLogged: false,
    wedged: null
  };
}
const runGuard = { push: newRunGuard(), pull: newRunGuard() };

// One pass over /proc/<pid>/stat. Only `stat` is read: unlike cmdline or
// environ it never waits on the target's memory lock, so it returns even for
// a process stuck in D state.
function readProcTable() {
  const table = new Map();
  let entries;
  try {
    entries = fs.readdirSync('/proc');
  } catch (e) {
    return table;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    let stat;
    try {
      stat = fs.readFileSync(`/proc/${entry}/stat`, 'utf8');
    } catch (e) {
      continue;
    }
    const open = stat.indexOf('(');
    const close = stat.lastIndexOf(')');
    const fields = stat.slice(close + 2).split(' ');
    const pid = parseInt(entry, 10);
    table.set(pid, {
      pid,
      comm: stat.slice(open + 1, close),
      state: fields[0],
      ppid: parseInt(fields[1], 10),
      start: fields[19]
    });
  }
  return table;
}

const procKey = (p) => `${p.pid}:${p.start}`;

// Every live process belonging to a workflow's sync: the tagged lftp/ssh
// processes, the running `script` wrapper, anything seen in this run before,
// and all of their descendants.
function runProcesses(workflow, table) {
  const g = runGuard[workflow];
  const st = syncStateFor(workflow);
  const childrenOf = new Map();
  for (const p of table.values()) {
    if (!childrenOf.has(p.ppid)) childrenOf.set(p.ppid, []);
    childrenOf.get(p.ppid).push(p.pid);
  }
  const roots = [];
  for (const p of table.values()) {
    if (p.comm === `lftp-${workflow}` || p.comm === `ssh-${workflow}`) roots.push(p.pid);
  }
  if (st.activeProcess && st.activeProcess.pid) roots.push(st.activeProcess.pid);
  for (const [pid, start] of g.tracked) {
    const p = table.get(pid);
    if (p && p.start === start) roots.push(pid);
    else g.tracked.delete(pid);
  }
  const seen = new Map();
  const stack = roots.slice();
  while (stack.length) {
    const pid = stack.pop();
    if (seen.has(pid) || pid === process.pid || pid <= 1) continue;
    const p = table.get(pid);
    if (!p) continue;
    seen.set(pid, p);
    (childrenOf.get(pid) || []).forEach(c => stack.push(c));
  }
  const live = [];
  for (const p of seen.values()) {
    if (p.state === 'Z') continue; // already dead, only waiting to be reaped
    if (g.ignored.has(procKey(p))) continue;
    g.tracked.set(p.pid, p.start);
    live.push(p);
  }
  return live;
}

function describeProcs(procs) {
  const shown = procs.slice(0, 4).map(p => `${p.comm} ${p.pid} (${p.state})`).join(', ');
  return procs.length > 4 ? `${shown} and ${procs.length - 4} more` : shown;
}

function signalProcs(procs, signal) {
  signalTree(procs.map(p => p.pid), signal);
}

function anySyncWedged() {
  return SYNC_WORKFLOWS.some(wf => runGuard[wf].wedged);
}

function workflowLabel(workflow) {
  return workflow === 'push' ? 'Push' : 'Pull';
}

function guardLog(workflow, text) {
  const msg = `${text}\n`;
  console.log(text);
  appendLog(workflow, msg);
  broadcast({ type: 'log', workflow, textRaw: msg, textClean: msg });
}

// Why a new run of `workflow` must not start right now, or null if it may.
function syncBlockReason(workflow) {
  const g = runGuard[workflow];
  if (g.wedged) {
    return `${workflowLabel(workflow)} sync is wedged (${g.wedged.detail}). It resumes once that process is gone, or after Reset on the dashboard.`;
  }
  const live = runProcesses(workflow, readProcTable());
  if (live.length) {
    return `Previous ${workflow} sync is still running (${describeProcs(live)}), skipping.`;
  }
  return null;
}

// Logs a skipped start. The workflow log gets the first one of each episode;
// the container log gets them all.
function noteSkippedRun(workflow, reason) {
  const g = runGuard[workflow];
  if (g.skipLogged) {
    console.log(`[RunGuard] ${reason}`);
    return;
  }
  g.skipLogged = true;
  guardLog(workflow, `[RunGuard] ${reason}`);
}

function markRunStarted(workflow) {
  const g = runGuard[workflow];
  g.runStartedAt = Date.now();
  g.lastTickAt = g.runStartedAt;
  g.overdue = false;
  g.killStage = null;
}

// If the `script` wrapper has exited but a stuck grandchild still holds its
// output pipe open, Node never fires 'close' and the run would stay "running"
// forever. Closing our end lets the normal completion path run.
function releaseExitedWrapper(workflow) {
  const proc = syncStateFor(workflow).activeProcess;
  if (!proc || (proc.exitCode === null && proc.signalCode === null)) return;
  for (const stream of [proc.stdin, proc.stdout, proc.stderr]) {
    if (stream && !stream.destroyed) stream.destroy();
  }
}

function markWedged(workflow, live, stuck) {
  const g = runGuard[workflow];
  releaseExitedWrapper(workflow);
  g.wedged = { since: new Date().toISOString(), detail: describeProcs(stuck) };
  const detail = `${describeProcs(stuck)} survived SIGKILL and is stuck in uninterruptible I/O (state D). That usually means the storage under it is hung. Scheduled and watcher-triggered syncs are halted until it is gone or you press Reset on the dashboard.`;
  guardLog(workflow, `[Watchdog] ${workflowLabel(workflow)} sync is WEDGED: ${detail}`);
  stopPushWatcher();
  dispatchNotification('syncStuck', { workflow, error: `Sync is wedged: ${detail}` });
}

function clearWedged(workflow, how) {
  const g = runGuard[workflow];
  if (!g.wedged) return;
  g.wedged = null;
  guardLog(workflow, `[Watchdog] ${workflowLabel(workflow)} sync is no longer wedged (${how}). Automatic syncs resume.`);
  dispatchNotification('syncStuck', { workflow, error: `No longer wedged (${how}). Automatic syncs resume.` });
  if (!anySyncWedged()) setupPushWatcher();
}

// The red banner and the health check both read this.
function runGuardSnapshot() {
  const out = { maxRuntimeMinutes: SYNC_MAX_RUNTIME_MINUTES };
  for (const wf of SYNC_WORKFLOWS) {
    const g = runGuard[wf];
    const leftover = syncStateFor(wf).isSyncing ? [] : g.live;
    out[wf] = {
      wedged: g.wedged,
      overdue: g.overdue,
      leftover: leftover.length ? describeProcs(leftover) : null
    };
  }
  return out;
}

let lastRunGuardBroadcast = '';
let healthState = { healthy: true, reasons: [] };

function updateHealth(table) {
  const reasons = [];
  for (const wf of SYNC_WORKFLOWS) {
    const g = runGuard[wf];
    if (g.wedged) reasons.push(`${wf} sync is wedged: ${g.wedged.detail}`);
    else if (g.overdue) reasons.push(`${wf} sync has run longer than ${SYNC_MAX_RUNTIME_MINUTES} minutes`);
    // A sync is one lftp. More than one of a kind means runs are piling up;
    // its ssh processes outliving every lftp means they are stuck.
    let lftps = 0;
    let sshs = 0;
    for (const p of table.values()) {
      if (p.state === 'Z') continue;
      if (p.comm === `lftp-${wf}`) lftps++;
      else if (p.comm === `ssh-${wf}`) sshs++;
    }
    if (lftps > 1) reasons.push(`${lftps} ${wf} lftp processes are alive (expected at most 1)`);
    if (lftps === 0 && sshs > 0) reasons.push(`${sshs} ${wf} ssh processes are alive with no lftp left`);
  }
  healthState = { healthy: reasons.length === 0, reasons };
}

function runGuardTick() {
  const table = readProcTable();
  const now = Date.now();
  for (const wf of SYNC_WORKFLOWS) {
    const g = runGuard[wf];
    const st = syncStateFor(wf);

    for (const key of g.ignored) {
      const [pid, start] = key.split(':');
      const p = table.get(parseInt(pid, 10));
      if (!p || p.start !== start || p.state === 'Z') g.ignored.delete(key);
    }

    const live = runProcesses(wf, table);
    g.live = live;

    if (!st.isSyncing && live.length === 0) {
      if (g.wedged) clearWedged(wf, 'the stuck process has exited');
      g.runStartedAt = null;
      g.overdue = false;
      g.killStage = null;
      g.skipLogged = false;
      continue;
    }

    if (!g.runStartedAt) g.runStartedAt = now;
    // Time spent paused by the user doesn't count against the limit.
    if (st.status === 'paused' && g.lastTickAt) g.runStartedAt += now - g.lastTickAt;
    g.lastTickAt = now;

    if (g.wedged || SYNC_MAX_RUNTIME_MS === 0 || st.status === 'paused') continue;
    if (now - g.runStartedAt < SYNC_MAX_RUNTIME_MS) continue;
    g.overdue = true;

    if (!g.killStage) {
      const detail = `has been running for over ${SYNC_MAX_RUNTIME_MINUTES} minutes (SYNC_MAX_RUNTIME_MINUTES); stopping it.`;
      guardLog(wf, `[Watchdog] ${workflowLabel(wf)} sync ${detail}`);
      dispatchNotification('syncStuck', { workflow: wf, error: `Sync ${detail}` });
      if (st.activeProcess) {
        st.abortedByUser = true;
        st.timedOut = true;
      }
      signalProcs(live, 'SIGCONT');
      signalProcs(live, 'SIGTERM');
      g.killStage = 'term';
      g.killAt = now;
    } else if (g.killStage === 'term' && now - g.killAt >= RUN_KILL_GRACE_MS) {
      guardLog(wf, `[Watchdog] ${workflowLabel(wf)} sync ignored SIGTERM; sending SIGKILL to ${describeProcs(live)}.`);
      signalProcs(live, 'SIGKILL');
      g.killStage = 'kill';
      g.killAt = now;
    } else if (g.killStage === 'kill' && now - g.killAt >= RUN_WEDGE_GRACE_MS) {
      const stuck = live.filter(p => p.state === 'D');
      if (stuck.length) {
        markWedged(wf, live, stuck);
      } else {
        signalProcs(live, 'SIGKILL');
        g.killAt = now;
      }
    }
  }

  persistKnownHostsIfChanged();
  updateHealth(table);

  const snapshot = runGuardSnapshot();
  const serialized = JSON.stringify(snapshot);
  if (serialized !== lastRunGuardBroadcast) {
    lastRunGuardBroadcast = serialized;
    broadcast({ type: 'run_guard', guard: snapshot });
  }
}

setInterval(runGuardTick, RUN_GUARD_INTERVAL_MS);

// Manual reset from the dashboard: stop waiting for whatever is alive now.
// Those processes are left alone (nothing can kill a D-state process) and are
// just no longer counted; anything a new run starts is watched as usual.
function resetRunGuard(workflow) {
  const g = runGuard[workflow];
  for (const p of runProcesses(workflow, readProcTable())) {
    if (syncStateFor(workflow).activeProcess && p.pid === syncStateFor(workflow).activeProcess.pid) continue;
    g.ignored.add(procKey(p));
    g.tracked.delete(p.pid);
  }
  g.runStartedAt = null;
  g.overdue = false;
  g.killStage = null;
  g.skipLogged = false;
  releaseExitedWrapper(workflow);
  if (g.wedged) {
    clearWedged(workflow, 'reset from the dashboard');
  } else {
    guardLog(workflow, `[RunGuard] ${workflowLabel(workflow)} run lock reset from the dashboard.`);
  }
  runGuardTick();
}

// Trim log helper
function trimLogFile(workflow, maxLines = 5000) {
  const logFile = workflow === 'push' ? PUSH_LOG_FILE : PULL_LOG_FILE;
  try {
    if (!fs.existsSync(logFile)) return;
    const data = fs.readFileSync(logFile, 'utf8');
    const lines = data.split('\n');
    if (lines.length > maxLines) {
      const keepLinesCount = maxLines - 500;
      const keptLines = lines.slice(-keepLinesCount);
      const header = `--- Log trimmed at ${new Date().toISOString().replace('T', ' ').substring(0, 19)} (kept last ${keepLinesCount} lines) ---`;
      fs.writeFileSync(logFile, [header, ...keptLines].join('\n'));
      broadcast(JSON.stringify({ type: 'log', workflow, textRaw: `\n${header}\n`, textClean: `\n${header}\n` }));
    }
  } catch (err) {
    console.error(`Error trimming ${workflow} log file:`, err);
  }
}

// Parse speed stats from lftp logs
function parseLftpOutput(output) {
  const regex = /(\d+)\s+bytes\s+transferred\s+in\s+([\d.]+)\s+seconds?/gi;
  let match;
  let totalBytes = 0;
  let totalSeconds = 0;
  
  while ((match = regex.exec(output)) !== null) {
    totalBytes += parseInt(match[1], 10);
    let secs = parseFloat(match[2]);
    if (secs === 0) secs = 1;
    totalSeconds += secs;
  }
  
  if (totalBytes > 0) {
    const mbps = (totalBytes * 8) / (totalSeconds * 1000000);
    const mb_s = totalBytes / (totalSeconds * 1000000);
    const mib_s = totalBytes / (totalSeconds * 1048576);
    return {
      totalBytes,
      totalSeconds,
      speedMbps: parseFloat(mbps.toFixed(2)),
      speedMBs: parseFloat(mb_s.toFixed(2)),
      speedMiBs: parseFloat(mib_s.toFixed(2))
    };
  }
  return null;
}

// Counts files lftp's `mirror` reports as actually moved in its end-of-run
// summary ("New: 2 files, 0 symlinks" / "Modified: 1 file").
//
// This exists because parseLftpOutput() above can only see transfers that
// produced lftp's "N bytes transferred in S seconds" accounting line, and lftp
// simply doesn't emit that line for small/fast files. A run that successfully
// moved a handful of text files would otherwise be indistinguishable from one
// that moved nothing: no history record, no speed stat, and — the reason this
// was found — no syncSuccess notification, since every one of those is gated
// on the same hasTransfer flag.
//
// Callers must still gate on dry-run separately: `mirror --dry-run` prints the
// same summary describing what it *would* have done.
// When `quit` runs while any transfer job is still alive, lftp prints this and
// forks itself into the background to finish the work. The parent then exits 0
// while the real transfer carries on in a process we no longer own — so a close
// handler that trusts the exit code reports success for a run it stopped
// watching, at whatever percentage it happened to reach.
//
// Every transfer script now runs `wait all` before `quit`, which should stop
// this happening at all. This is the backstop: if a detach ever does occur, the
// run must not be reported as a success, because we genuinely do not know how it
// ended. Same family as the `script`-exits-0-on-SIGTERM trap.
const LFTP_DETACH_MARKER = /Moving to background to complete transfers/i;

function detachedToBackground(output) {
  return LFTP_DETACH_MARKER.test(output || '');
}

function countMirroredFiles(output) {
  let count = 0;
  const regex = /^\s*(?:New|Modified):\s+(\d+)\s+files?\b/gim;
  let match;
  while ((match = regex.exec(output)) !== null) {
    count += parseInt(match[1], 10);
  }
  return count;
}

// Extract current speed in real-time from chunks of console output
function extractCurrentSpeed(chunk) {
  // Matches speed indicators in lftp stdout/stderr progress output (e.g. "4.54 MiB/s", "12.3M/s", "120 B/s")
  const regex = /(\d+(?:\.\d+)?)\s*([BKMGTbkmgt])(i?B)?\/s/g;
  let match;
  let lastSpeedMbps = null;
  
  while ((match = regex.exec(chunk)) !== null) {
    const val = parseFloat(match[1]);
    const unit = match[2].toUpperCase();
    
    let bytesPerSecond = val;
    if (unit === 'K') bytesPerSecond = val * 1024;
    else if (unit === 'M') bytesPerSecond = val * 1024 * 1024;
    else if (unit === 'G') bytesPerSecond = val * 1024 * 1024 * 1024;
    else if (unit === 'T') bytesPerSecond = val * 1024 * 1024 * 1024 * 1024;
    
    const mbps = (bytesPerSecond * 8) / 1000000;
    lastSpeedMbps = parseFloat(mbps.toFixed(2));
  }
  return lastSpeedMbps;
}

function validatePushConfig(config) {
  if (!config.host || !config.host.trim()) {
    return { valid: false, error: 'Remote Host is required for transfer.' };
  }
  if (!config.login || !config.login.trim()) {
    return { valid: false, error: 'Login username is required for transfer.' };
  }
  if (!config.localPushDir || !config.localPushDir.trim()) {
    return { valid: false, error: 'Local Push Folder is required for Push workflow.' };
  }
  if (!config.remotePullDir || !config.remotePullDir.trim()) {
    return { valid: false, error: 'Remote Pull Folder is required for Push workflow.' };
  }
  return { valid: true };
}

function validatePullConfig(config) {
  if (!config.host || !config.host.trim()) {
    return { valid: false, error: 'Remote Host is required for transfer.' };
  }
  if (!config.login || !config.login.trim()) {
    return { valid: false, error: 'Login username is required for transfer.' };
  }
  if (!config.remotePushDir || !config.remotePushDir.trim()) {
    return { valid: false, error: 'Remote Push Folder is required for Pull workflow.' };
  }
  if (!config.localPullDir || !config.localPullDir.trim()) {
    return { valid: false, error: 'Local Pull Folder is required for Pull workflow.' };
  }
  return { valid: true };
}

function isThrottleActive(config) {
  if (!config.throttleEnabled) return false;

  const now = new Date();
  const currentDay = now.getDay();

  const enabledDays = (config.throttleScheduleDays || []).map(d => parseInt(d, 10));
  if (enabledDays.length > 0 && !enabledDays.includes(currentDay)) {
    return false;
  }

  const startParts = (config.throttleScheduleStart || '09:00').split(':');
  const endParts = (config.throttleScheduleEnd || '17:00').split(':');

  const startHour = parseInt(startParts[0], 10);
  const startMin = parseInt(startParts[1], 10);
  const endHour = parseInt(endParts[0], 10);
  const endMin = parseInt(endParts[1], 10);

  const startMinutes = startHour * 60 + startMin;
  const endMinutes = endHour * 60 + endMin;

  const currentMinutes = now.getHours() * 60 + now.getMinutes();

  if (startMinutes <= endMinutes) {
    return currentMinutes >= startMinutes && currentMinutes <= endMinutes;
  } else {
    return currentMinutes >= startMinutes || currentMinutes <= endMinutes;
  }
}

// `attempt` is only ever non-zero when handleSyncSpawnFailure re-enters after a
// transient spawn failure; every ordinary caller (cron, watcher, API) omits it.
function runPushSync(attempt = 0) {
  if (pushState.isSyncing) {
    console.log('[Push] Sync already in progress. Skipping...');
    return;
  }
  const blocked = syncBlockReason('push');
  if (blocked) {
    noteSkippedRun('push', blocked);
    return;
  }
  pushState.spawnFailed = false;

  const config = getActiveConfig();
  const validation = validatePushConfig(config);
  if (!validation.valid) {
    const errorMsg = `\n[Validation Error] Push Sync failed to start: ${validation.error}\n`;
    console.error(validation.error);
    appendLog('push', errorMsg);
    broadcast({ type: 'log', workflow: 'push', textRaw: errorMsg, textClean: errorMsg });
    pushState.lastCompleted = {
      timestamp: new Date().toISOString(),
      status: 'failed (validation error)'
    };
    broadcast({
      type: 'status',
      push: {
        isSyncing: pushState.isSyncing,
        status: pushState.status,
        pausedAt: pushState.pausedAt,
        startTime: pushState.startTime,
        lastCompleted: pushState.lastCompleted
      },
      pull: {
        isSyncing: pullState.isSyncing,
        status: pullState.status,
        pausedAt: pullState.pausedAt,
        startTime: pullState.startTime,
        lastCompleted: pullState.lastCompleted
      }
    });
    return;
  }

  pushState.isSyncing = true;
  pushState.status = 'running';
  pushState.pausedAt = null;
  pushState.startTime = new Date();
  markRunStarted('push');
  if (useNetworkStats) {
    pushState.startBytes = getNetworkBytes().txBytes;
  }
  startSpeedTicker();
  broadcast({
    type: 'status',
    push: {
      isSyncing: pushState.isSyncing,
      status: pushState.status,
      pausedAt: pushState.pausedAt,
      startTime: pushState.startTime,
      lastCompleted: pushState.lastCompleted
    },
    pull: {
      isSyncing: pullState.isSyncing,
      status: pullState.status,
      pausedAt: pullState.pausedAt,
      startTime: pullState.startTime,
      lastCompleted: pullState.lastCompleted
    }
  });

  const startMsg = `\n=============================================\nPush Sync started manually at: ${pushState.startTime.toLocaleString()}\n=============================================\n`;
  appendLog('push', startMsg);
  broadcast({ type: 'log', workflow: 'push', textRaw: startMsg, textClean: startMsg });

  if (!config.syncDryRun) normalizeLocalModesSync(config.localPushDir || '/local-push', 'push');
  const args = lftpPtyArgsFor('push');
  lastSyncSpawnAt.push = Date.now();
  pushState.activeProcess = spawn('script', args, { detached: true });
  let processBuffer = '';
  let pushStdoutRemainder = '';
  let pushStderrRemainder = '';


  pushState.activeProcess.on('error', (err) => {
    console.error('Failed to start push sync process:', err);
    handleSyncSpawnFailure('push', pushState, err, runPushSync, attempt);
  });

  const host = sanitizeLftpHost(config.host);
  const port = parseInt(config.port, 10) || 22;
  const login = escapeLftpArg(config.login);
  const hasKey = hasSshKey();
  const pass = config.pass ? escapeLftpArg(config.pass) : (hasKey ? 'dummy' : '');
  const minchunk = parseInt(config.minchunk, 10) || 1;
  const nsegment = parseInt(config.nsegment, 10) || 16;
  const nfile = parseInt(config.nfile, 10) || 2;

  let lftpCommands = '';
  if (hasKey) {
    lftpCommands += `set sftp:connect-program "${sshBinFor('push')} -a -x ${LFTP_SSH_TRANSFER_OPTS} -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=30 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i ${SSH_KEY_PATH}"\n`;
  }
  
  lftpCommands += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"
set cmd:interactive yes
set cmd:show-status yes
set cmd:status-interval 1s
set ftp:list-options -a
set sftp:auto-confirm yes
set pget:min-chunk-size ${minchunk}M
${LFTP_SFTP_TRANSFER_SETTINGS}
set pget:default-n ${nsegment}
set mirror:use-pget-n ${nsegment}
set mirror:parallel-transfer-count ${nfile}
set mirror:parallel-directories yes
set xfer:use-temp-file yes
set xfer:temp-file-name *.lftp
set net:timeout 30
set net:max-retries 3
set net:reconnect-interval-base 10
set net:reconnect-interval-max 10
`;

  if (isThrottleActive(config)) {
    const downLimitBytes = parseInt(config.throttleDownloadLimit, 10) === 0 ? 0 : (parseInt(config.throttleDownloadLimit, 10) || 1024) * 1024;
    const upLimitBytes = parseInt(config.throttleUploadLimit, 10) === 0 ? 0 : (parseInt(config.throttleUploadLimit, 10) || 512) * 1024;
    lftpCommands += `set net:limit-total-rate ${downLimitBytes}:${upLimitBytes}\n`;
    lftpCommands += `set net:limit-rate ${downLimitBytes}:${upLimitBytes}\n`;
    
    const limitMsg = `[Throttle] Bandwidth limits active: Download ${config.throttleDownloadLimit} KB/s, Upload ${config.throttleUploadLimit} KB/s\n`;
    appendLog('push', limitMsg);
    broadcast({ type: 'log', workflow: 'push', textRaw: limitMsg, textClean: limitMsg });
  }

  const localPush = config.localPushDir || '/local-push';
  const remotePull = config.remotePullDir || '/remote-pull';
  const pushSrc = localPush.endsWith('/') ? localPush : `${localPush}/`;
  const escapedPushSrc = escapeLftpArg(pushSrc);
  const escapedRemotePull = escapeLftpArg(remotePull);

  let mirrorFlags = '-R -c -v --Remove-source-files';
  if (config.syncDelete) {
    mirrorFlags += ' --delete';
  }
  if (config.syncDryRun) {
    mirrorFlags += ' --dry-run';
  }
  if (config.syncIgnoreTime) {
    mirrorFlags += ' --ignore-time';
  }
  if (config.syncOnlyMissing) {
    mirrorFlags += ' --only-missing';
  }

  if (config.excludePatterns) {
    const excludes = config.excludePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean);
    excludes.forEach(pat => {
      mirrorFlags += ` -X "${pat}"`;
    });
  }
  if (config.includePatterns) {
    const includes = config.includePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean);
    includes.forEach(pat => {
      mirrorFlags += ` -I "${pat}"`;
    });
  }

  // Read before the run: with --Remove-source-files the local items are gone afterwards.
  const pushChmodLines = config.syncDryRun ? '' : remoteModeCommands(localPush, remotePull);
  lftpCommands += `
mkdir -f "${escapedRemotePull}"
mirror ${mirrorFlags} "${escapedPushSrc}" "${escapedRemotePull}"
${config.syncDryRun ? '' : pushChmodLines}wait all
quit
`;

  const logLevel = config.logLevel || 2;
  if (logLevel === 3) {
    const maskedCommands = maskSecrets(lftpCommands, [pass]);
    const dbgMsg = `\n[DEBUG] Executing LFTP script:\n-------------------------------------\n${maskedCommands}\n-------------------------------------\n`;
    appendLog('push', dbgMsg);
    broadcast({ type: 'log', workflow: 'push', textRaw: dbgMsg, textClean: dbgMsg });
  }

  if (pushState.activeProcess.stdin) {
    pushState.activeProcess.stdin.on('error', (err) => {
      console.error('push activeProcess.stdin error:', err);
    });
    try {
      sendLftpScriptToPty(pushState.activeProcess, lftpCommands);
    } catch (e) {
      console.error('Error writing to push activeProcess.stdin:', e);
    }
  }

  if (pushState.activeProcess.stdout) {
    pushState.activeProcess.stdout.on('error', (err) => {
      console.error('push activeProcess.stdout error:', err);
    });
    pushState.activeProcess.stdout.on('data', (data) => {
      const text = data.toString();
      processBuffer += text;

      const masked = maskSecrets(text, [pass]);
      appendLog('push', masked);
      const cleaned = filterLogText(masked, 1);
      broadcast({ type: 'log', workflow: 'push', textRaw: masked, textClean: cleaned || '' });

      if (!useNetworkStats) {
        const currentSpeed = extractCurrentSpeed(text);
        if (currentSpeed !== null) {
          broadcast({ type: 'current_speed', workflow: 'push', speedMbps: currentSpeed });
        }
      }

      const lines = (pushStdoutRemainder + text).split(/[\r\n]+/);
      pushStdoutRemainder = lines.pop();
      for (const line of lines) {
        const progress = parseProgressLine(line);
        if (progress) {
          updateActiveTransfer('push', progress);
        }
      }
    });
  }

  if (pushState.activeProcess.stderr) {
    pushState.activeProcess.stderr.on('error', (err) => {
      console.error('push activeProcess.stderr error:', err);
    });
    pushState.activeProcess.stderr.on('data', (data) => {
      const text = data.toString();
      processBuffer += text;

      const masked = maskSecrets(text, [pass]);
      appendLog('push', masked);
      const cleaned = filterLogText(masked, 1);
      broadcast({ type: 'log', workflow: 'push', textRaw: masked, textClean: cleaned || '' });

      if (!useNetworkStats) {
        const currentSpeed = extractCurrentSpeed(text);
        if (currentSpeed !== null) {
          broadcast({ type: 'current_speed', workflow: 'push', speedMbps: currentSpeed });
        }
      }

      const lines = (pushStderrRemainder + text).split(/[\r\n]+/);
      pushStderrRemainder = lines.pop();
      for (const line of lines) {
        const progress = parseProgressLine(line);
        if (progress) {
          updateActiveTransfer('push', progress);
        }
      }
    });
  }

  pushState.activeProcess.on('close', (code) => {
    // Node emits 'close' after a failed spawn too, carrying the negative errno
    // as the exit code (-11 for EAGAIN). Without this guard that lands in the
    // generic failure branch below and starts a 30-minute cooldown against a
    // remote host the process never even tried to contact.
    if (pushState.spawnFailed) return;

    const endTime = new Date();
    pushState.isSyncing = false;
    pushState.status = 'idle';
    pushState.pausedAt = null;
    pushState.activeProcess = null;
    stopSpeedTicker();

    let stats = parseLftpOutput(processBuffer);
    const durationMs = endTime - pushState.startTime;
    const durationSec = Math.floor(durationMs / 1000);

    // lftp omits its byte-accounting line for small/fast transfers, so fall
    // back to mirror's own file-count summary before concluding nothing moved.
    const mirroredFiles = countMirroredFiles(processBuffer);
    let hasTransfer = !config.syncDryRun && ((stats && stats.totalBytes > 0) || mirroredFiles > 0);

    if (useNetworkStats && pushState.startBytes !== null) {
      const endBytes = getNetworkBytes().txBytes;
      const totalBytesTransferred = Math.max(0, endBytes - pushState.startBytes);
      const secs = Math.max(1, durationSec);
      if (hasTransfer) {
        stats = {
          totalBytes: totalBytesTransferred,
          totalSeconds: secs,
          speedMbps: parseFloat(((totalBytesTransferred * 8) / (secs * 1000000)).toFixed(2)),
          speedMBs: parseFloat((totalBytesTransferred / (secs * 1000000)).toFixed(2)),
          speedMiBs: parseFloat((totalBytesTransferred / (secs * 1048576)).toFixed(2))
        };
      }
    }

    // hasTransfer can now be true off the file-count fallback alone, with no
    // byte accounting behind it - make sure the stats object every downstream
    // consumer dereferences actually exists.
    if (hasTransfer && !stats) {
      stats = { totalBytes: 0, totalSeconds: Math.max(1, durationSec), speedMbps: 0, speedMBs: 0, speedMiBs: 0 };
    }

    const wasAborted = !!pushState.abortedByUser;
    pushState.abortedByUser = false;
    // Stopped by the run guard's wall-clock limit, which already logged and
    // notified; recorded as a failure rather than a user abort.
    const timedOut = !!pushState.timedOut;
    pushState.timedOut = false;
    // A detach exits 0 while the transfer carries on outside our control, so it
    // must never count as success - see LFTP_DETACH_MARKER.
    const wasDetached = detachedToBackground(processBuffer);
    const isSuccess = !wasAborted && !wasDetached && ((code === 0) || (code === 1 && stats && stats.totalBytes > 0));

    if (wasAborted) {
      // Deliberate user action: not a success to announce, and not a remote-host
      // failure that should trigger the connection cooldown.
      hasTransfer = false;
    } else if (wasDetached) {
      // The remote host is fine - lftp is still talking to it - so no cooldown.
      // Byte totals stop at whatever we last saw, so don't record them as a
      // finished transfer either.
      hasTransfer = false;
      dispatchNotification('syncFailure', { workflow: 'push', error: 'lftp moved the transfer to the background; the sync could not be confirmed as complete.' });
    } else if (isSuccess) {
      clearConnectionCooldown('push');
      if (hasTransfer) {
        dispatchNotification('syncSuccess', { workflow: 'push', bytesTransferred: stats.totalBytes, durationSeconds: durationSec });
      }
    } else {
      startConnectionCooldown('push');
      dispatchNotification('syncFailure', { workflow: 'push', error: `lftp exited with code ${code}` });
    }

    pushState.lastCompleted = {
      timestamp: endTime.toISOString(),
      status: timedOut ? 'failed (timed out)' : wasAborted ? 'aborted' : (isSuccess ? 'success' : 'failed')
    };

    if (hasTransfer) {
      const historyRecord = {
        timestamp: endTime.toISOString(),
        workflow: 'push',
        durationSeconds: durationSec,
        exitCode: code,
        status: isSuccess ? 'success' : 'failed',
        bytesTransferred: stats.totalBytes,
        speedMbps: stats.speedMbps,
        speedMBs: stats.speedMBs
      };

      summaryText = `\n---------------------------------------------\n` +
                    `Push Transfer Summary:\n` +
                    `  Total Transferred: ${(stats.totalBytes / 1000000).toFixed(2)} MB (${(stats.totalBytes / 1048576).toFixed(2)} MiB)\n` +
                    `  Duration: ${stats.totalSeconds} seconds\n` +
                    `  Average Speed: ${stats.speedMbps} Mbps (${stats.speedMBs} MB/s)\n` +
                    `---------------------------------------------\n`;

      const history = getHistory();
      history.unshift(historyRecord);
      if (history.length > 50) history.pop();
      try {
        fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2));
      } catch (err) {
        console.error('Error saving history file:', err);
      }
    } else {
      summaryText = `\n---------------------------------------------\n` +
                    `No files were transferred or speed could not be calculated.\n` +
                    `---------------------------------------------\n`;
    }

    const endMsg = `${summaryText}Push Sync finished at: ${endTime.toLocaleString()} — ${describeSyncOutcome(isSuccess, hasTransfer, code, wasAborted, wasDetached, timedOut)} (Runtime: ${durationSec}s)\n=============================================\n`;
    appendLog('push', endMsg);
    broadcast({ type: 'log', workflow: 'push', textRaw: endMsg, textClean: endMsg });

    trimLogFile('push', config.maxLogLines);

    broadcast({
      type: 'status',
      push: {
        isSyncing: pushState.isSyncing,
        status: pushState.status,
        pausedAt: pushState.pausedAt,
        startTime: null,
        lastCompleted: pushState.lastCompleted
      },
      pull: {
        isSyncing: pullState.isSyncing,
        status: pullState.status,
        pausedAt: pullState.pausedAt,
        startTime: pullState.startTime,
        lastCompleted: pullState.lastCompleted
      }
    });

    const puid = process.env.PUID || '99';
    const pgid = process.env.PGID || '100';

    if (localPush && fs.existsSync(localPush)) {
      const permMsg = `[Permissions] Fixing ownership and permissions in ${localPush}...\n`;
      appendLog('push', permMsg);
      broadcast({ type: 'log', workflow: 'push', textRaw: permMsg, textClean: permMsg });

      fixOwnershipAndPermissions(localPush, puid, pgid, (err) => {
        if (err) {
          const errorMsg = `[Permissions] Error fixing permissions: ${err.message}\n`;
          appendLog('push', errorMsg);
          broadcast({ type: 'log', workflow: 'push', textRaw: errorMsg, textClean: errorMsg });
        } else {
          const successMsg = permissionsSuccessText(puid, pgid);
          appendLog('push', successMsg);
          broadcast({ type: 'log', workflow: 'push', textRaw: successMsg, textClean: successMsg });
        }
      });
    }

    broadcast({
      type: 'history_update',
      history: getHistory(),
      pushAverageSpeed30Days: getAverageSpeed30Days('push'),
      pullAverageSpeed30Days: getAverageSpeed30Days('pull')
    });

    if (pushState.pendingRun) {
      pushState.pendingRun = false;
      if (isInConnectionCooldown('push')) {
        console.log('[Watcher] Dropping pending push sync — still within post-failure connection cooldown.');
        return;
      }
      if (anySyncWedged()) {
        console.log('[Watcher] Dropping pending push sync — a sync is wedged; automatic syncs are halted.');
        return;
      }
      console.log('[Watcher] Triggering pending push sync...');
      setTimeout(() => {
        startStaggered('push', runPushSync);
      }, 1000);
    }
  });
}

function runPullSync(attempt = 0) {
  if (pullState.isSyncing) {
    console.log('[Pull] Sync already in progress. Skipping...');
    return;
  }
  const blocked = syncBlockReason('pull');
  if (blocked) {
    noteSkippedRun('pull', blocked);
    return;
  }
  pullState.spawnFailed = false;

  const config = getActiveConfig();
  const validation = validatePullConfig(config);
  if (!validation.valid) {
    const errorMsg = `\n[Validation Error] Pull Sync failed to start: ${validation.error}\n`;
    console.error(validation.error);
    appendLog('pull', errorMsg);
    broadcast({ type: 'log', workflow: 'pull', textRaw: errorMsg, textClean: errorMsg });
    pullState.lastCompleted = {
      timestamp: new Date().toISOString(),
      status: 'failed (validation error)'
    };
    broadcast({
      type: 'status',
      push: {
        isSyncing: pushState.isSyncing,
        status: pushState.status,
        pausedAt: pushState.pausedAt,
        startTime: pushState.startTime,
        lastCompleted: pushState.lastCompleted
      },
      pull: {
        isSyncing: pullState.isSyncing,
        status: pullState.status,
        pausedAt: pullState.pausedAt,
        startTime: pullState.startTime,
        lastCompleted: pullState.lastCompleted
      }
    });
    return;
  }

  pullState.isSyncing = true;
  pullState.status = 'running';
  pullState.pausedAt = null;
  pullState.startTime = new Date();
  markRunStarted('pull');
  if (useNetworkStats) {
    pullState.startBytes = getNetworkBytes().rxBytes;
  }
  startSpeedTicker();
  broadcast({
    type: 'status',
    push: {
      isSyncing: pushState.isSyncing,
      status: pushState.status,
      pausedAt: pushState.pausedAt,
      startTime: pushState.startTime,
      lastCompleted: pushState.lastCompleted
    },
    pull: {
      isSyncing: pullState.isSyncing,
      status: pullState.status,
      pausedAt: pullState.pausedAt,
      startTime: pullState.startTime,
      lastCompleted: pullState.lastCompleted
    }
  });

  const startMsg = `\n=============================================\nPull Sync started manually at: ${pullState.startTime.toLocaleString()}\n=============================================\n`;
  appendLog('pull', startMsg);
  broadcast({ type: 'log', workflow: 'pull', textRaw: startMsg, textClean: startMsg });

  const host = sanitizeLftpHost(config.host);
  const port = parseInt(config.port, 10) || 22;
  const login = escapeLftpArg(config.login);
  const hasKey = hasSshKey();
  const pass = config.pass ? escapeLftpArg(config.pass) : (hasKey ? 'dummy' : '');
  const minchunk = parseInt(config.minchunk, 10) || 1;
  const nsegment = parseInt(config.nsegment, 10) || 16;
  const nfile = parseInt(config.nfile, 10) || 2;
  const remotePush = config.remotePushDir || '/remote-push';
  const localPull = config.localPullDir || '/local-pull';
  const escapedRemotePush = escapeLftpArg(remotePush);
  const escapedLocalPull = escapeLftpArg(localPull);

  // Verification step: Check if remote files exist
  const checkMsg = `[Checking] Verifying if remote files exist in ${remotePush}...\n`;
  appendLog('pull', checkMsg);
  broadcast({ type: 'log', workflow: 'pull', textRaw: checkMsg, textClean: checkMsg });

  const runPreCheck = (checkAttempt) => {
    const checkProcess = spawn(lftpBinFor('pull'));
    let resolved = false;

    const retryPreCheck = (reason) => {
      if (checkAttempt >= PRECHECK_MAX_RETRIES) return false;
      const retryMsg = `[Info] Remote pre-check failed (${reason}). Retrying in ${Math.round(PRECHECK_RETRY_DELAY_MS / 1000)}s.\n`;
      appendLog('pull', retryMsg);
      broadcast({ type: 'log', workflow: 'pull', textRaw: retryMsg, textClean: retryMsg });
      setTimeout(() => {
        if (!pullState.isSyncing) return;
        runPreCheck(checkAttempt + 1);
      }, PRECHECK_RETRY_DELAY_MS);
      return true;
    };

    const timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        // Kill the whole tree, not just lftp: with sftp:connect-program set,
        // lftp drives a real ssh child per connection. Killing the parent alone
        // reparents those to PID 1, where they linger as unreaped processes and
        // eat the very process slots the next sync needs.
        signalTree(getDescendantPids(checkProcess.pid), 'SIGKILL');

        if (retryPreCheck('timed out after 30s')) return;

        const timeoutMsg = `[Error] Remote directory pre-check timed out after 30s\n`;
        appendLog('pull', timeoutMsg);
        broadcast({ type: 'log', workflow: 'pull', textRaw: timeoutMsg, textClean: timeoutMsg });
        dispatchNotification('syncFailure', { workflow: 'pull', error: 'Remote directory pre-check timed out after 30s' });

        pullState.isSyncing = false;
        pullState.status = 'idle';
        pullState.pausedAt = null;
        pullState.lastCompleted = {
          timestamp: new Date().toISOString(),
          status: 'failed (check timeout)'
        };
        broadcast({
          type: 'status',
          push: {
            isSyncing: pushState.isSyncing,
            status: pushState.status,
            pausedAt: pushState.pausedAt,
            startTime: pushState.startTime,
            lastCompleted: pushState.lastCompleted
          },
          pull: {
            isSyncing: pullState.isSyncing,
            status: pullState.status,
            pausedAt: pullState.pausedAt,
            startTime: null,
            lastCompleted: pullState.lastCompleted
          }
        });
      }
    }, 30000);

    checkProcess.on('error', (err) => {
      clearTimeout(timeoutId);
      if (resolved) return;
      resolved = true;

      console.error('Failed to run remote directory pre-check:', err);

      // This is where "spawn lftp EAGAIN" surfaced in the field. It is a local
      // resource failure, so it gets the same honest reporting and retry as a
      // failed sync spawn - and, like that path, never a connection cooldown.
      if (isLocalSpawnFailure(err)) {
        handleSyncSpawnFailure('pull', pullState, err, runPullSync, attempt);
        return;
      }

      const errorMsg = `[Error] Remote directory pre-check failed: ${err.message}\n`;
      appendLog('pull', errorMsg);
      broadcast({ type: 'log', workflow: 'pull', textRaw: errorMsg, textClean: errorMsg });
      dispatchNotification('syncFailure', { workflow: 'pull', error: err.message });

      pullState.isSyncing = false;
      pullState.status = 'idle';
      pullState.pausedAt = null;
      pullState.lastCompleted = {
        timestamp: new Date().toISOString(),
        status: 'failed (check error)'
      };
      broadcast({
        type: 'status',
        push: {
          isSyncing: pushState.isSyncing,
          status: pushState.status,
          pausedAt: pushState.pausedAt,
          startTime: pushState.startTime,
          lastCompleted: pushState.lastCompleted
        },
        pull: {
          isSyncing: pullState.isSyncing,
          status: pullState.status,
          pausedAt: pullState.pausedAt,
          startTime: null,
          lastCompleted: pullState.lastCompleted
        }
      });
    });

    let checkCmd = '';
    if (hasKey) {
      checkCmd += `set sftp:connect-program "${sshBinFor('pull')} -a -x -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -i ${SSH_KEY_PATH}"\n`;
    }
    checkCmd += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"\n`;
    checkCmd += `set sftp:auto-confirm yes\n`;
    checkCmd += `set net:timeout 10\n`;
    checkCmd += `set net:max-retries 2\n`;
    checkCmd += `set net:reconnect-interval-base 5\n`;
    checkCmd += `set net:reconnect-interval-max 5\n`;
    checkCmd += `cls -1 "${escapedRemotePush}"\n`;
    checkCmd += `quit\n`;

    let checkStdout = '';
    let checkStderr = '';

    checkProcess.stdout.on('data', (data) => {
      checkStdout += data.toString();
    });

    checkProcess.stderr.on('data', (data) => {
      checkStderr += data.toString();
    });

    checkProcess.on('close', (code) => {
      clearTimeout(timeoutId);
      if (resolved) return;
      resolved = true;

      const files = checkStdout.split(/[\r\n]+/).map(f => f.trim()).filter(Boolean);
      
      if (code !== 0 && retryPreCheck(checkStderr.trim() || 'connection error')) return;

      if (code !== 0 || files.length === 0) {
        const skipReason = code !== 0 
          ? `Connection/directory check failed: ${checkStderr.trim() || 'Unknown error'}` 
          : `No remote files found in ${remotePush}`;
        
        const skipMsg = `[Info] Pull Sync skipped: ${skipReason}\n`;
        appendLog('pull', skipMsg);
        broadcast({ type: 'log', workflow: 'pull', textRaw: skipMsg, textClean: skipMsg });

        const endMsg = `Pull Sync finished at: ${new Date().toLocaleString()} (Skipped - empty)\n=============================================\n`;
        appendLog('pull', endMsg);
        broadcast({ type: 'log', workflow: 'pull', textRaw: endMsg, textClean: endMsg });

        if (code !== 0) {
          dispatchNotification('syncFailure', { workflow: 'pull', error: skipReason });
        }

        pullState.isSyncing = false;
        pullState.status = 'idle';
        pullState.pausedAt = null;
        pullState.lastCompleted = {
          timestamp: new Date().toISOString(),
          status: code !== 0 ? 'failed (check error)' : 'success (skipped - empty)'
        };
        broadcast({
          type: 'status',
          push: {
            isSyncing: pushState.isSyncing,
            status: pushState.status,
            pausedAt: pushState.pausedAt,
            startTime: pushState.startTime,
            lastCompleted: pushState.lastCompleted
          },
          pull: {
            isSyncing: pullState.isSyncing,
            status: pullState.status,
            pausedAt: pullState.pausedAt,
            startTime: null,
            lastCompleted: pullState.lastCompleted
          }
        });
        return;
      }

      // Remote files exist! Run the main download process.
      startMainPullSync(config, host, port, login, pass, hasKey, minchunk, nsegment, nfile, escapedRemotePush, escapedLocalPull, remotePush, localPull, attempt);
    });

    if (checkProcess.stdin) {
      checkProcess.stdin.on('error', (err) => {
        console.error('checkProcess stdin error:', err);
      });
      try {
        checkProcess.stdin.write(checkCmd);
        checkProcess.stdin.end();
      } catch (e) {
        console.error('Error writing to checkProcess stdin:', e);
      }
    }
  };
  runPreCheck(0);
}

function startMainPullSync(config, host, port, login, pass, hasKey, minchunk, nsegment, nfile, escapedRemotePush, escapedLocalPull, remotePush, localPull, attempt = 0) {
  const args = lftpPtyArgsFor('pull');
  lastSyncSpawnAt.pull = Date.now();
  pullState.activeProcess = spawn('script', args, { detached: true });
  let processBuffer = '';
  let pullStdoutRemainder = '';
  let pullStderrRemainder = '';


  pullState.activeProcess.on('error', (err) => {
    console.error('Failed to start pull sync process:', err);
    // Retries re-enter from the top of runPullSync so the remote pre-check is
    // repeated rather than reusing a directory listing from before the stall.
    handleSyncSpawnFailure('pull', pullState, err, runPullSync, attempt);
  });

  let lftpCommands = '';
  if (hasKey) {
    lftpCommands += `set sftp:connect-program "${sshBinFor('pull')} -a -x ${LFTP_SSH_TRANSFER_OPTS} -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -i ${SSH_KEY_PATH}"\n`;
  }
  
  lftpCommands += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"
set cmd:interactive yes
set cmd:show-status yes
set cmd:status-interval 1s
set ftp:list-options -a
set sftp:auto-confirm yes
set pget:min-chunk-size ${minchunk}M
${LFTP_SFTP_TRANSFER_SETTINGS}
set pget:default-n ${nsegment}
set mirror:use-pget-n ${nsegment}
set mirror:parallel-transfer-count ${nfile}
set mirror:parallel-directories yes
set xfer:use-temp-file yes
set xfer:temp-file-name *.lftp
`;

  if (isThrottleActive(config)) {
    const downLimitBytes = parseInt(config.throttleDownloadLimit, 10) === 0 ? 0 : (parseInt(config.throttleDownloadLimit, 10) || 1024) * 1024;
    const upLimitBytes = parseInt(config.throttleUploadLimit, 10) === 0 ? 0 : (parseInt(config.throttleUploadLimit, 10) || 512) * 1024;
    lftpCommands += `set net:limit-total-rate ${downLimitBytes}:${upLimitBytes}\n`;
    lftpCommands += `set net:limit-rate ${downLimitBytes}:${upLimitBytes}\n`;
    
    const limitMsg = `[Throttle] Bandwidth limits active: Download ${config.throttleDownloadLimit} KB/s, Upload ${config.throttleUploadLimit} KB/s\n`;
    appendLog('pull', limitMsg);
    broadcast({ type: 'log', workflow: 'pull', textRaw: limitMsg, textClean: limitMsg });
  }

  let mirrorFlags = '-c -v --Move --no-perms';   // --no-perms: new local files and folders get their mode from UMASK, not from the remote side
  if (config.syncDelete) {
    mirrorFlags += ' --delete';
  }
  if (config.syncDryRun) {
    mirrorFlags += ' --dry-run';
  }
  if (config.syncIgnoreTime) {
    mirrorFlags += ' --ignore-time';
  }
  if (config.syncOnlyMissing) {
    mirrorFlags += ' --only-missing';
  }

  if (config.excludePatterns) {
    const excludes = config.excludePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean);
    excludes.forEach(pat => {
      mirrorFlags += ` -X "${pat}"`;
    });
  }
  if (config.includePatterns) {
    const includes = config.includePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean);
    includes.forEach(pat => {
      mirrorFlags += ` -I "${pat}"`;
    });
  }

  lftpCommands += `
mkdir -f "${escapedRemotePush}"
mv "${escapedRemotePush}" "${escapedRemotePush}_lftp"
mkdir -f "${escapedRemotePush}"
mirror ${mirrorFlags} "${escapedRemotePush}_lftp" "${escapedLocalPull}"
wait all
quit
`;

  const logLevel = config.logLevel || 2;
  if (logLevel === 3) {
    const maskedCommands = maskSecrets(lftpCommands, [pass]);
    const dbgMsg = `\n[DEBUG] Executing LFTP script:\n-------------------------------------\n${maskedCommands}\n-------------------------------------\n`;
    appendLog('pull', dbgMsg);
    broadcast({ type: 'log', workflow: 'pull', textRaw: dbgMsg, textClean: dbgMsg });
  }

  if (pullState.activeProcess.stdin) {
    pullState.activeProcess.stdin.on('error', (err) => {
      console.error('pull activeProcess.stdin error:', err);
    });
    try {
      sendLftpScriptToPty(pullState.activeProcess, lftpCommands);
    } catch (e) {
      console.error('Error writing to pull activeProcess.stdin:', e);
    }
  }

  if (pullState.activeProcess.stdout) {
    pullState.activeProcess.stdout.on('error', (err) => {
      console.error('pull activeProcess.stdout error:', err);
    });
    pullState.activeProcess.stdout.on('data', (data) => {
      const text = data.toString();
      processBuffer += text;

      const masked = maskSecrets(text, [pass]);
      appendLog('pull', masked);
      const cleaned = filterLogText(masked, 1);
      broadcast({ type: 'log', workflow: 'pull', textRaw: masked, textClean: cleaned || '' });

      if (!useNetworkStats) {
        const currentSpeed = extractCurrentSpeed(text);
        if (currentSpeed !== null) {
          broadcast({ type: 'current_speed', workflow: 'pull', speedMbps: currentSpeed });
        }
      }

      const lines = (pullStdoutRemainder + text).split(/[\r\n]+/);
      pullStdoutRemainder = lines.pop();
      for (const line of lines) {
        const progress = parseProgressLine(line);
        if (progress) {
          updateActiveTransfer('pull', progress);
        }
      }
    });
  }

  if (pullState.activeProcess.stderr) {
    pullState.activeProcess.stderr.on('error', (err) => {
      console.error('pull activeProcess.stderr error:', err);
    });
    pullState.activeProcess.stderr.on('data', (data) => {
      const text = data.toString();
      processBuffer += text;

      const masked = maskSecrets(text, [pass]);
      appendLog('pull', masked);
      const cleaned = filterLogText(masked, 1);
      broadcast({ type: 'log', workflow: 'pull', textRaw: masked, textClean: cleaned || '' });

      if (!useNetworkStats) {
        const currentSpeed = extractCurrentSpeed(text);
        if (currentSpeed !== null) {
          broadcast({ type: 'current_speed', workflow: 'pull', speedMbps: currentSpeed });
        }
      }

      const lines = (pullStderrRemainder + text).split(/[\r\n]+/);
      pullStderrRemainder = lines.pop();
      for (const line of lines) {
        const progress = parseProgressLine(line);
        if (progress) {
          updateActiveTransfer('pull', progress);
        }
      }
    });
  }

  pullState.activeProcess.on('close', (code) => {
    // See the matching guard in the push path: Node emits 'close' after a
    // failed spawn as well, and without this the negative errno reads as a
    // remote-host failure and triggers the connection cooldown.
    if (pullState.spawnFailed) return;

    const endTime = new Date();
    pullState.isSyncing = false;
    pullState.status = 'idle';
    pullState.pausedAt = null;
    pullState.activeProcess = null;
    stopSpeedTicker();

    cleanupRemotePullDir(config, host, port, login, pass, hasKey, escapedRemotePush);

    let stats = parseLftpOutput(processBuffer);
    const durationMs = endTime - pullState.startTime;
    const durationSec = Math.floor(durationMs / 1000);

    // lftp omits its byte-accounting line for small/fast transfers, so fall
    // back to mirror's own file-count summary before concluding nothing moved.
    const mirroredFiles = countMirroredFiles(processBuffer);
    let hasTransfer = !config.syncDryRun && ((stats && stats.totalBytes > 0) || mirroredFiles > 0);

    if (useNetworkStats && pullState.startBytes !== null) {
      const endBytes = getNetworkBytes().rxBytes;
      const totalBytesTransferred = Math.max(0, endBytes - pullState.startBytes);
      const secs = Math.max(1, durationSec);
      if (hasTransfer) {
        stats = {
          totalBytes: totalBytesTransferred,
          totalSeconds: secs,
          speedMbps: parseFloat(((totalBytesTransferred * 8) / (secs * 1000000)).toFixed(2)),
          speedMBs: parseFloat((totalBytesTransferred / (secs * 1000000)).toFixed(2)),
          speedMiBs: parseFloat((totalBytesTransferred / (secs * 1048576)).toFixed(2))
        };
      }
    }

    // See the matching note in the push close handler.
    if (hasTransfer && !stats) {
      stats = { totalBytes: 0, totalSeconds: Math.max(1, durationSec), speedMbps: 0, speedMBs: 0, speedMiBs: 0 };
    }

    const wasAborted = !!pullState.abortedByUser;
    pullState.abortedByUser = false;
    // Stopped by the run guard's wall-clock limit, which already logged and
    // notified; recorded as a failure rather than a user abort.
    const timedOut = !!pullState.timedOut;
    pullState.timedOut = false;
    // A detach exits 0 while the transfer carries on outside our control, so it
    // must never count as success - see LFTP_DETACH_MARKER.
    const wasDetached = detachedToBackground(processBuffer);
    const isSuccess = !wasAborted && !wasDetached && ((code === 0) || (code === 1 && stats && stats.totalBytes > 0));

    if (wasAborted) {
      // See the matching comment in the push close handler.
      hasTransfer = false;
    } else if (wasDetached) {
      // See the matching comment in the push close handler.
      hasTransfer = false;
      dispatchNotification('syncFailure', { workflow: 'pull', error: 'lftp moved the transfer to the background; the sync could not be confirmed as complete.' });
    } else if (isSuccess) {
      clearConnectionCooldown('pull');
      if (hasTransfer) {
        dispatchNotification('syncSuccess', { workflow: 'pull', bytesTransferred: stats.totalBytes, durationSeconds: durationSec });
      }
    } else {
      startConnectionCooldown('pull');
      dispatchNotification('syncFailure', { workflow: 'pull', error: `lftp exited with code ${code}` });
    }

    pullState.lastCompleted = {
      timestamp: endTime.toISOString(),
      status: timedOut ? 'failed (timed out)' : wasAborted ? 'aborted' : (isSuccess ? 'success' : 'failed')
    };

    if (hasTransfer) {
      summaryText = `\n---------------------------------------------\n` +
                    `Pull Transfer Summary:\n` +
                    `  Total Transferred: ${(stats.totalBytes / 1000000).toFixed(2)} MB (${(stats.totalBytes / 1048576).toFixed(2)} MiB)\n` +
                    `  Duration: ${stats.totalSeconds} seconds\n` +
                    `  Average Speed: ${stats.speedMbps} Mbps (${stats.speedMBs} MB/s)\n` +
                    `---------------------------------------------\n`;

      const history = getHistory();
      const historyRecord = {
        timestamp: endTime.toISOString(),
        workflow: 'pull',
        durationSeconds: durationSec,
        exitCode: code,
        status: isSuccess ? 'success' : 'failed',
        bytesTransferred: stats.totalBytes,
        speedMbps: stats.speedMbps,
        speedMBs: stats.speedMBs
      };

      history.unshift(historyRecord);
      if (history.length > 50) history.pop();
      try {
        fs.writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2));
      } catch (err) {
        console.error('Error saving history file:', err);
      }
    } else {
      summaryText = `\n---------------------------------------------\n` +
                    `No files were transferred or speed could not be calculated.\n` +
                    `---------------------------------------------\n`;
    }

    const endMsg = `${summaryText}Pull Sync finished at: ${endTime.toLocaleString()} — ${describeSyncOutcome(isSuccess, hasTransfer, code, wasAborted, wasDetached, timedOut)} (Runtime: ${durationSec}s)\n=============================================\n`;
    appendLog('pull', endMsg);
    broadcast({ type: 'log', workflow: 'pull', textRaw: endMsg, textClean: endMsg });

    trimLogFile('pull', config.maxLogLines);

    const puid = process.env.PUID || '99';
    const pgid = process.env.PGID || '100';

    if (localPull && fs.existsSync(localPull)) {
      const permMsg = `[Permissions] Fixing ownership and permissions in ${localPull}...\n`;
      appendLog('pull', permMsg);
      broadcast({ type: 'log', workflow: 'pull', textRaw: permMsg, textClean: permMsg });

      fixOwnershipAndPermissions(localPull, puid, pgid, (err) => {
        if (err) {
          const errorMsg = `[Permissions] Error fixing permissions: ${err.message}\n`;
          appendLog('pull', errorMsg);
          broadcast({ type: 'log', workflow: 'pull', textRaw: errorMsg, textClean: errorMsg });
        } else {
          const successMsg = permissionsSuccessText(puid, pgid);
          appendLog('pull', successMsg);
          broadcast({ type: 'log', workflow: 'pull', textRaw: successMsg, textClean: successMsg });
        }
      });
    }

    broadcast({
      type: 'status',
      push: {
        isSyncing: pushState.isSyncing,
        status: pushState.status,
        pausedAt: pushState.pausedAt,
        startTime: pushState.startTime,
        lastCompleted: pushState.lastCompleted
      },
      pull: {
        isSyncing: pullState.isSyncing,
        status: pullState.status,
        pausedAt: pullState.pausedAt,
        startTime: null,
        lastCompleted: pullState.lastCompleted
      }
    });

    broadcast({
      type: 'history_update',
      history: getHistory(),
      pushAverageSpeed30Days: getAverageSpeed30Days('push'),
      pullAverageSpeed30Days: getAverageSpeed30Days('pull')
    });
  });
}

function stopPushWatcher() {
  if (pushWatcher) {
    pushWatcher.close();
    pushWatcher = null;
    console.log('[Watcher] Closed existing push directory watcher.');
  }

  if (pushWatchDebounceTimeout) {
    clearTimeout(pushWatchDebounceTimeout);
    pushWatchDebounceTimeout = null;
  }
}

function setupPushWatcher() {
  const config = getActiveConfig();

  stopPushWatcher();

  // A wedged sync means the storage under it is likely hung; the watcher
  // would keep scanning it. clearWedged() calls this again once it's over.
  if (anySyncWedged()) {
    console.log('[Watcher] Push directory watcher stays off while a sync is wedged.');
    return;
  }

  if (!config.pushWatchEnabled) {
    console.log('[Watcher] Real-time Push directory watcher is disabled.');
    return;
  }

  const watchDir = config.localPushDir || '/local-push';
  if (!fs.existsSync(watchDir)) {
    console.error(`[Watcher] Local Push directory does not exist: ${watchDir}`);
    return;
  }

  console.log(`[Watcher] Initializing real-time watcher on: ${watchDir}`);

  pushWatcher = chokidar.watch(watchDir, {
    ignored: (watchedPath) => {
      const base = path.basename(watchedPath);
      if (base.startsWith('.') || base.endsWith('.lftp')) return true;
      return isExcludedFilename(base, config.excludePatterns);
    },
    persistent: true,
    ignoreInitial: true,
    depth: 99
  });

  const triggerDebouncedPush = (filePath, eventType) => {
    console.log(`[Watcher] Event "${eventType}" detected on: ${filePath}`);

    if (pushWatchDebounceTimeout) {
      clearTimeout(pushWatchDebounceTimeout);
    }

    pushWatchDebounceTimeout = setTimeout(() => {
      console.log(`[Watcher] Debounce complete. Evaluating push trigger...`);
      pushWatchDebounceTimeout = null;

      if (isInConnectionCooldown('push')) {
        console.log('[Watcher] Skipping auto-triggered push — still within post-failure connection cooldown.');
        return;
      }
      if (anySyncWedged()) {
        console.log('[Watcher] Skipping auto-triggered push — a sync is wedged; automatic syncs are halted.');
        return;
      }

      if (pushState.status === 'paused') {
        console.log('[Watcher] Push sync is paused. Ignoring file change trigger.');
      } else if (pushState.isSyncing) {
        console.log('[Watcher] Push sync is already active. Queueing pending run...');
        pushState.pendingRun = true;
      } else {
        console.log('[Watcher] Triggering Push sync...');
        startStaggered('push', runPushSync);
      }
    }, 5000);
  };

  pushWatcher
    .on('add', (filePath) => triggerDebouncedPush(filePath, 'add'))
    .on('change', (filePath) => triggerDebouncedPush(filePath, 'change'))
    .on('unlink', (filePath) => triggerDebouncedPush(filePath, 'unlink'))
    .on('error', (error) => console.error(`[Watcher] Watch error: ${error}`));
}

// Setup Scheduler
function setupScheduler() {
  const config = getActiveConfig();
  
  if (pushCronJob) {
    pushCronJob.stop();
    pushCronJob = null;
  }
  if (pullCronJob) {
    pullCronJob.stop();
    pullCronJob = null;
  }

  // Setup Push Scheduler
  if (config.pushEnabled && config.pushCronEnabled && config.pushCronSchedule) {
    if (cron.validate(config.pushCronSchedule)) {
      pushCronJob = cron.schedule(config.pushCronSchedule, () => {
        if (isInConnectionCooldown('push')) {
          console.log('[Scheduler] Skipping scheduled Push sync — still within post-failure connection cooldown.');
          return;
        }
        if (anySyncWedged()) {
          console.log('[Scheduler] Skipping scheduled Push sync — a sync is wedged; automatic syncs are halted.');
          return;
        }
        console.log(`[Scheduler] Starting scheduled Push sync...`);
        startStaggered('push', runPushSync);
      });
      console.log(`[Scheduler] Push scheduled with expression: "${config.pushCronSchedule}"`);
    } else {
      console.error(`[Scheduler] Invalid Push cron expression: "${config.pushCronSchedule}"`);
    }
  } else {
    console.log(`[Scheduler] Push scheduler is currently disabled.`);
  }

  // Setup Pull Scheduler
  if (config.pullEnabled && config.pullCronEnabled && config.pullCronSchedule) {
    if (cron.validate(config.pullCronSchedule)) {
      pullCronJob = cron.schedule(config.pullCronSchedule, () => {
        if (isInConnectionCooldown('pull')) {
          console.log('[Scheduler] Skipping scheduled Pull sync — still within post-failure connection cooldown.');
          return;
        }
        if (anySyncWedged()) {
          console.log('[Scheduler] Skipping scheduled Pull sync — a sync is wedged; automatic syncs are halted.');
          return;
        }
        console.log(`[Scheduler] Starting scheduled Pull sync...`);
        startStaggered('pull', runPullSync);
      });
      console.log(`[Scheduler] Pull scheduled with expression: "${config.pullCronSchedule}"`);
    } else {
      console.error(`[Scheduler] Invalid Pull cron expression: "${config.pullCronSchedule}"`);
    }
  } else {
    console.log(`[Scheduler] Pull scheduler is currently disabled.`);
  }

  // Setup push directory watcher
  setupPushWatcher();
}

// Initialize Scheduler
setupScheduler();

// Express Configuration
// Which hops may set X-Forwarded-For/X-Forwarded-Proto, so req.ip (the login rate
// limiter's key) and req.secure (the cookie's Secure flag) reflect the real client
// behind a reverse proxy. The default trusts proxies on loopback and private
// networks - a proxy container on the same Docker network, cloudflared, a proxy
// on the LAN - and nothing else, so a client reaching a published port straight
// from the internet can't forge its address to dodge the rate limiter. (The old
// `trust proxy 1` trusted whatever connected, proxy or not.) TRUST_PROXY takes
// Express's own values: a hop count, true/false, or a list of addresses/subnets.
function parseTrustProxy(value) {
  if (value === undefined || value === '') return 'loopback, linklocal, uniquelocal';
  if (/^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  if (/^\d+$/.test(value)) return parseInt(value, 10);
  return value;
}
app.set('trust proxy', parseTrustProxy(process.env.TRUST_PROXY));

app.use(helmet({
  contentSecurityPolicy: {
    directives: {
      defaultSrc: ["'self'"],
      // No CDN hosts here on purpose: all third-party JS is vendored under
      // /vendor. Allowlisting a whole CDN origin would let injected markup load
      // any npm package from it, which turns an HTML-injection bug into full
      // script execution.
      scriptSrc: ["'self'"],
      // Fonts are self-hosted under /vendor/fonts, so no Google hosts either.
      styleSrc: ["'self'", "'unsafe-inline'"],
      fontSrc: ["'self'"],
      imgSrc: ["'self'", "data:", "https://raw.githubusercontent.com"],
      connectSrc: ["'self'", "ws:", "wss:"],
      objectSrc: ["'none'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
      upgradeInsecureRequests: null
    }
  },
  hsts: false,
  crossOriginOpenerPolicy: false,
  crossOriginResourcePolicy: false,
  originAgentCluster: false
}));
// JSON only: the UI never posts forms, and a urlencoded parser is what lets a
// plain cross-site <form> drive the API.
app.use(express.json({ limit: '10kb' }));
// Express 5 leaves req.body undefined when a request has no JSON body (Express
// 4 gave {}), and many handlers destructure it directly.
app.use((req, res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});

// Refuse state-changing requests from other origins - see isCrossOriginRequest.
app.use((req, res, next) => {
  if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
    return next();
  }
  if (isCrossOriginRequest(req)) {
    return res.status(403).json({ error: 'Cross-site request refused.' });
  }
  next();
});

// Limits login attempts per IP: without this, both the password and the 6-digit
// MFA code (only 1,000,000 possibilities, valid for a ~90s window) are brute-forceable.
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many login attempts. Please try again later.' }
});

// Enforce authentication middleware
function requireAuth(req, res, next) {
  const currentConfig = getConfig();
  if (!currentConfig.authEnabled) {
    if (isAllowedWithoutAuth(req)) {
      return next();
    }
    const msg = 'Web authentication is off, so LFTP Sync Manager only opens from your local network. ' +
      'Open it by its LAN address and set a password under Settings > Web Security & Authentication, ' +
      'or set ALLOW_REMOTE_WITHOUT_AUTH=true if something in front of it already handles sign-in.';
    if (req.path.startsWith('/api/')) {
      return res.status(403).json({ error: msg });
    }
    return res.status(403).type('text/plain').send(msg);
  }
  
  const publicPaths = [
    '/login.html',
    '/login.js',
    '/style.css',
    // Vendored icon library used by the login page itself - must be reachable
    // before a session exists, or the unauthenticated login screen can't render.
    '/vendor/lucide.min.js',
    '/vendor/fonts/fonts.css',
    '/vendor/fonts/outfit-300-700.woff2',
    '/vendor/fonts/jetbrains-mono-400.woff2',
    '/api/auth/login',
    '/api/auth/status',
    // Docker's HEALTHCHECK calls this from inside the container.
    '/api/health',
    '/favicon.ico',
    '/favicon.png',
    '/manifest.json',
    '/sw.js',
    '/icon-192.png',
    '/icon-512.png',
    '/icon-maskable-192.png',
    '/icon-maskable-512.png'
  ];
  
  if (publicPaths.includes(req.path)) {
    return next();
  }
  
  const cookieHeader = req.headers.cookie || '';
  const token = parseCookie(cookieHeader, 'lftp_session');
  const username = verifyToken(token);
  
  if (username && username === currentConfig.authUser) {
    return next();
  }
  
  if (req.path.startsWith('/api/')) {
    return res.status(401).json({ error: 'Unauthorized' });
  }
  
  return res.redirect('/login.html');
}

app.use(requireAuth);

app.use(express.static(path.join(__dirname, 'public')));

// File Explorer Listing & Deletion Helpers
function getRemoteListing(remotePath, callback) {
  const config = getActiveConfig();
  const host = sanitizeLftpHost(config.host);
  const port = parseInt(config.port, 10) || 22;
  const login = escapeLftpArg(config.login);
  const hasKey = hasSshKey();
  const pass = config.pass ? escapeLftpArg(config.pass) : (hasKey ? 'dummy' : '');
  let pathWithSlash = remotePath;
  if (!pathWithSlash.endsWith('/')) {
    pathWithSlash += '/';
  }
  const escapedPath = escapeLftpArg(pathWithSlash);

  const lftpProcess = spawn('lftp');
  let resolved = false;
  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      lftpProcess.kill('SIGKILL');
      callback(new Error('Remote listing request timed out after 30s'));
    }
  }, 30000);

  lftpProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      callback(err);
    }
  });

  let cmd = '';
  if (hasKey) {
    cmd += `set sftp:connect-program "ssh -a -x -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -i ${SSH_KEY_PATH}"\n`;
  }
  cmd += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"\n`;
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set cache:enable no\n`;
  cmd += `set net:timeout 10\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `cls -l "${escapedPath}"\n`;
  cmd += `quit\n`;

  let stdout = '';
  let stderr = '';

  lftpProcess.stdout.on('data', (data) => {
    stdout += data.toString();
  });
  lftpProcess.stderr.on('data', (data) => {
    stderr += data.toString();
  });

  lftpProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    if (stderr.trim()) {
      console.log('[Explorer] lftp stderr output:', stderr.trim());
    }
    
    if (code !== 0) {
      return callback(new Error(maskSecrets(stderr.trim(), [pass]) || `lftp exited with code ${code}`));
    }
    
    const lines = stdout.split(/[\r\n]+/);
    const files = [];
    const pattern = /^([-d-l][rwx-]{9})\s+.+?\s+(\d+)\s+(\d{4}-\d{2}-\d{2}|[A-Za-z]{3}\s+\d+|\d+\s+[A-Za-z]{3})\s+(\d{2}:\d{2}|\d{4})\s+(.+)$/;

    console.log(`[Explorer] Remote listing stdout lines count: ${lines.length}`);

    for (const line of lines) {
      const cleanLine = line.trim();
      if (!cleanLine) continue;

      let parsed = null;
      const match = cleanLine.match(pattern);
      if (match) {
        const isDirectory = match[1].startsWith('d');
        const size = parseInt(match[2], 10);
        const mtime = `${match[3]} ${match[4]}`;
        let name = match[5];
        
        parsed = { name, isDirectory, size, mtime };
      } else {
        const parts = cleanLine.split(/\s+/);
        if (parts.length >= 4) {
          const perms = parts[0];
          if (/^[-d-l][rwx-]{9}$/.test(perms)) {
            const isDirectory = perms.startsWith('d');
            const months = ['jan','feb','mar','apr','may','jun','jul','aug','sep','oct','nov','dec'];
            let dateIndex = -1;
            
            for (let i = 1; i < parts.length - 1; i++) {
              const part = parts[i].toLowerCase();
              if (/^\d{4}-\d{2}-\d{2}$/.test(part) || months.includes(part)) {
                dateIndex = i;
                break;
              }
            }
            
            if (dateIndex !== -1 && dateIndex + 2 < parts.length) {
              const datePart = parts[dateIndex];
              const dayPart = parts[dateIndex + 1];
              const timePart = parts[dateIndex + 2];
              
              const tokenIndex = cleanLine.indexOf(timePart);
              if (tokenIndex !== -1) {
                let name = cleanLine.substring(tokenIndex + timePart.length).trim();
                
                let size = 0;
                for (let j = dateIndex - 1; j >= 1; j--) {
                  if (/^\d+$/.test(parts[j])) {
                    size = parseInt(parts[j], 10);
                    break;
                  }
                }
                
                parsed = {
                  name,
                  isDirectory,
                  size,
                  mtime: `${datePart} ${dayPart} ${timePart}`
                };
              }
            }
          }
        }
      }

      if (parsed) {
        if (parsed.name === '.' || parsed.name === '..') continue;
        
        if (parsed.name.startsWith('./')) {
          parsed.name = parsed.name.substring(2);
        }
        
        const normPath = remotePath.endsWith('/') ? remotePath : remotePath + '/';
        if (parsed.name.startsWith(normPath)) {
          parsed.name = parsed.name.substring(normPath.length);
        } else {
          const relNorm = remotePath.replace(/^\/+/, '').endsWith('/') 
            ? remotePath.replace(/^\/+/, '') 
            : remotePath.replace(/^\/+/, '') + '/';
          if (parsed.name.startsWith(relNorm)) {
            parsed.name = parsed.name.substring(relNorm.length);
          }
        }
        
        if (parsed.name === '.' || parsed.name === '..') continue;
        if (parsed.isDirectory && parsed.name.endsWith('/')) {
          parsed.name = parsed.name.slice(0, -1);
        }
        parsed.mtimeEpoch = parseRemoteMtimeEpoch(parsed.mtime);
        files.push(parsed);
      } else {
        if (cleanLine.length > 5 && !cleanLine.startsWith('total')) {
          console.log(`[Explorer] Skip unparseable line: "${cleanLine}"`);
        }
      }
    }

    if (lines.length > 0 && files.length === 0) {
      console.log('[Explorer] WARNING: Parse failed to extract any files. Raw listing output:', stdout);
    }
    
    files.sort((a, b) => {
      if (a.isDirectory && !b.isDirectory) return -1;
      if (!a.isDirectory && b.isDirectory) return 1;
      return a.name.localeCompare(b.name);
    });

    callback(null, files);
  });

  if (lftpProcess.stdin) {
    lftpProcess.stdin.on('error', (err) => {
      console.error('getRemoteListing stdin error:', err);
    });
    try {
      lftpProcess.stdin.write(cmd);
      lftpProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to getRemoteListing stdin:', e);
    }
  }
}

function deleteRemoteFile(remotePath, callback) {
  const config = getActiveConfig();
  const host = sanitizeLftpHost(config.host);
  const port = parseInt(config.port, 10) || 22;
  const login = escapeLftpArg(config.login);
  const hasKey = hasSshKey();
  const pass = config.pass ? escapeLftpArg(config.pass) : (hasKey ? 'dummy' : '');
  const escapedPath = escapeLftpArg(remotePath);

  const lftpProcess = spawn('lftp');
  let resolved = false;
  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      lftpProcess.kill('SIGKILL');
      callback(new Error('Remote delete request timed out after 30s'));
    }
  }, 30000);

  lftpProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      callback(err);
    }
  });

  let cmd = '';
  if (hasKey) {
    cmd += `set sftp:connect-program "ssh -a -x -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -i ${SSH_KEY_PATH}"\n`;
  }
  cmd += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"\n`;
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set net:timeout 10\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `rm -r "${escapedPath}"\n`;
  cmd += `quit\n`;

  let stderr = '';
  lftpProcess.stderr.on('data', (data) => {
    stderr += data.toString();
  });

  lftpProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    if (code !== 0) {
      return callback(new Error(maskSecrets(stderr.trim(), [pass]) || `lftp exited with code ${code}`));
    }
    callback(null);
  });

  if (lftpProcess.stdin) {
    lftpProcess.stdin.on('error', (err) => {
      console.error('deleteRemoteFile stdin error:', err);
    });
    try {
      lftpProcess.stdin.write(cmd);
      lftpProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to deleteRemoteFile stdin:', e);
    }
  }
}

// Renames/moves a remote file or folder via lftp's native `mv` command
// (already used elsewhere in this codebase for the pull-sync workflow, see
// runPullSync/cleanupRemotePullDir), over the same spawn/stdin/timeout
// pattern as deleteRemoteFile/createRemoteDir.
function renameRemoteFile(oldPath, newPath, callback) {
  const config = getActiveConfig();
  const host = sanitizeLftpHost(config.host);
  const port = parseInt(config.port, 10) || 22;
  const login = escapeLftpArg(config.login);
  const hasKey = hasSshKey();
  const pass = config.pass ? escapeLftpArg(config.pass) : (hasKey ? 'dummy' : '');
  const escapedOldPath = escapeLftpArg(oldPath);
  const escapedNewPath = escapeLftpArg(newPath);

  const lftpProcess = spawn('lftp');
  let resolved = false;
  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      lftpProcess.kill('SIGKILL');
      callback(new Error('Remote rename request timed out after 30s'));
    }
  }, 30000);

  lftpProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      callback(err);
    }
  });

  let cmd = '';
  if (hasKey) {
    cmd += `set sftp:connect-program "ssh -a -x -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -i ${SSH_KEY_PATH}"\n`;
  }
  cmd += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"\n`;
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set net:timeout 10\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `mv "${escapedOldPath}" "${escapedNewPath}"\n`;
  cmd += `quit\n`;

  let stderr = '';
  lftpProcess.stderr.on('data', (data) => {
    stderr += data.toString();
  });

  lftpProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    if (code !== 0) {
      return callback(new Error(maskSecrets(stderr.trim(), [pass]) || `lftp exited with code ${code}`));
    }
    callback(null);
  });

  if (lftpProcess.stdin) {
    lftpProcess.stdin.on('error', (err) => {
      console.error('renameRemoteFile stdin error:', err);
    });
    try {
      lftpProcess.stdin.write(cmd);
      lftpProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to renameRemoteFile stdin:', e);
    }
  }
}

function createRemoteDir(remotePath, callback) {
  const config = getActiveConfig();
  const host = sanitizeLftpHost(config.host);
  const port = parseInt(config.port, 10) || 22;
  const login = escapeLftpArg(config.login);
  const hasKey = hasSshKey();
  const pass = config.pass ? escapeLftpArg(config.pass) : (hasKey ? 'dummy' : '');
  const escapedPath = escapeLftpArg(remotePath);

  const lftpProcess = spawn('lftp');
  let resolved = false;
  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      lftpProcess.kill('SIGKILL');
      callback(new Error('Remote mkdir request timed out after 30s'));
    }
  }, 30000);

  lftpProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      callback(err);
    }
  });

  let cmd = '';
  if (hasKey) {
    cmd += `set sftp:connect-program "ssh -a -x -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=10 -o ServerAliveInterval=10 -o ServerAliveCountMax=2 -i ${SSH_KEY_PATH}"\n`;
  }
  cmd += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"\n`;
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set net:timeout 10\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `mkdir -f "${escapedPath}"\n`;
  cmd += `quit\n`;

  let stderr = '';
  lftpProcess.stderr.on('data', (data) => {
    stderr += data.toString();
  });

  lftpProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    if (code !== 0) {
      return callback(new Error(maskSecrets(stderr.trim(), [pass]) || `lftp exited with code ${code}`));
    }
    callback(null);
  });

  if (lftpProcess.stdin) {
    lftpProcess.stdin.on('error', (err) => {
      console.error('createRemoteDir stdin error:', err);
    });
    try {
      lftpProcess.stdin.write(cmd);
      lftpProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to createRemoteDir stdin:', e);
    }
  }
}

// Pushes a single local file or folder (picked from the File Explorer) to the
// top level of the profile's configured push destination (remotePullDir),
// without running a full directory sync. Unlike runPushSync's mirror, this
// never deletes the local source — it's a deliberate one-off copy, not the
// configured "push moves files" sync behavior.
function pushSingleItem(localAbsPath, itemName, isDirectory, callback) {
  const config = getActiveConfig();
  const dryRun = !!config.syncDryRun;

  // A batch is a client-side loop of one request per item, so an abort has
  // to be refused here as well - killing the running process alone would
  // just let the next item in the batch start.
  if (explorerAbortActive('push')) {
    return callback(new Error('Push cancelled by user'));
  }

  // put has no lftp-native --dry-run equivalent (unlike mirror) - there's
  // nothing meaningful to preview for a single file, so skip the transfer
  // entirely rather than connecting just to no-op.
  if (dryRun && !isDirectory) {
    // Early return: predates both the explorerActive counter and finish()
    // itself, so it must use the raw callback.
    return callback(null, { dryRun: true });
  }

  const host = sanitizeLftpHost(config.host);
  const port = parseInt(config.port, 10) || 22;
  const login = escapeLftpArg(config.login);
  const hasKey = hasSshKey();
  const pass = config.pass ? escapeLftpArg(config.pass) : (hasKey ? 'dummy' : '');
  const minchunk = parseInt(config.minchunk, 10) || 1;
  const nsegment = parseInt(config.nsegment, 10) || 16;
  const nfile = parseInt(config.nfile, 10) || 2;
  const remotePull = config.remotePullDir || '/remote-pull';
  const remoteDest = escapeLftpArg(`${trimTrailing(remotePull, '/')}/${itemName}`);
  const escapedLocal = escapeLftpArg(localAbsPath);
  const escapedRemoteRoot = escapeLftpArg(remotePull);

  // Spawned through `script` (not a bare lftp) purely so lftp believes it
  // has a terminal and emits the per-file progress output that
  // attachTransferOutput() parses - see the note on that helper.
  const lftpProcess = spawn('script', LFTP_PTY_ARGS, { detached: true });
  explorerActive.push++;
  const jobId = `job_${++explorerJobSeq}`;
  explorerJobs.push.set(jobId, { proc: lftpProcess, paused: false, itemName });
  let settled = false;
  const finish = (err, result) => {
    if (settled) return;
    settled = true;
    explorerActive.push = Math.max(0, explorerActive.push - 1);
    explorerJobs.push.delete(jobId);
    callback(err, result);
  };
  let resolved = false;
  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      try { signalTree(getDescendantPids(lftpProcess.pid), 'SIGKILL'); } catch (e) { lftpProcess.kill('SIGKILL'); }
      finish(new Error('Push request timed out after 5 minutes'));
    }
  }, 5 * 60 * 1000);
  const transferOutput = attachTransferOutput(lftpProcess, 'push', [pass]);

  lftpProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      finish(err);
    }
  });

  let cmd = '';
  if (hasKey) {
    cmd += `set sftp:connect-program "ssh -a -x ${LFTP_SSH_TRANSFER_OPTS} -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i ${SSH_KEY_PATH}"\n`;
  }
  cmd += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"\n`;
  cmd += `set sftp:auto-confirm yes\n`;
  // Without these lftp emits no per-file progress for attachTransferOutput to parse.
  cmd += `set cmd:interactive yes\n`;
  cmd += `set cmd:show-status yes\n`;
  cmd += `set cmd:status-interval 1s\n`;
  cmd += `set net:timeout 15\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `set pget:min-chunk-size ${minchunk}M\n`;
  cmd += `${LFTP_SFTP_TRANSFER_SETTINGS}\n`;

  if (isThrottleActive(config)) {
    const downLimitBytes = parseInt(config.throttleDownloadLimit, 10) === 0 ? 0 : (parseInt(config.throttleDownloadLimit, 10) || 1024) * 1024;
    const upLimitBytes = parseInt(config.throttleUploadLimit, 10) === 0 ? 0 : (parseInt(config.throttleUploadLimit, 10) || 512) * 1024;
    cmd += `set net:limit-total-rate ${downLimitBytes}:${upLimitBytes}\n`;
    cmd += `set net:limit-rate ${downLimitBytes}:${upLimitBytes}\n`;
    const limitMsg = `[Throttle] Bandwidth limits active: Download ${config.throttleDownloadLimit} KB/s, Upload ${config.throttleUploadLimit} KB/s\n`;
    appendLog('push', limitMsg);
    broadcast({ type: 'log', workflow: 'push', textRaw: limitMsg, textClean: limitMsg });
  }

  cmd += `mkdir -f "${escapedRemoteRoot}"\n`;

  if (isDirectory) {
    cmd += `set mirror:use-pget-n ${nsegment}\n`;
    cmd += `set mirror:parallel-transfer-count ${nfile}\n`;
    cmd += `set mirror:parallel-directories yes\n`;

    // These mirror flags are the same profile-level sync behavior settings
    // the full Push Sync honors, applied here for consistency - a folder
    // pushed via Explorer should behave the same as one pushed by the full
    // sync. Deliberately NOT including --Remove-source-files (unlike the
    // full sync): a one-off Explorer push shouldn't silently delete the
    // user's local copy.
    let mirrorFlags = '-R -c -v';
    if (config.syncDelete) mirrorFlags += ' --delete';
    if (dryRun) mirrorFlags += ' --dry-run';
    if (config.syncIgnoreTime) mirrorFlags += ' --ignore-time';
    if (config.syncOnlyMissing) mirrorFlags += ' --only-missing';
    if (config.excludePatterns) {
      config.excludePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean).forEach(pat => {
        mirrorFlags += ` -X "${pat}"`;
      });
    }
    if (config.includePatterns) {
      config.includePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean).forEach(pat => {
        mirrorFlags += ` -I "${pat}"`;
      });
    }

    if (!dryRun) normalizeLocalModesSync(localAbsPath, 'push');
    cmd += `mirror ${mirrorFlags} "${escapedLocal}/" "${remoteDest}"\n`;
    if (!dryRun) {
      cmd += `chmod -f -R ${REMOTE_CHMOD_MODE} "${remoteDest}" || echo -n\n`;
      cmd += remoteDirModeCommands(localAbsPath, `${trimTrailing(remotePull, '/')}/${itemName}`, true);
    }
  } else {
    cmd += `put -c "${escapedLocal}" -o "${remoteDest}"\n`;
    // put leaves the mode to the remote side's umask; set one the torrent client can read and move
    cmd += `chmod ${(0o666 & ~permissionsState.umask & 0o777).toString(8).padStart(3, '0')} "${remoteDest}"\n`;
  }
  // See the note on LFTP_DETACH_MARKER: `quit` while any transfer job is still
  // alive makes lftp fork into the background and the parent exit 0, which the
  // close handler cannot tell apart from a clean finish. Pausing a transfer long
  // enough to trip net:timeout is what leaves stray jobs behind. `wait all`
  // blocks until every job has really finished, so `quit` runs with none left.
  cmd += `wait all\n`;
  cmd += `quit\n`;

  let stderr = '';
  lftpProcess.stderr.on('data', (data) => { stderr += data.toString(); });

  lftpProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    const job = explorerJobs.push.get(jobId);
    if (job && job.aborted) {
      return finish(null, { aborted: true });
    }

    if (code !== 0) {
      return finish(new Error(maskSecrets(stderr.trim(), [pass]) || transferOutput.lastError() || `lftp exited with code ${code}`));
    }

    // Exit code 0 is not proof of completion if lftp forked away mid-transfer.
    if (transferOutput.detached()) {
      return finish(new Error('lftp moved the transfer to the background, so it could not be confirmed as complete. The file may still be transferring on the server.'));
    }
    finish(null, dryRun ? { dryRun: true } : undefined);
  });

  if (lftpProcess.stdin) {
    lftpProcess.stdin.on('error', (err) => {
      console.error('pushSingleItem stdin error:', err);
    });
    try {
      sendLftpScriptToPty(lftpProcess, cmd);
    } catch (e) {
      console.error('Error writing to pushSingleItem stdin:', e);
    }
  }
}

// Pulls a single remote file or folder (picked from the File Explorer) down
// to the top level of the profile's configured pull destination
// (localPullDir), without running a full directory sync.
function pullSingleItem(remoteAbsPath, itemName, isDirectory, callback) {
  const config = getActiveConfig();
  const dryRun = !!config.syncDryRun;

  // A batch is a client-side loop of one request per item, so an abort has
  // to be refused here as well - killing the running process alone would
  // just let the next item in the batch start.
  if (explorerAbortActive('pull')) {
    return callback(new Error('Pull cancelled by user'));
  }

  // pget has no lftp-native --dry-run equivalent (unlike mirror) - there's
  // nothing meaningful to preview for a single file, so skip the transfer
  // entirely rather than connecting just to no-op.
  if (dryRun && !isDirectory) {
    // Early return: predates both the explorerActive counter and finish()
    // itself, so it must use the raw callback.
    return callback(null, { dryRun: true });
  }

  const host = sanitizeLftpHost(config.host);
  const port = parseInt(config.port, 10) || 22;
  const login = escapeLftpArg(config.login);
  const hasKey = hasSshKey();
  const pass = config.pass ? escapeLftpArg(config.pass) : (hasKey ? 'dummy' : '');
  const minchunk = parseInt(config.minchunk, 10) || 1;
  const nsegment = parseInt(config.nsegment, 10) || 16;
  const nfile = parseInt(config.nfile, 10) || 2;
  const localPull = config.localPullDir || '/local-pull';
  const localDest = path.join(localPull, itemName);

  if (!isPathWithinBase(path.resolve(localDest), path.resolve(localPull))) {
    return callback(new Error('Invalid destination path'));
  }

  try {
    fs.mkdirSync(localPull, { recursive: true });
  } catch (e) {
    return callback(new Error('Failed to create local destination directory: ' + e.message));
  }

  const escapedRemote = escapeLftpArg(remoteAbsPath);
  const escapedLocalDest = escapeLftpArg(localDest);

  // Spawned through `script` (not a bare lftp) purely so lftp believes it
  // has a terminal and emits the per-file progress output that
  // attachTransferOutput() parses - see the note on that helper.
  const lftpProcess = spawn('script', LFTP_PTY_ARGS, { detached: true });
  explorerActive.pull++;
  const jobId = `job_${++explorerJobSeq}`;
  explorerJobs.pull.set(jobId, { proc: lftpProcess, paused: false, itemName });
  let settled = false;
  const finish = (err, result) => {
    if (settled) return;
    settled = true;
    explorerActive.pull = Math.max(0, explorerActive.pull - 1);
    explorerJobs.pull.delete(jobId);
    callback(err, result);
  };
  let resolved = false;
  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      try { signalTree(getDescendantPids(lftpProcess.pid), 'SIGKILL'); } catch (e) { lftpProcess.kill('SIGKILL'); }
      finish(new Error('Pull request timed out after 5 minutes'));
    }
  }, 5 * 60 * 1000);
  const transferOutput = attachTransferOutput(lftpProcess, 'pull', [pass]);

  lftpProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      finish(err);
    }
  });

  let cmd = '';
  if (hasKey) {
    cmd += `set sftp:connect-program "ssh -a -x ${LFTP_SSH_TRANSFER_OPTS} -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i ${SSH_KEY_PATH}"\n`;
  }
  cmd += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"\n`;
  cmd += `set sftp:auto-confirm yes\n`;
  // Without these lftp emits no per-file progress for attachTransferOutput to parse.
  cmd += `set cmd:interactive yes\n`;
  cmd += `set cmd:show-status yes\n`;
  cmd += `set cmd:status-interval 1s\n`;
  cmd += `set net:timeout 15\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  cmd += `set pget:min-chunk-size ${minchunk}M\n`;
  cmd += `${LFTP_SFTP_TRANSFER_SETTINGS}\n`;

  if (isThrottleActive(config)) {
    const downLimitBytes = parseInt(config.throttleDownloadLimit, 10) === 0 ? 0 : (parseInt(config.throttleDownloadLimit, 10) || 1024) * 1024;
    const upLimitBytes = parseInt(config.throttleUploadLimit, 10) === 0 ? 0 : (parseInt(config.throttleUploadLimit, 10) || 512) * 1024;
    cmd += `set net:limit-total-rate ${downLimitBytes}:${upLimitBytes}\n`;
    cmd += `set net:limit-rate ${downLimitBytes}:${upLimitBytes}\n`;
    const limitMsg = `[Throttle] Bandwidth limits active: Download ${config.throttleDownloadLimit} KB/s, Upload ${config.throttleUploadLimit} KB/s\n`;
    appendLog('pull', limitMsg);
    broadcast({ type: 'log', workflow: 'pull', textRaw: limitMsg, textClean: limitMsg });
  }

  if (isDirectory) {
    cmd += `set mirror:use-pget-n ${nsegment}\n`;
    cmd += `set mirror:parallel-transfer-count ${nfile}\n`;
    cmd += `set mirror:parallel-directories yes\n`;

    // Same profile-level sync behavior settings the full Pull Sync honors,
    // applied here for consistency - a folder pulled via Explorer should
    // behave the same as one pulled by the full sync. Deliberately NOT
    // including --Move (unlike the full sync): a one-off Explorer pull
    // shouldn't silently delete the remote source.
    let mirrorFlags = '-c -v --no-perms';   // modes come from UMASK, not from the remote side
    if (config.syncDelete) mirrorFlags += ' --delete';
    if (dryRun) mirrorFlags += ' --dry-run';
    if (config.syncIgnoreTime) mirrorFlags += ' --ignore-time';
    if (config.syncOnlyMissing) mirrorFlags += ' --only-missing';
    if (config.excludePatterns) {
      config.excludePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean).forEach(pat => {
        mirrorFlags += ` -X "${pat}"`;
      });
    }
    if (config.includePatterns) {
      config.includePatterns.split(',').map(p => escapeLftpArg(p).trim()).filter(Boolean).forEach(pat => {
        mirrorFlags += ` -I "${pat}"`;
      });
    }

    cmd += `mirror ${mirrorFlags} "${escapedRemote}/" "${escapedLocalDest}"\n`;
  } else {
    cmd += `set pget:default-n ${nsegment}\n`;
    cmd += `pget -n ${nsegment} -c "${escapedRemote}" -o "${escapedLocalDest}"\n`;
  }
  // See the matching note in pushSingleItem - `wait all` keeps `quit` from
  // running while pget chunk jobs are still alive and forking lftp away.
  cmd += `wait all\n`;
  cmd += `quit\n`;

  let stderr = '';
  lftpProcess.stderr.on('data', (data) => { stderr += data.toString(); });

  lftpProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    const job = explorerJobs.pull.get(jobId);
    if (job && job.aborted) {
      return finish(null, { aborted: true });
    }

    if (code !== 0) {
      return finish(new Error(maskSecrets(stderr.trim(), [pass]) || transferOutput.lastError() || `lftp exited with code ${code}`));
    }

    // Exit code 0 is not proof of completion if lftp forked away mid-transfer.
    if (transferOutput.detached()) {
      return finish(new Error('lftp moved the transfer to the background, so it could not be confirmed as complete. The file may still be transferring on the server.'));
    }

    // mirror --dry-run never wrote anything to localDest, so there's nothing
    // for fixOwnershipAndPermissions to act on - skip it rather than touching
    // permissions on a path that may not even exist (or pre-existed for an
    // unrelated reason).
    if (dryRun) {
      return finish(null, { dryRun: true });
    }

    const puid = process.env.PUID || '99';
    const pgid = process.env.PGID || '100';
    fixOwnershipAndPermissions(localDest, puid, pgid, () => finish(null));
  });

  if (lftpProcess.stdin) {
    lftpProcess.stdin.on('error', (err) => {
      console.error('pullSingleItem stdin error:', err);
    });
    try {
      sendLftpScriptToPty(lftpProcess, cmd);
    } catch (e) {
      console.error('Error writing to pullSingleItem stdin:', e);
    }
  }
}

const CLEANUP_DIR_PRESENT_MARKER = '__LSM_CLEANUP_DIR_PRESENT__';

function cleanupRemotePullDir(config, host, port, login, pass, hasKey, escapedRemotePush) {
  console.log('[Pull] Starting remote directory cleanup and file reversion...');
  
  const lftpProcess = spawn(lftpBinFor('pull'));
  let resolved = false;
  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      // The whole tree, so its ssh isn't left behind holding a process slot.
      signalTree(getDescendantPids(lftpProcess.pid), 'SIGKILL');
      console.error('[Pull] Remote directory cleanup timed out after 45s.');
    }
  }, 45000);

  lftpProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      console.error('[Pull] Remote directory cleanup spawn error:', err);
    }
  });

  let cmd = '';
  if (hasKey) {
    cmd += `set sftp:connect-program "${sshBinFor('pull')} -a -x -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=15 -o ServerAliveInterval=15 -o ServerAliveCountMax=3 -i ${SSH_KEY_PATH}"\n`;
  }
  cmd += `open -p "${port}" -u "${login},${pass}" sftp://"${host}"\n`;
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set cache:enable no\n`;
  cmd += `set net:timeout 15\n`;
  cmd += `set net:max-retries 2\n`;
  cmd += `set net:reconnect-interval-base 5\n`;
  cmd += `set net:reconnect-interval-max 5\n`;
  // Most runs never create the temp _lftp directory, and running mmv/rmdir
  // on one that isn't there filled the log with errors after every pull,
  // burying real failures. Only touch it if it exists; the marker tells the
  // close handler which case it was.
  cmd += `cls -d "${escapedRemotePush}_lftp" || exit 0\n`;
  cmd += `echo ${CLEANUP_DIR_PRESENT_MARKER}\n`;
  // Move files from temp _lftp directory back to remotePushDir
  cmd += `mmv "${escapedRemotePush}_lftp/*" "${escapedRemotePush}/"\n`;
  // Clean up the temp directory (only deletes if empty)
  cmd += `rmdir "${escapedRemotePush}_lftp"\n`;
  cmd += `quit\n`;

  let stdout = '';
  lftpProcess.stdout.on('data', (data) => {
    stdout += data.toString();
  });

  let stderr = '';
  lftpProcess.stderr.on('data', (data) => {
    stderr += data.toString();
  });

  lftpProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    if (code !== 0) {
      console.error('[Pull] Remote directory cleanup failed (exit code:', code, '):', stderr.trim());
    } else if (!stdout.includes(CLEANUP_DIR_PRESENT_MARKER)) {
      console.log('[Pull] No temporary _lftp directory on the remote; nothing to clean up.');
    } else {
      console.log('[Pull] Remote directory cleanup and file reversion completed successfully.');
    }
  });

  if (lftpProcess.stdin) {
    lftpProcess.stdin.on('error', (err) => {
      console.error('cleanupRemotePullDir stdin error:', err);
    });
    try {
      lftpProcess.stdin.write(cmd);
      lftpProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to cleanupRemotePullDir stdin:', e);
    }
  }
}

// File Explorer Endpoints
//
// Paths and names must be plain strings: `?path=a&path=b` or a JSON array would
// otherwise reach path/lftp code as an array, which skips string checks and
// throws in places that aren't expecting it.
app.use('/api/explorer', (req, res, next) => {
  const fields = [req.query.path, req.query.type];
  if (req.body && typeof req.body === 'object') {
    fields.push(req.body.path, req.body.type, req.body.newName);
  }
  if (fields.some(v => v !== undefined && typeof v !== 'string')) {
    return res.status(400).json({ error: 'Invalid request parameters' });
  }
  next();
});

app.get('/api/explorer/local', (req, res) => {
  const config = getActiveConfig();
  const dirType = req.query.type; // 'push' or 'pull'
  const relPath = req.query.path || '/';
  
  let baseDir = '';
  if (dirType === 'push') {
    baseDir = config.localPushDir || '/local-push';
  } else if (dirType === 'pull') {
    baseDir = config.localPullDir || '/local-pull';
  } else {
    return res.status(400).json({ error: 'Invalid directory type parameter' });
  }

  // Security: prevent directory traversal
  const resolvedPath = path.resolve(baseDir, relPath.replace(/^\/+/, ''));
  if (!isPathWithinBase(resolvedPath, baseDir)) {
    return res.status(403).json({ error: 'Access denied: Directory traversal detected' });
  }

  if (!fs.existsSync(resolvedPath)) {
    try {
      fs.mkdirSync(resolvedPath, { recursive: true });
    } catch (e) {
      console.error('Failed to create missing local directory:', e);
      return res.status(500).json({ error: 'Failed to create local directory: ' + e.message });
    }
  }

  fs.readdir(resolvedPath, { withFileTypes: true }, (err, dirents) => {
    if (err) {
      return res.status(500).json({ error: 'Failed to read local directory: ' + err.message });
    }

    const files = [];
    let completed = 0;
    if (dirents.length === 0) {
      return res.json([]);
    }

    dirents.forEach(dirent => {
      const fullFilePath = path.join(resolvedPath, dirent.name);
      fs.stat(fullFilePath, (statErr, stats) => {
        completed++;
        if (!statErr) {
          files.push({
            name: dirent.name,
            isDirectory: dirent.isDirectory(),
            size: stats.size,
            mtime: stats.mtime.toISOString().replace('T', ' ').substring(0, 16),
            mtimeEpoch: stats.mtime.getTime()
          });
        }

        if (completed === dirents.length) {
          files.sort((a, b) => {
            if (a.isDirectory && !b.isDirectory) return -1;
            if (!a.isDirectory && b.isDirectory) return 1;
            return a.name.localeCompare(b.name);
          });
          res.json(files);
        }
      });
    });
  });
});

app.get('/api/explorer/remote', (req, res) => {
  const relPath = req.query.path || '/';
  getRemoteListing(relPath, (err, files) => {
    if (err) {
      console.error('Remote listing error:', err);
      return res.status(500).json({ error: 'Failed to read remote directory: ' + err.message });
    }
    res.json(files);
  });
});

app.post('/api/explorer/local/delete', (req, res) => {
  const config = getActiveConfig();
  const { type: dirType, path: relPath } = req.body;
  if (!dirType || !relPath) {
    return res.status(400).json({ error: 'Directory type and path are required' });
  }

  let baseDir = '';
  if (dirType === 'push') {
    baseDir = config.localPushDir || '/local-push';
  } else if (dirType === 'pull') {
    baseDir = config.localPullDir || '/local-pull';
  } else {
    return res.status(400).json({ error: 'Invalid directory type parameter' });
  }

  const resolvedPath = path.resolve(baseDir, relPath.replace(/^\/+/, ''));
  if (!isPathWithinBase(resolvedPath, baseDir)) {
    return res.status(403).json({ error: 'Access denied: Directory traversal detected' });
  }

  if (!fs.existsSync(resolvedPath)) {
    return res.status(404).json({ error: 'File or directory does not exist' });
  }

  if (config.syncDryRun) {
    return res.json({ success: true, dryRun: true });
  }

  fs.rm(resolvedPath, { recursive: true, force: true }, (err) => {
    if (err) {
      return res.status(500).json({ error: 'Failed to delete file: ' + err.message });
    }
    res.json({ success: true });
  });
});

app.post('/api/explorer/local/rename', (req, res) => {
  const config = getActiveConfig();
  const { type: dirType, path: relPath, newName } = req.body;
  if (!dirType || !relPath || !newName) {
    return res.status(400).json({ error: 'Directory type, path, and new name are required' });
  }
  if (newName.includes('/') || newName === '.' || newName === '..') {
    return res.status(400).json({ error: 'Invalid new name' });
  }

  let baseDir = '';
  if (dirType === 'push') {
    baseDir = config.localPushDir || '/local-push';
  } else if (dirType === 'pull') {
    baseDir = config.localPullDir || '/local-pull';
  } else {
    return res.status(400).json({ error: 'Invalid directory type parameter' });
  }

  const resolvedOldPath = path.resolve(baseDir, relPath.replace(/^\/+/, ''));
  if (!isPathWithinBase(resolvedOldPath, baseDir)) {
    return res.status(403).json({ error: 'Access denied: Directory traversal detected' });
  }
  if (!fs.existsSync(resolvedOldPath)) {
    return res.status(404).json({ error: 'File or directory does not exist' });
  }

  const resolvedNewPath = path.join(path.dirname(resolvedOldPath), newName);
  if (!isPathWithinBase(resolvedNewPath, baseDir)) {
    return res.status(403).json({ error: 'Access denied: Directory traversal detected' });
  }
  if (fs.existsSync(resolvedNewPath)) {
    return res.status(409).json({ error: 'An item with that name already exists' });
  }

  if (config.syncDryRun) {
    return res.json({ success: true, dryRun: true });
  }

  fs.rename(resolvedOldPath, resolvedNewPath, (err) => {
    if (err) {
      return res.status(500).json({ error: 'Failed to rename: ' + err.message });
    }
    res.json({ success: true });
  });
});

app.post('/api/explorer/remote/delete', (req, res) => {
  const { path: remotePath } = req.body;
  if (!remotePath) {
    return res.status(400).json({ error: 'Remote path is required' });
  }

  if (getActiveConfig().syncDryRun) {
    return res.json({ success: true, dryRun: true });
  }

  deleteRemoteFile(remotePath, (err) => {
    if (err) {
      console.error('Remote deletion error:', err);
      return res.status(500).json({ error: 'Failed to delete remote file: ' + err.message });
    }
    res.json({ success: true });
  });
});

app.post('/api/explorer/remote/rename', (req, res) => {
  const { path: remotePath, newName } = req.body;
  if (!remotePath || !newName) {
    return res.status(400).json({ error: 'Remote path and new name are required' });
  }
  if (newName.includes('/') || newName === '.' || newName === '..') {
    return res.status(400).json({ error: 'Invalid new name' });
  }

  if (getActiveConfig().syncDryRun) {
    return res.json({ success: true, dryRun: true });
  }

  const parentDir = path.posix.dirname(trimTrailing(remotePath, '/'));
  const newPath = parentDir === '.' || parentDir === '' ? `/${newName}` : `${parentDir}/${newName}`;

  renameRemoteFile(remotePath, newPath, (err) => {
    if (err) {
      console.error('Remote rename error:', err);
      return res.status(500).json({ error: 'Failed to rename remote item: ' + err.message });
    }
    res.json({ success: true });
  });
});

app.post('/api/explorer/remote/create', (req, res) => {
  const { path: remotePath } = req.body;
  if (!remotePath) {
    return res.status(400).json({ error: 'Remote path is required' });
  }

  if (getActiveConfig().syncDryRun) {
    return res.json({ success: true, dryRun: true });
  }

  createRemoteDir(remotePath, (err) => {
    if (err) {
      console.error('Remote directory creation error:', err);
      return res.status(500).json({ error: 'Failed to create remote directory: ' + err.message });
    }
    res.json({ success: true });
  });
});

// Pushes a single item selected in the File Explorer's local pane to the
// configured remote push destination. Distinct from a full Push Sync: it
// transfers exactly one file/folder on demand and never deletes the source.
app.post('/api/explorer/local/push', (req, res) => {
  const config = getActiveConfig();
  const { type: dirType, path: relPath } = req.body;
  if (!dirType || !relPath) {
    return res.status(400).json({ error: 'Directory type and path are required' });
  }

  let baseDir = '';
  if (dirType === 'push') {
    baseDir = config.localPushDir || '/local-push';
  } else if (dirType === 'pull') {
    baseDir = config.localPullDir || '/local-pull';
  } else {
    return res.status(400).json({ error: 'Invalid directory type parameter' });
  }

  const resolvedPath = path.resolve(baseDir, relPath.replace(/^\/+/, ''));
  if (!isPathWithinBase(resolvedPath, baseDir)) {
    return res.status(403).json({ error: 'Access denied: Directory traversal detected' });
  }
  if (!fs.existsSync(resolvedPath)) {
    return res.status(404).json({ error: 'File or directory does not exist' });
  }

  const itemName = path.basename(resolvedPath);
  let stats;
  try {
    stats = fs.statSync(resolvedPath);
  } catch (e) {
    return res.status(500).json({ error: 'Failed to stat file: ' + e.message });
  }

  const startMsg = `[Explorer] Pushing "${itemName}" to remote destination...\n`;
  appendLog('push', startMsg);
  broadcast({ type: 'log', workflow: 'push', textRaw: startMsg, textClean: startMsg });

  pushSingleItem(resolvedPath, itemName, stats.isDirectory(), (err, result) => {
    if (err) {
      const errMsg = `[Explorer] Push failed for "${itemName}": ${err.message}\n`;
      appendLog('push', errMsg);
      broadcast({ type: 'log', workflow: 'push', textRaw: errMsg, textClean: errMsg });
      dispatchNotification('explorerFailure', { workflow: 'push', itemName, error: err.message });
      return res.status(500).json({ error: err.message });
    }
    // A user-aborted transfer exits 0 (SIGTERM'd `script`), so it must be
    // reported as aborted rather than announced as a completed transfer.
    if (result && result.aborted) {
      const abortMsg = `[Explorer] Push aborted: "${itemName}"\n`;
      appendLog('push', abortMsg);
      broadcast({ type: 'log', workflow: 'push', textRaw: abortMsg, textClean: abortMsg });
      return res.json({ success: false, aborted: true });
    }
    const dryRun = !!(result && result.dryRun);
    const doneMsg = dryRun
      ? `[Explorer] Dry run: would push "${itemName}" to remote destination (no changes made)\n`
      : `[Explorer] Push complete: "${itemName}"\n`;
    appendLog('push', doneMsg);
    broadcast({ type: 'log', workflow: 'push', textRaw: doneMsg, textClean: doneMsg });
    // A dry run didn't actually move anything - don't announce it as a transfer.
    if (!dryRun) dispatchNotification('explorerSuccess', { workflow: 'push', itemName });
    res.json({ success: true, dryRun });
  });
});

// Pulls a single item selected in the File Explorer's remote pane down to the
// configured local pull destination. Distinct from a full Pull Sync: it
// transfers exactly one file/folder on demand.
app.post('/api/explorer/remote/pull', (req, res) => {
  const { path: remotePath, isDirectory } = req.body;
  if (!remotePath) {
    return res.status(400).json({ error: 'Remote path is required' });
  }

  const itemName = path.posix.basename(trimTrailing(remotePath, '/')) || remotePath;

  const startMsg = `[Explorer] Pulling "${itemName}" from remote...\n`;
  appendLog('pull', startMsg);
  broadcast({ type: 'log', workflow: 'pull', textRaw: startMsg, textClean: startMsg });

  pullSingleItem(remotePath, itemName, !!isDirectory, (err, result) => {
    if (err) {
      const errMsg = `[Explorer] Pull failed for "${itemName}": ${err.message}\n`;
      appendLog('pull', errMsg);
      broadcast({ type: 'log', workflow: 'pull', textRaw: errMsg, textClean: errMsg });
      dispatchNotification('explorerFailure', { workflow: 'pull', itemName, error: err.message });
      return res.status(500).json({ error: err.message });
    }
    // See the matching note in the push endpoint: an aborted transfer exits 0.
    if (result && result.aborted) {
      const abortMsg = `[Explorer] Pull aborted: "${itemName}"\n`;
      appendLog('pull', abortMsg);
      broadcast({ type: 'log', workflow: 'pull', textRaw: abortMsg, textClean: abortMsg });
      return res.json({ success: false, aborted: true });
    }
    const dryRun = !!(result && result.dryRun);
    const doneMsg = dryRun
      ? `[Explorer] Dry run: would pull "${itemName}" from remote (no changes made)\n`
      : `[Explorer] Pull complete: "${itemName}"\n`;
    appendLog('pull', doneMsg);
    broadcast({ type: 'log', workflow: 'pull', textRaw: doneMsg, textClean: doneMsg });
    if (!dryRun) dispatchNotification('explorerSuccess', { workflow: 'pull', itemName });
    res.json({ success: true, dryRun });
  });
});

// Express API Routes
app.get('/api/status', (req, res) => {
  const history = getHistory();
  const fullConfig = getConfig();
  res.json({
    push: {
      isSyncing: pushState.isSyncing,
      status: pushState.status,
      pausedAt: pushState.pausedAt,
      startTime: pushState.startTime,
      lastCompleted: pushState.lastCompleted
    },
    pull: {
      isSyncing: pullState.isSyncing,
      status: pullState.status,
      pausedAt: pullState.pausedAt,
      startTime: pullState.startTime,
      lastCompleted: pullState.lastCompleted
    },
    history,
    runGuard: runGuardSnapshot(),
    pushAverageSpeed30Days: getAverageSpeed30Days('push'),
    pullAverageSpeed30Days: getAverageSpeed30Days('pull'),
    config: sanitizeConfigForClient(getActiveConfig()),
    profiles: sanitizeProfilesForClient(fullConfig.profiles),
    activeProfileId: fullConfig.activeProfileId
  });
});

app.get('/api/ssh/status', (req, res) => {
  const privateKeyPath = '/config/id_rsa';
  const publicKeyPath = '/config/id_rsa.pub';
  const exists = fs.existsSync(privateKeyPath) && fs.existsSync(publicKeyPath);
  let publicKey = '';
  if (exists) {
    try {
      publicKey = fs.readFileSync(publicKeyPath, 'utf8').trim();
    } catch (e) {
      console.error('Error reading SSH public key:', e);
    }
  }
  res.json({ exists, publicKey });
});

app.post('/api/ssh/generate', (req, res) => {
  const privateKeyPath = '/config/id_rsa';
  const publicKeyPath = '/config/id_rsa.pub';

  if (fs.existsSync(privateKeyPath) && fs.existsSync(publicKeyPath)) {
    return res.json({ success: true, message: 'SSH key-pair already exists.' });
  }

  // Ed25519: smaller and faster than RSA at equal or better strength, and
  // supported by every OpenSSH since 6.5. Still saved as id_rsa so existing
  // paths and installs keep working; ssh reads the key type from the file.
  // execFile passes arguments directly, with no shell in between.
  execFile('ssh-keygen', ['-t', 'ed25519', '-f', privateKeyPath, '-N', '', '-C', 'lftp-sync-manager'], (err, stdout, stderr) => {
    if (err) {
      console.error('Error generating SSH key-pair:', err, stderr);
      return res.status(500).json({ error: `Failed to generate SSH keys: ${err.message || stderr}` });
    }

    try {
      fs.chmodSync(privateKeyPath, 0o600);
      fs.chmodSync(publicKeyPath, 0o644);
    } catch (e) {
      console.error('Error setting SSH key permissions:', e);
    }
    // ssh reads the key from its private copy, so refresh that.
    prepareSshRuntimeCopies();

    let publicKey = '';
    try {
      publicKey = fs.readFileSync(publicKeyPath, 'utf8').trim();
    } catch (e) {
      console.error('Error reading generated public key:', e);
    }

    res.json({ success: true, message: 'SSH key-pair generated successfully.', publicKey });
  });
});

app.post('/api/ssh/authorize', (req, res) => {
  const { host, port, login } = req.body;
  if (!host || !login || !req.body.pass) {
    return res.status(400).json({ error: 'Host, login, and password are required to authorize the SSH key.' });
  }
  const pass = resolveMaskedPassword(req.body.pass, host, login);
  if (!pass) {
    return res.status(400).json({ error: 'No stored password found for this connection. Enter the password to authorize the SSH key.' });
  }

  const privateKeyPath = '/config/id_rsa';
  const publicKeyPath = '/config/id_rsa.pub';

  if (!fs.existsSync(privateKeyPath) || !fs.existsSync(publicKeyPath)) {
    return res.status(400).json({ error: 'SSH key-pair does not exist. Please generate keys first.' });
  }

  let pubKeyContent;
  try {
    pubKeyContent = fs.readFileSync(publicKeyPath, 'utf8').trim();
  } catch (err) {
    return res.status(500).json({ error: `Failed to read public key: ${err.message}` });
  }

  const hostVal = sanitizeLftpHost(host);
  const portVal = parseInt(port, 10) || 22;
  const loginVal = escapeLftpArg(login);
  const passVal = escapeLftpArg(pass);

  const tempAuthKeysPath = '/config/authorized_keys.temp';
  
  if (fs.existsSync(tempAuthKeysPath)) {
    try {
      fs.unlinkSync(tempAuthKeysPath);
    } catch (e) {}
  }

  const authProcess = spawn('lftp');
  let resolved = false;

  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      authProcess.kill('SIGKILL');
      res.json({ success: false, error: 'Connection timed out during SSH key authorization (15s).' });
    }
  }, 15000);

  authProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      res.json({ success: false, error: `Failed to spawn authorization process: ${err.message}` });
    }
  });

  let cmd = `open -p "${portVal}" -u "${loginVal},${passVal}" sftp://"${hostVal}"
set sftp:auto-confirm yes
set net:timeout 10
set net:max-retries 1
mkdir -f .ssh
chmod 700 .ssh
get .ssh/authorized_keys -o "${tempAuthKeysPath}"
quit
`;

  if (authProcess.stdin) {
    authProcess.stdin.on('error', (err) => {
      console.error('authProcess stdin error:', err);
    });
    try {
      authProcess.stdin.write(cmd);
      authProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to authProcess stdin:', e);
    }
  }

  let stderrOutput = '';
  authProcess.stderr.on('data', (data) => {
    stderrOutput += data.toString();
  });

  authProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    let existingContent = '';
    if (fs.existsSync(tempAuthKeysPath)) {
      try {
        existingContent = fs.readFileSync(tempAuthKeysPath, 'utf8');
      } catch (err) {
        console.error('Error reading downloaded authorized_keys:', err);
      }
    }

    if (!existingContent.includes(pubKeyContent)) {
      existingContent = existingContent.trim() + '\n' + pubKeyContent + '\n';
    }

    try {
      fs.writeFileSync(tempAuthKeysPath, existingContent);
    } catch (err) {
      return res.status(500).json({ error: `Failed to write temporary authorized_keys: ${err.message}` });
    }

    const uploadProcess = spawn('lftp');
    let uploadResolved = false;

    const uploadTimeoutId = setTimeout(() => {
      if (!uploadResolved) {
        uploadResolved = true;
        uploadProcess.kill('SIGKILL');
        res.json({ success: false, error: 'Upload timeout during SSH key authorization.' });
      }
    }, 15000);

    uploadProcess.on('error', (err) => {
      clearTimeout(uploadTimeoutId);
      if (!uploadResolved) {
        uploadResolved = true;
        res.json({ success: false, error: `Failed to spawn upload process: ${err.message}` });
      }
    });

    let uploadCmd = `open -p "${portVal}" -u "${loginVal},${passVal}" sftp://"${hostVal}"
set sftp:auto-confirm yes
set net:timeout 10
set net:max-retries 1
put "${tempAuthKeysPath}" -o .ssh/authorized_keys
chmod 600 .ssh/authorized_keys
quit
`;

    if (uploadProcess.stdin) {
      uploadProcess.stdin.on('error', (err) => {
        console.error('uploadProcess stdin error:', err);
      });
      try {
        uploadProcess.stdin.write(uploadCmd);
        uploadProcess.stdin.end();
      } catch (e) {
        console.error('Error writing to uploadProcess stdin:', e);
      }
    }

    let uploadStderr = '';
    uploadProcess.stderr.on('data', (data) => {
      uploadStderr += data.toString();
    });

    uploadProcess.on('close', (uploadCode) => {
      clearTimeout(uploadTimeoutId);
      if (uploadResolved) return;
      uploadResolved = true;

      try {
        if (fs.existsSync(tempAuthKeysPath)) {
          fs.unlinkSync(tempAuthKeysPath);
        }
      } catch (e) {
        console.error('Error deleting temp authorized_keys file:', e);
      }

      if (uploadCode === 0) {
        const fullConfig = getConfig();
        const profile = (fullConfig.profiles || []).find(p => p.host === host && p.login === login);
        if (profile) {
          profile.pass = '';
          saveConfig(fullConfig);
        }
        res.json({ success: true, message: 'SSH public key has been successfully installed and authorized on the remote server! Connection password has been cleared.' });
      } else {
        res.json({ success: false, error: maskSecrets(uploadStderr.trim(), [passVal, pass]) || `Upload failed with exit code ${uploadCode}` });
      }
    });
  });
});

app.get('/api/config', (req, res) => {
  res.json(sanitizeConfigForClient(getConfig()));
});

app.post('/api/config', (req, res) => {
  // sessionSecret and authPass must never be settable directly from the client:
  // sessionSecret is the server's session-signing key (accepting a client-supplied
  // value would let anyone forge admin session cookies), and authPass is only ever
  // allowed to be set via the hashPassword() path below, never as a raw value.
  delete req.body.sessionSecret;
  delete req.body.authPass;

  const storedConfig = getConfig();
  const newConfig = { ...storedConfig, ...req.body };

  // The client is never sent real SFTP passwords or the MFA secret, only a mask.
  // Swap the stored values back in before anything below validates or persists,
  // otherwise saving an unrelated setting would overwrite every credential with
  // the literal mask string.
  restoreMaskedSecrets(newConfig, storedConfig);

  // Validate global averageSpeedDays
  const avgDaysVal = parseInt(newConfig.averageSpeedDays, 10);
  if (isNaN(avgDaysVal) || avgDaysVal < 1 || avgDaysVal > 90) {
    return res.status(400).json({ error: 'Average Speed Days must be a valid integer between 1 and 90.' });
  }
  newConfig.averageSpeedDays = avgDaysVal;

  // Handle password hashing if provided
  let passwordChanged = false;
  if (req.body.authPassword) {
    const plainPass = String(req.body.authPassword).trim();
    if (plainPass.length < 8) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long.' });
    }
    newConfig.authPass = hashPassword(plainPass);
    passwordChanged = true;
  }
  delete newConfig.authPassword;

  // Validate global auth/mfa configurations
  if (newConfig.authEnabled) {
    newConfig.authUser = String(newConfig.authUser || '').trim();
    if (!newConfig.authUser) {
      return res.status(400).json({ error: 'Username is required when authentication is enabled.' });
    }
    if (!newConfig.authPass) {
      return res.status(400).json({ error: 'Password is required when authentication is enabled.' });
    }
    if (newConfig.mfaEnabled && !newConfig.mfaSecret) {
      return res.status(400).json({ error: 'MFA Secret is required when MFA is enabled.' });
    }
  }

  // Validate cron schedule formats for each profile
  if (newConfig.profiles && Array.isArray(newConfig.profiles)) {
    for (const p of newConfig.profiles) {
      if (p.pushCronEnabled && p.pushCronSchedule) {
        if (!cron.validate(p.pushCronSchedule)) {
          return res.status(400).json({ error: `Invalid Push Cron Schedule in profile "${p.name}".` });
        }
      }
      if (p.pullCronEnabled && p.pullCronSchedule) {
        if (!cron.validate(p.pullCronSchedule)) {
          return res.status(400).json({ error: `Invalid Pull Cron Schedule in profile "${p.name}".` });
        }
      }
    }
  }

  // We explicitly DO NOT validate host, login, and directories on save to allow users to save partial configs.
  // Enforced at transfer runtime only.

  // Changing the password must actually revoke access for anyone holding an
  // old session cookie - otherwise "change your password", the standard
  // response to a suspected compromise, does nothing for up to the 30-day
  // token lifetime. Session tokens are HMAC'd with sessionSecret and there is
  // no server-side session store, so rotating the secret is what invalidates
  // them. The current admin is re-issued a fresh cookie below so they aren't
  // signed out by their own password change.
  if (passwordChanged) {
    newConfig.sessionSecret = crypto.randomBytes(32).toString('hex');
  }

  if (saveConfig(newConfig)) {
    setupScheduler();
    if (passwordChanged && newConfig.authEnabled && newConfig.authUser) {
      res.cookie('lftp_session', generateSignedToken(newConfig.authUser), {
        httpOnly: true,
        secure: req.secure,
        sameSite: 'lax',
        maxAge: 30 * 24 * 60 * 60 * 1000
      });
    }
    res.json({ success: true, config: sanitizeConfigForClient(getActiveConfig()), profiles: sanitizeProfilesForClient(newConfig.profiles), activeProfileId: newConfig.activeProfileId, sessionsRevoked: passwordChanged });
  } else {
    res.status(500).json({ error: 'Failed to write configuration file' });
  }
});

// Sends a one-off test notification for a channel as currently edited in the
// settings form, without requiring it to be saved first — the whole point is
// letting a user verify a webhook URL/token works before relying on it.
app.post('/api/notifications/test', async (req, res) => {
  const { channel } = req.body;
  if (!channel || !channel.type) {
    return res.status(400).json({ error: 'A channel configuration is required' });
  }
  const sender = NOTIFICATION_SENDERS[channel.type];
  if (!sender) {
    return res.status(400).json({ error: `Unknown channel type: ${channel.type}` });
  }
  // An already-saved channel's credentials reach the form as the mask, so testing
  // it without re-typing them has to resolve against what's stored.
  const resolvedChannel = resolveMaskedChannelSecrets(channel);
  try {
    await sender(resolvedChannel, 'test', { workflow: 'push', durationSeconds: 0 });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

app.post('/api/profiles/active', (req, res) => {
  const { activeProfileId } = req.body;
  if (!activeProfileId) {
    return res.status(400).json({ error: 'activeProfileId is required' });
  }

  const fullConfig = getConfig();
  const profileExists = (fullConfig.profiles || []).some(p => p.id === activeProfileId);
  if (!profileExists) {
    return res.status(400).json({ error: 'Profile not found' });
  }

  fullConfig.activeProfileId = activeProfileId;
  if (saveConfig(fullConfig)) {
    // Re-initialize schedules and watchers for the new active profile
    setupScheduler();
    
    // Broadcast active profile switch
    broadcast({
      type: 'profile_switched',
      activeProfileId,
      config: sanitizeConfigForClient(getActiveConfig())
    });

    res.json({ success: true, activeProfileId, config: sanitizeConfigForClient(getActiveConfig()) });
  } else {
    res.status(500).json({ error: 'Failed to switch active profile' });
  }
});

app.post('/api/test-connection', (req, res) => {
  const { host, port, login } = req.body;
  if (!host || !login) {
    return res.status(400).json({ error: 'Host and login are required to test connection.' });
  }
  const pass = resolveMaskedPassword(req.body.pass, host, login);

  const hostVal = sanitizeLftpHost(host);
  const portVal = parseInt(port, 10) || 22;
  const loginVal = escapeLftpArg(login);
  const hasKey = hasSshKey();
  const passVal = pass ? escapeLftpArg(pass) : (hasKey ? 'dummy' : '');

  const testProcess = spawn('lftp');
  let resolved = false;

  const timeoutId = setTimeout(() => {
    if (!resolved) {
      resolved = true;
      testProcess.kill('SIGKILL');
      res.json({ success: false, error: 'Connection timed out (10s)' });
    }
  }, 10000);

  testProcess.on('error', (err) => {
    clearTimeout(timeoutId);
    if (!resolved) {
      resolved = true;
      res.json({ success: false, error: `Failed to spawn connection test: ${err.message}` });
    }
  });

  let cmd = '';
  if (hasKey) {
    cmd += `set sftp:connect-program "ssh -a -x -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=${SSH_KNOWN_HOSTS} -o ConnectTimeout=5 -o ServerAliveInterval=5 -o ServerAliveCountMax=2 -i ${SSH_KEY_PATH}"\n`;
  }
  cmd += `open -p "${portVal}" -u "${loginVal},${passVal}" sftp://"${hostVal}"\n`;
  cmd += `set sftp:auto-confirm yes\n`;
  cmd += `set net:timeout 5\n`;
  cmd += `set net:max-retries 1\n`;
  cmd += `ls; quit\n`;

  if (testProcess.stdin) {
    testProcess.stdin.on('error', (err) => {
      console.error('testProcess stdin error:', err);
    });
    try {
      testProcess.stdin.write(cmd);
      testProcess.stdin.end();
    } catch (e) {
      console.error('Error writing to testProcess stdin:', e);
    }
  }

  let stderrOutput = '';
  testProcess.stderr.on('data', (data) => {
    stderrOutput += data.toString();
  });

  let stdoutOutput = '';
  testProcess.stdout.on('data', (data) => {
    stdoutOutput += data.toString();
  });

  testProcess.on('close', (code) => {
    clearTimeout(timeoutId);
    if (resolved) return;
    resolved = true;

    if (code === 0) {
      res.json({ success: true });
    } else {
      const errMsg = stderrOutput || stdoutOutput || `Failed with exit code ${code}`;
      res.json({ success: false, error: maskSecrets(errMsg.trim(), [passVal, pass]) });
    }
  });
});



app.get('/api/history', (req, res) => {
  res.json(getHistory());
});

app.post('/api/sync/start/:workflow', (req, res) => {
  const { workflow } = req.params;
  if (workflow === 'push') {
    if (pushState.status === 'paused') {
      return res.status(400).json({ error: 'Push Sync is paused' });
    }
    if (pushState.isSyncing) {
      return res.status(400).json({ error: 'Push Sync is already running' });
    }
    const blocked = syncBlockReason('push');
    if (blocked) {
      return res.status(409).json({ error: blocked });
    }
    setTimeout(runPushSync, 0);
    return res.json({ success: true, message: 'Push Sync started' });
  } else if (workflow === 'pull') {
    if (pullState.status === 'paused') {
      return res.status(400).json({ error: 'Pull Sync is paused' });
    }
    if (pullState.isSyncing) {
      return res.status(400).json({ error: 'Pull Sync is already running' });
    }
    const blocked = syncBlockReason('pull');
    if (blocked) {
      return res.status(409).json({ error: blocked });
    }
    setTimeout(runPullSync, 0);
    return res.json({ success: true, message: 'Pull Sync started' });
  } else {
    return res.status(400).json({ error: 'Invalid workflow parameter' });
  }
});

// Clears a wedged state (or a run lock held by leftover processes) by hand.
app.post('/api/sync/reset-guard/:workflow', (req, res) => {
  const { workflow } = req.params;
  if (!SYNC_WORKFLOWS.includes(workflow)) {
    return res.status(400).json({ error: 'Invalid workflow parameter' });
  }
  resetRunGuard(workflow);
  return res.json({ success: true, runGuard: runGuardSnapshot() });
});

// 503 when a sync is wedged, has run past SYNC_MAX_RUNTIME_MINUTES, or its
// lftp/ssh processes are piling up. Read by the image's HEALTHCHECK, so the
// container shows "unhealthy" instead of looking fine while stuck.
app.get('/api/health', (req, res) => {
  res.status(healthState.healthy ? 200 : 503).json(healthState);
});

app.post('/api/sync/stop/:workflow', (req, res) => {
  const { workflow } = req.params;
  if (workflow === 'push') {
    if (!pushState.activeProcess) {
      return res.status(400).json({ error: 'Push Sync is not running' });
    }
    killSyncProcessTree(pushState, 'push');
    const killMsg = `\n[System] Push Sync execution aborted by user.\n`;
    appendLog('push', killMsg);
    broadcast({ type: 'log', workflow: 'push', textRaw: killMsg, textClean: killMsg });
    return res.json({ success: true, message: 'Push termination signal sent' });
  } else if (workflow === 'pull') {
    if (!pullState.activeProcess) {
      return res.status(400).json({ error: 'Pull Sync is not running' });
    }
    killSyncProcessTree(pullState, 'pull');
    const killMsg = `\n[System] Pull Sync execution aborted by user.\n`;
    appendLog('pull', killMsg);
    broadcast({ type: 'log', workflow: 'pull', textRaw: killMsg, textClean: killMsg });
    return res.json({ success: true, message: 'Pull termination signal sent' });
  } else {
    return res.status(400).json({ error: 'Invalid workflow parameter' });
  }
});

app.post('/api/sync/pause/:workflow', (req, res) => {
  const { workflow } = req.params;
  if (workflow === 'push') {
    if (pushState.status === 'paused') {
      return res.json({ success: true, message: 'Push Sync already paused' });
    }
    if (pushState.status !== 'running' || !pushState.activeProcess) {
      return res.status(400).json({ error: 'Push Sync is not running' });
    }
    signalTree(getDescendantPids(pushState.activeProcess.pid), 'SIGSTOP');
    pushState.status = 'paused';
    pushState.pausedAt = new Date();
    const pauseMsg = `\n[System] Push Sync paused by user.\n`;
    appendLog('push', pauseMsg);
    broadcast({ type: 'log', workflow: 'push', textRaw: pauseMsg, textClean: pauseMsg });
    broadcast({
      type: 'status',
      push: {
        isSyncing: pushState.isSyncing,
        status: pushState.status,
        pausedAt: pushState.pausedAt,
        startTime: pushState.startTime,
        lastCompleted: pushState.lastCompleted
      },
      pull: {
        isSyncing: pullState.isSyncing,
        status: pullState.status,
        pausedAt: pullState.pausedAt,
        startTime: pullState.startTime,
        lastCompleted: pullState.lastCompleted
      }
    });
    return res.json({ success: true, message: 'Push Sync paused' });
  } else if (workflow === 'pull') {
    if (pullState.status === 'paused') {
      return res.json({ success: true, message: 'Pull Sync already paused' });
    }
    if (pullState.status !== 'running' || !pullState.activeProcess) {
      return res.status(400).json({ error: 'Pull Sync is not running' });
    }
    signalTree(getDescendantPids(pullState.activeProcess.pid), 'SIGSTOP');
    pullState.status = 'paused';
    pullState.pausedAt = new Date();
    const pauseMsg = `\n[System] Pull Sync paused by user.\n`;
    appendLog('pull', pauseMsg);
    broadcast({ type: 'log', workflow: 'pull', textRaw: pauseMsg, textClean: pauseMsg });
    broadcast({
      type: 'status',
      push: {
        isSyncing: pushState.isSyncing,
        status: pushState.status,
        pausedAt: pushState.pausedAt,
        startTime: pushState.startTime,
        lastCompleted: pushState.lastCompleted
      },
      pull: {
        isSyncing: pullState.isSyncing,
        status: pullState.status,
        pausedAt: pullState.pausedAt,
        startTime: pullState.startTime,
        lastCompleted: pullState.lastCompleted
      }
    });
    return res.json({ success: true, message: 'Pull Sync paused' });
  } else {
    return res.status(400).json({ error: 'Invalid workflow parameter' });
  }
});

app.post('/api/sync/resume/:workflow', (req, res) => {
  const { workflow } = req.params;
  if (workflow === 'push') {
    if (pushState.status === 'running') {
      return res.json({ success: true, message: 'Push Sync already running' });
    }
    if (pushState.status !== 'paused' || !pushState.activeProcess) {
      return res.status(400).json({ error: 'Push Sync is not paused' });
    }
    resumeSyncProcessTree(pushState.activeProcess.pid);
    pushState.status = 'running';
    pushState.pausedAt = null;
    const resumeMsg = `\n[System] Push Sync resumed by user.\n`;
    appendLog('push', resumeMsg);
    broadcast({ type: 'log', workflow: 'push', textRaw: resumeMsg, textClean: resumeMsg });
    broadcast({
      type: 'status',
      push: {
        isSyncing: pushState.isSyncing,
        status: pushState.status,
        pausedAt: pushState.pausedAt,
        startTime: pushState.startTime,
        lastCompleted: pushState.lastCompleted
      },
      pull: {
        isSyncing: pullState.isSyncing,
        status: pullState.status,
        pausedAt: pullState.pausedAt,
        startTime: pullState.startTime,
        lastCompleted: pullState.lastCompleted
      }
    });
    return res.json({ success: true, message: 'Push Sync resumed' });
  } else if (workflow === 'pull') {
    if (pullState.status === 'running') {
      return res.json({ success: true, message: 'Pull Sync already running' });
    }
    if (pullState.status !== 'paused' || !pullState.activeProcess) {
      return res.status(400).json({ error: 'Pull Sync is not paused' });
    }
    resumeSyncProcessTree(pullState.activeProcess.pid);
    pullState.status = 'running';
    pullState.pausedAt = null;
    const resumeMsg = `\n[System] Pull Sync resumed by user.\n`;
    appendLog('pull', resumeMsg);
    broadcast({ type: 'log', workflow: 'pull', textRaw: resumeMsg, textClean: resumeMsg });
    broadcast({
      type: 'status',
      push: {
        isSyncing: pushState.isSyncing,
        status: pushState.status,
        pausedAt: pushState.pausedAt,
        startTime: pushState.startTime,
        lastCompleted: pushState.lastCompleted
      },
      pull: {
        isSyncing: pullState.isSyncing,
        status: pullState.status,
        pausedAt: pullState.pausedAt,
        startTime: pullState.startTime,
        lastCompleted: pullState.lastCompleted
      }
    });
    return res.json({ success: true, message: 'Pull Sync resumed' });
  } else {
    return res.status(400).json({ error: 'Invalid workflow parameter' });
  }
});

// Pause / resume / abort for File Explorer transfers. Deliberately separate
// from /api/sync/* : those act on the sync state machine's single
// activeProcess, whereas Explorer transfers are an arbitrary set of concurrent
// jobs with no sync state at all. Signalling itself is identical — the whole
// descendant tree, since `script` puts lftp in its own session (see
// getDescendantPids).
app.post('/api/explorer/transfer/:workflow/:action', (req, res) => {
  const { workflow, action } = req.params;
  if (workflow !== 'push' && workflow !== 'pull') {
    return res.status(400).json({ error: 'Invalid workflow parameter' });
  }
  const jobs = explorerJobs[workflow];
  const label = workflow === 'push' ? 'Push' : 'Pull';

  if (action === 'abort') {
    // Set before killing: a batch loop's next request must be refused even if
    // it arrives while the current process is still dying.
    explorerAbortRequested[workflow] = Date.now();
    const count = jobs.size;
    for (const job of jobs.values()) {
      try {
        // `script` exits 0 when SIGTERM'd, so without this flag the close
        // handler can't distinguish a killed transfer from a completed one -
        // it would report success and fire an explorerSuccess notification.
        job.aborted = true;
        const tree = getDescendantPids(job.proc.pid);
        if (job.paused) signalTree(tree, 'SIGCONT');
        signalTree(tree, 'SIGTERM');
        setTimeout(() => {
          try { signalTree(getDescendantPids(job.proc.pid), 'SIGKILL'); } catch (e) { /* already gone */ }
        }, 5000);
      } catch (err) {
        console.error('[Explorer] Failed to abort transfer:', err.message);
      }
    }
    const msg = `[Explorer] ${label} transfer aborted by user.\n`;
    appendLog(workflow, msg);
    broadcast({ type: 'log', workflow, textRaw: msg, textClean: msg });
    return res.json({ success: true, aborted: count });
  }

  if (jobs.size === 0) {
    return res.status(400).json({ error: `No ${label} Explorer transfer is running` });
  }

  if (action === 'pause' || action === 'resume') {
    const pausing = action === 'pause';
    for (const job of jobs.values()) {
      try {
        const tree = getDescendantPids(job.proc.pid);
        if (pausing) {
          signalTree(tree, 'SIGSTOP');
        } else {
          // Second SIGCONT for the same `script` settling quirk the sync
          // resume path documents.
          signalTree(tree, 'SIGCONT');
          setTimeout(() => signalTree(getDescendantPids(job.proc.pid), 'SIGCONT'), 300);
        }
        job.paused = pausing;
      } catch (err) {
        console.error(`[Explorer] Failed to ${action} transfer:`, err.message);
      }
    }
    const msg = `[Explorer] ${label} transfer ${pausing ? 'paused' : 'resumed'} by user.\n`;
    appendLog(workflow, msg);
    broadcast({ type: 'log', workflow, textRaw: msg, textClean: msg });
    broadcastTransfers(workflow);
    return res.json({ success: true });
  }

  return res.status(400).json({ error: 'Invalid action' });
});

app.get('/api/logs/:workflow', (req, res) => {
  const { workflow } = req.params;
  const logFile = workflow === 'push' ? PUSH_LOG_FILE : PULL_LOG_FILE;
  try {
    if (!fs.existsSync(logFile)) {
      return res.send('');
    }
    const data = fs.readFileSync(logFile, 'utf8');
    const lines = data.split('\n');
    const limit = parseInt(req.query.lines, 10) || 500;
    let result = lines.slice(-limit).join('\n');
    if (req.query.redact === 'true') {
      result = redactIdentifiers(result, getConfig());
    }
    if (req.query.clean === 'true') {
      result = filterLogText(result, 1) || '';
    }
    // Without an explicit type, Express defaults a string response to
    // text/html - log content is never meant to be parsed as markup (e.g.
    // the [host]/[user] redaction placeholders above, or any coincidental
    // "<...>" in a filename, would otherwise silently vanish when viewed
    // directly in a browser tab instead of downloaded).
    res.type('text/plain').send(result);
  } catch (err) {
    res.status(500).send('Error reading logs');
  }
});

app.post('/api/logs/:workflow/clear', (req, res) => {
  const { workflow } = req.params;
  if (workflow !== 'push' && workflow !== 'pull') {
    return res.status(400).json({ error: 'Invalid workflow parameter' });
  }
  const logFile = workflow === 'push' ? PUSH_LOG_FILE : PULL_LOG_FILE;
  try {
    fs.writeFileSync(logFile, '');
    broadcast({ type: 'clear_logs', workflow });
    return res.json({ success: true, message: `Logs for ${workflow} cleared on server.` });
  } catch (err) {
    console.error('Error clearing logs:', err);
    return res.status(500).json({ error: 'Failed to clear logs on server.' });
  }
});

app.post('/api/history/clear', (req, res) => {
  try {
    fs.writeFileSync(HISTORY_FILE, JSON.stringify([], null, 2));
    broadcast({ 
      type: 'history_update', 
      history: [],
      pushAverageSpeed30Days: { speedMbps: 0, speedMBs: 0 },
      pullAverageSpeed30Days: { speedMbps: 0, speedMBs: 0 }
    });
    return res.json({ success: true, message: 'Speed history cleared on server.' });
  } catch (err) {
    console.error('Error clearing speed history:', err);
    return res.status(500).json({ error: 'Failed to clear speed history on server.' });
  }
});

// Get auth status (public)
app.get('/api/auth/status', (req, res) => {
  const currentConfig = getConfig();
  res.json({
    authEnabled: !!currentConfig.authEnabled,
    mfaEnabled: !!currentConfig.mfaEnabled
  });
});

// Login endpoint
app.post('/api/auth/login', loginLimiter, (req, res) => {
  const currentConfig = getConfig();
  if (!currentConfig.authEnabled) {
    return res.json({ success: true, message: 'Authentication is disabled.' });
  }

  const { username, password, mfaCode } = req.body;
  if (!username || !password) {
    return res.status(400).json({ error: 'Username and password are required.' });
  }

  // Always run the scrypt check, so a wrong username takes as long as a wrong
  // password and response times don't reveal which usernames exist.
  const passwordOk = verifyPassword(String(password), currentConfig.authPass);
  if (!safeCompare(username, currentConfig.authUser) || !passwordOk) {
    dispatchNotification('authAlert', { username });
    return res.status(401).json({ error: 'Invalid username or password.' });
  }

  if (currentConfig.mfaEnabled) {
    if (!mfaCode) {
      return res.status(400).json({ error: 'MFA code is required.' });
    }
    const step = matchTOTP(String(mfaCode), currentConfig.mfaSecret);
    if (step === -1 || step <= lastUsedTotpStep) {
      dispatchNotification('authAlert', { username });
      return res.status(401).json({ error: step === -1 ? 'Invalid MFA verification code.' : 'That code was already used. Wait for the next one.' });
    }
    lastUsedTotpStep = step;
  }

  const token = generateSignedToken(username);
  res.cookie('lftp_session', token, {
    httpOnly: true,
    // req.secure reflects X-Forwarded-Proto from the reverse proxy (trust proxy is
    // set above), so the cookie gets the Secure flag when reached over HTTPS —
    // whether that's a direct TLS connection or a proxy terminating TLS in front
    // of this plain-HTTP container — and is omitted for plain local HTTP use.
    secure: req.secure,
    sameSite: 'lax',
    maxAge: 30 * 24 * 60 * 60 * 1000 // 30 days
  });

  return res.json({ success: true });
});

// Logout endpoint
app.post('/api/auth/logout', (req, res) => {
  res.clearCookie('lftp_session');
  return res.json({ success: true });
});

// Generate MFA Setup Secret (requires session verification)
app.post('/api/auth/mfa-setup', (req, res) => {
  const currentConfig = getConfig();
  // Double check authorization
  const cookieHeader = req.headers.cookie || '';
  const token = parseCookie(cookieHeader, 'lftp_session');
  const username = verifyToken(token);
  
  if (currentConfig.authEnabled && (!username || username !== currentConfig.authUser)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  // 32 base32 characters = 160 bits, the key size RFC 4226 recommends. Drawn
  // from the CSPRNG: Math.random() is predictable and must never mint secrets.
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let secret = '';
  for (let i = 0; i < 32; i++) {
    secret += chars[crypto.randomInt(chars.length)];
  }

  const userLabel = encodeURIComponent(currentConfig.authUser || 'admin');
  const qrUri = `otpauth://totp/LFTP%20Sync%20Manager:${userLabel}?secret=${secret}&issuer=LFTP%20Sync%20Manager`;

  return res.json({ secret, qrUri });
});

// Verify MFA setup code (requires session verification)
app.post('/api/auth/mfa-verify', (req, res) => {
  const currentConfig = getConfig();
  const cookieHeader = req.headers.cookie || '';
  const token = parseCookie(cookieHeader, 'lftp_session');
  const username = verifyToken(token);
  
  if (currentConfig.authEnabled && (!username || username !== currentConfig.authUser)) {
    return res.status(401).json({ error: 'Unauthorized' });
  }

  const { secret, code } = req.body;
  if (!secret || !code) {
    return res.status(400).json({ error: 'Secret and verification code are required.' });
  }

  if (verifyTOTP(code, secret)) {
    return res.json({ success: true });
  } else {
    return res.status(400).json({ error: 'Verification failed. Please check the code.' });
  }
});

// WebSocket Server Handler
wss.on('connection', (ws) => {
  console.log('[WS] Client connected');
  
  // Send current status on connect
  const history = getHistory();
  const fullConfig = getConfig();
  ws.send(JSON.stringify({
    type: 'init',
    push: {
      isSyncing: pushState.isSyncing,
      status: pushState.status,
      pausedAt: pushState.pausedAt,
      startTime: pushState.startTime,
      lastCompleted: pushState.lastCompleted
    },
    pull: {
      isSyncing: pullState.isSyncing,
      status: pullState.status,
      pausedAt: pullState.pausedAt,
      startTime: pullState.startTime,
      lastCompleted: pullState.lastCompleted
    },
    pushTransfers: Object.values(pushTransfers),
    pullTransfers: Object.values(pullTransfers),
    runGuard: runGuardSnapshot(),
    history,
    pushAverageSpeed30Days: getAverageSpeed30Days('push'),
    pullAverageSpeed30Days: getAverageSpeed30Days('pull'),
    profiles: sanitizeProfilesForClient(fullConfig.profiles),
    activeProfileId: fullConfig.activeProfileId
  }));

  ws.on('close', () => {
    console.log('[WS] Client disconnected');
  });
});

// Start Server
server.listen(PORT, () => {
  console.log(`=============================================`);
  console.log(`LFTP Transfer Manager GUI running on port ${PORT}`);
  console.log(`Config Directory: ${CONFIG_DIR}`);
  console.log(`=============================================`);
});
