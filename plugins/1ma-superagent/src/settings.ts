import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { strings } from "../strings.js";
import { type ConnectedRepo, parseExcludedSetting, parseReposSetting } from "./repos.js";

import {
  landingChanged,
  parseTargets,
  type Target,
  type UsedLandings,
} from "./release/contract.js";

export const ROLES = ["control", "executor"] as const;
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
    linuxServerUrl: {
      type: "string",
      label: strings.linuxServerUrlLabel,
      description: strings.linuxServerUrlDescription,
      experimental_schema: serverUrlSchema,
      default: "",
    },
    mainBotThreadId: {
      type: "string",
      label: strings.mainBotThreadIdLabel,
      description: strings.mainBotThreadIdDescription,
      experimental_schema: threadIdSchema,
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

export type TargetRefusal = "landing_changed" | "install_record";

export interface Config {
  releaseTargets: Target[];
  refusedTargets: ReadonlyMap<string, TargetRefusal>;
  role: Role;
  linuxServerUrl: string | null;
  mainBotThreadId: string | null;
  repos: readonly ConnectedRepo[];
  excludedRepos: readonly string[];
  mainCheckEnabled: boolean;
  passEnabled: boolean;
}

export function toConfig(
  values: {
    releaseTargets?: string;
    role: string;
    linuxServerUrl: string;
    mainBotThreadId: string;
    repos: string;
    excludedRepos: string;
    mainCheckEnabled: boolean;
    passEnabled: boolean;
  },
  local: { usedLandings: UsedLandings; recordPath: string | null } = {
    usedLandings: new Map(),
    recordPath: null,
  },
): Config {
  const repos = parseReposSetting(values.repos);
  const role: Role = values.role === "control" ? "control" : "executor";
  const releaseTargets = parseTargets(values.releaseTargets ?? "[]") ?? [];
  return {
    releaseTargets,
    refusedTargets: new Map(
      releaseTargets.flatMap((target): [string, TargetRefusal][] => {
        if (landingChanged(target, local.usedLandings)) return [[target.id, "landing_changed"]];
        if (target.landing === "github" && target.installRecord !== local.recordPath)
          return [[target.id, "install_record"]];
        return [];
      }),
    ),
    role,
    linuxServerUrl: values.linuxServerUrl === "" ? null : values.linuxServerUrl.replace(/\/$/, ""),
    mainBotThreadId: values.mainBotThreadId === "" ? null : values.mainBotThreadId,
    repos: typeof repos === "string" ? [] : repos,
    excludedRepos: parseExcludedSetting(values.excludedRepos),
    mainCheckEnabled: values.mainCheckEnabled,
    passEnabled: values.passEnabled,
  };
}
