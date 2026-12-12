import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { strings } from "../strings.js";
import { isRepoName } from "./github/names.js";
import { type ConnectedRepo, parseExcludedSetting, parseReposSetting } from "./repos.js";
import { isServerName } from "./server-name.js";

import {
  landingChanged,
  repoChanged,
  parseTargets,
  type Target,
  type UsedLandings,
  type UsedRepos,
} from "./release/contract.js";

export const ROLES = ["control", "executor"] as const;
export const TRANSPORTS = ["pull", "relay"] as const;
export type Transport = (typeof TRANSPORTS)[number];
export const MAX_RELAY_PEERS = 8;
export const RELAY_TOKEN_MIN = 32;
export const RELAY_TOKEN_MAX = 200;
// Every version before step 5 recorded its own tasks as `mac` and the pull peer's as `linux`; an
// empty name setting keeps reading and writing those records.
export const LEGACY_LOCAL_NAME = "mac";
export const LEGACY_PEER_NAME = "linux";
export type Role = (typeof ROLES)[number];

const serverUrlSchema = z.string().refine((value) => {
  if (value === "") return true;
  try {
    const url = new URL(value);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      (url.pathname === "/" || url.pathname === "") &&
      url.search === "" &&
      url.hash === ""
    );
  } catch {
    return false;
  }
}, strings.invalidServerUrl);

const serverNameSetting = z
  .string()
  .refine((value) => value === "" || isServerName(value), strings.invalidServerName);

export const COWORKER_ID = /^bot_[A-Za-z0-9]{1,64}$/;
const coworkerIdSchema = z
  .string()
  .refine((value) => value === "" || COWORKER_ID.test(value), strings.invalidCoworkerId);
const coworkerRepoSchema = z
  .string()
  .refine((value) => value === "" || isRepoName(value), strings.invalidCoworkerRepo);

const threadIdSchema = z
  .string()
  .refine((value) => value === "" || /^thr_[a-z0-9]+$/.test(value), strings.invalidThreadId);

export function defineSettings(bb: BbPluginApi) {
  return bb.settings.define({
    releaseTargets: {
      type: "string",
      label: strings.releaseTargets,
      experimental_multiline: true,
      experimental_schema: z
        .string()
        .refine((value) => parseTargets(value) !== null, strings.invalidReleaseTargets),
      default: "[]",
    },
    role: {
      type: "select",
      label: strings.roleLabel,
      description: strings.roleDescription,
      options: [...ROLES],
      default: "executor",
    },
    serverName: {
      type: "string",
      label: strings.serverNameLabel,
      description: strings.serverNameDescription,
      experimental_schema: serverNameSetting,
      default: "",
    },
    linuxServerUrl: {
      type: "string",
      label: strings.linuxServerUrlLabel,
      description: strings.linuxServerUrlDescription,
      experimental_schema: serverUrlSchema,
      default: "",
    },
    peerServerName: {
      type: "string",
      label: strings.peerServerNameLabel,
      description: strings.peerServerNameDescription,
      experimental_schema: serverNameSetting,
      default: "",
    },
    peerTransport: {
      type: "select",
      label: strings.peerTransportLabel,
      description: strings.peerTransportDescription,
      options: [...TRANSPORTS],
      default: "pull",
    },
    relayPeers: {
      type: "string",
      label: strings.relayPeersLabel,
      description: strings.relayPeersDescription,
      secret: true,
      default: "",
    },
    controlServerUrl: {
      type: "string",
      label: strings.controlServerUrlLabel,
      description: strings.controlServerUrlDescription,
      experimental_schema: serverUrlSchema,
      default: "",
    },
    controlToken: {
      type: "string",
      label: strings.controlTokenLabel,
      description: strings.controlTokenDescription,
      secret: true,
      default: "",
    },
    mainBotThreadId: {
      type: "string",
      label: strings.mainBotThreadIdLabel,
      description: strings.mainBotThreadIdDescription,
      experimental_schema: threadIdSchema,
      default: "",
    },
    coworkerId: {
      type: "string",
      label: strings.coworkerIdLabel,
      description: strings.coworkerIdDescription,
      experimental_schema: coworkerIdSchema,
      default: "",
    },
    coworkerRepo: {
      type: "string",
      label: strings.coworkerRepoLabel,
      description: strings.coworkerRepoDescription,
      experimental_schema: coworkerRepoSchema,
      default: "",
    },
    repos: {
      type: "string",
      label: strings.reposLabel,
      description: strings.reposDescription,
      experimental_multiline: true,
      experimental_schema: z.string().superRefine((value, ctx) => {
        const parsed = parseReposSetting(value);
        if (typeof parsed === "string")
          ctx.addIssue({ code: "custom", message: strings.invalidRepos(parsed) });
      }),
      default: "[]",
    },
    excludedRepos: {
      type: "string",
      label: strings.excludedReposLabel,
      description: strings.excludedReposDescription,
      default: "",
    },
    mainCheckEnabled: {
      type: "boolean",
      label: strings.mainCheckEnabledLabel,
      description: strings.mainCheckEnabledDescription,
      default: false,
    },
    passEnabled: {
      type: "boolean",
      label: strings.passEnabledLabel,
      description: strings.passEnabledDescription,
      default: true,
    },
  });
}

