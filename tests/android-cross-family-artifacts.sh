#!/usr/bin/env bash
set -euo pipefail

harness="${P2P_VPN_ANDROID_CROSS_FAMILY_SCRIPT:-$(dirname "$0")/../scripts/android-cross-family-relay.sh}"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export ADB_LOG="$work/adb.log"
printf '#!%s\n' "$BASH" >"$work/fake-adb"
cat >>"$work/fake-adb" <<'EOF'
printf '%s\n' "$*" >>"$ADB_LOG"
printf 'List of devices attached\nemulator-5554 device\n'
EOF
chmod +x "$work/fake-adb"
touch "$work/app.apk" "$work/test.apk"
export P2P_VPN_ADB="$work/fake-adb"
for tool in ip jq nsenter python3 ss timeout unshare; do
  ln -s "$(type -P false)" "$work/$tool"
done
export PATH="$work:$PATH"

reject() {
  local expected="$1" status=0
  shift
  bash "$harness" linux-reserves "$@" >"$work/output" 2>&1 || status=$?
  [[ "$status" == 2 ]]
  grep -F "$expected" "$work/output"
  [[ ! -e "$ADB_LOG" ]]
}

reject 'App APK is not a readable file' "$work/missing.apk" "$work/test.apk" "$BASH" "$BASH"
reject 'Instrumentation APK is not a readable file' "$work/app.apk" "$work/missing.apk" "$BASH" "$BASH"
reject 'Emulator launcher is not executable' "$work/app.apk" "$work/test.apk" "$work/missing" "$BASH"
reject 'p2p-vpn CLI is not executable' "$work/app.apk" "$work/test.apk" "$BASH" "$work/missing"

status=0
bash "$harness" linux-reserves "$work/app.apk" "$work/test.apk" "$BASH" "$BASH" \
  >"$work/output" 2>&1 || status=$?
[[ "$status" == 2 ]]
grep -Fx 'devices -l' "$ADB_LOG"
grep -F 'Stop existing emulators' "$work/output"
