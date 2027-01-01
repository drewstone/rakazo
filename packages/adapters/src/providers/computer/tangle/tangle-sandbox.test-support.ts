import { parse } from "shell-quote";
import { fakeWorkspaceArchive } from "../../../computers/sandbox/remote-desktop-sandbox.test-support.js";
import { findEntryRecord } from "../../../computers/sandbox/workspace-shell.test-support.js";
import {
  desktopCommandResponder,
  simpleCommand,
} from "../../../computers/screens/linux-desktop.test-support.js";
import type {
  TangleApi,
  TangleBox,
  TangleCreateOptions,
  TangleExecResult,
  TangleFileInfo,
  TangleProcess,
} from "./tangle-sandbox.js";
import { TangleSandboxProvider, tangleSdk } from "./tangle-sandbox.js";

interface EmulatedComputer {
  state: "running" | "stopped";
  metadata: Record<string, string>;
  files: Map<string, { content: Uint8Array; mode: number }>;
  published: Set<number>;
  respond: ReturnType<typeof desktopCommandResponder>;
}

class TangleApiError extends Error {
  readonly status: number;
  readonly catalogCode: string;
  readonly code: string;
  constructor(message: string, status: number, catalogCode: string, code = catalogCode) {
    super(message);
    this.name = "SandboxError";
    this.status = status;
    this.catalogCode = catalogCode;
    this.code = code;
  }
}

/**
 * In-memory Tangle SDK: lifecycle, exec, files and port expose. Its shell understands only
 * what the adapter sends: desktop runtime scripts, the home link, mkdir, find, stat, chmod,
 * `env`, `echo` and `printenv`.
 */
export class TangleEmulator implements TangleApi {
  readonly computers = new Map<string, EmulatedComputer>();
  readonly requests: string[] = [];
  readonly commands: string[] = [];
  hangs: (command: string) => boolean = () => false;
  fails: (command: string) => boolean = () => false;
  rateLimited = 0;
  private sequence = 0;

  async create(options: TangleCreateOptions): Promise<TangleBox> {
    this.request(`create ${options.resources.cpuCores}/${options.resources.memoryMB}`);
    const id = `sbx_test${++this.sequence}`;
    this.computers.set(id, {
      state: "running",
      metadata: options.metadata,
      files: new Map(),
      published: new Set(),
      respond: desktopCommandResponder(),
    });
    return this.box(id);
  }

  async get(id: string): Promise<TangleBox | null> {
    this.request(`get ${id}`);
    return this.computers.has(id) ? this.box(id) : null;
  }

  async delete(id: string): Promise<void> {
    this.request(`delete ${id}`);
    this.computers.delete(id);
  }

  private request(name: string) {
    this.requests.push(name);
    if (this.rateLimited > 0) {
      this.rateLimited--;
      throw new TangleApiError("Too many requests", 429, "RATE_LIMITED");
    }
  }

  private require(id: string): EmulatedComputer {
    const computer = this.computers.get(id);
    if (!computer) throw new TangleApiError("sandbox not found", 404, "NOT_FOUND");
    return computer;
  }

  private box(id: string): TangleBox {
    const emulator = this;
    return {
      id,
      get status() {
        return emulator.require(id).state;
      },
      refresh: async () => {
        emulator.request(`refresh ${id}`);
        emulator.require(id);
      },
      resume: async () => {
        emulator.request(`resume ${id}`);
        emulator.require(id).state = "running";
      },
      stop: async () => {
        emulator.request(`stop ${id}`);
        const computer = emulator.computers.get(id);
        if (computer) computer.state = "stopped";
      },
      delete: async () => {
        await emulator.delete(id);
      },
      exec: (command, options) => emulator.exec(id, command, options),
      spawn: async (command, options) => emulator.spawn(id, command, options),
      list: async (target) => emulator.list(id, target),
      stat: async (target) => emulator.stat(id, target),
      mkdir: async (target) => {
        emulator.request(`mkdir ${target}`);
        emulator.require(id);
      },
      download: async (target) => {
        emulator.request(`download ${target}`);
        const file = emulator.require(id).files.get(target);
        if (!file) throw new TangleApiError(`${target} not found`, 404, "NOT_FOUND");
        return new Uint8Array(file.content);
      },
      upload: async (target, data) => {
        emulator.request(`upload ${target}`);
        emulator.require(id).files.set(target, { content: new Uint8Array(data), mode: 0o644 });
      },
      exposePort: async (port) => {
        emulator.request(`expose ${id} ${port}`);
        emulator.require(id).published.add(port);
        return `https://${id}-${port}.tangle.test`;
      },
    };
  }

