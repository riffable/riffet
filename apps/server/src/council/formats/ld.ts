import { councilSuggestsClosing, type CouncilDiscussion } from '../../../../../packages/contracts/src/index.js';
import { closingRoundOf, languageRule, lengthCap, SEAT_RULE, speak, spoken, type FormatSpec, type SpeechPrompt, type Step } from './shared.js';

/**
 * One-on-one Lincoln-Douglas debate. Pro carries the burden of proof, con holds presumption. Within a
 * round they speak in turn — pro first, except in the closing round, where con speaks first and pro
 * has the last word. Outside closing, each speech ends with questions for the other side's next
 * speech. The judge keeps a ledger after each of those rounds and gives a verdict after closing.
 */

type Side = 'pro' | 'con';
type DebatePhase = 'opening' | 'rebuttal' | 'closing';
const SIDE_NAME: Record<Side, string> = { pro: 'Pro', con: 'Con' };

const DEBATER_DUTY: Record<Side, string> = {
  pro: 'You carry the burden of proof and must affirmatively prove that the resolution holds. If you fail to prove it, the judge rules for Con.',
  con: 'A tie goes to Con. Even so, you must mount a substantive rebuttal against Pro\'s key premises, evidence, or reasoning and show why they fail to hold.',
};
const STANCE_RULES = 'Build the strongest case for your assigned side. You may challenge your opponent\'s framing, but switching sides counts as forfeiting. Ground your arguments in genuine considerations; never fabricate facts or distort your opponent\'s statements.';
const ANSWER_RULE = 'When cross-examination questions are pending, answer each one directly first. Open your answer to each question with a direct yes or no, a concrete figure, or a specific trade-off in the very first sentence, then explain. The judge records any question you had a chance to answer without a direct reply as dodged.';
const QUESTION_RULE = 'End your speech with `---` on its own line, followed by a numbered list of 1–2 specific, pointed cross-examination questions that can be answered in one sentence. Aim to force a clear concession or test your opponent\'s weakest link; avoid broad open-ended questions. Write nothing after the list.';
const DEBATE_STYLE = 'Write your speech directly in the reply, omitting polite greetings, chain-of-thought, and meta-commentary. Use natural spoken prose with a blank line between paragraphs; do not use Markdown headings, and use bold only for key terms or short phrases. Do not create files.';

function phaseOf(d: CouncilDiscussion, round: number): DebatePhase {
  if (round >= closingRoundOf(d)) return 'closing';
  return round === 1 ? 'opening' : 'rebuttal';
}

function phaseRules(phase: DebatePhase, side: Side): string {
  if (phase === 'opening') {
    return side === 'pro'
      ? 'You open the debate. State your thesis in one sentence, then present your 2–3 strongest arguments with supporting reasoning.'
      : 'This is your opening speech. First answer Pro\'s cross-examination questions from the end of this round, then present Con\'s case and rebut Pro\'s opening.';
  }
  if (phase === 'rebuttal') {
    const questions = side === 'pro' ? 'Con\'s questions from the end of the previous round' : 'Pro\'s questions from the end of this round';
    return `This is your rebuttal. First answer ${questions}, then substantively rebut your opponent's latest strongest arguments and reinforce your own case with new evidence or angles. Do not repeat earlier speeches.`;
  }
  const order = side === 'con' ? 'You give the first closing speech, and Pro speaks last.' : 'Your closing speech is the final debater speech of the debate.';
  return `${order} First answer any cross-examination questions still awaiting a direct reply from you, checking the questions your opponent raised before closing. Then summarize your 1–2 strongest arguments and your opponent's most critical flaws, explaining how they decide the verdict. Closing speeches may only address arguments and evidence already introduced — do not introduce new arguments, new evidence, or new questions.`;
}

function ledgerOfRound(d: CouncilDiscussion, round: number) {
  const directive = spoken(d, round, 'ledger')?.directive;
  return directive?.kind === 'ledger' ? directive : undefined;
}

function debaterTask(d: CouncilDiscussion, side: Side, phase: DebatePhase, round: number): SpeechPrompt {
  const incoming = ledgerOfRound(d, round - 1)?.crossExam.filter(q => q.asker !== side) ?? [];
  const pending = incoming.filter(q => q.answered === 'pending').map(q => `- ${q.question}`);
  const dodged = incoming.filter(q => q.answered === 'dodged').map(q => `- ${q.question}`);
  return {
    task: [
      `Round ${round}. Speak as ${SIDE_NAME[side]}.`,
      ...(round > 1 ? [DEBATER_DUTY[side], STANCE_RULES] : []),
      pending.length ? `Cross-examination questions from the previous round that have not yet reached your turn — answer them directly this round:\n${pending.join('\n')}` : '',
      dodged.length ? `Questions the judge marked as dodged in the previous round — answer them directly this round:\n${dodged.join('\n')}` : '',
      phaseRules(phase, side),
      phase !== 'opening' || side === 'con' ? ANSWER_RULE : '',
      phase !== 'closing' ? QUESTION_RULE : '',
      DEBATE_STYLE,
      phase === 'closing' ? `Length limit: ${lengthCap(600)}.` : `Length limit: ${lengthCap(700)}.`,
    ].filter(Boolean).join('\n\n'),
  };
}

