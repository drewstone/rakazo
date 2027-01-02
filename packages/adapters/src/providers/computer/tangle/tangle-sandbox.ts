import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { UnreferencedMachine, UnreferencedMachineRecords } from "@rakazo/adapter-kit";
import { SandboxRateLimitError, SandboxSizeUnavailableError } from "@rakazo/adapter-kit";
import type { ComputerSize } from "@rakazo/contracts";
import { COMPUTER_SIZE_SPECS } from "@rakazo/contracts";
import { isTimeoutError, withAbort } from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import { sandboxIdleMs } from "../../../computers/computer-idle.js";
import type {
  CommandResult,
  CommandStartOpts,
  RemoteDesktop,
  RemoteDesktopSdk,
} from "../../../computers/sandbox/remote-desktop-sandbox.js";
import {
  listRemoteEntries,
  RemoteDesktopSandboxProvider,
  remoteEntryInfo,
} from "../../../computers/sandbox/remote-desktop-sandbox.js";
import {
  deleteUnreferencedMachine,
  recordUnreferencedMachine,
} from "../../../computers/sandbox/sandbox-cleanup.js";
import {
  isSandboxGoneError,
  isSandboxNotFoundError,
  SandboxPausedError,
  sandboxNotFoundError,
} from "../../../computers/sandbox/sandbox-errors.js";

/** Documented `box.exec` ceiling on Limits and timeouts. Longer work uses `process.spawn`. */
const TANGLE_EXEC_TIMEOUT_MS = 600_000;
/** The desktop gateway serves every screen and terminal on this port. */
const SCREEN_PORT = 6100;
const MAX_READ_BYTES = 1024 ** 3;
const FILE_CONCURRENCY = 8;
/**
 * Shared Linux runtime paths live under `/home/user`. Tangle's documented home is `/home/agent`,
 * and the default shell has no sudo, so create asks for `privilege: "rootless"` and this links
 * the persistent home into the shared path.
 */
export const TANGLE_LINK_HOME =
  'home="$HOME"; [ -n "$home" ] || home=/home/agent; mkdir -p /home/user "$home/rakazo-home" && { [ -e /home/user/rakazo-home ] || ln -s "$home/rakazo-home" /home/user/rakazo-home; }';

export interface TangleExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface TangleFileInfo {
  name: string;
  size: number;
  isDir: boolean;
  permissions: number;
}

export interface TangleProcess {
  wait(): Promise<number>;
  kill(signal?: "SIGTERM" | "SIGKILL"): Promise<void>;
  logs(): AsyncIterable<{ type: string; data: string }>;
}

