#!/bin/bash
# PURPOSE: Print the names of this run's result files that have not expired, one per line.
# RESPONSIBILITY: Ask the Actions API up to 3 times (a short API error must not fail a month that is otherwise complete).
# CONSUMERS: osm-extract.yml (the two gap listings), the shared extract action (skip finished regions), list-run-artifacts.test.mjs.
# Needs GH_TOKEN, GITHUB_REPOSITORY and GITHUB_RUN_ID; ARTIFACT_LIST_PAUSE (seconds, default 20) is the pause between tries.
for try in 1 2 3; do
  if out=$(gh api --paginate "repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/artifacts?per_page=100" -q '.artifacts[] | select(.expired | not) | .name'); then
    [ -z "$out" ] || printf '%s\n' "$out"
    exit 0
  fi
  echo "Listing the run's results failed (try $try of 3)." >&2
  [ "$try" = 3 ] || sleep "${ARTIFACT_LIST_PAUSE:-20}"
done
exit 1