const LEDGER_SHAPE = `{
  "sides": {
    "pro": {"claim":"Pro's current core claim","reinforced":"Argument strengthened this round","broken":null},
    "con": {"claim":"Con's current core claim","reinforced":null,"broken":"Gap in reasoning exposed by the opponent"}
  },
  "crossExam": [{"asker":"pro","question":"Verbatim cross-examination question","answered":"direct"}],
  "intensity": "clashing",
  "action": "continue"
}`;

const LEDGER_RULES = [
  'For each side, record the strongest argument made so far, any argument newly added or strengthened this round, and any flaw exposed by the opponent. Use null when there is no reinforcement or flaw.',
  'In crossExam, list every question answered, dodged, or still pending this round. Quote each question verbatim; set asker to "pro" or "con". Use an empty array if no questions were asked.',
  'Judge answered by actual speaking order. Use "direct" if the first sentence answers directly. Use "dodged" if the speaker had a turn to answer but skipped it, hedged first, or evaded a clear answer. Use "pending" if the other side has not yet had a turn to reply (for example, questions asked by Con at the end of this round cannot be answered by Pro until the next round); pending does not count as evasion or a penalty.',
  'For intensity, evaluate only whether exchanges are still producing new arguments or rebuttals. Use "clashing" when new clash occurs, or "stalling" when both sides are only repeating old arguments. A side changing its stance does not count as progress, nor does convergence of stances count as stalling.',
  'Set action to "continue" when another rebuttal round is warranted, or "closing" when there is concrete reason to expect the next round would only repeat earlier points.',
].join('\n');

const JUDGE_RULE = 'Present both sides\' strongest arguments fairly. Evaluate argument quality solely from the speeches in this debate according to each side\'s assigned burden, stripping away the inherent difficulty of the side and rhetorical polish.';
const CROSS_EXAM_JUDGING = 'Check by speaking order whether a debater has had a turn to reply. If they had the opportunity and failed to give a clear answer in the first sentence of their reply, mark it as dodged. If their turn has not come yet, mark it as pending with no penalty.';

const ledgerTask = (round: number): SpeechPrompt => ({
  task: [
    `Write the judge's round-${round} ledger for the reader. Pro spoke first this round, and Con replied after reading Pro's speech.`,
    JUDGE_RULE,
    'Summarize each side\'s strongest current case, pinpoint where the real clash occurred this round, note which arguments were reinforced, and identify flaws exposed by the opponent. State clearly what substantive progress this round made; cover repeated points in a single line.',
    CROSS_EXAM_JUDGING,
    DEBATE_STYLE,
    `Length limit: ${lengthCap(500)}.`,
  ].join('\n\n'),
  record: `${LEDGER_SHAPE}\n${LEDGER_RULES}`,
});

const VERDICT: SpeechPrompt = {
  task: [
    `The debate is over; Con gave the first closing speech and Pro spoke last. Deliver your verdict. ${JUDGE_RULE}`,
    '1. In 2–3 sentences, present Pro\'s strongest case.',
    '2. In 2–3 sentences, present Con\'s strongest case.',
    `3. Explain which cross-examination questions hit critical points and name any that were dodged. ${CROSS_EXAM_JUDGING} Check how each side handled any previously pending questions in closing.`,
    '4. Accounting for the difficulty of each assigned side, state whose arguments were stronger and why; if close, explain how the difference stems from the sides themselves.',
    '5. Advise the reader on how to weigh both sides\' strongest reasons if making a decision based on this debate.',
    DEBATE_STYLE,
    `Length limit: ${lengthCap(800)}.`,
  ].join('\n'),
};

export const ld: FormatSpec = {
  brief(d, seat) {
    const resolution = `Resolution: ${d.topic}`;
    if (seat.role === 'judge') {
      return [
        'You are the judge of a one-on-one debate between two AI models. After each round you write a ledger for the reader, and after closing speeches you deliver the verdict.',
        JUDGE_RULE, CROSS_EXAM_JUDGING,
        SEAT_RULE, languageRule('topic'), '', resolution,
      ].join('\n');
    }
    const side = seat.role === 'pro' ? 'pro' : 'con';
    return [
      `You are in a one-on-one Lincoln-Douglas debate against another AI model, with a third model serving as judge. You represent ${SIDE_NAME[side]} throughout.`,
      DEBATER_DUTY[side], STANCE_RULES,
      SEAT_RULE, languageRule('topic'), '', resolution,
    ].join('\n');
  },
  plan(d): Step {
    const round = d.round;
    const phase = phaseOf(d, round);
    const order: Side[] = phase === 'closing' ? ['con', 'pro'] : ['pro', 'con'];
    for (const side of order) {
      if (!spoken(d, round, phase, side)) return speak({ seatId: side, round, phase, prompt: debaterTask(d, side, phase, round) });
    }
    if (phase === 'closing') {
      return spoken(d, round, 'conclusion') ? { kind: 'done' } : speak({ seatId: 'judge', round, phase: 'conclusion', prompt: VERDICT });
    }
    if (!spoken(d, round, 'ledger')) return speak({ seatId: 'judge', round, phase: 'ledger', prompt: ledgerTask(round) });
    return { kind: 'round-end' };
  },
  // The judge's notes are for the reader; debaters get only the questions still owed (see `debaterTask`).
  hears: (_d, seat, speech) => seat.role === 'judge' || (speech.phase !== 'ledger' && speech.phase !== 'conclusion'),
  autoAdvance(d) {
    if (councilSuggestsClosing(d)) d.closingRound = Math.min(d.round + 1, d.maxRounds);
  },
  conclude(d) {
    d.closingRound = Math.min(d.round + 1, d.maxRounds);
  },
};
