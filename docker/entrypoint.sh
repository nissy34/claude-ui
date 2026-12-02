#!/bin/sh
# Runs the server as your host user, with your host home path, so the CLI reads
# and writes the same ~/.claude (sessions, login, settings) as Claude on the host.
set -e

# Image defaults (browser on/off) unless already set in the environment.
while IFS='=' read -r k v; do
  [ -n "$k" ] && [ -z "$(printenv "$k")" ] && export "$k=$v"
done < /etc/claude-ui.env

if [ "$(id -u)" != 0 ]; then
  exec "$@"
fi

: "${HOME:?HOME must be set to your home folder path on the host}"
mkdir -p "$HOME"

# Your uid/gid: PUID/PGID if set, otherwise the owner of the mounted ~/.claude (the updater
# has no ~/.claude, so it uses its checkout: it must run as the same user as the web server,
# which talks to it over a socket only that user can open).
own="$HOME/.claude"
[ -e "$own" ] || own=${CW_UPDATER_REPO:-/deploy}
uid=${PUID:-$(stat -c %u "$own" 2>/dev/null || echo 1000)}
gid=${PGID:-$(stat -c %g "$own" 2>/dev/null || echo "$uid")}

if [ "$uid" = 0 ]; then
  exec "$@"
fi

name=${USER:-claude}
getent group "$gid" >/dev/null || echo "$name:x:$gid:" >> /etc/group
if ! getent passwd "$uid" >/dev/null; then
  echo "$name:x:$uid:$gid::$HOME:/bin/bash" >> /etc/passwd
fi

# The host's Docker socket, if mounted: join the group that owns it so chats can
# run docker. Containers they start run on the host, next to this one.
groups=""
sock=${DOCKER_HOST#unix://}
case "$sock" in /*) ;; *) sock=/var/run/docker.sock ;; esac
if [ -S "$sock" ]; then
  sgid=$(stat -c %g "$sock")
  if [ "$sgid" != "$gid" ]; then
    getent group "$sgid" >/dev/null || echo "docker-host:x:$sgid:" >> /etc/group
    sname=$(getent group "$sgid" | cut -d: -f1)
    # List yourself as a member, so `id` and `groups` show it too.
    if ! getent group "$sgid" | cut -d: -f4 | tr , '\n' | grep -qx "$name"; then
      sed -i "/^$sname:[^:]*:$sgid:/{s/:\$/:$name/;t;s/\$/,$name/}" /etc/group
    fi
    groups=$sgid
  fi
fi

# Docker creates the parent folders of bind mounts (and missing mount sources)
# as root. Hand those to you; anything already yours is left alone.
find "$HOME" -maxdepth 3 -xdev -type d -user 0 -exec chown "$uid:$gid" {} + 2>/dev/null || true

# The updater's folder (its socket and run logs): an updater from before it took its uid from
# the checkout may have left it owned by another uid, which would stop it starting.
if [ -n "${CW_UPDATER_SOCKET:-}" ]; then
  udir=$(dirname "$CW_UPDATER_SOCKET")
  [ -d "$udir" ] && chown -R "$uid:$gid" "$udir" 2>/dev/null || true
fi

# Run as you. Keep the env (HOME, CW_*), drop root's groups (keeping the
# Docker socket's group, if any).
if [ -n "$groups" ]; then
  exec setpriv --reuid="$uid" --regid="$gid" --groups="$groups" -- "$@"
fi
exec setpriv --reuid="$uid" --regid="$gid" --clear-groups -- "$@"
