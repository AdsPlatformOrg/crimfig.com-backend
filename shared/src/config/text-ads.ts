/** The rules for the words of a text ad (PLAN-0230). Screens read them from the creation capabilities, so they live only here. */
export const TEXT_AD_RULES = {
  headlineMax: 40,
  bodyMax: 90,
  buttons: ['Learn more', 'Shop now', 'Order now', 'Book now', 'Sign up', 'Apply now', 'Get a quote', 'Contact us', 'Download', 'See offers'],
} as const;

/** Control, private and direction-changing characters, except the joiners that Persian, Hindi and emoji need. */
const HIDDEN = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Co}\p{Cs}]/u;
/** Characters that look like an empty space, and stacks of marks that spill over other words. */
const DISGUISED = /[\u115F\u1160\u2800\u3164\uFFA0]|\p{M}{4,}/u;

/** Letters as a person counts them: "ẹ́" is one. */
export function countLetters(text: string): number {
  return [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length;
}

/** Returns the cleaned words, or the reason they are refused. Empty text is allowed here. */
export function cleanAdText(value: unknown, field: string, max: number): { text: string } | { error: string } {
  if (value != null && typeof value !== 'string') return { error: `${field} must be text.` };
  const text = (value ?? '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (!text) return { text };
  if (HIDDEN.test(text) || DISGUISED.test(text)) return { error: `${field} has hidden or unsupported characters. Type it again.` };
  // The second limit keeps joined characters inside the saved column.
  if (countLetters(text) > max || [...text].length > max * 2.5) return { error: `${field} must be ${max} letters or fewer.` };
  if (!/[\p{L}\p{N}]/u.test(text)) return { error: `${field} needs at least one word.` };
  return { text };
}

/** The website name on a text ad comes from the real link. A long name keeps its real ending. */
export function adSiteName(destinationUrl: string | null | undefined, max = 30): string {
  try {
    const host = new URL(destinationUrl ?? '').hostname.replace(/^www\./, '');
    return host.length > max ? '…' + host.slice(1 - max) : host;
  } catch {
    return '';
  }
}
