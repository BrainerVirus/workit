#!/usr/bin/env bun
// Rewrites the -dark.svg twin of each docs diagram and the README banner.
// test/artifacts/diagram-twins.test.ts fails when a committed twin drifts.
import { writeTwins } from "../test/artifacts/diagram-twins.ts";

for (const written of writeTwins()) console.log(`wrote ${written}`);
