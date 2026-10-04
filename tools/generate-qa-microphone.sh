#!/bin/sh
# Regenerate the checked-in synthetic speech fixture offline on macOS.
# Runtime workers consume the WAV directly; they need no TTS dependency.
set -eu
cd "$(dirname "$0")"
/usr/bin/say -v Samantha -r 155 \
  --file-format=WAVE --data-format=LEI16@16000 \
  -o qa-microphone.wav "The factory microphone recording works."
