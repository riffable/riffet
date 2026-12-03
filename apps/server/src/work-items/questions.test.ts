import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { SessionQuestions } from './questions.js';

function setup(fail?: () => boolean) {
  const sent: Array<{ sessionId: string; text: string; commandId: string }> = [];
  let clock = 1_000;
  const questions: SessionQuestions = new SessionQuestions({
    db: new DatabaseSync(':memory:'),
    format: (question, answer) => `${question.text} -> ${answer}`,
    // The message starts a run while it is sent, as orchestration does, and that run is noted like any other.
    send: (sessionId, text, commandId) => {
      if (fail?.()) throw new Error('busy');
      sent.push({ sessionId, text, commandId });
      questions.noteMessage(sessionId, commandId, clock++);
    },
    now: () => clock++,
  });
  return { questions, sent };
}

describe('SessionQuestions', () => {
  it('sends an answer once per command and refuses a second answer', async () => {
    let failing = true;
    const { questions, sent } = setup(() => failing);
    const asked = questions.ask('s1', 'Which one?', ['A', 'B']);
    await expect(questions.answer(asked.id, 'A', 'c1')).rejects.toThrow('busy');
    expect(questions.isOpen('s1')).toBe(true);
    failing = false;
    await questions.answer(asked.id, 'A', 'c1');
    await questions.answer(asked.id, 'A', 'c1');
    expect(sent).toEqual([{ sessionId: 's1', text: 'Which one? -> A', commandId: 'c1' }]);
    expect(questions.isOpen('s1')).toBe(false);
    await expect(questions.answer(asked.id, 'B', 'c2')).rejects.toMatchObject({ statusCode: 404 });
  });

  it('keeps one open question per conversation and withdraws it when another message moves the conversation on', async () => {
    const { questions } = setup();
    const first = questions.ask('s1', 'First?', undefined);
    const second = questions.ask('s1', 'Second?', undefined);
    expect(questions.list().map(question => question.id)).toEqual([second.id]);
    await expect(questions.answer(first.id, 'x', 'c0')).rejects.toMatchObject({ statusCode: 404 });
    questions.noteMessage('s1', 'typed', Date.parse(second.at) - 1);
    expect(questions.isOpen('s1')).toBe(true);
    questions.noteMessage('s1', 'typed', Date.parse(second.at) + 1);
    expect(questions.isOpen('s1')).toBe(false);
  });
});
