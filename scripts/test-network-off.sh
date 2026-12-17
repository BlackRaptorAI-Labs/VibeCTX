#!/bin/sh
set -eu
# A network namespace with only loopback also contains test subprocesses. Drop back to the
# invoking account before Vitest so filesystem permission tests run as a normal user.
test_account="$(id -un)"
test_node="$(command -v node)"
test_npm="$(command -v npm)"
if [ "$(uname -s)" != Linux ] || [ "$(id -u)" = 0 ]; then
  echo 'test-network-off.sh requires Linux and a normal invoking user' >&2
  exit 1
fi
if [ "${RUNNER_ENVIRONMENT-}" = self-hosted ]; then
  # This root-owned helper creates the namespace, then drops back to ci-personal
  # before executing any repository-controlled Node/npm code.
  exec sudo -n /usr/local/sbin/vibectx-test-network-off \
    "$test_node" "$test_npm" "$PATH" "${GITHUB_ACTIONS-}" "${CI-}"
fi
sudo unshare --net /bin/sh -eu -c '
  ip link set lo up
  exec runuser -u "$1" -- env PATH="$2" GITHUB_ACTIONS="$5" CI="$6" VIBECTX_REQUIRE_NETWORK_ISOLATION=1 "$3" "$4" test
' sh "$test_account" "$PATH" "$test_node" "$test_npm" "${GITHUB_ACTIONS-}" "${CI-}"
