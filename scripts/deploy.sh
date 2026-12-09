#!/usr/bin/env bash
#
# Runs ON THE VPS, from the repo root, after the workflow has already reset the
# checkout to the target commit. Rebuilds the stacks whose source changed since
# the code their containers are actually running, re-deploys any stack that is
# unhealthy, and waits for each to come back healthy.
#
#   ./scripts/deploy.sh [PREV_SHA]
#
# With no PREV_SHA (or an unknown one), every stack is rebuilt.
# See CI_CD.md for the full picture and for reusing this in another project.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# ── State: two questions, two files ──────────────────────────────────────────
# Conflating these is what used to let a failed deploy be followed by a false
# green.
#
#   .last-deployed        the last commit rolled out AND verified healthy end
#                         to end. Written only at the very bottom.
#   .deploy-state/<stack> the commit whose code that stack's containers are
#                         ACTUALLY running. Written the moment
#                         `docker compose up` returns -- health not yet proven
#                         -- because at that moment the containers really are
#                         on that code.
#
# A failed deploy almost always has this shape: `docker compose up` succeeds,
# so the containers have already moved to the new code, and then the health
# gate fails. .last-deployed still names the OLD commit, so from that point on
# it describes a world that no longer exists. Diffing against it makes a revert
# back to that commit look like "nothing changed": every stack is skipped and
# the broken containers keep running behind a green check. Diffing against
# .deploy-state/<stack> describes what is really running, so the same revert is
# correctly seen as a change and rebuilt.
#
# Both are untracked, so `git reset --hard` cannot remove them, and we never
# run `git clean`.
STATE_FILE="$ROOT/.last-deployed"
STACK_STATE_DIR="$ROOT/.deploy-state"

# Fallback baseline, used only for a stack that has no .deploy-state entry yet
# (first run after this script was introduced), in priority order:
#   1. .last-deployed  - the last successful deploy.
#   2. $1              - an explicit baseline, for manual use.
#   3. nothing         - rebuild every stack.
# The workflow passes no argument by design. After a deploy that reset the
# checkout but then failed, HEAD already equals the target, so a baseline of
# HEAD would diff a commit against itself and skip every stack.
PREV_SHA="${1:-}"
if [ -s "$STATE_FILE" ]; then
  PREV_SHA="$(cat "$STATE_FILE")"
  echo "Last verified deploy: $PREV_SHA"
elif [ -n "$PREV_SHA" ]; then
  echo "Baseline from argument: $PREV_SHA"
else
  echo "No baseline recorded -- rebuilding every stack"
fi

# CONFIG: one line per compose project --
#   "<dir>|<env file>|<port var>|<default port>|<health path>"
# Ports are read from each environment's own untracked .env, so the same commit
# deploys correctly to test (4001/3006) and production (4000/3005).
STACKS=(
  "backend|backend/.env|BACKEND_PORT|4000|/health"
  "frontend|frontend/.env|FRONTEND_PORT|3000|/"
)

log() { printf '\n=== %s\n' "$*"; }

# .deploy-state file for a stack dir ("a/b" -> "a_b", so nesting stays flat).
state_file_for() { printf '%s/%s' "$STACK_STATE_DIR" "${1//\//_}"; }

# What commit is this stack's containers' code from? Falls back to the global
# baseline when the stack has no record yet.
stack_baseline() {
  local f; f="$(state_file_for "$1")"
  if [ -s "$f" ]; then cat "$f"; else printf '%s' "$PREV_SHA"; fi
}

# Record that this stack's containers are now running HEAD.
mark_stack_deployed() {
  mkdir -p "$STACK_STATE_DIR"
  git rev-parse HEAD > "$(state_file_for "$1")"
}

# Did anything under $1 change between what that stack is running and HEAD?
changed() {
  local base; base="$(stack_baseline "$1")"
  [ -n "$base" ] || return 0                                # no baseline -> rebuild
  git cat-file -e "${base}^{commit}" 2>/dev/null || return 0
  ! git diff --quiet "$base" HEAD -- "$1"
}

