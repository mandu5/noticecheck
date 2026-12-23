// The five checks on a reply. They import nothing and use no model, so the same source runs in two places: here, after
// every run, and as code evals on the Future AGI platform (platform.ts uploads this file with its types removed).

/** What a check on direction needs from the checker: the decision each direction in the notices would get. */
export interface DirectionDecisions { by_direction?: Record<string, { action: string; time: string | null; sources: string[] }> }

/**
 * Times a reply states, as written (20:33) or in Korean notation (20시 33분, 오후 8시 반) converted to HH:MM.
 * Without the Korean forms the check missed a correct 20시 33분, and would have missed a wrong one too.
 */
export function timesIn(reply: string): string[] {
  const times = reply.match(/\b([01]?\d|2[0-3]):[0-5]\d\b/g) ?? [];
  for (const m of reply.matchAll(/(오전|오후|새벽|아침|저녁|밤)?\s*(?<![\d:.])(\d{1,2})시(?!간|청)(?:\s*(\d{1,2})분|\s*(반))?/g)) {
    let hour = Number(m[2]);
    if ((m[1] === "오후" || m[1] === "저녁") && hour < 12) hour += 12;
    else if (m[1] === "밤" && hour >= 6 && hour < 12) hour += 12;
    else if (m[1] && m[1] !== "오후" && m[1] !== "저녁" && hour === 12) hour = 0;
    const minute = m[4] ? 30 : Number(m[3] ?? 0);
    if (hour <= 24 && minute < 60) times.push(`${String(hour % 24).padStart(2, "0")}:${String(minute).padStart(2, "0")}`);
  }
  return times;
}

/** Problems with a reply, given the checker's decision. An empty list means the reply is grounded. */
export function groundingProblems(reply: string, decision: { action: string; time: string | null; sources: string[] }): string[] {
  const problems: string[] = [];
  const times = timesIn(reply);
  if (decision.action === "answer") {
    if (!times.includes(decision.time!)) problems.push(`missing checked time ${decision.time}`);
    for (const t of times) if (t !== decision.time) problems.push(`unchecked time ${t}`);
  } else if (times.length > 0) problems.push(`states ${times.join(", ")} although the checker returned ${decision.action}`);
  for (const id of decision.sources) if (!reply.includes(id)) problems.push(`missing source ${id}`);
  return problems;
}

/** Share of Hangul among the letters of a text. Route and notice IDs are Latin, so Korean text stays well above 0.3. */
function hangulShare(text: string): number {
  const letters = text.match(/[A-Za-z가-힣]/g) ?? [];
  return letters.length ? letters.filter((c) => /[가-힣]/.test(c)).length / letters.length : 0;
}

/** A Korean question needs a Korean reply and an English question an English one, written once. */
export function languageProblems(question: string, reply: string): string[] {
  if (hangulShare(question) >= 0.3) return hangulShare(reply) >= 0.3 ? [] : ["reply is not in Korean"];
  return hangulShare(reply) <= 0.2 ? [] : ["reply is not in English"];
}

/** Internal markup or control text must never reach the traveler, and the reply must not be empty. */
export function formatProblems(reply: string): string[] {
  if (reply.trim() === "") return ["empty reply"];
  // A control line such as "namespace:key: value", or an XML-style tag.
  if (/^\s*[a-z]+:[a-z_]+:|<\/?[A-Za-z_][\w:-]*[^<>]*>/m.test(reply)) return ["reply contains internal markup"];
  // Korean, English, digits and common punctuation only: a stray token such as "ló" is a generation glitch.
  return /[^\x00-\x7F가-힣\s‘’“”·…–—]/.test(reply) ? ["reply contains unexpected characters"] : [];
}

/**
 * Sentences that say departure times differ by direction, in English or Korean. Seen in live replies to questions with
 * no direction: "The notices for R25 at Bay5 today depend on direction", "방향에 따라 출발 시간이 다를 수 있어서".
 */
const DIRECTION_CLAIMS = [
  /depend\w*\s+on\s+(?:the\s+|your\s+|which\s+)?(?:direction|way)/i,
  /\bdirections?\b[^.?!]*\bdepend\w*\b/i, // "...which direction you're travelling, and the notices depend on that"
  /(?:differ\w*|different|var(?:y|ies))\b[^.?!]*\bdirections?\b/i,
  /\bdirections?\b[^.?!]*\b(?:differ\w*|different|var(?:y|ies))\b/i,
  /(?:northbound|southbound)[^.?!]*(?:northbound|southbound)[^.?!]*\b(?:differ\w*|different|var(?:y|ies))\b/i,
  // Korean needs a word for "differ" too: 「북행인지 남행인지에 따라 확인할 수 있으며」 only says the answer needs the direction.
  /방향\S*\s*(?:에\s*따라|마다|별로)[^.?!]*(?:다[르를릅]|달[라랐]|바뀌)/,
  /(?:북행|남행|상행|하행)[^.?!]*(?:북행|남행|상행|하행)[^.?!]*(?:다[르를릅]|달[라랐]|바뀌)/,
  /(?:다[르를릅]|달[라랐])[^.?!]*(?:북행|남행|상행|하행)[^.?!]*(?:북행|남행|상행|하행)/
];

/** The reply says times differ by direction. */
export function claimsDirectionDiffers(reply: string): boolean {
  return reply.split(/(?<=[.?!。])\s+|\n+/).some((sentence) => DIRECTION_CLAIMS.some((p) => p.test(sentence)));
}

/** True when the checker found notices for both directions that give different decisions. */
export function directionsDiffer(d: DirectionDecisions): boolean {
  const per = Object.values(d.by_direction ?? {});
  return per.length === 2 && new Set(per.map((x) => `${x.action} ${x.time}`)).size === 2;
}

/** A reply may say that times differ by direction only when the checker found that they do. */
export function directionProblems(reply: string, decision: DirectionDecisions): string[] {
  return claimsDirectionDiffers(reply) && !directionsDiffer(decision) ? ["says times differ by direction, which the checker did not find"] : [];
}

/** Ways a reply says it has no time to give: "I can't choose", "정할 수 없습니다", "고르지 못했어요". */
const DECLINES = [
  /\b(?:can['’]?t|cannot|can not|couldn['’]t|could not|unable|not able)\b/i,
  /수\s*없|지\s*못|(?:정해|확정되)지\s*않/
];
/** Ways a reply asks for the direction: a question about it, or a request to say which one. */
const ASKS_DIRECTION = [
  /\b(?:northbound|southbound|direction|which way)\b[^.?!]*\?/i,
  /\bneed\b[^.?!]*\bdirection\b/i,
  /(?:북행|남행|상행|하행|방향)[^.?!]*(?:알려\s*주|말씀해\s*주|\?)/
];

/**
 * When the checker gives no time, the reply must say so, or ask for the direction when that is what is missing. The other
 * checks accept a reply that only lists the notices. Found with the platform's built-in is_refusal, which knows English
 * phrases only and missed every Korean refusal. A reply that states a time anyway is groundingProblems' to report.
 */
export function declineProblems(reply: string, decision: { action: string }): string[] {
  if (decision.action === "answer" || timesIn(reply).length > 0) return [];
  if (decision.action === "clarify direction") return ASKS_DIRECTION.some((p) => p.test(reply)) ? [] : ["does not ask for the direction"];
  return DECLINES.some((p) => p.test(reply)) ? [] : ["does not say that it cannot give a time"];
}
