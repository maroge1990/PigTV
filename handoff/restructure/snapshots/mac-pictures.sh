#!/bin/sh
# On the MacBook, one of:  sh mac-pictures.sh reference    1.24.0's pictures, twice on the four devices
#                          sh mac-pictures.sh check <commit>  a later build's, against that commit's (also: accept)
# Run it in a git clone made for this (snapshots.sh reads history), clean, at the commit to photograph. The caller holds the
# gate's lock. Log: <clone>/../pictures-<step>.log; when it ends, <clone>/../pictures-<step>.done holds its exit code:
# 0 done / all match, 1 some differ, 2 failed or not compared, 3 nothing to take, 9 too little disk.
set -u
STEP="$1"; START_GIB=14; FLOOR_GIB=7 # free before it begins, and while it runs
OUT="$(cd .. && pwd)"; DONE="$OUT/pictures-$STEP.done"; LOG="$OUT/pictures-$STEP.log"
rm -f "$DONE"
free() { df -g . | awk 'NR == 2 { print $4 }'; }
echo "free before: $(free) GiB, needs $START_GIB, then $FLOOR_GIB, $(date)" > "$LOG"
if [ "$(free)" -lt "$START_GIB" ]; then echo "too little disk" >> "$LOG"; echo 9 > "$DONE"; exit 9; fi
caffeinate -i sh Tools/snapshots.sh "$@" >> "$LOG" 2>&1 &
RUN=$!
LOW=0
while kill -0 "$RUN" 2>/dev/null; do
    sleep 20
    if [ "$(free)" -lt "$FLOOR_GIB" ]; then
        LOW=1; echo "stopped: $(free) GiB free, under $FLOOR_GIB" >> "$LOG"
        # Its own children only.
        stop() { for child in $(pgrep -P "$1"); do stop "$child"; done; kill "$1" 2>/dev/null; }
        stop "$RUN"; break
    fi
done
wait "$RUN"; RC=$?
[ "$LOW" = 0 ] || RC=9
du -sh build/snapshots/derived build/snapshots "$HOME/pigtv-build/pictures" >> "$LOG" 2>/dev/null
rm -rf build/snapshots/derived # this run's own build products; the pictures stay
echo "free after: $(free) GiB, exit $RC, $(date)" >> "$LOG"
echo "$RC" > "$DONE"; exit "$RC"
