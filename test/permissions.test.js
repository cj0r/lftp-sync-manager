// Unit tests for permissions.js. Run: node --test test/permissions.test.js
// (no root needed: ownership changes and the privilege drop are checked against a recording stand-in)
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const perms = require('../permissions');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'lsm-perm-'));
const mode = (f) => fs.statSync(f).mode & 0o777;

test('parseUmask accepts octal, defaults to 002 and rejects junk', () => {
  assert.strictEqual(perms.parseUmask(undefined), 0o002);
  assert.strictEqual(perms.parseUmask(''), 0o002);
  assert.strictEqual(perms.parseUmask('000'), 0);
  assert.strictEqual(perms.parseUmask('022'), 0o022);
  assert.strictEqual(perms.parseUmask('2'), 2);
  assert.strictEqual(perms.parseUmask('0022'), 0o022);
  assert.strictEqual(perms.parseUmask('089'), null);
  assert.strictEqual(perms.parseUmask('rw'), null);
  assert.strictEqual(perms.parseUmask('7777'), null);
});

test('parseId defaults and validates', () => {
  assert.strictEqual(perms.parseId(undefined, 99), 99);
  assert.strictEqual(perms.parseId('1000', 99), 1000);
  assert.strictEqual(perms.parseId('0', 99), 0);
  assert.strictEqual(perms.parseId('abc', 99), null);
  assert.strictEqual(perms.parseId('-1', 99), null);
});

test('desiredConfigMode: managed names get fixed modes, others only lose world-write', () => {
  assert.strictEqual(perms.desiredConfigMode('id_rsa', false, 0o666), 0o600);
  assert.strictEqual(perms.desiredConfigMode('id_rsa', false, 0o600), null);
  assert.strictEqual(perms.desiredConfigMode('config.json', false, 0o644), 0o600);
  assert.strictEqual(perms.desiredConfigMode('id_rsa.pub', false, 0o666), 0o644);
  assert.strictEqual(perms.desiredConfigMode('known_hosts', false, 0o600), 0o644);
  assert.strictEqual(perms.desiredConfigMode('history.json', false, 0o666), 0o664);
  assert.strictEqual(perms.desiredConfigMode('Dockerfile', false, 0o666), 0o664);
  assert.strictEqual(perms.desiredConfigMode('Dockerfile', false, 0o644), null);
  assert.strictEqual(perms.desiredConfigMode('.git', true, 0o777), 0o775);
  assert.strictEqual(perms.desiredConfigMode('public', true, 0o666), 0o775);
  assert.strictEqual(perms.desiredConfigMode('public', true, 0o664), 0o775);
  assert.strictEqual(perms.desiredConfigMode('public', true, 0o755), null);
  assert.strictEqual(perms.desiredConfigMode('private', true, 0o700), null);
  assert.strictEqual(perms.desiredConfigMode('compose.yaml', false, 0o600), null);
});

test('enforceConfigDir fixes the dir and entries, never reads contents, and is idempotent', () => {
  const d = tmp();
  fs.chmodSync(d, 0o777);
  fs.writeFileSync(path.join(d, 'id_rsa'), 'SECRET-KEY-MATERIAL', { mode: 0o666 });
  fs.chmodSync(path.join(d, 'id_rsa'), 0o666);
  fs.writeFileSync(path.join(d, 'id_rsa.pub'), 'pub', { mode: 0o666 });
  fs.chmodSync(path.join(d, 'id_rsa.pub'), 0o666);
  fs.writeFileSync(path.join(d, 'config.json'), '{}', { mode: 0o600 });
  fs.writeFileSync(path.join(d, 'history.json'), '[]');
  fs.chmodSync(path.join(d, 'history.json'), 0o666);
  fs.writeFileSync(path.join(d, 'Dockerfile'), 'FROM x');
  fs.chmodSync(path.join(d, 'Dockerfile'), 0o666);
  fs.mkdirSync(path.join(d, '.git'));
  fs.chmodSync(path.join(d, '.git'), 0o777);
  fs.writeFileSync(path.join(d, '.git', 'HEAD'), 'ref', { mode: 0o666 });   // inside a subfolder: must stay untouched
  fs.chmodSync(path.join(d, '.git', 'HEAD'), 0o666);

  // reads are forbidden: any attempt to open a file for reading would throw
  const reads = [];
  const fsApi = { ...fs, readFileSync: (...a) => { reads.push(a[0]); throw new Error('read'); }, openSync: (...a) => { reads.push(a[0]); throw new Error('open'); } };
  const changes = perms.enforceConfigDir(d, { uid: process.getuid(), gid: process.getgid(), canChown: false, fsApi });
  assert.ok(changes.length >= 5);
  assert.deepStrictEqual(reads, []);
  assert.strictEqual(mode(d), 0o755);
  assert.strictEqual(mode(path.join(d, 'id_rsa')), 0o600);
  assert.strictEqual(mode(path.join(d, 'id_rsa.pub')), 0o644);
  assert.strictEqual(mode(path.join(d, 'config.json')), 0o600);
  assert.strictEqual(mode(path.join(d, 'history.json')), 0o664);
  assert.strictEqual(mode(path.join(d, 'Dockerfile')), 0o664);
  assert.strictEqual(mode(path.join(d, '.git')), 0o775);
  assert.strictEqual(mode(path.join(d, '.git', 'HEAD')), 0o666);
  assert.deepStrictEqual(perms.enforceConfigDir(d, { uid: process.getuid(), gid: process.getgid(), canChown: false }), []);
  assert.strictEqual(fs.readFileSync(path.join(d, 'id_rsa'), 'utf8'), 'SECRET-KEY-MATERIAL');
});