export function reposProblem(raw: string): string | null {
  const parsed = parseReposSetting(raw);
  return typeof parsed === "string" ? parsed : null;
}

export type TargetRefusal = "repo_changed" | "landing_changed" | "install_record";

// The targets that may do release work. An id that still holds another repository's history does
// none, so that history neither reaches the new repository's tasks nor gains the new repository.
export function workingTargets(config: Pick<Config, "releaseTargets" | "refusedTargets">) {
  return config.releaseTargets.filter(
    (target) => config.refusedTargets.get(target.id) !== "repo_changed",
  );
}

const validToken = (token: unknown): token is string =>
  typeof token === "string" && token.length >= RELAY_TOKEN_MIN && token.length <= RELAY_TOKEN_MAX;

// Secrets never appear in a problem; a peer is named only when its name is valid.
export function parseRelayPeers(raw: string): { peers: Map<string, string>; problems: string[] } {
  const peers = new Map<string, string>();
  if (raw.trim() === "") return { peers, problems: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { peers, problems: [strings.relayPeersInvalid] };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
    return { peers, problems: [strings.relayPeersInvalid] };
  const entries = Object.entries(parsed);
  if (entries.length > MAX_RELAY_PEERS) return { peers, problems: [strings.relayPeersInvalid] };
  const problems: string[] = [];
  const named: Array<[string, string]> = [];
  for (const [name, token] of entries) {
    if (!isServerName(name)) problems.push(strings.relayPeerIgnored("", "name"));
    else if (!validToken(token)) problems.push(strings.relayPeerIgnored(name, "token"));
    else named.push([name, token]);
  }
  for (const [name, token] of named) {
    if (named.filter(([, other]) => other === token).length > 1)
      problems.push(strings.relayPeerIgnored(name, "duplicate"));
    else peers.set(name, token);
  }
  return { peers, problems };
}

export interface Config {
  releaseTargets: Target[];
  refusedTargets: ReadonlyMap<string, TargetRefusal>;
  role: Role;
  serverName: string;
  linuxServerUrl: string | null;
  // Set exactly when `linuxServerUrl` is; both stay null under relay.
  peerServerName: string | null;
  peerTransport: Transport;
  // Control under relay: the peers that may call in, by name.
  relayPeers: ReadonlyMap<string, string>;
  // Executor under relay: whom it calls, set only together.
  controlServerUrl: string | null;
  controlToken: string | null;
  settingsProblems: readonly string[];
  mainBotThreadId: string | null;
  // The superagent coworker (a 1ma Coworkers bot id) whose own tasks get the release commands, for
  // the one release target of `coworkerRepo`; both null unless both are set and valid.
  coworkerId: string | null;
  coworkerRepo: string | null;
  repos: readonly ConnectedRepo[];
  excludedRepos: readonly string[];
  mainCheckEnabled: boolean;
  passEnabled: boolean;
}

export function toConfig(
  values: {
    releaseTargets?: string;
    role: string;
    serverName?: string;
    linuxServerUrl: string;
    peerServerName?: string;
    peerTransport?: string;
    relayPeers?: string;
    controlServerUrl?: string;
    controlToken?: string;
    mainBotThreadId: string;
    coworkerId?: string;
    coworkerRepo?: string;
    repos: string;
    excludedRepos: string;
    mainCheckEnabled: boolean;
    passEnabled: boolean;
  },
  local: { usedLandings: UsedLandings; usedRepos?: UsedRepos; recordPath: string | null } = {
    usedLandings: new Map(),
    recordPath: null,
  },
): Config {
  const repos = parseReposSetting(values.repos);
  const role: Role = values.role === "control" ? "control" : "executor";
  const releaseTargets = parseTargets(values.releaseTargets ?? "[]") ?? [];
  const serverName = isServerName(values.serverName) ? values.serverName : LEGACY_LOCAL_NAME;
  const named = serverName === values.serverName;
  const peerServerName = isServerName(values.peerServerName)
    ? values.peerServerName
    : LEGACY_PEER_NAME;
  const settingsProblems: string[] = named ? [] : [strings.serverNameUnset];
  // A peer named like this server is judged by the server against the name it actually keeps.
  const peerTransport: Transport = values.peerTransport === "relay" ? "relay" : "pull";
  const relayRaw = values.relayPeers ?? "";
  const controlUrlRaw = values.controlServerUrl ?? "";
  const controlTokenRaw = values.controlToken ?? "";
  let relayPeers = new Map<string, string>();
  let controlServerUrl: string | null = null;
  let controlToken: string | null = null;
  if (peerTransport === "pull") {
    if (relayRaw !== "" || controlUrlRaw !== "" || controlTokenRaw !== "")
      settingsProblems.push(strings.relaySettingsIgnored);
  } else {
    if (values.linuxServerUrl !== "") settingsProblems.push(strings.pullUrlIgnored);
    if (role === "control") {
      const parsed = parseRelayPeers(relayRaw);
      relayPeers = parsed.peers;
      settingsProblems.push(...parsed.problems);
    } else if (
      controlUrlRaw !== "" &&
      serverUrlSchema.safeParse(controlUrlRaw).success &&
      validToken(controlTokenRaw)
    ) {
      controlServerUrl = controlUrlRaw.replace(/\/$/, "");
      controlToken = controlTokenRaw;
    } else settingsProblems.push(strings.relayCallerUnset);
  }
  const coworker = coworkerOf(values.coworkerId ?? "", values.coworkerRepo ?? "", releaseTargets);
  settingsProblems.push(...coworker.problems);
  const linuxServerUrl =
    peerTransport === "relay" || values.linuxServerUrl === ""
      ? null
      : values.linuxServerUrl.replace(/\/$/, "");
  return {
    releaseTargets,
    refusedTargets: new Map(
      releaseTargets.flatMap((target): [string, TargetRefusal][] => {
        if (repoChanged(target, local.usedRepos ?? new Map())) return [[target.id, "repo_changed"]];
        if (landingChanged(target, local.usedLandings)) return [[target.id, "landing_changed"]];
        if (target.landing === "github" && target.installRecord !== local.recordPath)
          return [[target.id, "install_record"]];
        return [];
      }),
    ),
    role,
    serverName,
    linuxServerUrl,
    peerServerName: linuxServerUrl === null ? null : peerServerName,
    peerTransport,
    relayPeers,
    controlServerUrl,
    controlToken,
    settingsProblems,
    mainBotThreadId: values.mainBotThreadId === "" ? null : values.mainBotThreadId,
    coworkerId: coworker.id,
    coworkerRepo: coworker.repo,
    repos: typeof repos === "string" ? [] : repos,
    excludedRepos: parseExcludedSetting(values.excludedRepos),
    mainCheckEnabled: values.mainCheckEnabled,
    passEnabled: values.passEnabled,
  };
}

function coworkerOf(
  id: string,
  repo: string,
  targets: readonly Target[],
): { id: string | null; repo: string | null; problems: string[] } {
  const off = { id: null, repo: null };
  if (id === "" && repo === "") return { ...off, problems: [] };
  if (!COWORKER_ID.test(id) || !isRepoName(repo))
    return { ...off, problems: [strings.coworkerIncomplete] };
  if (targets.filter((target) => target.repo === repo).length !== 1)
    return { ...off, problems: [strings.coworkerRepoNotTarget(repo)] };
  return { id, repo, problems: [] };
}
