import { describe, expect, it } from "vitest";
import {
  isSandboxGoneError,
  SandboxPausedError,
} from "../../../computers/sandbox/sandbox-errors.js";
import { assertSandboxWorkspaceContract } from "../../../computers/sandbox/sandbox-test-support.js";
import { TANGLE_LINK_HOME, tangleSdk } from "./tangle-sandbox.js";
import { emulatedTangle, TangleEmulator } from "./tangle-sandbox.test-support.js";

const ctx = {
  operationId: "test",
  traceId: "test",
  spaceId: "space",
  userId: "user",
  botId: "bot",
  signal: new AbortController().signal,
};
const request = { botId: "bot", homePath: "/unused" };

async function started(emulator = new TangleEmulator()) {
  const { provider } = emulatedTangle(emulator);
  const tangle = provider();
  const computer = await tangle.provision(request, ctx);
  await tangle.prepare(computer, ctx);
  return { emulator, provider: tangle, computer };
}

describe("Tangle computer backend", () => {
  it("retries tangleSdk lazy loading after a transient load failure", async () => {
    let attempts = 0;
    const sdk = tangleSdk("fake-key", undefined, undefined, async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("sdk load failed");
      return new TangleEmulator();
    });
    await expect(
      sdk.isRunning!("missing", { apiKey: "fake-key", signal: ctx.signal }),
    ).rejects.toThrow("sdk load failed");
    await expect(
      sdk.isRunning!("missing", { apiKey: "fake-key", signal: ctx.signal }),
    ).resolves.toBe(false);
    expect(attempts).toBe(2);
  });

  it("starts a desktop computer with its home linked and its gateway published", async () => {
    const { emulator, provider, computer } = await started();
    expect(provider.describe()).toMatchObject({
      id: "tangle",
      capabilities: { graphical: true },
    });
    expect(provider.billsWhileRunning()).toBe(true);
    expect(computer).toMatchObject({ kind: "tangle", fresh: true });
    const machine = emulator.computers.get(computer.id)!;
    expect(machine.metadata).toMatchObject({ botId: "bot", rakazo: "computer" });
    expect(emulator.requests[0]).toBe("create 4/8192");
    expect(machine.published).toEqual(new Set([6100]));
    expect(emulator.commands[0]).toBe(TANGLE_LINK_HOME);
    const screen = await provider.connectScreen(computer, { view: "stream" }, ctx);
    expect(new URL(screen.url!).host).toBe(`${computer.id}-6100.tangle.test`);
  });

  it("keeps the workspace contract", async () => {
    const { provider, computer } = await started();
    await assertSandboxWorkspaceContract(provider, computer, ctx);
  });

  it("stops on idle, resumes on the next start, and deletes on destroy", async () => {
    const { emulator, provider, computer } = await started();
    await provider.stop(computer, ctx);
    expect(emulator.computers.get(computer.id)!.state).toBe("stopped");
    expect(await provider.isRunning(computer, ctx)).toBe(false);
    await provider.stop(computer, ctx);
    const resumed = await provider.provision(
      { ...request, providerRef: computer.id, providerKind: "tangle" },
      ctx,
    );
    expect(resumed).toMatchObject({ id: computer.id, fresh: false });
    expect(emulator.computers.get(computer.id)!.state).toBe("running");
    await provider.destroy(computer, ctx);
    expect(emulator.computers.has(computer.id)).toBe(false);
    await expect(provider.destroy(computer, ctx)).resolves.toBeUndefined();
    await expect(provider.stop(computer, ctx)).resolves.toBeUndefined();
  });

  it("keeps a stopped disk until an explicit start resumes it", async () => {
    const { emulator, computer } = await started();
    emulator.computers.get(computer.id)!.state = "stopped";
    const elsewhere = emulatedTangle(emulator).provider();
    await expect(elsewhere.connectScreen(computer, { view: "stream" }, ctx)).rejects.toBeInstanceOf(
      SandboxPausedError,
    );
    expect(await elsewhere.isStopped(computer, ctx)).toBe(true);
    const resumed = await elsewhere.provision(
      { ...request, providerRef: computer.id, providerKind: "tangle" },
      ctx,
    );
    expect(resumed).toMatchObject({ id: computer.id, fresh: false });
    expect(await elsewhere.isStopped(computer, ctx)).toBe(false);
  });

  it("replaces a deleted computer, but not one missing a file", async () => {
    const { emulator, provider, computer } = await started();
    await expect(provider.readFile(computer, "missing.txt", ctx)).rejects.toSatisfy(
      (error) => !isSandboxGoneError(error),
    );
    emulator.computers.delete(computer.id);
    await expect(provider.isRunning(computer, ctx)).resolves.toBe(false);
    const replaced = await provider.provision(
      { ...request, providerRef: computer.id, providerKind: "tangle" },
      ctx,
    );
    expect(replaced.id).not.toBe(computer.id);
    expect(replaced.fresh).toBe(true);
  });

  it("reports a rate limit as one", async () => {
    const emulator = new TangleEmulator();
    emulator.rateLimited = 1;
    const { provider } = emulatedTangle(emulator);
    await expect(provider().provision(request, ctx)).rejects.toMatchObject({
      name: "SandboxRateLimitError",
    });
  });

  it("deletes a new computer whose setup failed", async () => {
    const emulator = new TangleEmulator();
    emulator.fails = (command) => command.includes("ln -s") || command.includes("/home/user");
    const { provider } = emulatedTangle(emulator);
    await expect(provider().provision(request, ctx)).rejects.toThrow("permission denied");
    expect(emulator.computers.size).toBe(0);
  });

  it("ends a command at its deadline with exit 124", async () => {
    const { emulator, provider, computer } = await started();
    emulator.hangs = (command) => command.includes("infinity");
    const events = [];
    for await (const event of provider.execute(
      computer,
      { argv: ["sleep", "infinity"], timeoutMs: 50 },
      ctx,
    ))
      events.push(event);
    expect(events.at(-1)).toEqual({ type: "exit", code: 124 });
  });
});
