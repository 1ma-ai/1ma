const MAX_NAME_LENGTH = 64

export function shownName(name: string | undefined): string | null {
  const shown = name
    ?.normalize('NFKC')
    .replace(/[^\p{L}\p{M}\p{N} .'_-]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_NAME_LENGTH)
    .trim()
  return shown ? shown : null
}
