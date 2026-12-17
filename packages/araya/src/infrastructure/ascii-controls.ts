const NO_PRESERVED_CODE_POINTS: ReadonlySet<number> = new Set()
const ASCII_CONTROL_MAX = 0x1f
const ASCII_DELETE = 0x7f

function isAsciiControlCodePoint(codePoint: number) {
  return codePoint <= ASCII_CONTROL_MAX || codePoint === ASCII_DELETE
}

export function hasAsciiControlCharacters(value: string) {
  for (const character of value) {
    const codePoint = character.codePointAt(0)
    if (codePoint !== undefined && isAsciiControlCodePoint(codePoint)) return true
  }

  return false
}

export function replaceAsciiControlCharacters(
  value: string,
  preservedCodePoints: ReadonlySet<number> = NO_PRESERVED_CODE_POINTS,
) {
  const replaced: string[] = []

  for (const character of value) {
    const codePoint = character.codePointAt(0)
    replaced.push(
      codePoint !== undefined &&
        isAsciiControlCodePoint(codePoint) &&
        !preservedCodePoints.has(codePoint)
        ? ' '
        : character,
    )
  }

  return replaced.join('')
}
