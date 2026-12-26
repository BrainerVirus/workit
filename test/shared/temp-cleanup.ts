// Preloaded by bunfig.toml: gives the run its own temp root, removed when the
// run ends (run-temp.ts), and removes the packed tarballs that outlive a single
// test file. bun's test runner does not emit process "exit", hence afterAll.
import "./run-temp-setup";
import { afterAll, afterEach } from "bun:test";
import { limitGitPerTurn } from "@/packages/workit-core/src/git/run";
import { removeTarballDirs } from "./helpers/packages";
import { REMOVE_HOOK_MS } from "./timeouts";

afterAll(removeTarballDirs, REMOVE_HOOK_MS);

// The OpenCode plugin bounds git for its whole process; here other tests share that process.
afterEach(() => limitGitPerTurn(null));
