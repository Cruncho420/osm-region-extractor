#!/bin/bash
# PURPOSE: Name the regions of this run that have no result file yet, for the next retry pass.
# RESPONSIBILITY: List the run's results (about five minutes of tries). If the listing cannot be made, report no
#   regions to retry and warn; this job never fails the run. That is safe because the release job checks every
#   region's files itself and refuses an incomplete set, so a missed retry can only leave a month unpublished.
# CONSUMERS: osm-extract.yml (the two gap jobs) and list-missing-regions.test.mjs.
# MAX_RETRY_REGIONS (default 60) is the most regions one pass will retry.
# Writes matrix=<json array> and count=<n> to $GITHUB_OUTPUT. Needs GH_TOKEN, GITHUB_REPOSITORY and GITHUB_RUN_ID.
here=$(cd "$(dirname "$0")" && pwd)
export ARTIFACT_LIST_TRIES=${ARTIFACT_LIST_TRIES:-6}
export ARTIFACT_LIST_PAUSE=${ARTIFACT_LIST_PAUSE:-60}
names=$(mktemp)
if bash "$here/list-run-artifacts.sh" > "$names"; then
  gap=$(node "$here/missing-regions.mjs" "${REGIONS_FILE:-$here/regions.json}" "$names") || gap=""
  if [ -z "$gap" ]; then
    echo "::warning::The gap script failed, so no regions are retried in this pass. This is a code error, not a missing result." >&2
    gap='{"matrix":[],"count":0}'
  elif [ "$(jq .count <<<"$gap")" -gt "${MAX_RETRY_REGIONS:-60}" ]; then
    # So many regions missing at once means the map source is down for everyone; retrying them for hours does not help.
    echo "::warning::$(jq .count <<<"$gap") regions have no result, more than ${MAX_RETRY_REGIONS:-60}: the source looks down, so none are retried. The release job still refuses an incomplete set." >&2
    gap='{"matrix":[],"count":0}'
  fi
else
  echo "::warning::The run's results could not be listed; no regions are retried in this pass. The release job still refuses an incomplete set." >&2
  gap='{"matrix":[],"count":0}'
fi
rm -f "$names"
echo "$gap"
echo "matrix=$(jq -c .matrix <<<"$gap")" >> "$GITHUB_OUTPUT"
echo "count=$(jq .count <<<"$gap")" >> "$GITHUB_OUTPUT"
