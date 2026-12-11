import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { CADDY, ensureBinary, FRPC, type Binary } from "./src/binaries.js";
import { ownBinary, runChild } from "./src/child.js";
import { CONFIG_FILE, readConfig, type GatewayConfig } from "./src/config.js";
import { caddyfile, frpcToml } from "./src/render.js";
import { strings } from "./strings.js";

type ChildState = "starting" | "running" | "stopped" | "failed";

const needsConfiguration = (message: string) =>
  Object.assign(new Error(message), { name: "NeedsConfigurationError" });

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));

export default function plugin(bb: BbPluginApi): void {
  const folder = () => bb.storage.experimental_directory();
  const states: Record<string, { state: ChildState; error: string | null }> = {
    frpc: { state: "stopped", error: null },
    caddy: { state: "stopped", error: null },
  };

  const config = (): GatewayConfig => {
    if (process.platform !== "linux" || process.arch !== "x64")
      throw needsConfiguration(strings.wrongPlatform(process.platform, process.arch));
    let found: GatewayConfig | null;
    try {
      found = readConfig(join(folder(), CONFIG_FILE));
    } catch (error) {
      throw needsConfiguration(strings.badConfig(errorMessage(error)));
    }
    if (found === null) throw needsConfiguration(strings.noConfig);
    return found;
  };

  const upstreamPort = () => {
    const port = Number.parseInt(process.env.BB_SERVER_PORT ?? "", 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      throw needsConfiguration(strings.noPort);
    return port;
  };

  const child = (binary: Binary, prepare: (gateway: GatewayConfig, work: string) => string[]) =>
    bb.background.service(binary.name, {
      async start(signal) {
        const status = states[binary.name]!;
        status.state = "starting";
        try {
          const gateway = config();
          const work = join(folder(), binary.name);
          mkdirSync(work, { recursive: true, mode: 0o700 });
          const command = await ensureBinary(folder(), binary, signal);
          const args = prepare(gateway, work);
          status.state = "running";
          status.error = null;
          await runChild(
            {
              name: binary.name,
              command,
              args,
              cwd: work,
              env: {
                PATH: process.env.PATH,
                HOME: work,
                XDG_DATA_HOME: work,
                XDG_CONFIG_HOME: work,
              },
              pidFile: join(work, "pid"),
              ours: ownBinary(join(folder(), "bin"), binary.name),
            },
            signal,
            (line) => bb.log.info(strings.childLine(binary.name, line)),
          );
          status.state = "stopped";
        } catch (error) {
          status.state = "failed";
          status.error = errorMessage(error);
          throw error;
        }
      },
    });

  child(FRPC, (gateway, work) => {
    const ca = join(work, "ca.pem");
    writeFileSync(ca, gateway.caPem, { mode: 0o600 });
    const file = join(work, "frpc.toml");
    writeFileSync(file, frpcToml(gateway, ca), { mode: 0o600 });
    return ["-c", file];
  });

  child(CADDY, (gateway, work) => {
    let acmeRoot: string | undefined;
    if (gateway.acme !== undefined) {
      acmeRoot = join(work, "acme-root.pem");
      writeFileSync(acmeRoot, gateway.acme.rootPem, { mode: 0o600 });
    }
    const file = join(work, "Caddyfile");
    writeFileSync(file, caddyfile(gateway, join(work, "data"), upstreamPort(), acmeRoot), {
      mode: 0o600,
    });
    return ["run", "--config", file, "--adapter", "caddyfile"];
  });

  bb.cli.register(
    defineCli({
      name: "gateway",
      summary: strings.cliSummary,
      description: strings.cliDescription,
      commands: {
        status: cliCommand({
          summary: strings.statusSummary,
          options: { json: { type: "boolean", description: strings.jsonOption } },
          async run(input) {
            let domain: string | null = null;
            let configError: string | null = null;
            try {
              domain = config().domain;
            } catch (error) {
              configError = errorMessage(error);
            }
            const view = {
              domain,
              configError,
              configFile: join(folder(), CONFIG_FILE),
              children: states,
            };
            if (input.options.json) return { exitCode: 0, stdout: JSON.stringify(view) };
            const lines = [
              `domain: ${domain ?? "-"}${configError === null ? "" : ` (${configError})`}`,
              `config: ${view.configFile}`,
              ...Object.entries(states).map(
                ([name, { state, error }]) =>
                  `${name}: ${state}${error === null ? "" : ` (${error})`}`,
              ),
            ];
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
      },
    }),
  );
}
