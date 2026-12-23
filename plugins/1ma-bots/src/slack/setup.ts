import { slackText } from "../../strings.js";
import { SlackApiError, type SlackApi } from "./client.js";
import { shownName } from "./orca/shared/connector-asker-prompt.js";
import type { SlackPerson, Workspace } from "./store.js";

// Slack's limits for an app's name and description.
const NAME_MAX = 35;
const DESCRIPTION_MAX = 140;
const DISPLAY_NAME_MAX = 80;

// Everything this block needs at once, so the owner installs once (plan
// 2026-12-14-coworker-slack). No mpim: group DMs never reach the app (Orca).
export const BOT_SCOPES = [
  "app_mentions:read",
  "chat:write",
  "im:history",
  "im:read",
  "im:write",
  "channels:history",
  "groups:history",
  "users:read",
  "files:read",
  "files:write",
  "reactions:write",
] as const;

export const BOT_EVENTS = [
  "app_mention",
  "message.im",
  "message.channels",
  "message.groups",
  "app_uninstalled",
  "tokens_revoked",
] as const;

const cut = (text: string, max: number) => [...text.trim()].slice(0, max).join("").trim();

// Events and button presses come over Socket Mode, so no request URL needs
// checking by hand; the only address is the page Slack opens after Allow.
export function slackManifest(bot: { name: string; role: string }, redirectUrl: string) {
  const name = cut(bot.name, NAME_MAX) || "1ma";
  const description = cut(bot.role, DESCRIPTION_MAX);
  return {
    _metadata: { major_version: 2, minor_version: 1 },
    display_information: { name, ...(description !== "" && { description }) },
    features: {
      app_home: {
        home_tab_enabled: false,
        messages_tab_enabled: true,
        messages_tab_read_only_enabled: false,
        agent_tasks_enabled: false,
      },
      bot_user: { display_name: cut(bot.name, DISPLAY_NAME_MAX) || "1ma", always_online: true },
    },
    oauth_config: {
      redirect_urls: [redirectUrl],
      scopes: { bot: [...BOT_SCOPES] },
    },
    settings: {
      event_subscriptions: { bot_events: [...BOT_EVENTS] },
      interactivity: { is_enabled: true },
      org_deploy_enabled: false,
      socket_mode_enabled: true,
      token_rotation_enabled: false,
    },
  };
}

const text = (value: unknown) => (typeof value === "string" && value !== "" ? value : null);
const field = (value: unknown, name: string): unknown =>
  typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)[name]
    : undefined;

// tooling.tokens.rotate takes the refresh token as a form field (Slack's
// design); the WebClient logs no request body below debug, and its debug is off.
export async function rotateConfigToken(
  api: SlackApi,
  refreshToken: string,
  now: number,
): Promise<Workspace> {
  const answer = await api.call("tooling.tokens.rotate", { refresh_token: refreshToken });
  const token = text(field(answer, "token"));
  const refresh = text(field(answer, "refresh_token"));
  const teamId = text(field(answer, "team_id"));
  const userId = text(field(answer, "user_id"));
  const exp = field(answer, "exp");
  if (token === null || refresh === null || teamId === null || userId === null)
    throw new SlackApiError("tooling.tokens.rotate", null, "an answer without its tokens");
  return {
    teamId,
    configToken: token,
    refreshToken: refresh,
    grantUser: userId,
    expiresAt: typeof exp === "number" ? exp * 1000 : now + 12 * 60 * 60 * 1000,
  };
}

// What apps.manifest.create gave, or null when Slack said ok without it.
export function createdApp(answer: unknown) {
  const credentials = field(answer, "credentials");
  const app = {
    appId: text(field(answer, "app_id")),
    clientId: text(field(credentials, "client_id")),
    clientSecret: text(field(credentials, "client_secret")),
    appToken: text(field(answer, "app_token")),
    authorizeUrl: text(field(answer, "oauth_authorize_url")),
  };
  return Object.values(app).every((value) => value !== null)
    ? (app as { [Name in keyof typeof app]: string })
    : null;
}

