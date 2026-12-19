'use strict';
// Start-up permission handling: the container starts as root, prepares /config and the private SSH
// runtime directory for the configured user, applies the umask, and then drops to PUID:PGID before the
// web server or any lftp/ssh process exists. Everything the app creates afterwards (config, logs, the
// SSH key copies, pulled files, temporary *.lftp files) is therefore owned by PUID:PGID and gets modes
// from UMASK, instead of root-owned files with whatever mode the remote side carried.
//
// Environment (all optional):
//   PUID, PGID   numeric ids to run as; default 99:100 (Unraid's nobody:users). PUID=0 keeps running as root.
//   UMASK        octal, default 002 (files 664, directories 775). 000 matches containers that use UMASK=000.

const fs = require('fs');
const path = require('path');

const DEFAULT_PUID = 99;
const DEFAULT_PGID = 100;
const DEFAULT_UMASK = 0o002;

// What a directory entry directly inside /config should look like. Only these names are managed by
// name; anything else just loses world-write (and is never made more open).
const CONFIG_FILE_MODES = {
  'config.json': 0o600,
  'id_rsa': 0o600,
  'id_rsa.pub': 0o644,
  'known_hosts': 0o644,
  'history.json': 0o664,
  'push-sync.log': 0o664,
  'pull-sync.log': 0o664
};
const CONFIG_DIR_MODE = 0o755;

function parseUmask(value, fallback = DEFAULT_UMASK) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const text = String(value).trim();
  if (!/^[0-7]{1,4}$/.test(text)) return null;      // caller reports the bad value
  const n = parseInt(text, 8);
  return n > 0o777 ? null : n;
}

function parseId(value, fallback) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const text = String(value).trim();
  if (!/^\d{1,9}$/.test(text)) return null;
  return parseInt(text, 10);
}

function formatMode(mode) {
  return '0' + (mode & 0o777).toString(8).padStart(3, '0');
}

// The mode an entry inside /config should have, or null if it is already fine.
function desiredConfigMode(name, isDir, currentMode) {
  const cur = currentMode & 0o777;
  let want;
  if (Object.prototype.hasOwnProperty.call(CONFIG_FILE_MODES, name) && !isDir) {
    want = CONFIG_FILE_MODES[name];
  } else if (isDir) {
    want = (cur & ~0o002) | ((cur & 0o444) >> 2);       // unmanaged folder: no world-write, and execute wherever it has read
  } else {
    want = cur & ~0o002;                              // unmanaged file: only remove world-write
  }
  return want === cur ? null : want;
}

// Can uid:gid write into a directory with this stat? (root always can.)
function dirWritableBy(st, uid, gid) {
  if (uid === 0) return true;
  if (st.uid === uid) return (st.mode & 0o200) !== 0;
  if (st.gid === gid) return (st.mode & 0o020) !== 0;
  return (st.mode & 0o002) !== 0;
}

// Sets owner and modes of /config and the entries directly inside it (one level: nothing inside
// subfolders such as .git is read or changed). Idempotent: an entry that is already right is not
// touched, so ctime is not rewritten. File contents are never read. Returns what changed.
function enforceConfigDir(dir, { uid, gid, canChown, fsApi = fs }) {
  const changes = [];
  const fix = (target, st, name, want) => {
    if (canChown && (st.uid !== uid || st.gid !== gid)) {
      try {
        fsApi.chownSync(target, uid, gid);
        changes.push(`${name}: owner ${st.uid}:${st.gid} -> ${uid}:${gid}`);
      } catch (err) {
        changes.push(`${name}: could not change owner (${err.code || err.message})`);
      }
    }
    if (want !== null && want !== (st.mode & 0o777)) {
      try {
        fsApi.chmodSync(target, want);
        changes.push(`${name}: mode ${formatMode(st.mode)} -> ${formatMode(want)}`);
      } catch (err) {
        changes.push(`${name}: could not change mode (${err.code || err.message})`);
      }
    }
  };

  // The directory itself: no group or world write; a stricter mode (750, 700) chosen by the user is kept.
  const top = fsApi.statSync(dir);
  fix(dir, top, '.', (((top.mode & 0o777) & ~0o022) | 0o700) | ((top.mode & 0o444) >> 2));

  for (const entry of fsApi.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const target = path.join(dir, entry.name);
    const st = fsApi.lstatSync(target);
    const isDir = entry.isDirectory();
    fix(target, st, entry.name, desiredConfigMode(entry.name, isDir, st.mode));
  }
  return changes;
}

