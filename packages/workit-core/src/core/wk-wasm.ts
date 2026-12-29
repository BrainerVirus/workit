// Standard WebAssembly loader for `wk-wasm` (#1254 Slice 9).
// Works identically in Bun (OpenCode) and Node 24+ (native TS execution) with zero native addons.
import { readFileSync } from "node:fs";

export type WasmHost = "claude-code" | "codex" | "antigravity";
export type WasmDialect = "posix" | "powershell";

export type WasmPrefilterOptions = {
  host?: WasmHost;
  late?: boolean;
  hasTaskStore?: boolean;
  isWindows?: boolean;
  maxBytes?: number;
  maxDepth?: number;
};

export type WasmPrefilterResult =
  | {
      decision: "fast-allow";
      host: WasmHost;
      event: string | null;
      output: Record<string, unknown>;
    }
  | {
      decision: "needs-runtime";
      host: WasmHost | null;
      event: string | null;
      reason: string;
    }
  | {
      decision: "late-deny";
      host: WasmHost;
      event: string | null;
      output: Record<string, unknown>;
    };

export type WasmWordsOptions = {
  dialect?: WasmDialect;
  spans?: boolean;
  budget?: number;
  maxBytes?: number;
};

export type WasmSegment = {
  words: string[];
  redirects: string[];
  group?: "open" | "close";
  pipe?: true;
  conditional?: true;
  stdin?: string[];
  inputs?: string[];
  expands?: number[];
  subs?: string[];
  unanalyzable?: string;
  spans?: Array<[number, number]>;
  redirectSpans?: Array<[number, number]>;
};

export type WasmJudgeOptions = {
  dialect?: WasmDialect;
  maxBytes?: number;
  home?: string;
};

export type WasmJudgeResult = {
  dialect?: WasmDialect;
  allowedWorkit: boolean;
  bypassFlag?: string | null;
  userOnly?: string[] | null;
  asked?: { verb: string; plain: boolean } | null;
  scriptDepthExceeded?: boolean;
  mayRunUserOnly?: boolean;
  namesYtrack?: boolean;
  maybeHeavyWord?: boolean;
  rawInvocations?: unknown[];
  rawActions?: unknown[];
  rawAnalysisError?: string | null;
  error?: string;
};

type WasmExports = {
  memory: WebAssembly.Memory;
  wk_alloc: (len: number) => number;
  wk_dealloc: (ptr: number, len: number) => void;
  wk_out_ptr: () => number;
  wk_reset: () => void;
  wk_prefilter: (
    hostId: number,
    flags: number,
    maxBytes: number,
    maxDepth: number,
    ptr: number,
    len: number,
  ) => number;
  wk_words: (
    dialectId: number,
    flags: number,
    budget: number,
    maxBytes: number,
    ptr: number,
    len: number,
  ) => number;
  wk_judge: (
    dialectId: number,
    maxBytes: number,
    cmdPtr: number,
    cmdLen: number,
    homePtr: number,
    homeLen: number,
  ) => number;
};

const HOST_IDS: Record<WasmHost, number> = {
  "claude-code": 0,
  codex: 1,
  antigravity: 2,
};