/** Subset of the Tangle sandbox client used by this adapter. */
export interface TangleBox {
  readonly id: string;
  readonly status: string;
  refresh(): Promise<void>;
  resume(): Promise<void>;
  stop(): Promise<void>;
  delete(): Promise<void>;
  exec(
    command: string,
    options?: {
      cwd?: string;
      env?: Record<string, string>;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<TangleExecResult>;
  spawn(
    command: string,
    options?: { cwd?: string; env?: Record<string, string>; timeoutMs?: number },
  ): Promise<TangleProcess>;
  list(path: string): Promise<TangleFileInfo[]>;
  stat(path: string): Promise<TangleFileInfo>;
  mkdir(path: string): Promise<void>;
  download(path: string): Promise<Uint8Array>;
  upload(path: string, data: Uint8Array): Promise<void>;
  exposePort(port: number): Promise<string>;
}

export interface TangleCreateOptions {
  name: string;
  metadata: Record<string, string>;
  resources: { cpuCores: number; memoryMB: number; diskGB: number };
  idleTimeoutSeconds?: number;
}

export interface TangleApi {
  create(options: TangleCreateOptions): Promise<TangleBox>;
  get(id: string): Promise<TangleBox | null>;
  delete(id: string): Promise<void>;
}

interface TangleSandboxProviderOptions {
  apiKey: string;
  baseUrl?: string;
  onUnsafeStop?: (providerRef: string) => Promise<void>;
  unreferencedMachines?: UnreferencedMachineRecords;
}

/** Loads `@tangle-network/sandbox` only when a Tangle computer is used. */
async function nativeTangleApi(apiKey: string, baseUrl?: string): Promise<TangleApi> {
  const { Sandbox, SandboxError } = await import("@tangle-network/sandbox");
  const client = new Sandbox({
    apiKey,
    ...(baseUrl ? { baseUrl } : {}),
  });
  const wrap = (box: {
    id: string;
    status: string;
    refresh: () => Promise<void>;
    resume: () => Promise<void>;
    stop: () => Promise<void>;
    delete: () => Promise<unknown>;
    exec: TangleBox["exec"];
    process: { spawn: TangleBox["spawn"] };
    fs: {
      list: (path: string, options?: { all?: boolean }) => Promise<TangleFileInfo[]>;
      stat: (path: string) => Promise<TangleFileInfo>;
      mkdir: (path: string, options?: { recursive?: boolean }) => Promise<void>;
      download: (remote: string, local: string) => Promise<unknown>;
      uploadData: (remote: string, data: Uint8Array) => Promise<unknown>;
    };
    network: { exposePort: (port: number) => Promise<string> };
  }): TangleBox => ({
    id: box.id,
    get status() {
      return box.status;
    },
    refresh: () => box.refresh(),
    resume: () => box.resume(),
    stop: () => box.stop(),
    delete: async () => {
      await box.delete();
    },
    exec: (command, options) => box.exec(command, options),
    spawn: (command, options) => box.process.spawn(command, options),
    list: (target) => box.fs.list(target, { all: true }),
    stat: (target) => box.fs.stat(target),
    mkdir: (target) => box.fs.mkdir(target, { recursive: true }),
    download: async (target) => {
      const dir = await mkdtemp(path.join(tmpdir(), "rakazo-tangle-"));
      const local = path.join(dir, "file");
      try {
        await box.fs.download(target, local);
        return new Uint8Array(await readFile(local));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    upload: async (target, data) => {
      await box.fs.uploadData(target, data);
    },
    exposePort: (port) => box.network.exposePort(port),
  });
  const missing = (error: unknown) =>
    error instanceof SandboxError && error.catalogCode === "NOT_FOUND";
  return {
    create: async (options) =>
      wrap(
        await client.createIsolated({
          name: options.name,
          metadata: options.metadata,
          agent: false,
          runtime: "firecracker",
          privilege: "rootless",
          resources: options.resources,
          ...(options.idleTimeoutSeconds ? { idleTimeoutSeconds: options.idleTimeoutSeconds } : {}),
        }),
      ),
    get: async (id) => {
      try {
        const box = await client.get(id);
        return box ? wrap(box) : null;
      } catch (error) {
        if (missing(error)) return null;
        throw error;
      }
    },
    delete: async (id) => {
      try {
        await client.delete(id);
      } catch (error) {
        if (!missing(error)) throw error;
      }
    },
  };
}

/** Tangle Firecracker sandbox behind Rakazo's shared Linux desktop runtime. */
export class TangleSandboxProvider extends RemoteDesktopSandboxProvider {
  private readonly remove: (id: string) => Promise<void>;

  constructor(options: TangleSandboxProviderOptions, sdk?: RemoteDesktopSdk) {
    const tangle =
      sdk ??
      tangleSdk(
        options.apiKey,
        options.baseUrl,
        options.onUnsafeStop,
        undefined,
        options.unreferencedMachines,
      );
    super({
      id: "tangle",
      label: "Tangle",
      apiKey: options.apiKey,
      template: "sandbox",
      sdk: tangle,
      isTimeoutError: (error) =>
        isTimeoutError(error) ||
        (error instanceof Error && /timed out|timeout/i.test(error.message)),
      installsBrowser: true,
    });
    this.remove = (id) => tangle.kill(id, { apiKey: options.apiKey }).then(() => undefined);
  }

  async deleteMachine(machine: UnreferencedMachine, signal: AbortSignal): Promise<void> {
    await withAbort(this.remove(machine.machineId), signal);
  }
}

export function tangleSdk(
  apiKey: string,
  baseUrl: string | undefined,
  onUnsafeStop?: (providerRef: string) => Promise<void>,
  load: () => Promise<TangleApi> = () => nativeTangleApi(apiKey, baseUrl),
  machines?: UnreferencedMachineRecords,
): RemoteDesktopSdk {
  let loaded: Promise<TangleApi> | undefined;
  const api = () =>
    (loaded ??= load().catch((error: unknown) => {
      loaded = undefined;
      throw error;
    }));
  const reach = async (id: string, resume: boolean) => {
    try {
      const box = await (await api()).get(id);
      if (!box) throw sandboxNotFoundError(`Tangle sandbox ${id} not found`);
      await box.refresh();
      if (box.status === "deleted" || box.status === "failed" || box.status === "expired")
        throw sandboxNotFoundError(`Tangle sandbox ${id} not found`);
      if (resume && box.status === "stopped") await box.resume();
      return box;
    } catch (error) {
      throw translate(error, id);
    }
  };
  const safetyStop = async (box: TangleBox) => {
    let fenceError: unknown;
    try {
      await onUnsafeStop?.(box.id);
    } catch (error) {
      fenceError = error;
    }
    try {
      await box.stop();
    } catch (error) {
      if (!isSandboxGoneError(translate(error, box.id))) throw translate(error, box.id);
    }
    if (fenceError) throw fenceError;
  };
  return {
    create: async (_template, options, size) => {
      let box: TangleBox;
      try {
        const idleMs = sandboxIdleMs();
        box = await (await api()).create({
          name: `rakazo-${options.metadata.botId}`.slice(0, 256),
          metadata: options.metadata,
          resources: resourcesOf(size),
          ...(idleMs > 0 ? { idleTimeoutSeconds: Math.max(1, Math.ceil(idleMs / 1000)) } : {}),
        });
      } catch (error) {
        throw translate(error);
      }
      const created = {
        provider: "tangle",
        machineId: box.id,
        homeKey: options.metadata.botId,
      };
      await recordUnreferencedMachine(machines, created);
      try {
        return await openDesktop(box, true, () => safetyStop(box));
      } catch (error) {
        await deleteUnreferencedMachine(machines, created, async () => {
          await (await api()).delete(box.id);
        });
        throw error;
      }
    },
    connect: async (id) => openDesktop(await reach(id, true), true, undefined),
    connectRunning: async (id) => {
      const box = await reach(id, false);
      if (box.status === "stopped")
        throw new SandboxPausedError("Tangle computer is stopped; start it before using it");
      if (box.status !== "running") throw new Error(`Tangle computer is ${box.status}`);
      return openDesktop(box, false, undefined);
    },
    isStopped: async (id) => {
      try {
        return (await reach(id, false)).status === "stopped";
      } catch (error) {
        if (isSandboxNotFoundError(error) || isSandboxGoneError(error)) return false;
        throw error;
      }
    },
    isRunning: async (id) => {
      try {
        return (await reach(id, false)).status === "running";
      } catch (error) {
        if (isSandboxNotFoundError(error) || isSandboxGoneError(error)) return false;
        throw error;
      }
    },
    pause: async (id) => {
      let box: TangleBox;
      try {
        box = await reach(id, false);
      } catch (error) {
        if (isSandboxNotFoundError(error) || isSandboxGoneError(error)) return;
        throw error;
      }
      if (box.status === "stopped") return;
      try {
        await box.stop();
      } catch (error) {
        throw translate(error, id);
      }
    },
    kill: async (id) => {
      try {
        await (await api()).delete(id);
        return true;
      } catch (error) {
        throw translate(error, id);
      }
    },
  };
}

async function openDesktop(
  box: TangleBox,
  setup: boolean,
  pause: (() => Promise<void>) | undefined,
): Promise<RemoteDesktop> {
  const stop =
    pause ??
    (async () => {
      await box.stop();
    });
  if (setup) await checked(box, TANGLE_LINK_HOME, stop);
  let host: string;
  try {
    host = new URL(await box.exposePort(SCREEN_PORT)).host;
  } catch (error) {
    throw translate(error, box.id);
  }
  return tangleDesktop(box, host, stop);
}

function tangleDesktop(box: TangleBox, host: string, pause: () => Promise<void>): RemoteDesktop {
  return {
    sandboxId: box.id,
    getHost: (port) => {
      if (port !== SCREEN_PORT)
        throw new Error(`Tangle computer publishes port ${SCREEN_PORT} only`);
      return host;
    },
    setTimeout: async () => {
      try {
        await box.refresh();
      } catch (error) {
        const translated = translate(error, box.id);
        if (translated instanceof SandboxRateLimitError) return;
        throw translated;
      }
      if (box.status !== "running") {
        const error = new Error(`Tangle computer is ${box.status}`);
        error.name = "SandboxNotRunningError";
        throw error;
      }
    },
    commands: { run: (command, options) => runCommand(box, command, options, pause) },
    files: {
      makeDir: async (target) => {
        try {
          await box.mkdir(target);
          return true;
        } catch (error) {
          throw translate(error, box.id);
        }
      },
      list: (target, options) =>
        listRemoteEntries(
          (command) => runCommand(box, command, { signal: options.signal }, pause),
          target,
        ),
      getInfo: (target, options) =>
        remoteEntryInfo(
          (command) => runCommand(box, command, { signal: options.signal }, pause),
          target,
        ),
      read: async (target, options) => {
        options.signal?.throwIfAborted();
        try {
          const info = await box.stat(target);
          if (info.size > MAX_READ_BYTES) throw new Error(`file too large: ${target}`);
          return await box.download(target);
        } catch (error) {
          throw translate(error, box.id);
        }
      },
      write: async (files, options) => {
        for (let index = 0; index < files.length; index += FILE_CONCURRENCY) {
          await Promise.all(
            files.slice(index, index + FILE_CONCURRENCY).map(async (file) => {
              options.signal?.throwIfAborted();
              try {
                await box.upload(file.path, new Uint8Array(file.data));
              } catch (error) {
                throw translate(error, box.id);
              }
            }),
          );
        }
      },
    },
  };
}

async function checked(box: TangleBox, command: string, pause: () => Promise<void>): Promise<void> {
  const result = await runCommand(box, command, { timeoutMs: 60_000 }, pause);
  if (result.exitCode !== 0)
    throw new Error(result.stderr.trim() || `Tangle command failed with exit ${result.exitCode}`);
}

const ABORTED: CommandResult = { exitCode: 130, stdout: "", stderr: "command aborted\n" };

async function runCommand(
  box: TangleBox,
  command: string,
  options: CommandStartOpts,
  pause: () => Promise<void>,
): Promise<CommandResult> {
  if (options.signal?.aborted) return ABORTED;
  const timeoutMs = options.timeoutMs;
  try {
    if (timeoutMs !== undefined && timeoutMs > TANGLE_EXEC_TIMEOUT_MS) {
      return await runSpawned(box, command, options, pause);
    }
    const result = await box.exec(command, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.envs ? { env: stringEnv(options.envs) } : {}),
      ...(timeoutMs === undefined ? {} : { timeoutMs: Math.max(100, timeoutMs) }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    return { exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr };
  } catch (error) {
    if (options.signal?.aborted) return ABORTED;
    if (isTimeout(error)) return timedOut(timeoutMs);
    throw translate(error, box.id);
  }
}

async function runSpawned(
  box: TangleBox,
  command: string,
  options: CommandStartOpts,
  pause: () => Promise<void>,
): Promise<CommandResult> {
  let proc: TangleProcess;
  try {
    proc = await box.spawn(command, {
      ...(options.cwd ? { cwd: options.cwd } : {}),
      ...(options.envs ? { env: stringEnv(options.envs) } : {}),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  } catch (error) {
    throw translate(error, box.id);
  }
  const abort = () => {
    void bestEffort("stop a Tangle command after abort", proc.kill("SIGKILL"));
  };
  options.signal?.addEventListener("abort", abort, { once: true });
  try {
    const exitCode = await proc.wait();
    const stdout: string[] = [];
    const stderr: string[] = [];
    for await (const entry of proc.logs()) {
      if (entry.type === "stdout") stdout.push(entry.data);
      if (entry.type === "stderr") stderr.push(entry.data);
    }
    if (options.signal?.aborted) return ABORTED;
    return { exitCode, stdout: stdout.join(""), stderr: stderr.join("") };
  } catch (error) {
    try {
      await proc.kill("SIGKILL");
    } catch (killError) {
      await pause();
      throw killError;
    }
    if (options.signal?.aborted) return ABORTED;
    if (isTimeout(error)) return timedOut(options.timeoutMs);
    throw translate(error, box.id);
  } finally {
    options.signal?.removeEventListener("abort", abort);
  }
}

function resourcesOf(size?: ComputerSize) {
  const spec = COMPUTER_SIZE_SPECS[size ?? "standard"];
  return { cpuCores: spec.vcpus, memoryMB: spec.memoryGb * 1024, diskGB: 20 };
}

function stringEnv(envs: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(envs).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

function timedOut(timeoutMs: number | undefined): CommandResult {
  const message = `command timed out after ${timeoutMs ?? 60_000} ms\n`;
  return { exitCode: 124, stdout: "", stderr: message, error: message };
}

function isTimeout(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const catalog = (error as { catalogCode?: unknown }).catalogCode;
  const status = (error as { status?: unknown }).status;
  return catalog === "TIMEOUT" || status === 408 || isTimeoutError(error);
}

function translate(error: unknown, id?: string): unknown {
  if (!(error instanceof Error)) return error;
  const status = (error as { status?: unknown }).status;
  const catalog = (error as { catalogCode?: unknown }).catalogCode;
  const code = (error as { code?: unknown }).code;
  if (status === 429 || catalog === "RATE_LIMITED")
    return new SandboxRateLimitError({ cause: error });
  if (code === "RESOURCES_EXCEED_LIMIT")
    return new SandboxSizeUnavailableError("not_offered", { cause: error });
  if (
    id &&
    (status === 404 || catalog === "NOT_FOUND") &&
    !/file|directory|path/i.test(error.message)
  )
    return sandboxNotFoundError(`Tangle sandbox ${id} not found`, { cause: error });
  return error;
}