// The directories under `root` (relative paths, parents before children; '' is root itself when includeRoot is set),
// skipping hidden entries, lftp temp files and symlinks. Used to chmod pushed folders explicitly on the remote side,
// because lftp's chmod -R changes the files below a folder but left the folders themselves at the server's umask.
function listDirsForChmod(root, { max = 1500, maxDepth = 16, includeRoot = false, fsApi = fs } = {}) {
  const out = includeRoot ? [''] : [];
  const queue = [['', 0]];
  while (queue.length && out.length < max) {
    const [rel, depth] = queue.shift();
    if (depth >= maxDepth) continue;
    let entries;
    try { entries = fsApi.readdirSync(path.join(root, rel), { withFileTypes: true }); } catch (e) { continue; }
    for (const e of entries) {
      if (!e.isDirectory() || e.isSymbolicLink() || e.name.startsWith('.') || e.name.endsWith('.lftp')) continue;
      const child = rel ? `${rel}/${e.name}` : e.name;
      out.push(child);
      if (out.length >= max) break;
      queue.push([child, depth + 1]);
    }
  }
  return out;
}

// Creates the private runtime directory for the SSH key copies, owned by the unprivileged user.
function prepareRuntimeDir(dir, { uid, gid, canChown, fsApi = fs }) {
  fsApi.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fsApi.chmodSync(dir, 0o700);
  if (canChown) fsApi.chownSync(dir, uid, gid);
}

// ssh refuses to run as a uid that has no passwd entry ("No user exists for uid"), and the base image has none
// for 99. Adds a minimal account (and group, if the gid has none) for the configured ids. No-op if present.
// The shell must be a real one: lftp starts its connect program through the user's shell, and /sbin/nologin
// makes every connection fail with "This account is not available".
function ensureAccount(uid, gid, { passwdFile = '/etc/passwd', groupFile = '/etc/group', fsApi = fs } = {}) {
  const added = [];
  const hasId = (file, idx, id) => {
    try {
      return fsApi.readFileSync(file, 'utf8').split('\n').some((l) => l && !l.startsWith('#') && l.split(':')[idx] === String(id));
    } catch (e) { return true; }                       // unreadable: leave it alone
  };
  if (!hasId(groupFile, 2, gid)) {
    fsApi.appendFileSync(groupFile, `lftpsync:x:${gid}:\n`);
    added.push('group');
  }
  if (!hasId(passwdFile, 2, uid)) {
    fsApi.appendFileSync(passwdFile, `lftpsync:x:${uid}:${gid}:LFTP Sync Manager:/tmp:/bin/sh\n`);
    added.push('user');
  }
  return added;
}

// Gives up root for good: groups first, then gid, then uid, and checks that root cannot come back.
function dropPrivileges(uid, gid, proc = process) {
  proc.setgroups([gid]);
  proc.setgid(gid);
  proc.setuid(uid);
  if (proc.getuid() !== uid || proc.getgid() !== gid) throw new Error('privilege drop did not take effect');
  let regained = false;
  try { proc.setuid(0); regained = true; } catch (e) { /* expected: root cannot be regained */ }
  if (regained) throw new Error('root could be regained after the privilege drop');
}

