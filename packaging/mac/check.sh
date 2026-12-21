#!/bin/bash
# Checks the app that build.sh made: it starts, serves the wallet page, and stops cleanly, both
# when asked to quit and when the launcher is killed. Uses a throwaway data folder and opens no
# browser. Run on a Mac after build.sh:   packaging/mac/check.sh
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
APP="$ROOT/dist/mac/Frobenius.app"
DATA=$(mktemp -d)
PORT_FILE="$DATA/session.json"
LAUNCHER_PID=
WALLET_PID=
cleanup() {
  [ -z "$LAUNCHER_PID" ] || kill -9 "$LAUNCHER_PID" 2>/dev/null || true
  [ -z "$WALLET_PID" ] || kill -9 "$WALLET_PID" 2>/dev/null || true
  rm -rf "$DATA"
}
trap cleanup EXIT
fail() { echo "FAILED: $*" >&2; exit 1; }

[ -d "$APP" ] || fail "no app at $APP; run packaging/mac/build.sh first"
codesign --verify --deep --strict "$APP" || fail "the app's signature does not verify"
archs=$(lipo -archs "$APP/Contents/MacOS/node")
[[ "$archs" == *arm64* && "$archs" == *x86_64* ]] || fail "Node.js is not universal: $archs"
archs=$(lipo -archs "$APP/Contents/MacOS/Frobenius")
[[ "$archs" == *arm64* && "$archs" == *x86_64* ]] || fail "the launcher is not universal: $archs"
"$APP/Contents/MacOS/node" --disable-warning=ExperimentalWarning "$APP/Contents/Resources/app/bin/frob.mjs" help >/dev/null || fail "the bundled command line does not run"
echo "ok: signature, architectures and bundled command line"

start() {
  local pid url page state
  FROBENIUS_APP_DIR="$DATA" FROBENIUS_NO_BROWSER=1 "$APP/Contents/MacOS/Frobenius" >"$DATA/launcher.log" 2>&1 &
  LAUNCHER_PID=$!
  for _ in $(seq 1 60); do
    kill -0 "$LAUNCHER_PID" 2>/dev/null || fail "the app exited while starting"
    if [ -s "$PORT_FILE" ]; then
      pid=$(sed -n 's/.*"pid":\([1-9][0-9]*\),.*/\1/p' "$PORT_FILE")
      url=$(sed -n 's/.*"url":"\([^"]*\)".*/\1/p' "$PORT_FILE")
      if [ -n "$pid" ] && [[ "$url" == http://127.0.0.1:*/\?k=* ]]; then
        # Check only the child of this launch. Another copy might be running.
        [ "$(ps -p "$pid" -o ppid= | tr -d ' ')" = "$LAUNCHER_PID" ] || fail "unexpected wallet process"
        WALLET_PID=$pid
        # The session file precedes stdin-stop setup. Wait for the event loop on both launches.
        page=$(curl --silent --show-error --fail --max-time 15 --location --cookie-jar "$DATA/cookies" "$url")
        [[ "$page" == *"<title>"*Frobenius* ]] || fail "the wallet page did not load"
        state=$(curl --silent --show-error --fail --max-time 15 --cookie "$DATA/cookies" "${url%%/\?*}/app/state")
        [[ "$state" == *'"wallet"'* ]] || fail "the wallet did not answer"
        return 0
      fi
    fi
    sleep 0.5
  done
  fail "the app did not start its wallet within 30 seconds"
}
stopped() {
  for _ in $(seq 1 40); do
    if ! kill -0 "$WALLET_PID" 2>/dev/null; then
      WALLET_PID=
      [ ! -f "$PORT_FILE" ] || fail "the wallet exited but left its session file behind"
      return 0
    fi
    sleep 0.5
  done
  return 1
}

gone() {
  for _ in $(seq 1 30); do
    kill -0 "$LAUNCHER_PID" 2>/dev/null || return 0
    sleep 0.5
  done
  return 1
}

start
echo "ok: the app started and served the wallet page"
if [ -n "${SCREENSHOT:-}" ]; then sleep 2; screencapture -x "$SCREENSHOT" || true; fi

# The app treats this signal as Quit, so this takes the same path as the menu and the button.
kill -TERM "$LAUNCHER_PID"
stopped || fail "the wallet and node kept running after the app was asked to quit"
gone || fail "the app stopped its wallet and node but did not quit"
LAUNCHER_PID=
echo "ok: quitting stopped the wallet and node"

# Kill the launcher outright: the wallet and node must not be left running unseen.
start
kill -9 "$LAUNCHER_PID"
wait "$LAUNCHER_PID" 2>/dev/null || true
LAUNCHER_PID=
stopped || fail "the wallet and node kept running after the app was killed"
echo "ok: killing the app stopped the wallet and node"
echo "All checks passed."