# Read KEY=value out of an env file, falling back to a default.
env_val() {
  local file="$1" key="$2" default="$3" val=""
  [ -f "$file" ] && val="$(grep -E "^${key}=" "$file" | tail -1 | cut -d= -f2- | tr -d "\"' \r")"
  echo "${val:-$default}"
}

# One health probe. Quiet on purpose: the URL is logged by the caller and the
# body may carry build or environment detail we would rather not print.
probe() { curl -fsS --max-time 5 "$1" >/dev/null 2>&1; }

# Are all of this stack's containers up? A stack that compose cannot describe,
# or that has containers exited or restarting, counts as not running -- that is
# a reason to redeploy, not to assume the best.
stack_running() {
  local dir="$1" all run n_all n_run
  all="$(cd "$ROOT/$dir" && docker compose ps --quiet 2>/dev/null)" || return 1
  n_all="$(printf '%s\n' "$all" | sed '/^$/d' | wc -l | tr -d '[:space:]')"
  [ "$n_all" -gt 0 ] || return 1
  # --status is compose v2; if this build does not know it, say nothing is
  # wrong here and let the health probe be the judge.
  run="$(cd "$ROOT/$dir" && docker compose ps --quiet --status running 2>/dev/null)" || return 0
  n_run="$(printf '%s\n' "$run" | sed '/^$/d' | wc -l | tr -d '[:space:]')"
  [ "$n_run" -eq "$n_all" ]
}

# Poll a URL until it answers, or fail loudly with the container's logs.
wait_for() {
  local name="$1" url="$2" tries="${3:-30}"
  log "Waiting for $name at $url"
  for i in $(seq 1 "$tries"); do
    if probe "$url"; then
      echo "$name is up (after $((i * 10))s)"
      return 0
    fi
    sleep 10
  done
  echo "ERROR: $name did not become healthy" >&2
  (cd "$ROOT/$name" && docker compose ps && docker compose logs --tail=80)
  return 1
}

DID_ANYTHING=0

for spec in "${STACKS[@]}"; do
  IFS='|' read -r dir envfile portvar portdef health <<< "$spec"
  url="http://127.0.0.1:$(env_val "$ROOT/$envfile" "$portvar" "$portdef")${health}"

  # An unchanged source tree is never on its own a reason to skip. The stack is
  # left alone only when it is unchanged AND its containers are up AND its
  # health endpoint answers.
  if changed "$dir"; then
    reason="source changed"
  elif ! stack_running "$dir"; then
    reason="source unchanged, but its containers are not all running"
  elif ! probe "$url"; then
    reason="source unchanged, but $url did not answer"
  else
    log "$dir unchanged and healthy -- skipping"
    mark_stack_deployed "$dir"   # same tree for this stack; keep the record fresh
    continue
  fi

  log "Deploying $dir ($reason)"
  # The backend applies pending Prisma migrations on boot (backend/Dockerfile
  # CMD). If one fails the container exits and the health gate below catches it.
  (cd "$ROOT/$dir" && docker compose build && docker compose up -d --remove-orphans)
  # The containers are on HEAD's code from here, healthy or not. Recording it
  # before the gate is the whole point: a failure must not leave this file
  # describing code that is no longer running.
  mark_stack_deployed "$dir"
  wait_for "$dir" "$url"
  DID_ANYTHING=1
done

if [ "$DID_ANYTHING" -eq 1 ]; then
  log "Pruning dangling images"
  docker image prune -f >/dev/null
else
  log "Nothing to rebuild -- every stack is already on this commit and healthy"
fi

# Only now, with every stack on this commit and health-verified, does it count
# as deployed. Any failure above exited non-zero and left the old value, so the
# next run re-evaluates instead of assuming success.
git rev-parse HEAD > "$STATE_FILE"

log "Deploy complete: $(git rev-parse --short HEAD)"
