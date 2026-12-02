#!/usr/bin/env bash
# Installs the Telepath native microphone host for Firefox / Zen Browser on Linux.
# No tab, no window, no browser mic prompt: the extension talks to this binary over Native Messaging.
set -euo pipefail
cd "$(dirname "$0")/../native/telepath-audio-host"
cargo build --release
BIN="$HOME/.local/bin/telepath-audio-host"
mkdir -p "$(dirname "$BIN")"
install -m 755 target/release/telepath-audio-host "$BIN"

MANIFEST=$(cat <<JSON
{
  "name": "telepath_audio",
  "description": "Telepath native microphone host",
  "path": "$BIN",
  "type": "stdio",
  "allowed_extensions": ["telepath@local"]
}
JSON
)
# Firefox and its forks look in different places depending on version and packaging; cover them all.
for dir in \
  "$HOME/.mozilla/native-messaging-hosts" \
  "${XDG_CONFIG_HOME:-$HOME/.config}/mozilla/native-messaging-hosts" \
  "$HOME/.zen/native-messaging-hosts" \
  "${XDG_CONFIG_HOME:-$HOME/.config}/zen/native-messaging-hosts"; do
  mkdir -p "$dir"
  printf '%s\n' "$MANIFEST" > "$dir/telepath_audio.json"
  echo "manifest → $dir/telepath_audio.json"
done
echo "binary   → $BIN"
echo "Done. Reload Telepath in about:debugging; the debug log should say 'mic native host ready'."
