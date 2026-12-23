// Preloaded by bunfig.toml: gives the run its own temp root, removed when the
// run ends (run-temp.ts), and removes the packed tarballs that outlive a single
// test file. bun's test runner does not emit process "exit", hence afterAll.
import "./run-temp-setup";
import { afterAll } from "bun:test";
import { removeTarballDirs } from "./helpers/packages";
import { REMOVE_HOOK_MS } from "./timeouts";

afterAll(removeTarballDirs, REMOVE_HOOK_MS);
