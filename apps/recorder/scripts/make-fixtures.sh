#!/usr/bin/env bash
# Synthetic replay fixtures for speaker labels and echo suppression
# (add-speaker-diarization, design.md decision 8). Everything is written to
# files with `say -o` and mixed with ffmpeg; nothing is played aloud.
#
#   scripts/make-fixtures.sh <out-dir>
#
# Writes:
#   voices.m4a       three voices on a call, three turns each, with pauses
#   echo-system.m4a  the call side (same as voices.m4a plus room for "me")
#   echo-mic.m4a     the mic: a fourth voice ("me") in the gaps, plus the
#                    call side bleeding in 150 ms late at -14 dB, plus faint noise
#   quick-turns.m4a  voices.m4a with 0.4 s between turns (under the 1.2 s
#                    call pause), so only a speaker change can split them
#   uncertain.m4a    invented names and jargon over light noise, for word
#                    confidence (transcript-word-confidence): Whisper should
#                    score those words low and the rest high
#
#   BreakdownRecorder --replay <dir>/voices.m4a --stream system
#   BreakdownRecorder --replay-mic <dir>/echo-mic.m4a --replay-system <dir>/echo-system.m4a
#   BreakdownRecorder --replay <dir>/uncertain.m4a --stream system --keep-clips
#
# Synthetic voices are an easy case for diarization; a real call recording
# is still needed to judge label stability.
set -euo pipefail
out="${1:?usage: make-fixtures.sh <out-dir>}"
command -v ffmpeg >/dev/null || { echo "ffmpeg is required (brew install ffmpeg)" >&2; exit 1; }
mkdir -p "$out"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

# speaker|voice|line ; speaker "me" goes on the mic, everyone else on the call.
turns=(
  "A|Daniel|Morning everyone. Let's start with the rollout plan for the first three stores."
  "B|Karen|The hardware arrives on Tuesday, and the installers are booked for Wednesday morning."
  "me|Fred|Do we have a backup crew if Wednesday slips?"
  "C|Rishi|We do. The second crew can cover Thursday, but they need the floor plans by Monday."
  "A|Daniel|Then let's send the floor plans today, so nobody is waiting on us."
  "B|Karen|I can send them after this call. I'll copy the store managers as well."
  "me|Fred|Great. Who owns the training session for the store staff?"
  "C|Rishi|I'll run the training. I'd like thirty minutes with each store before opening."
  "A|Daniel|Good. Last item is the budget review, which moves to next Friday."
  "B|Karen|Friday works for me. I'll bring the updated numbers from finance."
  "me|Fred|Thanks everyone, that covers it."
  "C|Rishi|Thanks, talk next week."
)

ffmpeg -loglevel error -f lavfi -i anullsrc=r=16000:cl=mono -t 0.8 "$work/gap.wav"
: > "$work/system.txt"
: > "$work/me.txt"
i=0
for turn in "${turns[@]}"; do
  IFS='|' read -r who voice line <<<"$turn"
  say -v "$voice" -o "$work/t$i.aiff" "$line"
  ffmpeg -loglevel error -i "$work/t$i.aiff" -ar 16000 -ac 1 "$work/t$i.wav"
  ffmpeg -loglevel error -i "$work/t$i.wav" -af volume=0 "$work/s$i.wav"
  if [ "$who" = "me" ]; then speech_to=me.txt; quiet_to=system.txt; else speech_to=system.txt; quiet_to=me.txt; fi
  printf "file '%s'\nfile '%s'\n" "$work/t$i.wav" "$work/gap.wav" >> "$work/$speech_to"
  printf "file '%s'\nfile '%s'\n" "$work/s$i.wav" "$work/gap.wav" >> "$work/$quiet_to"
  i=$((i + 1))
done

ffmpeg -loglevel error -y -f concat -safe 0 -i "$work/system.txt" "$work/system.wav"
ffmpeg -loglevel error -y -f concat -safe 0 -i "$work/me.txt" "$work/me.wav"

# voices.m4a: the call side only, with the "me" turns removed rather than silenced.
: > "$work/voices.txt"
i=0
for turn in "${turns[@]}"; do
  IFS='|' read -r who _ _ <<<"$turn"
  [ "$who" = "me" ] || printf "file '%s'\nfile '%s'\n" "$work/t$i.wav" "$work/gap.wav" >> "$work/voices.txt"
  i=$((i + 1))
done
ffmpeg -loglevel error -y -f concat -safe 0 -i "$work/voices.txt" -c:a aac -b:a 64k "$out/voices.m4a"

ffmpeg -loglevel error -f lavfi -i anullsrc=r=16000:cl=mono -t 0.4 "$work/short-gap.wav"
sed "s#$work/gap.wav#$work/short-gap.wav#" "$work/voices.txt" > "$work/quick.txt"
ffmpeg -loglevel error -y -f concat -safe 0 -i "$work/quick.txt" -c:a aac -b:a 64k "$out/quick-turns.m4a"

ffmpeg -loglevel error -y -i "$work/system.wav" -c:a aac -b:a 64k "$out/echo-system.m4a"
ffmpeg -loglevel error -y -i "$work/me.wav" -i "$work/system.wav" -filter_complex \
  "[1]adelay=150,volume=-14dB[bleed];anoisesrc=color=pink:amplitude=0.003:sample_rate=16000[noise];[0][bleed][noise]amix=inputs=3:duration=first:normalize=0" \
  -ar 16000 -ac 1 -c:a aac -b:a 64k "$out/echo-mic.m4a"


# uncertain.m4a: made-up names (Quorvex, Tallisandra, Zephyrion) and a
# made-up acronym said once each, between ordinary words, over pink noise.
unsure=(
  "Daniel|We signed the Quorvex renewal yesterday, so the pilot starts in March."
  "Karen|Tallisandra from the vendor side wants the Zephyrion numbers by Friday."
  "Daniel|Send her the KVRT report and copy the whole team on it."
)
: > "$work/unsure.txt"
i=0
for turn in "${unsure[@]}"; do
  IFS='|' read -r voice line <<<"$turn"
  say -v "$voice" -o "$work/u$i.aiff" "$line"
  ffmpeg -loglevel error -i "$work/u$i.aiff" -ar 16000 -ac 1 "$work/u$i.wav"
  printf "file '%s'\nfile '%s'\n" "$work/u$i.wav" "$work/gap.wav" >> "$work/unsure.txt"
  i=$((i + 1))
done
ffmpeg -loglevel error -y -f concat -safe 0 -i "$work/unsure.txt" "$work/unsure.wav"
ffmpeg -loglevel error -y -i "$work/unsure.wav" -filter_complex \
  "anoisesrc=color=pink:amplitude=0.01:sample_rate=16000[noise];[0][noise]amix=inputs=2:duration=first:normalize=0" \
  -ar 16000 -ac 1 -c:a aac -b:a 64k "$out/uncertain.m4a"
echo "wrote $out/voices.m4a, $out/quick-turns.m4a, $out/echo-system.m4a, $out/echo-mic.m4a, $out/uncertain.m4a"
