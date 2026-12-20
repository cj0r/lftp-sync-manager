# Changelog

Every release of LFTP Sync Manager, newest first. Versions follow [semantic versioning](https://semver.org): a new major version means a setting or the `/config` layout has to change by hand.

## 2.7.1 (2026-12-20)

- The image now includes `tzdata`, so `TZ` also applies to `date`, lftp's own output and other tools in the container. Before, only the app's own timestamps followed `TZ` and everything else used UTC.

## 2.7.0 (2026-12-20)

- Upgrading: the container now runs as `99:100` (Unraid's `nobody:users`) instead of root. Set `PUID` and `PGID` to the owner of your folders if they are different, or `PUID=0` to keep running as root. Nothing in `/local-pull` or `/local-push` is changed recursively.
- The container still starts as root, but now drops to `PUID:PGID` (default 99:100) with a configurable `UMASK` (default 002) before the web server or any lftp and ssh process starts. Everything the app creates is owned by that user. If `/config` cannot be made writable for it, the container stays root and says so in the log.
- The account the container adds for `PUID:PGID` has `/bin/sh` as its shell (lftp starts its connect program through it, and `nologin` made every connection fail).
- At every start `/config` is tightened: `config.json` and `id_rsa` 600, `id_rsa.pub` and `known_hosts` 644, `history.json` and the logs 664, the folder without group or world write, other entries without world write, and folders inside it get execute where they have read. Only the first level is changed and no file is read.
- Pulls no longer copy the remote side's file modes; new files and folders get their mode from `UMASK`.
- Before a push, local entries below 664 (files) and 775 (folders) are raised to that. After a push, the pushed items get an explicit remote `chmod -R ug+rwX,o+rX` and every pushed folder gets `chmod 775`, because `mirror -R` leaves the modes to the remote server's umask and `chmod -R` does not change the folders themselves. A single file pushed from the Explorer gets its remote mode set explicitly.
- The post-sync permission fix only changes modes (on entries the app's user owns) when the app is not root.
- Updated ws (8.23.3), express-rate-limit (8.7.6) and helmet (9.0.0; the server's security header options are unaffected by its breaking changes)
- Updated chokidar from 5.0.0 to 6.0.1 (a rewritten file watcher; used for the push folder watch)

## 2.6.3 (2026-11-17)

- A pull whose remote pre-check fails or times out is now retried once after 15 seconds before it is reported as failed. Previously a single dropped connection skipped the pull and sent a sync-failure notification.

## 2.6.2 (2026-11-11)

- Updated express-rate-limit (8.7.4, includes a fix for GHSA-j3cq-92fq-qg5f; the app's sign-in limiter does not use the affected options) and ws (8.22.2, WebSocket fixes).

## 2.6.1 (2026-11-05)

- The badges at the top of the README and the Docker Hub overview did not always load on GitHub, whose image proxy gives up after a few seconds on a slow badge. The Docker badges are now cached for a day.
- The public repository now gets its own GitHub Release for every version (it was only created in the private repository).
- Nothing in the application changes.

## 2.6.0 (2026-11-05)

- The license is now the GNU General Public License v3.0 (it was the PolyForm Noncommercial License 1.0.0), the same as laminator and StaffPicked. The project is now open source in the OSI sense, and commercial use is allowed under the GPL's terms. Releases before 2.6.0 stay under the license they were published with.
- Syncs can no longer pile up. A push or pull now counts as running until every lftp and ssh process it started has exited, including one lftp moved to the background or one left behind by a timed-out pull pre-check. A scheduled or watcher-triggered start while the last run is still alive is skipped and logged instead of starting another run. Before, a hung storage pool let 22 runs stack up in about two hours.
- A sync still running after `SYNC_MAX_RUNTIME_MINUTES` (default 240) is stopped. If a process survives SIGKILL because it is stuck on storage (state D), that direction is marked wedged: automatic syncs and the push folder watcher stop, the dashboard shows a red banner with a Reset button, and a new **Sync Stuck** notification goes out (on by default for channels that get Sync Failure). Everything resumes on its own once the stuck process is gone.
- The container's health check now fails while a sync is wedged, over its time limit, or its lftp/ssh processes are piling up, instead of reporting healthy while stuck. New endpoint: `/api/health`.
- ssh reads the SSH key and `known_hosts` from private copies in `/run/lftp` made at startup, not from `/config` on every connection. A newly accepted host key is written back to `/config/known_hosts`. Restart the container after replacing `id_rsa` or editing `known_hosts` by hand.
- The pull cleanup no longer runs `mmv`/`rmdir` on the remote `_lftp` folder when it doesn't exist, so the log stays free of those errors.
- No new settings are required. compose.yaml and the README describe an optional process limit (`pids_limit`) and an optional tmpfs for `/run/lftp`, both commented out.

## 2.5.7 (2026-11-02)

- Fixed the Ko-fi link in the app's support section and the README badge, which pointed to the wrong page (ko-fi.com/cj0r instead of ko-fi.com/cj000r).
- Releases now publish a GitHub Release with the changelog notes, update the Docker Hub overview, and delete the version's `.beta` test image and branch on their own.

## 2.5.6 (2026-10-26)

- After each sync, ownership and permissions are only changed on files and folders that are actually wrong. Before, every file in the push and pull folders was re-chowned and re-chmodded on every run, which counts as a disk write even when nothing changes, so on Unraid it woke the array disks holding those folders (and parity) after every scheduled sync.
- Updated body-parser (Denial of Service advisory GHSA-27r3-jxmh-p828) and ip-address to patched versions.
- The README's version badge now shows the version tagged `latest`, so a test image like `2.5.5.beta` can no longer show up as the current version.

## 2.5.5 (2026-10-10)

- Faster transfers. Min Chunk is now applied in MB as the setting says; it was being passed to lftp as bytes, so even tiny files were split into a full set of segments, each opening its own SSH connection. Each SFTP connection now keeps up to 4x more data in flight (lftp's default was 512 KiB), which matters most on a distant server. SSH now prefers AES-GCM over ChaCha20, roughly halving encryption CPU per connection on CPUs with AES-NI.
- Fixed syncs that could hang forever at the start of the mirror step. The lftp script was piped into lftp's terminal, and long scripts (many settings or exclude patterns) could be cut off part way through a command while lftp waited on a slow server. lftp now reads the script from a private temp file instead.
- Active transfers show the full filename, wrapping onto a second line if needed. lftp was shortening names to fit an 80-column terminal, so the list only ever saw "...end-of-name".
- The logo is no longer cropped on the mobile splash screen. The installed app now has a padded icon for phones that cut icons to a circle.
## 2.5.4 (2026-10-09)

- Updated to Express 5, helmet 8, chokidar 5 and node-cron 4. chokidar 5 drops the `braces` dependency and its open advisory.
- The image runs with `NODE_ENV=production`, so errors never include stack traces.

## 2.5.3 (2026-10-09)

**Check before updating:** without a web password, the UI now only opens for browsers on your local network that connect to it directly. If you reach it through a reverse proxy without the app's own sign-in, set a password first (or set `ALLOW_REMOTE_WITHOUT_AUTH=true` if something in front of it already handles sign-in).

- Without a password, the web UI and its WebSocket only open from local network addresses, not through a proxy or from the internet.
- Requests that change something are refused when the browser says they come from another site, so a web page can't drive the app through your browser.
- Reverse-proxy headers are only trusted from proxies on loopback and private networks by default (`TRUST_PROXY` to change it), so the sign-in rate limit can't be dodged with a forged address.
- A saved SFTP password is only ever sent to the host it was saved for when testing a connection or authorizing a key.
- SSH host keys are kept in `/config/known_hosts`, so a server whose key changes is refused instead of trusted again after every container update.
- Two-factor secrets are generated with a secure random source and are 160 bits.
- Sign-in takes the same time for an unknown username as for a wrong password.
- Two-factor codes can't be used twice to sign in.
- New SSH keys are Ed25519 instead of RSA (existing keys keep working).
- The QR code library is now qrcode-generator (MIT) instead of QRious (GPL), and the fonts are served by the app instead of Google Fonts.
- Public mirroring uses a deploy key scoped to the public repo instead of a personal access token.
- Patched `proxy-addr` and `ip-address` through dependency overrides.
- The image installs exactly the dependency versions in `pnpm-lock.yaml`, contains only the app's own files, and has a Docker health check.
- `compose.yaml` starts the container with `no-new-privileges`.
- Docs reorganized: README, SECURITY, CONTRIBUTING, CHANGELOG and THIRD_PARTY_NOTICES, with screenshots moved to `docs/`.

## 2.5.2 (2026-09-10)

- Dependency maintenance: patched denial-of-service issues in `qs` and `body-parser`, an SSRF issue in `ip-address` (via `express-rate-limit`), and a buffer-bounds bug in `uuid`, plus a refreshed Alpine base image. No behavior changes.

## 2.5.1 (2026-08-13)

- The container runs under tini, which reaps the orphaned `ssh` helpers `lftp` leaves behind. They used to pile up until the container ran out of process slots.
- Running out of local resources is reported as a local problem and retried, instead of being mistaken for the remote host refusing connections and starting a 30-minute cooldown.

## 2.5.0 (2026-07-30)

- Notifications to Discord, Telegram, Gotify, ntfy or a custom JSON webhook on sync success and failure, file explorer transfers, cooldowns and failed sign-ins, set per profile with per-event toggles and a Test button.
- Live progress, plus pause, resume and abort, for file explorer transfers.
- A filtered log view with a switch to the raw `lftp` output, passwords masked everywhere, and a redacted log download.
- Security pass: an XSS fix in the transfer list, browser libraries vendored instead of loaded from CDNs, `config.json` written `0600`, every session revoked on a password change, and stored credentials never sent to the browser.
- Aborted syncs are reported as aborted, not as successes, and `lftp` no longer detaches into the background on resume.

## 2.4.4 (2026-07-27)

- Fixed the dashboard not reflowing on window resize and several file explorer layout regressions.

## 2.4.3 (2026-07-26)

- File explorer: multi-select with batch push, pull and delete, sortable and filterable listings, and rename.
- Dry Run Mode, Min Chunk, throttling, filters and the mirror options now apply to file explorer actions too.

## 2.4.2 (2026-07-26)

- Pause and resume a running push or pull sync.

## 2.4.1 (2026-07-25)

- npm is removed from the shipped image, which clears the `brace-expansion` and `tar` findings inside npm itself.

## 2.4.0 (2026-07-25)

- Push one local file or folder, or pull one remote one, straight from the file explorer.

## 2.2.0 (2026-07-24)

- Web sign-in with TOTP two-factor codes, several connection profiles, and security hardening.

## 2.1.x (2026-07-10 to 2026-07-23)

- Bandwidth limits and schedules, include and exclude filters, mirror options (delete, dry run, ignore time, only missing), child-process timeouts, accurate network statistics, a configurable speed-average window, and installable PWA support.

## 2.0.0 (2026-07-08)

- Live transfer queue and the two-pane file explorer.
