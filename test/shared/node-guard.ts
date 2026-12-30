// bun test preload (bunfig.toml): settles, before any test file loads, whether
// Node or Bun runs the shipped code the tests start (node-runtime.ts).
import { settleRuntime } from "./node-runtime";

settleRuntime();