// What oauth.v2.access gave: the bot's token and who approved, where.
export function grantOf(answer: unknown) {
  const grant = {
    botToken: text(field(answer, "access_token")),
    botUserId: text(field(answer, "bot_user_id")),
    teamId: text(field(field(answer, "team"), "id")),
    teamName: text(field(field(answer, "team"), "name")) ?? "",
    userId: text(field(field(answer, "authed_user"), "id")),
  };
  return grant.botToken === null ||
    grant.botUserId === null ||
    grant.teamId === null ||
    grant.userId === null
    ? null
    : (grant as {
        botToken: string;
        botUserId: string;
        teamId: string;
        teamName: string;
        userId: string;
      });
}

// A full member who can own the bot in Slack: not a guest, a bot or deactivated.
// An answer about someone else, or about nobody, says nothing.
export function memberOf(answer: unknown, userId: string) {
  const user = field(answer, "user");
  if (field(user, "id") !== userId)
    throw new SlackApiError("users.info", null, "an answer about another user");
  if (
    field(user, "is_restricted") === true ||
    field(user, "is_ultra_restricted") === true ||
    field(user, "is_bot") === true ||
    field(user, "deleted") === true
  )
    return null;
  const profile = field(user, "profile");
  // Cut as Orca shows a name to the agent: it goes into a line the agent trusts.
  const name = [
    field(profile, "display_name"),
    field(profile, "real_name"),
    field(user, "real_name"),
    field(user, "name"),
  ]
    .map((value) => shownName(text(value) ?? undefined))
    .find((value) => value !== null);
  return {
    name: name ?? "",
    language: text(field(user, "locale")) ?? "",
  };
}

// Someone the owner may let write to the bot: anyone of Slack but a bot or a
// deactivated account. The kind is what the owner is shown before adding.
export function personOf(answer: unknown, userId: string, teamId: string): SlackPerson | null {
  const user = field(answer, "user");
  if (field(user, "id") !== userId)
    throw new SlackApiError("users.info", null, "an answer about another user");
  if (field(user, "is_bot") === true || field(user, "deleted") === true || userId === "USLACKBOT")
    return null;
  const profile = field(user, "profile");
  const first = (...values: unknown[]) =>
    values.map((value) => shownName(text(value) ?? undefined)).find((value) => value !== null) ??
    "";
  const handle = first(field(profile, "display_name"), field(user, "name"));
  return {
    userId,
    name: first(field(profile, "real_name"), field(user, "real_name"), handle) || userId,
    handle,
    language: text(field(user, "locale")) ?? "",
    kind:
      field(user, "is_stranger") === true || (text(field(user, "team_id")) ?? teamId) !== teamId
        ? "external"
        : field(user, "is_restricted") === true || field(user, "is_ultra_restricted") === true
          ? "guest"
          : "member",
  };
}

// The zone set in someone's Slack profile, or null.
export function timezoneOf(answer: unknown): string | null {
  const zone = text(field(field(answer, "user"), "tz"));
  if (zone === null) return null;
  try {
    return new Intl.DateTimeFormat("en", { timeZone: zone }).resolvedOptions().timeZone;
  } catch {
    return null;
  }
}

const escapeHtml = (value: string) =>
  value.replace(
    /[&<>"']/gu,
    (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char] ?? char,
  );

// The page Slack opens after Allow: one line, nothing loaded from elsewhere.
export function allowPage(language: keyof typeof slackText, line: string, status = 200) {
  const title = slackText[language].pageTitle;
  const html = `<!doctype html>
<html lang="${language}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:flex;min-height:100vh;align-items:center;justify-content:center;color:#1d1d1f;background:#fafafa}p{max-width:32rem;margin:2rem;text-align:center}</style>
</head><body><p>${escapeHtml(line)}</p></body></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'",
    },
  });
}