  private async exec(
    id: string,
    command: string,
    options?: { timeoutMs?: number; signal?: AbortSignal; envs?: Record<string, string> },
  ): Promise<TangleExecResult> {
    this.request(`exec ${id}`);
    const computer = this.require(id);
    if (computer.state !== "running")
      throw new TangleApiError("sandbox is stopped", 409, "INVALID_STATE");
    this.commands.push(command);
    if (this.hangs(command)) {
      await settle(options?.timeoutMs, options?.signal);
      if (options?.signal?.aborted) return { exitCode: 130, stdout: "", stderr: "aborted\n" };
      throw new TangleApiError("command timed out", 408, "TIMEOUT");
    }
    return this.shell(computer, command, options?.envs ?? {});
  }

  private spawn(id: string, command: string, options?: { timeoutMs?: number }): TangleProcess {
    this.request(`spawn ${id}`);
    let killed = false;
    let result: TangleExecResult = { exitCode: 0, stdout: "", stderr: "" };
    return {
      wait: async () => {
        if (this.hangs(command)) {
          await settle(options?.timeoutMs, undefined, () => killed);
          result = { exitCode: killed ? 137 : 124, stdout: "", stderr: "" };
          return result.exitCode;
        }
        result = this.shell(this.require(id), command, {});
        return result.exitCode;
      },
      kill: async () => {
        killed = true;
      },
      logs: async function* () {
        if (result.stdout) yield { type: "stdout", data: result.stdout };
        if (result.stderr) yield { type: "stderr", data: result.stderr };
      },
    };
  }

  private shell(
    computer: EmulatedComputer,
    command: string,
    envs: Record<string, string>,
  ): TangleExecResult {
    const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
    if (this.fails(command)) return { exitCode: 1, stdout: "", stderr: "permission denied\n" };
    const desktop = computer.respond(command) ?? fakeWorkspaceArchive(command, computer.files);
    if (desktop) return desktop;
    if (command.includes("ln -s") || command.includes("mkdir -p /home/user")) return ok();
    const parsed = parse(command, (name) => envs[name] ?? "");
    const argv = parsed.filter((token): token is string => typeof token === "string");
    if (argv[0] === "mkdir") return ok();
    if (argv[0] === "chmod") {
      for (const target of argv.slice(3)) {
        const file = computer.files.get(target);
        if (file) file.mode = argv[1] === "700" ? 0o700 : 0o644;
      }
      return ok();
    }
    if (argv[0] === "stat") {
      const file = computer.files.get(argv.at(-1)!);
      if (!file) return { exitCode: 1, stdout: "", stderr: "stat: No such file or directory\n" };
      return ok(`${file.content.byteLength} ${file.mode.toString(8)}\n`);
    }
    if (argv[0] === "find") return ok(listing(computer, argv[1]!));
    if (argv.length !== parsed.length || argv[0] === "bash") return ok();
    const { exitCode = 0, stdout = "" } = simpleCommand(argv, envs);
    return { exitCode, stdout, stderr: "" };
  }

  private list(id: string, target: string): TangleFileInfo[] {
    this.request(`list ${target}`);
    const computer = this.require(id);
    const entries = new Map<string, TangleFileInfo>();
    for (const [filePath, file] of computer.files) {
      if (!filePath.startsWith(`${target}/`)) continue;
      const [name, ...rest] = filePath.slice(target.length + 1).split("/");
      entries.set(name!, {
        name: name!,
        size: rest.length ? 4096 : file.content.byteLength,
        isDir: rest.length > 0,
        permissions: rest.length ? 0o755 : file.mode,
      });
    }
    return [...entries.values()];
  }

  private stat(id: string, target: string): TangleFileInfo {
    this.request(`stat ${target}`);
    const file = this.require(id).files.get(target);
    if (!file) throw new TangleApiError(`${target} not found`, 404, "NOT_FOUND");
    return {
      name: target.split("/").at(-1) ?? target,
      size: file.content.byteLength,
      isDir: false,
      permissions: file.mode,
    };
  }
}

function listing(computer: EmulatedComputer, directory: string): string {
  const entries = new Map<string, string>();
  for (const [filePath, file] of computer.files) {
    if (!filePath.startsWith(`${directory}/`)) continue;
    const [name, ...rest] = filePath.slice(directory.length + 1).split("/");
    entries.set(
      name!,
      rest.length
        ? findEntryRecord("d", 4096, "755", name!)
        : findEntryRecord("f", file.content.byteLength, file.mode, name!),
    );
  }
  return [...entries.values()].join("");
}

async function settle(
  timeoutMs: number | undefined,
  signal: AbortSignal | undefined,
  killed: () => boolean = () => false,
): Promise<void> {
  await new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      clearInterval(poll);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs ?? 60_000);
    const poll = setInterval(() => killed() && done(), 5);
    signal?.addEventListener("abort", done, { once: true });
  });
}

export function emulatedTangle(emulator = new TangleEmulator()) {
  const provider = () =>
    new TangleSandboxProvider(
      { apiKey: "test-tangle-key" },
      tangleSdk("test-tangle-key", undefined, undefined, async () => emulator),
    );
  return { emulator, provider };
}
