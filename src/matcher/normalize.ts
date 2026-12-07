const URL_PATTERN = /\b(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+\.(?:com|net|org|io|co|dev|app|ai)\b\S*/gi
const MENTION_PATTERN = /@\w+/g
// Escape sequences, never literal invisible characters — a literal here is
// unreadable in review and silently corrupted by copy/paste.
const ZERO_WIDTH_PATTERN = /[\u200B-\u200D\uFEFF]/g
const COMBINING_MARK_PATTERN = /\p{M}/gu
// Each Han / kana / Hangul character is its own token so Latin glued to
// ideographs (`一次reset`, `reset了`) still matches a Latin keyword. Other
// letters and digits stay in runs so `preset` / `resetting` remain one token.
const CJK_OR_LATIN_TOKEN =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[\p{L}\p{N}])+/gu

/**
 * URLs → mentions → zero-width → NFKD → strip combining marks → lowercase → tokenize.
 *
 * NFKD plus combining-mark removal folds `ë` to `e`. It deliberately does NOT
 * fold Cyrillic homoglyphs (`е` U+0435), which are distinct letters rather than
 * decomposable forms — see Known limitations in the README.
 *
 * `toLowerCase()` is locale-independent in JavaScript (unlike
 * `toLocaleLowerCase()`), so Turkish dotted/dotless I behaves predictably.
 *
 * Tokenization splits at CJK↔Latin/digit boundaries and treats each CJK
 * ideograph (and each kana / Hangul syllable) as its own token. Latin
 * alphanumeric runs are unchanged from whole-word matching.
 */
export function normalize(text: string): string[] {
  const prepared = text
    .replace(URL_PATTERN, ' ')
    .replace(MENTION_PATTERN, ' ')
    .replace(ZERO_WIDTH_PATTERN, '')
    .normalize('NFKD')
    .replace(COMBINING_MARK_PATTERN, '')
    .toLowerCase()
  return prepared.match(CJK_OR_LATIN_TOKEN) ?? []
}
