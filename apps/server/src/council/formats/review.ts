import type { CouncilDiscussion, CouncilReviewTask } from '../../../../../packages/contracts/src/index.js';
import { languageRule, lengthCap, SEAT_RULE, seatsOf, speak, spoken, type FormatSpec, type SpeechPrompt, type Step } from './shared.js';

/**
 * Review: each reviewer reads the document from its own angle and proposes paragraph edits
 * (round 1); the reader accepts some; the editor merges the accepted ones into a revised document.
 */

export const REVIEW_TASKS: readonly CouncilReviewTask[] = ['correct', 'augment', 'diagnose', 'restructure'];

const FOCUS: Record<CouncilReviewTask, string> = {
  correct: 'You are responsible for correctness. Check for factual errors, logical contradictions, missed edge cases, and statements that cannot be executed as written.',
  augment: 'You are responsible for completeness. Identify unstated assumptions, missing branches or states, and omitted error handling or permission requirements.',
  diagnose: 'You are responsible for risk review. Check security, performance, and compatibility risks, and point out implicit assumptions and missing context readers need to decide.',
  restructure: 'You are responsible for structure. Check paragraph ordering, and point out which background should move earlier and which paragraphs mix distinct topics.',
};

function numbered(d: CouncilDiscussion): string {
  return `${d.document?.title ? `Document: ${d.document.title}\n\n` : ''}${(d.document?.paragraphs ?? []).map(p => `[${p.id}] ${p.text}`).join('\n\n')}`;
}

const EDITS_SHAPE = '{"edits":[{"para":"P3","title":"Summary of edit","before":"Verbatim excerpt from the paragraph","after":"Full replacement text"}]}';

const REVIEW: SpeechPrompt = {
  task: `From your review angle, explain the most important issues to the reader. Keep your review comments to ${lengthCap(300)}.`,
  record: `${EDITS_SHAPE}\nPropose 1–4 edits, ordered by importance. "before" must match the paragraph text verbatim. To append at the end of a paragraph, put its final sentence in "before" and that sentence plus the appended text in "after".`,
};

function mergeTask(d: CouncilDiscussion): SpeechPrompt {
  const accepted = new Set(d.accepted ?? []);
  const edits = d.speeches.flatMap(s => s.directive?.kind === 'edits' ? s.directive.edits : []).filter(e => accepted.has(e.id));
  const changes = edits.map(edit => {
    const change = edit.before ? `Original: ${edit.before}\n  Replace with: ${edit.after}` : `Append at end of paragraph: ${edit.after}`;
    return `- [${edit.para}] ${edit.title}\n  ${change}`;
  });
  return {
    task: [
      'The reader accepted the following edits:',
      ...changes,
      '',
      'Apply the accepted edits to the original document and leave everything else unchanged. Output the complete revised document in Markdown, removing the review paragraph tags and adding no extra commentary.',
    ].join('\n'),
  };
}

export const review: FormatSpec = {
  brief(d, seat) {
    const lead = seat.role === 'editor'
      ? 'You are responsible for revising the document. Other models will first propose edits; once the reader chooses which to accept, you merge the accepted edits into a complete revised document.'
      : `${FOCUS[seat.task ?? 'correct']} Review strictly from this angle. Markers like [P1], [P2] are paragraph IDs.`;
    return [lead, SEAT_RULE, languageRule('document'), '', numbered(d)].join('\n');
  },
  // Reviews are independent, and the editor works from the accepted edits alone.
  hears: () => false,
  plan(d): Step {
    if (d.round === 1) {
      const missing = seatsOf(d, 'reviewer').filter(s => !spoken(d, 1, 'review', s.id));
      if (missing.length) return speak(...missing.map(s => ({ seatId: s.id, round: 1, phase: 'review' as const, prompt: REVIEW })));
      return { kind: 'round-end' };
    }
    if (spoken(d, 2, 'conclusion') || !(d.accepted ?? []).length) return { kind: 'done' };
    return speak({ seatId: seatsOf(d, 'editor')[0]!.id, round: 2, phase: 'conclusion', prompt: mergeTask(d) });
  },
  autoAdvance(d) {
    if (d.accepted?.length) return;
    d.accepted = d.speeches.flatMap(s => s.directive?.kind === 'edits' ? s.directive.edits.map(e => e.id) : []);
  },
  conclude() {},
};