const DIALECT_IDS: Record<WasmDialect, number> = {
  posix: 0,
  powershell: 1,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class WkWasm {
  private readonly module: WebAssembly.Module;
  private exports: WasmExports;
  private scratchPtr = 0;
  private scratchCap = 0;
  private generations = 1;

  constructor(source: BufferSource | WebAssembly.Module) {
    this.module = source instanceof WebAssembly.Module ? source : new WebAssembly.Module(source);
    this.exports = this.instantiate();
  }

  /** Number of times the underlying Wasm instance was created (increments on trap recovery). */
  get instanceGeneration(): number {
    return this.generations;
  }

  private instantiate(): WasmExports {
    const instance = new WebAssembly.Instance(this.module, {});
    return instance.exports as unknown as WasmExports;
  }

  /** Drops the current instance and creates a clean one (used after a Wasm trap). */
  reinstantiate(): void {
    this.scratchPtr = 0;
    this.scratchCap = 0;
    this.exports = this.instantiate();
    this.generations += 1;
  }

  dispose(): void {
    if (this.scratchPtr !== 0 && this.scratchCap > 0) {
      this.exports.wk_dealloc(this.scratchPtr, this.scratchCap);
      this.scratchPtr = 0;
      this.scratchCap = 0;
    }
    this.exports.wk_reset();
  }

  private writeScratch(bytes: Uint8Array): number {
    if (bytes.byteLength === 0) return 0;
    if (bytes.byteLength > this.scratchCap) {
      const nextCap = Math.max(bytes.byteLength, this.scratchCap * 2, 4096);
      if (this.scratchPtr !== 0 && this.scratchCap > 0) {
        this.exports.wk_dealloc(this.scratchPtr, this.scratchCap);
        this.scratchPtr = 0;
        this.scratchCap = 0;
      }
      const ptr = this.exports.wk_alloc(nextCap) >>> 0;
      if (ptr === 0) throw new Error(`wk_alloc(${nextCap}) returned null`);
      this.scratchPtr = ptr;
      this.scratchCap = nextCap;
    }
    new Uint8Array(this.exports.memory.buffer, this.scratchPtr, bytes.byteLength).set(bytes);
    return this.scratchPtr;
  }

  private readOutput(outLen: number): unknown {
    const outPtr = this.exports.wk_out_ptr() >>> 0;
    const slice = new Uint8Array(this.exports.memory.buffer, outPtr, outLen >>> 0);
    return JSON.parse(decoder.decode(slice));
  }

  private callWithRecovery<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof WebAssembly.RuntimeError) {
        this.reinstantiate();
      }
      throw err;
    }
  }

  prefilter(payload: string | Uint8Array, options: WasmPrefilterOptions = {}): WasmPrefilterResult {
    return this.callWithRecovery(() => {
      const bytes = typeof payload === "string" ? encoder.encode(payload) : payload;
      const ptr = this.writeScratch(bytes);
      const hostKey = options.host ?? "claude-code";
      const hostId = Object.hasOwn(HOST_IDS, hostKey) ? HOST_IDS[hostKey] : 0xffffffff;
      let flags = 0;
      if (options.late) flags |= 1;
      if (options.hasTaskStore) flags |= 2;
      if (options.isWindows ?? process.platform === "win32") flags |= 4;
      const outLen =
        this.exports.wk_prefilter(
          hostId,
          flags,
          options.maxBytes ?? 0,
          options.maxDepth ?? 0,
          ptr,
          bytes.byteLength,
        ) >>> 0;
      return this.readOutput(outLen) as WasmPrefilterResult;
    });
  }

  words(command: string | Uint8Array, options: WasmWordsOptions = {}): WasmSegment[] {
    return this.callWithRecovery(() => {
      const bytes = typeof command === "string" ? encoder.encode(command) : command;
      const ptr = this.writeScratch(bytes);
      const dialectKey = options.dialect ?? "posix";
      const dialectId = Object.hasOwn(DIALECT_IDS, dialectKey)
        ? DIALECT_IDS[dialectKey]
        : 0xffffffff;
      let flags = 0;
      if (options.spans) flags |= 1;
      if (options.budget !== undefined) flags |= 2;
      const outLen =
        this.exports.wk_words(
          dialectId,
          flags,
          options.budget ?? 0,
          options.maxBytes ?? 0,
          ptr,
          bytes.byteLength,
        ) >>> 0;
      return this.readOutput(outLen) as WasmSegment[];
    });
  }

  judge(command: string | Uint8Array, options: WasmJudgeOptions = {}): WasmJudgeResult {
    return this.callWithRecovery(() => {
      const cmdBytes = typeof command === "string" ? encoder.encode(command) : command;
      const homeBytes = options.home ? encoder.encode(options.home) : new Uint8Array(0);
      const total = cmdBytes.byteLength + homeBytes.byteLength;
      const basePtr = this.writeScratch(
        homeBytes.byteLength === 0
          ? cmdBytes
          : (() => {
              const combined = new Uint8Array(total);
              combined.set(cmdBytes, 0);
              combined.set(homeBytes, cmdBytes.byteLength);
              return combined;
            })(),
      );
      const cmdPtr = cmdBytes.byteLength === 0 ? 0 : basePtr;
      const homePtr = homeBytes.byteLength === 0 ? 0 : basePtr + cmdBytes.byteLength;
      const dialectKey = options.dialect ?? "posix";
      const dialectId = Object.hasOwn(DIALECT_IDS, dialectKey)
        ? DIALECT_IDS[dialectKey]
        : 0xffffffff;
      const outLen =
        this.exports.wk_judge(
          dialectId,
          options.maxBytes ?? 0,
          cmdPtr,
          cmdBytes.byteLength,
          homePtr,
          homeBytes.byteLength,
        ) >>> 0;
      return this.readOutput(outLen) as WasmJudgeResult;
    });
  }
}

export function loadWkWasmFromFile(wasmPath: string): WkWasm {
  return new WkWasm(Uint8Array.from(readFileSync(wasmPath)));
}