// The whole start-up sequence. `log` receives plain lines; secrets are never passed to it.
function bootstrap({ env = process.env, configDir, runtimeDir, log = console.log, proc = process, fsApi = fs, accountFiles } = {}) {
  const result = { uid: proc.getuid(), gid: proc.getgid(), umask: null, dropped: false, changes: [] };
  const umask = parseUmask(env.UMASK);
  if (umask === null) {
    log(`[Permissions] UMASK="${env.UMASK}" is not an octal value (000 to 777); using ${formatMode(DEFAULT_UMASK).slice(1)}.`);
  }
  result.umask = umask === null ? DEFAULT_UMASK : umask;
  proc.umask(result.umask);

  let puid = parseId(env.PUID, DEFAULT_PUID);
  let pgid = parseId(env.PGID, DEFAULT_PGID);
  if (puid === null || pgid === null) {
    log(`[Permissions] PUID/PGID must be numbers; using ${DEFAULT_PUID}:${DEFAULT_PGID}.`);
    puid = DEFAULT_PUID; pgid = DEFAULT_PGID;
  }

  const isRoot = proc.getuid() === 0;
  if (!isRoot) {
    // Started as a normal user (for example `docker run --user`): nothing to change owners with, no drop to do.
    result.changes = configDir ? safeEnforce(configDir, { uid: proc.getuid(), gid: proc.getgid(), canChown: false, fsApi, log }) : [];
    log(`[Permissions] Running as ${proc.getuid()}:${proc.getgid()} with umask ${formatMode(result.umask).slice(1)}; PUID/PGID are ignored when the container is started as a non-root user.`);
    return result;
  }
  if (puid === 0) {
    log(`[Permissions] PUID=0: running as root with umask ${formatMode(result.umask).slice(1)}.`);
    return result;
  }

  try {
    if (configDir) {
      fsApi.mkdirSync(configDir, { recursive: true });
      result.changes = safeEnforce(configDir, { uid: puid, gid: pgid, canChown: true, fsApi, log });
      const st = fsApi.statSync(configDir);
      if (!dirWritableBy(st, puid, pgid)) {
        log(`[Permissions] ${configDir} is not writable by ${puid}:${pgid} and its owner could not be changed (a network share?); staying root so the app keeps working.`);
        return result;
      }
    }
    if (runtimeDir) prepareRuntimeDir(runtimeDir, { uid: puid, gid: pgid, canChown: true, fsApi });
    if (!env.PERMISSIONS_SKIP_ACCOUNT) {
      const added = ensureAccount(puid, pgid, { fsApi, ...(accountFiles || {}) });
      if (added.length) log(`[Permissions] Added a ${added.join(' and ')} entry for ${puid}:${pgid} (ssh needs one).`);
    }
    env.HOME = '/tmp';                                   // lftp and ssh keep small state files under $HOME; /root is not writable after the drop
    dropPrivileges(puid, pgid, proc);
    result.dropped = true;
    result.uid = puid; result.gid = pgid;
    log(`[Permissions] Dropped to ${puid}:${pgid} with umask ${formatMode(result.umask).slice(1)} (files 666 and directories 777 minus the umask).`);
  } catch (err) {
    log(`[Permissions] Could not drop to ${puid}:${pgid} (${err.message}); staying root so the app keeps working.`);
  }
  return result;
}

function safeEnforce(dir, opts) {
  try {
    const changes = enforceConfigDir(dir, opts);
    if (changes.length) opts.log(`[Permissions] Fixed ${changes.length} item(s) in ${dir}: ${changes.join('; ')}`);
    return changes;
  } catch (err) {
    opts.log(`[Permissions] Could not check ${dir}: ${err.message}`);
    return [];
  }
}

module.exports = {
  DEFAULT_PUID, DEFAULT_PGID, DEFAULT_UMASK, CONFIG_FILE_MODES, CONFIG_DIR_MODE,
  parseUmask, parseId, formatMode, desiredConfigMode, dirWritableBy,
  enforceConfigDir, prepareRuntimeDir, listDirsForChmod, ensureAccount, dropPrivileges, bootstrap
};
