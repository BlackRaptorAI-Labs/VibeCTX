#!/bin/sh
# Provision the only elevated operation required by VibeCTX's offline test suite.
# No runner account receives blanket passwordless sudo.
set -eu
if [ "$(id -u)" != 0 ] || [ "$(hostname)" != raptor-server ]; then
  echo 'Run with sudo on raptor-server.' >&2
  exit 1
fi
script_dir=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
id ci-personal >/dev/null
test -x /usr/bin/unshare
test -x /usr/sbin/ip
test -x /usr/sbin/runuser
test -x /usr/bin/python3
test -f "$script_dir/vibectx-test-network-off"
test -f "$script_dir/check-network-isolation.py"
# The root user's TMPDIR may be inaccessible after the helper drops privileges.
staging=$(mktemp -d /tmp/vibectx-runner.XXXXXXXX)
helper_target=/usr/local/sbin/vibectx-test-network-off
rules_target=/etc/sudoers.d/vibectx-network-off
publish_started=0
publish_complete=0
helper_existed=0
rules_existed=0
cleanup() {
  status=$?
  restore_failed=0
  trap - EXIT HUP INT TERM
  if [ "$publish_started" = 1 ] && [ "$publish_complete" = 0 ]; then
    if [ "$helper_existed" = 1 ]; then
      cp -p "$staging/helper.previous" "$helper_target" || restore_failed=1
    else
      rm -f "$helper_target" || restore_failed=1
    fi
    if [ "$rules_existed" = 1 ]; then
      cp -p "$staging/sudoers.previous" "$rules_target" || restore_failed=1
    else
      rm -f "$rules_target" || restore_failed=1
    fi
  fi
  if [ "$restore_failed" = 1 ]; then
    echo "Installation rollback failed; preserved original backups in $staging" >&2
    status=1
  else
    rm -rf "$staging"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
chmod 0755 "$staging"
rules="$staging/sudoers"
probe="$staging/probe.py"
printf '%s\n' 'ci-personal ALL=(root) NOPASSWD: /usr/local/sbin/vibectx-test-network-off' > "$rules"
/usr/sbin/visudo -cf "$rules"
/usr/bin/install -o root -g root -m 0755 "$script_dir/vibectx-test-network-off" "$staging/helper"
/usr/bin/install -o root -g root -m 0644 "$script_dir/check-network-isolation.py" "$probe"
# Exercise the staged helper before changing either installed privileged artifact.
SUDO_USER=ci-personal "$staging/helper" /usr/bin/python3 "$probe" /usr/bin:/bin true true
# Preserve an existing installation if either publication fails.
test ! -L "$helper_target"
test ! -L "$rules_target"
if [ -e "$helper_target" ]; then
  test -f "$helper_target"
  cp -p "$helper_target" "$staging/helper.previous"
  helper_existed=1
fi
if [ -e "$rules_target" ]; then
  test -f "$rules_target"
  cp -p "$rules_target" "$staging/sudoers.previous"
  rules_existed=1
fi
publish_started=1
/usr/bin/install -o root -g root -m 0755 "$staging/helper" "$helper_target"
/usr/bin/install -o root -g root -m 0440 "$rules" "$rules_target"
publish_complete=1
echo 'READY: narrowly scoped offline-test helper installed for ci-personal.'
