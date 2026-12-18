import { councilSuggestsClosing, type CouncilDiscussion, type CouncilModeration } from '../../../../../packages/contracts/src/index.js';
import { repeatedRoundCount } from './roundtable-repetition.js';
import {
  languageRule, lengthCap, NAME_RULE, recordSeatIds, SEAT_RULE, seatsOf, speak, speaker, spoken,
  type FormatSpec, type SpeechPrompt, type Step,
} from './shared.js';

/**
 * Free debate among several models. Each round all speak at once, unaware of each other's current
 * speech; then the moderator sums up and records who challenged whom, which next round's prompts
 * put to the challenged. It ends on the moderator's call (in `auto`), the round limit or the reader.
 */

const CONCISE_PROSE = 'Write your response directly in the reply without creating files or attachments. Use natural prose, no Markdown headings, bold only for key terms or short phrases, and one blank line between paragraphs.';

/** Per-speech cap: at most the 1v1 debate's 700, shrinking only when many debaters share the round. */
function characterLimit(debaters: number, repeatedRounds: number): number {
  const limit = Math.min(700, Math.max(400, Math.floor(3600 / debaters)));
  if (repeatedRounds >= 2) return Math.max(200, Math.floor(limit * 0.5));
  if (repeatedRounds === 1) return Math.max(300, Math.floor(limit * 0.7));
  return limit;
}

function statementTask(d: CouncilDiscussion, seatId: string, limit: number, repeatedRounds: number, moderation?: CouncilModeration): SpeechPrompt {
  const round = d.round;
  const challenges = moderation?.challenges.filter(c => c.to === seatId) ?? [];
  return {
    task: [
      `Round ${round}. Debaters speak simultaneously, so you cannot see others' replies in this round. State your core claim or choice in your very first sentence.`,
      round === 1
        ? 'In the opening round, state your position and supporting reasons.'
        : 'Pick the arguments from the previous round most worth addressing, allocating space by their weight; skip weak or irrelevant points. Respond to every challenge aimed directly at you — rebut it, concede it, or explain why it does not affect your stance. If your stance is unchanged, advance it with new evidence or a new angle rather than repeating yourself. If the moderator raised a promising new angle, develop it.',
      'If the topic\'s premise or framing has a fundamental flaw, you may challenge it, and you may note limits in your own information or reasoning. Incorporate relevant material from reader notes into your argument when helpful.',
      challenges.length ? `Challenges raised against you in the previous round:\n${challenges.map(c => `- ${speaker(d, c.from)}: ${c.point}`).join('\n')}` : '',
      moderation?.unanswered ? `The moderator flagged a key question still awaiting a response from the previous round: ${moderation.unanswered}\nAddress this question or explain why it does not change your judgment.` : '',
      repeatedRounds > 0 ? 'Recent rounds have become repetitive; introduce new evidence or an unexplored angle this round.' : '',
      `Keep your statement to ${lengthCap(limit)}; you do not need to use the full limit.`,
      CONCISE_PROSE,
    ].filter(Boolean).join('\n'),
  };
}

const MODERATION_SHAPE = '{"positions":[{"seatId":"s1","stance":"One-sentence summary of stance"}],"challenges":[{"from":"s1","to":"s2","point":"One-sentence summary of challenge"}],"unanswered":null,"convergence":"divergent","action":"continue"}';

const PARALLEL_ROUND = 'Debaters spoke in parallel this round without seeing what peers just argued. Distinguish genuine clash over earlier arguments, evasion of earlier questions they had a chance to answer, and brand-new arguments raised this round that others have not yet had a turn to address.';

