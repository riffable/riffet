import type { CouncilDiscussion } from '../../../../../packages/contracts/src/index.js';
import { languageRule, latestDirective, lengthCap, NAME_RULE, recordSeatIds, SEAT_RULE, seatsOf, speak, speaker, spoken, type FormatSpec, type SpeechPrompt, type Step } from './shared.js';

/**
 * Prism: the participants answer independently (round 1), the observer probes where they really
 * disagree, each answers the probe aimed at it (round 2), the observer concludes. The differences
 * between models are used for collision, not for dividing the work.
 */

const EXPLORE: SpeechPrompt = {
  task: `Answer the question independently with your genuine judgment. Take a clear stance rather than hedging across all options. You may also point out flaws in the question itself. Length limit: ${lengthCap(600)}.`,
};

const PROBE_SHAPE = '{"contradictions":[{"title":"Short title","seats":["p1","p2"],"question":"A question the involved participants cannot dodge"}],"gaps":["One constraint or risk nobody mentioned"]}';

const probeTask = (d: CouncilDiscussion): SpeechPrompt => ({
  task: `Identify the substantive disagreements across the answers — conflicting premises, different meanings given to the same term, surface-level agreement, and shared blind spots. Write a brief analysis for the reader, ${lengthCap(350)}.`,
  record: `${PROBE_SHAPE}\n${recordSeatIds(d, 'participant')}\nList at most four contradictions, with the sharpest one first.`,
});

function deepenTask(d: CouncilDiscussion, seatId: string): SpeechPrompt {
  const probe = latestDirective(d, 'probe', 'probe');
  const mine = probe?.contradictions.filter(c => c.seats.includes(seatId)) ?? [];
  const questions = mine.length ? mine : probe?.contradictions ?? [];
  return {
    task: [
      questions.length ? `${mine.length ? 'Observer probes aimed at you' : 'Observer probes'}:\n${questions.map(c => `- ${c.title}: ${c.question}`).join('\n')}\n` : '',
      `Answer the observer's probes directly. If other answers persuaded you, state clearly how your position changed; if you stand by your original judgment, explain why. Length limit: ${lengthCap(500)}.`,
    ].filter(Boolean).join('\n'),
  };
}

const CONCLUSION: SpeechPrompt = {
  task: [
    'Synthesizing the whole discussion, answer the reader\'s question directly.',
    'If the models converged, state the answer and the conditions under which it holds. If disagreements remain, break down each disagreement, its root cause, and state your own leaning clearly.',
    `Length limit: ${lengthCap(700)}.`,
  ].join('\n'),
};

export const prism: FormatSpec = {
  brief(d, seat) {
    if (seat.role === 'observer') {
      return [
        `You are the observer in a multi-perspective discussion. After ${seatsOf(d, 'participant').length} AI models independently answer the same question, identify the substantive disagreements and pose probes; after reading their responses, deliver a conclusion for the reader.`,
        SEAT_RULE, NAME_RULE, languageRule('topic'), '', `Question: ${d.topic}`,
      ].join('\n');
    }
    return [
      `You are ${speaker(d, seat.id)}, answering a question alongside other AI models. Answer independently first; the observer will then probe disagreements across the responses.`,
      SEAT_RULE, NAME_RULE, languageRule('topic'), '', `Question: ${d.topic}`,
    ].join('\n');
  },
  // A participant's first answer is its own: the others' come with the probe.
  hears: (d, seat) => seat.role !== 'participant' || d.round > 1,
  plan(d): Step {
    const observer = seatsOf(d, 'observer')[0]!.id;
    const participants = seatsOf(d, 'participant');
    const conclusion = () => spoken(d, d.round, 'conclusion') ? { kind: 'done' as const } : speak({ seatId: observer, round: d.round, phase: 'conclusion', prompt: CONCLUSION });
    if (d.round === 1) {
      const missing = participants.filter(s => !spoken(d, 1, 'explore', s.id));
      if (missing.length) return speak(...missing.map(s => ({ seatId: s.id, round: 1, phase: 'explore' as const, prompt: EXPLORE })));
      if (!spoken(d, 1, 'probe')) return speak({ seatId: observer, round: 1, phase: 'probe', prompt: probeTask(d) });
      return { kind: 'round-end' };
    }
    if (d.concluding) return conclusion();
    const missing = participants.filter(s => !spoken(d, 2, 'deepen', s.id));
    if (missing.length) return speak(...missing.map(s => ({ seatId: s.id, round: 2, phase: 'deepen' as const, prompt: deepenTask(d, s.id) })));
    return conclusion();
  },
  conclude(d) {
    d.concluding = true;
  },
};
