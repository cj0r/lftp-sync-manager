#!/bin/sh
# Starts the image against a deliberately messy /config and checks what the container did with it.
# Usage: test/permissions-smoke.sh IMAGE      (needs docker and curl; run by the CI and release workflows)
set -eu
IMAGE="${1:?usage: permissions-smoke.sh IMAGE}"
work="$(mktemp -d)"
trap 'docker rm -f lsm-perm >/dev/null 2>&1 || true; docker run --rm -v "$work:/w" --entrypoint sh "$IMAGE" -c "rm -rf /w/* /w/.[!.]*" >/dev/null 2>&1 || true; rm -rf "$work" 2>/dev/null || true' EXIT

mkdir -p "$work/config/.git"
printf 'not-a-real-key' > "$work/config/id_rsa"
printf 'pub' > "$work/config/id_rsa.pub"
printf '[]' > "$work/config/history.json"
printf 'FROM x' > "$work/config/Dockerfile"
printf '{}' > "$work/config/config.json"
chmod 666 "$work/config/id_rsa" "$work/config/id_rsa.pub" "$work/config/history.json" "$work/config/Dockerfile"
chmod 600 "$work/config/config.json"
chmod 777 "$work/config" "$work/config/.git"

fail() { echo "FAIL: $*"; docker logs lsm-perm 2>&1 | tail -30; exit 1; }
wait_up() {
  for _ in $(seq 30); do
    curl -fs http://127.0.0.1:9342/api/auth/status >/dev/null 2>&1 && return 0
    sleep 2
  done
  fail "the container did not answer"
}
node_status() {   # prints the Uid and Umask lines of the node server process
  docker exec lsm-perm sh -c 'for d in /proc/[0-9]*; do if tr "\0" " " < "$d/cmdline" 2>/dev/null | grep -q "^node server.js"; then grep -E "^(Uid|Gid|Umask):" "$d/status"; fi; done'
}
mode() { stat -c '%a' "$1"; }

# 1. default start: root, then 99:100 with umask 002
docker run -d --name lsm-perm -p 9342:9342 -v "$work/config:/config" -e PUID=99 -e PGID=100 -e UMASK=002 "$IMAGE" >/dev/null
wait_up
st="$(node_status)"
echo "$st"
echo "$st" | grep -Eq '^Uid:[[:space:]]+99[[:space:]]+99[[:space:]]+99[[:space:]]+99' || fail "the app is not running as uid 99"
echo "$st" | grep -Eq '^Gid:[[:space:]]+100[[:space:]]+100' || fail "the app is not running as gid 100"
echo "$st" | grep -Eq '^Umask:[[:space:]]+0*2$' || fail "umask is not 002"
[ "$(mode "$work/config/id_rsa")" = 600 ] || fail "id_rsa is not 600 (is $(mode "$work/config/id_rsa"))"
[ "$(mode "$work/config/config.json")" = 600 ] || fail "config.json is not 600"
[ "$(mode "$work/config/id_rsa.pub")" = 644 ] || fail "id_rsa.pub is not 644"
[ "$(mode "$work/config/history.json")" = 664 ] || fail "history.json is not 664"
[ "$(mode "$work/config")" = 755 ] || fail "/config is not 755 (is $(mode "$work/config"))"
[ "$(mode "$work/config/Dockerfile")" = 664 ] || fail "Dockerfile in /config still world-writable"
[ "$(stat -c '%u:%g' "$work/config/id_rsa")" = "99:100" ] || fail "id_rsa is not owned by 99:100"
[ "$(stat -c '%u:%g' "$work/config/push-sync.log")" = "99:100" ] || fail "a file created by the app is not owned by 99:100"
[ "$(mode "$work/config/push-sync.log")" = 664 ] || fail "a new log file is not 664"
docker exec lsm-perm sh -c 'ls -ld /run/lftp | cut -c1-10' | grep -q '^drwx------' || fail "/run/lftp is not private"
docker exec lsm-perm sh -c 'ssh -V' >/dev/null 2>&1 || fail "ssh does not start"
docker exec lsm-perm grep -q '^lftpsync:x:99:100:.*:/bin/sh$' /etc/passwd || fail "the account added for 99:100 does not have /bin/sh as its shell (nologin makes lftp fail)"
out="$(docker exec -u 99:100 lsm-perm lftp -c 'set net:max-retries 1; set net:reconnect-interval-base 1; set sftp:connect-program "ssh -a -x -o ConnectTimeout=3"; open -u u,p sftp://127.0.0.1:1; ls' 2>&1 || true)"
echo "$out" | grep -qi 'not available' && fail "lftp as 99:100 reports: $out"
docker exec -u 99:100 lsm-perm sh -c 'ssh -G example.invalid >/dev/null 2>/tmp/ssh-err || { cat /tmp/ssh-err; exit 1; }' || fail "ssh cannot run as 99:100 (no passwd entry?)"
docker rm -f lsm-perm >/dev/null

# time zone: libc must follow TZ (needs tzdata in the image); the previous container was already removed above
docker run -d --name lsm-perm -p 9342:9342 -v "$work/config:/config" -e TZ=America/New_York "$IMAGE" >/dev/null
wait_up
tz_out="$(docker exec lsm-perm date +%Z)"
case "$tz_out" in EST|EDT) ;; *) fail "date does not follow TZ=America/New_York (prints $tz_out)";; esac
docker rm -f lsm-perm >/dev/null
docker run -d --name lsm-perm -p 9342:9342 -v "$work/config:/config" "$IMAGE" >/dev/null
wait_up

# 2. PUID=0 keeps running as root
docker run -d --name lsm-perm -p 9342:9342 -v "$work/config:/config" -e PUID=0 "$IMAGE" >/dev/null
wait_up
node_status | grep -Eq '^Uid:[[:space:]]+0[[:space:]]' || fail "PUID=0 did not keep root"
docker rm -f lsm-perm >/dev/null

# 3. UMASK=000
docker run -d --name lsm-perm -p 9342:9342 -v "$work/config:/config" -e UMASK=000 "$IMAGE" >/dev/null
wait_up
node_status | grep -Eq '^Umask:[[:space:]]+0*$' || fail "UMASK=000 was not applied"
echo "permissions smoke test passed"