test('enforceConfigDir turns a 666 folder (no execute) into 755 and a 666 subfolder into 775', () => {
  const d = tmp();
  fs.chmodSync(d, 0o666 | 0o100);                     // keep the test itself able to enter it
  fs.mkdirSync(path.join(d, 'public'));
  fs.chmodSync(path.join(d, 'public'), 0o666 | 0o100);
  fs.chmodSync(d, 0o766);
  fs.chmodSync(path.join(d, 'public'), 0o766);
  perms.enforceConfigDir(d, { uid: process.getuid(), gid: process.getgid(), canChown: false });
  assert.strictEqual(mode(d), 0o755);
  assert.strictEqual(mode(path.join(d, 'public')), 0o775);
});

test('listDirsForChmod lists folders parents first, skips hidden, .lftp and symlinks, and honors the cap', () => {
  const d = tmp();
  fs.mkdirSync(path.join(d, 'misc', 'sub', 'deep'), { recursive: true });
  fs.mkdirSync(path.join(d, 'tv'));
  fs.mkdirSync(path.join(d, '.hidden'));
  fs.mkdirSync(path.join(d, 'x.lftp'));
  fs.symlinkSync(path.join(d, 'tv'), path.join(d, 'link'));
  fs.writeFileSync(path.join(d, 'a.mkv'), 'x');
  assert.deepStrictEqual(perms.listDirsForChmod(d), ['misc', 'tv', 'misc/sub', 'misc/sub/deep']);
  assert.deepStrictEqual(perms.listDirsForChmod(d, { includeRoot: true })[0], '');
  assert.strictEqual(perms.listDirsForChmod(d, { max: 2 }).length, 2);
  assert.deepStrictEqual(perms.listDirsForChmod(d, { maxDepth: 1 }), ['misc', 'tv']);
  assert.deepStrictEqual(perms.listDirsForChmod(path.join(d, 'nope')), []);
});

test('enforceConfigDir keeps a stricter directory mode', () => {
  const d = tmp();
  fs.chmodSync(d, 0o750);
  perms.enforceConfigDir(d, { uid: process.getuid(), gid: process.getgid(), canChown: false });
  assert.strictEqual(mode(d), 0o750);
});

// a stand-in process that records the order of the privilege calls
function fakeProc({ uid = 0, gid = 0, regain = false } = {}) {
  const calls = [];
  const p = {
    calls, _uid: uid, _gid: gid,
    getuid() { return this._uid; }, getgid() { return this._gid; },
    umask(m) { calls.push(['umask', m]); },
    setgroups(g) { calls.push(['setgroups', g]); },
    setgid(g) { calls.push(['setgid', g]); this._gid = g; },
    setuid(u) { calls.push(['setuid', u]); if (u === 0 && !regain && this._uid !== 0) throw new Error('EPERM'); this._uid = u; }
  };
  return p;
}
const recordingFs = (d) => {
  const owner = [];
  return { owner, api: { ...fs, chownSync: (t, u, g) => { owner.push([path.basename(t), u, g]); }, } };
};

test('bootstrap as root prepares /config and the runtime dir, then drops groups, gid, uid in that order', () => {
  const d = tmp(); const rt = path.join(tmp(), 'lftp');
  fs.writeFileSync(path.join(d, 'id_rsa'), 'k', { mode: 0o666 }); fs.chmodSync(path.join(d, 'id_rsa'), 0o666);
  const proc = fakeProc(); const logs = []; const rec = recordingFs(d);
  // the directory looks owned by 99:100 once chown "ran", so the writability check passes
  const fsApi = { ...rec.api, statSync: (t) => { const st = fs.statSync(t); return { ...st, uid: 1234, gid: 5678, mode: st.mode }; } };
  const accDir = tmp(); const pw = path.join(accDir, 'passwd'); const gr = path.join(accDir, 'group');
  fs.writeFileSync(pw, 'root:x:0:0:root:/root:/bin/sh\n'); fs.writeFileSync(gr, 'root:x:0:\n');
  const env = { PUID: '1234', PGID: '5678', UMASK: '002' };
  const r = perms.bootstrap({ env, configDir: d, runtimeDir: rt, log: (l) => logs.push(l), proc, fsApi, accountFiles: { passwdFile: pw, groupFile: gr, fsApi: fs } });
  assert.strictEqual(r.dropped, true);
  assert.strictEqual(env.HOME, '/tmp');
  assert.match(fs.readFileSync(pw, 'utf8'), /^lftpsync:x:1234:5678:/m);
  // umask, then groups, gid, uid; the last call is the check that root cannot come back
  assert.deepStrictEqual(proc.calls, [['umask', 0o002], ['setgroups', [5678]], ['setgid', 5678], ['setuid', 1234], ['setuid', 0]]);
  assert.ok(rec.owner.some(([n, u, g]) => n === 'id_rsa' && u === 1234 && g === 5678));
  assert.ok(rec.owner.some(([n]) => n === 'lftp'));
  assert.strictEqual(mode(path.join(d, 'id_rsa')), 0o600);
  assert.strictEqual(mode(rt), 0o700);
  assert.ok(logs.some((l) => /Dropped to 1234:5678 with umask 002/.test(l)));
});

