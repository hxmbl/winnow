/**
 * One-time codes: "Your verification code is 418 902".
 *
 * Found locally, from the subject and whatever text the message has so far (Gmail's
 * snippet on a metadata sync, the decoded body once it is loaded), so the list can offer
 * "Copy 418 902" the moment the row lands and nothing about the message leaves the
 * device. The code is stored on the `Email` (`code`), computed once at map time.
 *
 * A code is only ever found next to a word that says it is one: code, OTP, passcode,
 * PIN, verification, sign-in, login, 2FA and friends. Two strengths of evidence:
 *
 *   1. **Adjacent.** The keyword and the code are a phrase: "code is 418 902",
 *      "code: K7Q2X9", "418902 is your verification code", "G-482913". Digits (4–8,
 *      optionally grouped "418 902" / "418-902"), mixed letter-digit codes and
 *      letter-prefixed codes ("VW - 123456") all count.
 *   2. **Nearby.** A keyword within a short window of a code-shaped token: a bare
 *      4–8 digit number, or an uppercase mixed letter-digit code with at least two
 *      digits. Weaker, so it is also held to every false-positive rule below.
 *
 * A letter-prefixed code keeps its prefix and hyphen when copied: the user has to type
 * "VW-123456", so the digits alone are not the code.
 *
 * And never: dates, times, prices and percentages, phone numbers, years, zip codes, or a
 * number introduced as an order, tracking, invoice, account or reference number.
 */

/** Words that say "a code is near". Lower-case, matched case-insensitively. */
const KEYWORD =
  /\b(?:codes?|otp|one[- ]time|passcodes?|pass ?codes?|pins?|verification|verify|verifying|security code|sign[- ]?in|log[- ]?in|login|2fa|two[- ](?:factor|step)|authenticat(?:e|ion|or)|confirmation code|access code)\b/gi;

