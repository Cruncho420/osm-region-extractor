#!/usr/bin/env node
/**
 * PURPOSE: Name the regions of a monthly run that have no result artifact yet, so they can be tried again later in the same run.
 * RESPONSIBILITY: Compare scripts/regions.json with the artifact names of the run and print the gap as JSON.
 * DEPENDENCIES: node only. The caller lists the run's artifact names (one per line) from the Actions API.
 * CONSUMERS: osm-extract.yml (the two retry passes) and missing-regions.test.mjs.
 *
 * Usage: node missing-regions.mjs <regions.json> <artifact-names.txt>
 * Prints {"matrix":["region",...],"count":N}. A region is present when an artifact named exactly after it exists
 * (the offline-search artifacts are named search-<region> and never count).
 */

import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export function missingRegions(regionIds, artifactNames) {
  const have = new Set(artifactNames);
  return regionIds.filter((id) => !have.has(id));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [, , regionsPath, namesPath] = process.argv;
  if (!regionsPath || !namesPath) {
    console.error('Usage: node missing-regions.mjs <regions.json> <artifact-names.txt>');
    process.exit(2);
  }
  const ids = JSON.parse(readFileSync(regionsPath, 'utf8')).regions.map((r) => r.id);
  const names = readFileSync(namesPath, 'utf8').split('\n').map((s) => s.trim()).filter(Boolean);
  const matrix = missingRegions(ids, names);
  console.log(JSON.stringify({ matrix, count: matrix.length }));
}
