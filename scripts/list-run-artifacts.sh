#!/bin/bash
# PURPOSE: Print the names of this run's result files that have not expired, one per line.
# RESPONSIBILITY: Ask the Actions API several times (a short API error must not fail a month that is otherwise complete).
# CONSUMERS: osm-extract.yml (the two gap listings), the shared extract action (skip finished regions), list-run-artifacts.test.mjs.
# Needs GH_TOKEN, GITHUB_REPOSITORY and GITHUB_RUN_ID. ARTIFACT_LIST_TRIES (default 3) and ARTIFACT_LIST_PAUSE
# (seconds, default 20) set how long it keeps trying; the gap listing uses 6 tries and 60 s, about five minutes.
tries=${ARTIFACT_LIST_TRIES:-3}
for ((try = 1; try <= tries; try++)); do
  if out=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/artifacts?per_page=100" -q '.artifacts[] | select(.expired | not) | .name'); then
    [ -z "$out" ] || printf '%s\n' "$out"
    exit 0
  fi
  echo "Listing the run's results failed (try $try of $tries)." >&2
  [ "$try" = "$tries" ] || sleep "${ARTIFACT_LIST_PAUSE:-20}"
done
exit 1