/** A number introduced as one of these is an identifier, not a code. */
const IDENTIFIER_BEFORE =
  /(?:order|tracking|track|invoice|receipt|reference|ref|account|acct|case|ticket|booking|reservation|flight|seat|gate|room|phone|tel|mobile|call|fax|zip|postcode|postal|po box|customer|member|policy|serial|model|item|sku|parcel|shipment|package|transaction|\bid\b)\s*(?:number|no\.?|num|#|id)?\s*(?:is|was)?\s*[:#–—-]?\s*$/i;

/**
 * A source-file line reference: "engine.rs, lines 1712", "src/app.ts line 418902".
 * Needs the file name, so "the code on this line: 418 902" still counts as a code.
 */
const SOURCE_LINE_BEFORE = /[\w/-]\.[A-Za-z][\w]{0,7}\b[,:]?\s*(?:lines?|ln\.?)\s*[:#–—-]?\s*$/i;

/** True when the text just before a number introduces it as an identifier or a source line. */
function identifierBefore(text: string, start: number): boolean {
  if (IDENTIFIER_BEFORE.test(text.slice(Math.max(0, start - 32), start))) return true;
  return SOURCE_LINE_BEFORE.test(text.slice(Math.max(0, start - 48), start));
}

/** Digits, alone or grouped as two halves: "418902", "418 902", "418-902", "1712-1720", "1712–1720". */
const DIGITS = /(?<![\w.,$£€¥/:-])(\d{3,4})[ \t\u2013\u2014-](\d{3,4})(?![\w%/:-]|[.,]\d)|(?<![\w.,$£€¥/:#-])(\d{4,8})(?![\w%/:-]|[.,]\d)/g;

/** A mixed letter-digit token, 4–10 characters, optionally Google's "G-" prefix. */
const ALNUM = /(?<![\w-])(?:G-)?([A-Za-z0-9]{4,10})(?![\w-])/g;

/**
 * A lettered prefix, a dash (with optional spaces), then 6–8 digits: "VW - 123456".
 * The prefix and dash are part of the code the user has to type, so they are kept.
 */
const PREFIXED = /(?<![\w-])([A-Za-z]{2,12})[ \t]*[-–—][ \t]*(\d{6,8})(?![\w-])/g;

/**
 * A "prefix" that is really the sentence's label ("Verification code - 482913") or an
 * identifier ("Order-98765432"), not a credential prefix. Those fall through to the
 * numeric pass so the digits alone are copied, or not copied at all.
 */
const LABEL_PREFIX =
  /^(?:(?:codes?|otp|one|time|passcodes?|pass|pins?|verification|verify|verifying|security|sign|signin|login|log|2fa|two|factor|step|authenticat\w*|confirmation|access|is|was|are|the|your|here|below|number|no|num|id|order|tracking|track|invoice|receipt|reference|ref|account|acct|case|ticket|booking|reservation|flight|seat|gate|room|phone|tel|mobile|call|fax|zip|postcode|postal|customer|member|policy|serial|model|item|sku|parcel|shipment|package|transaction)(?:number|no|num|id)?)$/i;

/** The longest gap allowed between a keyword and a code in the "nearby" case. */
const NEAR = 60;

type Candidate = { code: string; start: number; end: number; grouped: boolean; prefix?: string };

function digitCandidates(text: string): Candidate[] {
  const out: Candidate[] = [];
  for (const match of text.matchAll(DIGITS)) {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    if (match[1] && match[2]) {
      const code = match[1] + match[2];
      if (code.length < 6 || code.length > 8) continue;
      out.push({ code, start, end, grouped: true });
    } else if (match[3]) {
      out.push({ code: match[3], start, end, grouped: false });
    }
  }
  return out;
}

/** Prefixed codes as displayed, normalised to one hyphen with no spaces around it. */
function prefixedCandidates(text: string): Candidate[] {
  const out: Candidate[] = [];
  for (const match of text.matchAll(PREFIXED)) {
    const start = match.index ?? 0;
    out.push({
      code: `${match[1]}-${match[2]}`,
      start,
      end: start + match[0].length,
      grouped: false,
      prefix: match[1]!,
    });
  }
  return out;
}

/** True when the run of digits around the candidate looks like a phone number. */
function looksLikePhone(text: string, start: number, end: number): boolean {
  let left = start;
  while (left > 0 && /[\d ()+.-]/.test(text[left - 1]!) && text[left - 1] !== "\n") left -= 1;
  let right = end;
  while (right < text.length && /[\d ()+.-]/.test(text[right]!) && text[right] !== "\n") right += 1;
  const run = text.slice(left, right);
  const digits = run.replace(/\D/g, "").length;
  return digits >= 9 || /\+\d/.test(run) || /\(\d{2,4}\)/.test(run);
}

/** The rules a bare number has to pass before "a keyword is nearby" counts. */
function plausibleNumber(text: string, candidate: Candidate): boolean {
  const { code, start, end } = candidate;
  const before = text.slice(Math.max(0, start - 32), start);
  const after = text.slice(end, end + 12);
  // Prices and amounts: a currency sign or code just before, or a unit after.
  if (/[$£€¥]\s*$|\b(?:usd|gbp|eur|aud|cad|total|amount|price|due)\s*:?\s*$/i.test(before)) return false;
  if (/^\s*(?:%|percent|usd|gbp|eur|dollars|pounds|kb|mb|gb|km|mi|kg|lbs?)\b/i.test(after)) return false;
  // Times ("at 1430 hrs", "10:30") and dates ("14/10/2026", "2026-10-14").
  if (/^\s*(?:am|pm|hrs?|hours?|utc|gmt|bst|est|pst)\b/i.test(after)) return false;
  if (/\d[:/.-]\s*$/.test(before) || /^[:/.-]\d/.test(after)) return false;
  // Years.
  if (code.length === 4 && /^(?:19|20)\d{2}$/.test(code)) return false;
  // US zip codes: "CA 94107", or a zip word.
  if (code.length === 5 && /\b[A-Z]{2}\s+$/.test(before)) return false;
  if (code.length === 9 || (code.length === 5 && /-\d{4}/.test(after))) return false;
  // An order, tracking, account, phone… number.
  if (identifierBefore(text, start)) return false;
  if (looksLikePhone(text, start, end)) return false;
  return true;
}

/** Mixed letter-digit codes have to pass the same identifier tests as bare numbers. */
function plausibleAlnum(text: string, token: string, start: number): boolean {
  if (!/\d/.test(token) || !/[A-Za-z]/.test(token)) return false;
  if (identifierBefore(text, start)) return false;
  if (promotional(text, start)) return false;
  return true;
}

/**
 * "code is 418 902", "code: 418902", "PIN 7741", "418902 is your code".
 *
 * The phrase between keyword and code is short and made of glue words only, so a
 * sentence that merely mentions a code and later contains a number does not qualify.
 */
const GLUE_AFTER_KEYWORD = /^\s*(?:(?:is|was|are|:|-|–|—|=|code|number|here|below|for\s+\S+(?:\s+\S+)?\s+is)\s*){0,3}$/i;
const GLUE_BEFORE_KEYWORD = /^\s*(?:is|was)?\s*(?:your|the|a|an)?\s*(?:[A-Za-z][\w-]*\s+){0,2}$/i;

/** "Use promo code SAVE20": a marketing code is not a sign-in code. */
const PROMO_BEFORE = /\b(?:promo|promotional|discount|coupon|voucher|gift|referral|offer|sale|redeem)\b[^.\n]{0,24}$/i;

function promotional(text: string, start: number): boolean {
  return PROMO_BEFORE.test(text.slice(Math.max(0, start - 40), start));
}

/**
 * Shopping words. "code" alone is a weak keyword ("use code SPRING48 at checkout"),
 * so a code introduced only by "code" is dropped when these are close by.
 */
const SHOPPING = /checkout|% off|\boff\b|shipping|\bsale\b|discount|promo|coupon|voucher|\bdeal\b|\bcart\b|\bshop\b|\bsave\b/i;

function adjacentToKeyword(text: string, start: number, end: number): boolean {
  let keyword: string | null = null;
  const before = text.slice(Math.max(0, start - 48), start);
  for (const match of before.matchAll(KEYWORD)) {
    const gap = before.slice((match.index ?? 0) + match[0].length);
    if (GLUE_AFTER_KEYWORD.test(gap)) keyword = match[0];
  }
  if (keyword === null) {
    const after = text.slice(end, end + 48);
    KEYWORD.lastIndex = 0;
    const first = KEYWORD.exec(after);
    KEYWORD.lastIndex = 0;
    if (first && GLUE_BEFORE_KEYWORD.test(after.slice(0, first.index))) keyword = first[0];
  }
  if (keyword === null) return false;
  if (/^codes?$/i.test(keyword)) {
    const around = text.slice(Math.max(0, start - 80), Math.min(text.length, end + 80));
    if (SHOPPING.test(around)) return false;
  }
  return true;
}

function keywordNear(text: string, start: number, end: number): boolean {
  const window = text.slice(Math.max(0, start - NEAR), Math.min(text.length, end + NEAR));
  KEYWORD.lastIndex = 0;
  const found = KEYWORD.test(window);
  KEYWORD.lastIndex = 0;
  return found;
}

/**
 * "Use code SPRING48 at checkout": shopping copy introduces a code weakly, with no
 * stronger verification keyword around it. The adjacent phrase already drops these;
 * the nearby and prefixed fallbacks have to drop them too, or a marketing code reads
 * as a sign-in code.
 */
function shoppingOnlyWeakCode(text: string, start: number, end: number): boolean {
  const around = text.slice(Math.max(0, start - 80), Math.min(text.length, end + 80));
  if (!SHOPPING.test(around)) return false;
  const window = text.slice(Math.max(0, start - NEAR), Math.min(text.length, end + NEAR));
  const near = [...window.matchAll(KEYWORD)];
  return near.length > 0 && near.every((match) => /^codes?$/i.test(match[0]));
}

function hasKeyword(text: string): boolean {
  KEYWORD.lastIndex = 0;
  const found = KEYWORD.test(text);
  KEYWORD.lastIndex = 0;
  return found;
}

/** Strip a body down to readable text, short enough to scan cheaply. */
function prepare(text: string): string {
  return text.replace(/\u00a0/g, " ").replace(/[ \t]+/g, " ").slice(0, 4_000);
}

/**
 * The prefixed code ("VW-123456") if it survives every false-positive rule, else null.
 * The prefix and hyphen are kept: the user has to type them.
 */
function allowedPrefixed(text: string, candidate: Candidate): string | null {
  if (LABEL_PREFIX.test(candidate.prefix ?? "")) return null;
  // "src/app.ts, line - 418902": a line label after a file name is a source reference, not a code prefix.
  if (/^(?:lines?|ln)$/i.test(candidate.prefix ?? "")) {
    const before = text.slice(Math.max(0, candidate.start - 48), candidate.start);
    if (SOURCE_LINE_BEFORE.test(before + candidate.prefix)) return null;
  }
  // "Use promo - 123456": the promotional label can be the matched prefix itself.
  if (PROMO_BEFORE.test(candidate.prefix ?? "")) return null;
  if (promotional(text, candidate.start)) return null;
  if (identifierBefore(text, candidate.start)) return null;
  if (shoppingOnlyWeakCode(text, candidate.start, candidate.end)) return null;
  return candidate.code;
}

/**
 * A mixed letter-digit code near a keyword, or null. The token must be code-shaped: at
 * least two digits and no long all-letter run, so "JSMITH01" and ordinary words do not
 * get in on the weaker nearby evidence. `adjacentOnly` limits it to tokens that sit in
 * a phrase with the keyword; Google's "G-" codes still need no promotional context.
 */
function alnumCode(
  text: string,
  match: RegExpMatchArray,
  subjectHasKeyword: boolean,
  adjacentOnly: boolean,
): string | null {
  const token = match[1]!;
  // "2FA" is a keyword, not a code; a lone ordinal or time like "4TH"/"10AM" isn't one.
  if (/^\d+(?:ST|ND|RD|TH|FA|AM|PM)$/i.test(token)) return null;
  const googleCode = match[0].startsWith("G-") && /^\d{4,8}$/.test(token);
  if (!googleCode && !plausibleAlnum(text, token, match.index ?? 0)) return null;
  const start = match.index ?? 0;
  const end = start + match[0].length;
  const adjacent = adjacentToKeyword(text, start, end);
  if (adjacentOnly && !adjacent) return null;
  if (!googleCode && !/[A-Z]/.test(token) && !adjacent) return null;
  if (!googleCode && !adjacent) {
    if (!keywordNear(text, start, end) && !subjectHasKeyword) return null;
    if (shoppingOnlyWeakCode(text, start, end)) return null;
    const digitCount = token.replace(/\D/g, "").length;
    if (!/^[A-Z0-9]{4,10}$/.test(token) || digitCount < 2) return null;
    // "JSMITH01" is a login id; a code is digits interleaved with letters, not a
    // word with a number stuck on the end. Only the weaker nearby evidence needs this.
    if (/^[A-Za-z]{4,}\d{1,2}$/.test(token)) return null;
  }
  if (googleCode && !keywordNear(text, start, end)) return null;
  if (googleCode && promotional(text, start)) return null;
  return token;
}

/** The code in one piece of text, or null. */
function findIn(text: string, subjectHasKeyword: boolean): string | null {
  if (!hasKeyword(text) && !subjectHasKeyword) return null;
  const digits = digitCandidates(text);

  // 1. A prefixed code whose prefix is adjacent to a keyword: "code is VW - 123456".
  for (const candidate of prefixedCandidates(text)) {
    if (!adjacentToKeyword(text, candidate.start, candidate.end)) continue;
    const code = allowedPrefixed(text, candidate);
    if (code) return code;
  }

  // 2. A number right next to a keyword. It runs before nearby-only prefixed
  // candidates, so an explicit numeric code beats a prefixed identifier elsewhere.
  for (const candidate of digits) {
    if (!adjacentToKeyword(text, candidate.start, candidate.end)) continue;
    if (promotional(text, candidate.start)) continue;
    // Even adjacent, a date, time, price or phone number is not a code.
    if (!plausibleNumber(text, candidate) && !candidate.grouped) {
      // A year right after "code" is still a code ("code 2048"); everything else stops.
      const yearOnly = /^(?:19|20)\d{2}$/.test(candidate.code);
      if (!yearOnly) continue;
      const before = text.slice(Math.max(0, candidate.start - 16), candidate.start);
      if (!/\b(?:code|pin|otp|passcode)\s*(?:is|:)?\s*$/i.test(before)) continue;
    }
    if (candidate.grouped && looksLikePhone(text, candidate.start, candidate.end)) continue;
    if (candidate.grouped && identifierBefore(text, candidate.start)) continue;
    return candidate.code;
  }

  // 3. A mixed letter-digit code right next to a keyword: "code is K7Q2X9". Like the
  // adjacent number above, it beats a prefixed token that only has nearby evidence.
  for (const match of text.matchAll(ALNUM)) {
    const code = alnumCode(text, match, subjectHasKeyword, true);
    if (code) return code;
  }

  // 4. A prefixed code that only has nearby keyword evidence. Deferred so that an
  // adjacent numeric or mixed code above wins first.
  for (const candidate of prefixedCandidates(text)) {
    if (adjacentToKeyword(text, candidate.start, candidate.end)) continue;
    if (!keywordNear(text, candidate.start, candidate.end) && !subjectHasKeyword) continue;
    const code = allowedPrefixed(text, candidate);
    if (code) return code;
  }

  // 4b. A mixed letter-digit code (or Google's "G-123456") with only nearby evidence.
  for (const match of text.matchAll(ALNUM)) {
    const code = alnumCode(text, match, subjectHasKeyword, false);
    if (code) return code;
  }

  // 5. A plausible bare number with a keyword close by.
  for (const candidate of digits) {
    if (candidate.grouped) {
      if (looksLikePhone(text, candidate.start, candidate.end)) continue;
      if (identifierBefore(text, candidate.start)) continue;
    } else if (!plausibleNumber(text, candidate)) continue;
    if (promotional(text, candidate.start)) continue;
    if (!keywordNear(text, candidate.start, candidate.end) && !subjectHasKeyword) continue;
    if (!keywordNear(text, candidate.start, candidate.end) && candidate.code.length < 6) continue;
    return candidate.code;
  }
  return null;
}

/**
 * The one-time code a message carries, or `null`.
 *
 * `subject` first: "Sign-in code 7741" is the whole message for some senders. Then the
 * text, which is the snippet until the body is loaded.
 */
export function detectCode(subject: string, text: string): string | null {
  const head = prepare(subject);
  const body = prepare(text);
  const subjectHasKeyword = hasKeyword(head);
  return findIn(head, false) ?? findIn(body, subjectHasKeyword);
}

/** "418902" as people read it: "418 902" for six digits, "4189 0211" for eight. */
export function formatCode(code: string): string {
  if (!/^\d+$/.test(code)) return code;
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
  return code;
}

/** How long the list row offers its Copy chip: five minutes from arrival. */
export const CODE_CHIP_MS = 5 * 60_000;

/** True while a code is fresh enough for the row chip. */
export function codeChipVisible(email: { code?: string | null; receivedAt: number }, now: number): boolean {
  if (!email.code) return false;
  const age = now - email.receivedAt;
  return age >= -60_000 && age < CODE_CHIP_MS;
}
