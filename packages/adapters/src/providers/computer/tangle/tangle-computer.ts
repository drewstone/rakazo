import type { ComputerProviderDefinition } from "../../../computers/computer-provider-descriptor.js";
import { REMOTE_LINUX_COMPUTER_CAPABILITIES } from "../../../computers/computer-provider-descriptor.js";

export const tangleComputer: ComputerProviderDefinition = {
  capabilities: {
    ...REMOTE_LINUX_COMPUTER_CAPABILITIES,
    sizedUsage: true,
  },
  env: {
    tangleApiKey: { name: "TANGLE_API_KEY", required: true },
    tangleSandboxBaseUrl: { name: "TANGLE_SANDBOX_BASE_URL" },
  },
  settings: {
    displayName: "Tangle",
    fields: [
      { key: "apiKey", option: "tangleApiKey", label: "API key", kind: "secret" },
      {
        key: "baseUrl",
        option: "tangleSandboxBaseUrl",
        label: "API URL",
        kind: "url",
      },
    ],
  },
  async create(opts) {
    const { TangleSandboxProvider } = await import("./tangle-sandbox.js");
    return new TangleSandboxProvider({
      apiKey: opts.tangleApiKey!,
      baseUrl: opts.tangleSandboxBaseUrl,
      onUnsafeStop: opts.onUnsafeStop,
      unreferencedMachines: opts.unreferencedMachines,
    });
  },
};
