/** Slack's configuration refresh tokens; the cloud spends one at once and keeps only its rotation. */
export const SLACK_CONFIG_REFRESH_TOKEN_PREFIX = 'xoxe-'
export const SLACK_CONFIG_REFRESH_TOKEN_MAX_LENGTH = 2048

// Slack shows two tokens side by side; the access token is the one Orca can't keep using.
const SLACK_CONFIG_ACCESS_TOKEN_PREFIX = 'xoxe.xoxp-'
const TOKEN_SHAPE = /^[\w.-]+$/

/** What copied or pasted text is, when it is one of Slack's two configuration tokens. */
export function slackConfigTokenKind(text: string): 'refresh' | 'access' | null {
  const value = text.trim()
  if (!TOKEN_SHAPE.test(value)) {
    return null
  }
  if (value.startsWith(SLACK_CONFIG_ACCESS_TOKEN_PREFIX)) {
    return 'access'
  }
  return value.startsWith(SLACK_CONFIG_REFRESH_TOKEN_PREFIX) ? 'refresh' : null
}

// Same cap and token redaction as the cloud; control and bidi chars become spaces.
const MAX_SLACK_REFUSAL_DETAIL = 500
const SLACK_TOKEN_PATTERN = /\b(?:xox[a-z]|xapp|xwfp)[a-z0-9.]*-[A-Za-z0-9_-]+/gi

/** Sanitizes Slack's refusal reason before the UI shows it: control/bidi chars collapsed,
 *  Slack tokens redacted, capped at 500 chars; blank text becomes undefined. */
export function sanitizeSlackRefusalDetail(detail: string | undefined): string | undefined {
  if (!detail) {
    return undefined
  }
  const clean = detail
    .replace(/[\p{Cc}\p{Cf}\u2028\u2029\s]+/gu, ' ')
    .trim()
    .replace(SLACK_TOKEN_PATTERN, '[token]')
    .slice(0, MAX_SLACK_REFUSAL_DETAIL)
    .trim()
  return clean || undefined
}