test('ensureAccount adds a passwd and group entry only when the ids are missing', () => {
  const d = tmp(); const pw = path.join(d, 'passwd'); const gr = path.join(d, 'group');
  fs.writeFileSync(pw, 'root:x:0:0:root:/root:/bin/sh\nnobody:x:65534:65534:nobody:/:/sbin/nologin\n');
  fs.writeFileSync(gr, 'root:x:0:\nusers:x:100:\n');
  assert.deepStrictEqual(perms.ensureAccount(99, 100, { passwdFile: pw, groupFile: gr }), ['user']);
  assert.match(fs.readFileSync(pw, 'utf8'), /^lftpsync:x:99:100:.*:\/bin\/sh$/m);
  assert.doesNotMatch(fs.readFileSync(pw, 'utf8'), /nologin\n$/);
  assert.deepStrictEqual(perms.ensureAccount(99, 100, { passwdFile: pw, groupFile: gr }), []);
  assert.deepStrictEqual(perms.ensureAccount(1234, 5678, { passwdFile: pw, groupFile: gr }), ['group', 'user']);
  assert.match(fs.readFileSync(gr, 'utf8'), /^lftpsync:x:5678:/m);
});

test('bootstrap stays root when /config is not writable for the user and cannot be chowned', () => {
  const d = tmp(); fs.chmodSync(d, 0o755);
  const proc = fakeProc(); const logs = [];
  const fsApi = { ...fs, chownSync: () => { const e = new Error('nope'); e.code = 'EPERM'; throw e; }, statSync: (t) => { const st = fs.statSync(t); return { ...st, uid: 0, gid: 0, mode: 0o755 | (st.isDirectory() ? 0o40000 : 0) }; } };
  const r = perms.bootstrap({ env: {}, configDir: d, runtimeDir: null, log: (l) => logs.push(l), proc, fsApi });
  assert.strictEqual(r.dropped, false);
  assert.ok(!proc.calls.some(([c]) => c === 'setuid'));
  assert.ok(logs.some((l) => /staying root/.test(l)));
});

test('bootstrap with PUID=0 stays root, and a non-root start changes nothing but modes', () => {
  const root = fakeProc(); const logs = [];
  const r = perms.bootstrap({ env: { PUID: '0' }, configDir: null, runtimeDir: null, log: (l) => logs.push(l), proc: root });
  assert.strictEqual(r.dropped, false);
  assert.ok(!root.calls.some(([c]) => c === 'setuid'));

  const d = tmp(); fs.writeFileSync(path.join(d, 'id_rsa'), 'k'); fs.chmodSync(path.join(d, 'id_rsa'), 0o666);
  const user = fakeProc({ uid: process.getuid(), gid: process.getgid() });
  perms.bootstrap({ env: { PUID: '99', UMASK: '000' }, configDir: d, runtimeDir: null, log: () => {}, proc: user });
  assert.strictEqual(mode(path.join(d, 'id_rsa')), 0o600);
  assert.ok(!user.calls.some(([c]) => c === 'setuid'));
  assert.deepStrictEqual(user.calls[0], ['umask', 0]);
});

test('bootstrap rejects a bad UMASK and PUID with a message and uses the defaults', () => {
  const proc = fakeProc({ uid: 5, gid: 5 }); const logs = [];
  perms.bootstrap({ env: { UMASK: '99', PUID: 'x' }, configDir: null, runtimeDir: null, log: (l) => logs.push(l), proc });
  assert.deepStrictEqual(proc.calls[0], ['umask', 0o002]);
  assert.ok(logs.some((l) => /not an octal value/.test(l)));
  assert.ok(logs.some((l) => /PUID\/PGID must be numbers/.test(l)));
});

test('dropPrivileges fails loudly if root can be regained', () => {
  assert.throws(() => perms.dropPrivileges(99, 100, fakeProc({ regain: true })), /regained/);
});
