export const strings = {
  noConfig:
    "The gateway is not connected yet: run the gateway's connect script, which writes gateway.json into this plugin's folder.",
  badConfig: (message: string) => `gateway.json is not valid: ${message}`,
  noPort: "BB_SERVER_PORT is not set for the 1ma server, so the gateway has no upstream.",
  wrongPlatform: (platform: string, arch: string) =>
    `The gateway runs on Linux x64 only, not ${platform} ${arch}.`,
  childLine: (name: string, line: string) => `${name}: ${line}`,
  cliSummary: "The webhook gateway",
  cliDescription: "Shows whether the gateway's tunnel and TLS front run.",
  statusSummary: "Show the gateway's state",
  jsonOption: "Print JSON",
};
