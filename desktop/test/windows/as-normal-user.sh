#!/usr/bin/env bash
# Runs a command without administrator rights on GitHub's Windows runner, the way a person runs Bagman.
# The runner is an administrator, and Postgres refuses to start for one. `runas /trustlevel:0x20000` (Basic User)
# needs no password; it starts a new process, so this writes a .cmd that carries PATH and the BAGMAN_* settings,
# waits for it, prints its output and exits with its code. `call` so npm (a .cmd itself) returns here.
# Usage: as-normal-user.sh <timeout seconds> <command line>
set -u
limit="$1"; shift
id="nu-$$-$RANDOM"
cmdfile="$RUNNER_TEMP/$id.cmd"; out="$RUNNER_TEMP/$id.log"; done="$RUNNER_TEMP/$id.done"
{
  echo "@echo off"
  echo "set \"PATH=$(cygpath -wp "$PATH")\""
  env | grep -E '^(BAGMAN_[A-Z_]*|RUNNER_TEMP|CI)=' | while IFS='=' read -r k v; do echo "set \"$k=$v\""; done
  echo "cd /d \"$(cygpath -w "$PWD")\""
  echo "whoami /groups | findstr /i \"Mandatory\" > \"$(cygpath -w "$out")\""
  echo "call $* >> \"$(cygpath -w "$out")\" 2>&1"
  echo "(echo %ERRORLEVEL%)> \"$(cygpath -w "$done").tmp\""
  echo "move /y \"$(cygpath -w "$done").tmp\" \"$(cygpath -w "$done")\" > nul"
} > "$cmdfile"
runas /trustlevel:0x20000 "cmd /c \"$(cygpath -w "$cmdfile")\"" || { echo "runas failed"; exit 1; }
for ((i = 0; i < limit; i++)); do [ -f "$done" ] && break; sleep 1; done
cat "$out" 2>/dev/null
[ -f "$done" ] || { echo "timed out after ${limit}s"; exit 1; }
code=$(tr -dc "0-9" < "$done")
echo "(exit code $code)"
exit "${code:-1}"