function summaryTask(d: CouncilDiscussion): SpeechPrompt {
  const round = d.round;
  const needsNewAngle = round < d.maxRounds && repeatedRoundCount(d, round) >= 2;
  return {
    task: [
      `Round ${round} has finished. As moderator, summarize this round for the reader.`,
      PARALLEL_ROUND,
      round === 1 ? 'In the opening round, simply compare the claims, premises, and evidence each debater put forward; independent differing views do not count as mutual rebuttal.' : 'Explain who responded to which earlier argument and how those responses shifted the discussion.',
      'Focus on new arguments, new evidence, and blind spots from this round. Pinpoint which premise drives the key disagreement and which argument holds up best and why. Among equally deep arguments, note who reasoned most clearly. Dismiss repetitive or hollow remarks in one line without listing every speaker\'s stance. Save the full arc of the discussion for the final conclusion.',
      'When consensus lacks support, a key premise goes unexamined, debaters talk past each other, or everyone dodges the same pivotal question, end with at most one follow-up question naming the speaker(s) and citing the specific round. Omit it if nothing warrants a follow-up.',
      needsNewAngle ? 'Two consecutive rounds have added little new substance. If there is still an untouched angle capable of breaking the loop, prioritize making it the single closing question for the next round; omit it if no such angle exists.' : '',
      `Keep the summary to ${lengthCap(600)}.`,
      CONCISE_PROSE,
    ].filter(Boolean).join('\n'),
    record: [
      MODERATION_SHAPE, recordSeatIds(d, 'debater'),
      'Verify the record against the debaters\' raw speeches this round. In positions, summarize each active debater\'s current stance in one sentence, reflecting any shifts.',
      'In challenges, record only genuine directed challenges that occurred this round, specifying who challenged whom with what argument. Independent differing views and generic disagreement do not count. Use an empty array if none occurred.',
      'In unanswered, include at most one critical question, and only when debaters had a chance to answer it this round yet all avoided it. Newly introduced arguments and follow-up questions you pose for the next round belong in the summary text; set unanswered to null if no question qualifies.',
      'For convergence: use "divergent" for clearly opposed stances, "partial" for local agreement with core disagreement remaining, "converging" for broad agreement with minor differences, and "consensus" when all sides substantively agree. Unargued agreement does not count as consensus.',
      'For action: use "continue" if there is a worthwhile new angle to probe or remaining disagreement that can advance (continue even if everyone agrees on the current point when a deeper probe remains); use "conclude" once the discussion is ready to wrap up. If wording is repeating, look for a fresh angle first.',
    ].join('\n'),
  };
}

const CONCLUSION: SpeechPrompt = {
  task: [
    'The discussion has ended. Synthesizing all rounds, write the final conclusion for the reader as moderator.',
    'Open with 2–3 sentences tracing the starting point, end point, and key turning points that shifted the discussion, followed by one takeaway judgment directly answering the topic.',
    'Add, only where supported by the record: any consensus forged through clash and its scope conditions, or unresolved disagreements with each side\'s premises and what evidence would change the judgment. If a debater broke a deadlock, introduced an adopted argument, or landed a decisive rebuttal, note how they changed the discussion. If there was a genuine insight that reframed the topic or confronted its own limits, note its value. Include only what is grounded.',
    `Keep the conclusion to ${lengthCap(800)}.`,
    CONCISE_PROSE,
  ].join('\n'),
};

export const roundtable: FormatSpec = {
  brief(d, seat) {
    const debaters = seatsOf(d, 'debater');
    if (seat.role === 'moderator') {
      return [
        `You are the moderator of this roundtable discussion with debaters ${debaters.map(s => speaker(d, s.id)).join(', ')}. After each round, summarize the progress and key disagreements, and at the end synthesize all rounds into a conclusion. Debaters decide for themselves whom to address, how to argue, and whether to change their stance.`,
        SEAT_RULE, NAME_RULE, languageRule('topic'), '', `Topic: ${d.topic}`,
      ].join('\n');
    }
    return [
      `You are one of ${debaters.length} AI models in a roundtable discussion. Different models bring distinct training and reasoning styles — judge independently and change your stance only when arguments and evidence persuade you.`,
      `Your display name is ${speaker(d, seat.id)}. Other debaters: ${debaters.filter(s => s.id !== seat.id).map(s => speaker(d, s.id)).join(', ')}. The moderator summarizes after each round.`,
      SEAT_RULE, NAME_RULE, languageRule('topic'), '', `Topic: ${d.topic}`,
    ].join('\n');
  },
  // Resuming an interrupted round can leave completed peers. A retried debater still speaks blind.
  hears: (d, seat, speech) => seat.role !== 'debater' || speech.round < d.round,
  plan(d): Step {
    const round = d.round;
    const moderator = seatsOf(d, 'moderator')[0]!.id;
    const conclusion = () => spoken(d, round, 'conclusion') ? { kind: 'done' as const } : speak({ seatId: moderator, round, phase: 'conclusion', prompt: CONCLUSION });
    if (d.concluding) return conclusion();
    const debaters = seatsOf(d, 'debater');
    const missing = debaters.filter(s => !spoken(d, round, 'statement', s.id));
    if (missing.length) {
      const previous = spoken(d, round - 1, 'summary')?.directive;
      const moderation = previous?.kind === 'moderation' ? previous : undefined;
      const repeatedRounds = round > 1 ? repeatedRoundCount(d, round - 1) : 0;
      const limit = characterLimit(debaters.length, repeatedRounds);
      return speak(...missing.map(s => ({
        seatId: s.id, round, phase: 'statement' as const,
        prompt: statementTask(d, s.id, limit, repeatedRounds, moderation),
      })));
    }
    if (!spoken(d, round, 'summary')) return speak({ seatId: moderator, round, phase: 'summary', prompt: summaryTask(d) });
    if (round >= d.maxRounds) return conclusion();
    return { kind: 'round-end' };
  },
  autoAdvance(d) {
    if (councilSuggestsClosing(d)) d.concluding = true;
  },
  conclude(d) {
    d.concluding = true;
  },
};
