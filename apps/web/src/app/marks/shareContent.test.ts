import { describe, expect, it } from 'vitest';
import type { ShareSource } from './ShareImage';
import { exportContent, maskDraft, maskText, shareDraft } from './shareContent';

const roles = { user: 'Q', assistant: 'A' };

describe('image export privacy', () => {
  it('drops the original quote, hidden metadata and future message copies after a literal mask', () => {
    const sensitive = 'name.$1';
    const source: ShareSource = {
      kind: 'span', text: sensitive, at: '1', title: sensitive, note: sensitive, projectName: sensitive,
      answer: { markdown: '**' + sensitive + '**', quote: { exact: sensitive, prefix: '', suffix: '' } },
      turn: async () => ({ prompt: sensitive, model: sensitive }),
      messages: () => [
        { role: 'assistant', at: '1', text: '**' + sensitive + '**' },
        { role: 'user', at: '2', text: sensitive },
      ],
    };
    const draft = shareDraft(source, sensitive);
    draft.turn = { prompt: sensitive, model: sensitive };
    draft.signature = sensitive;
    const masked = maskDraft(draft, new Set(), sensitive);
    const result = exportContent(source, masked, roles);
    expect(result.agent).toBe('████');
    expect(result.source.answer).toBeUndefined();
    expect(result.source.turn).toBeUndefined();
    expect(result.source.messages).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain(sensitive);
    masked.rows[1].selected = true;
    expect(exportContent(source, masked, roles).source.text).not.toContain(sensitive);
    expect(draft.rows[1].text).toBe(sensitive);
  });

  it('keeps a prompt as plain user text when the original reply is deselected', () => {
    const prompt = { role: 'user' as const, at: '1', text: '![example](https://example.test/screenshot)' };
    const source: ShareSource = { title: '', text: 'ok', kind: 'message', at: '2', messages: () => [prompt] };
    const draft = shareDraft(source);
    draft.rows[0].selected = true;
    draft.rows[draft.origin].selected = false;
    const result = exportContent(source, draft, roles);
    expect(result.messages?.[0]).toMatchObject({ role: 'user', text: prompt.text });
  });

  it('preserves remote resources when only local paths are masked', () => {
    const remote = 'https://example.test/guide ![public](https://example.test/home/img.png)';
    expect(maskText(remote + ' /home/name/code C:\\Users\\name', new Set(['path']))).toBe(remote + ' ████ ████');
  });

  it('applies the server outbound rules to the visible document without removing ordinary text', () => {
    const token = 'ghp_' + 'a1B2'.repeat(9);
    const document = 'intro\n\n[repo](https://example.test/?token=' + token + ')\n\n' + token + '\n\nend';
    const result = maskText(document, new Set(['credential']));
    expect(result).not.toMatch(/ghp_|example\.test/);
    expect(result).toContain('intro');
    expect(result).toContain('end');
  });

  it('removes live resources behind a masked Markdown label and hides embedded images and references', () => {
    const markdown = '[hidden](https://example.test/link) ![hidden](image.png) ![public][ref]\n\n[ref]: ref.png';
    const literal = maskText(markdown, new Set(), 'hidden');
    expect(literal).not.toMatch(/example\.test|image\.png/);
    expect(literal).toContain('ref.png');
    expect(maskText(markdown, new Set(['image']))).not.toMatch(/image\.png|ref\.png/);
    expect(maskText(markdown, new Set(['link', 'image']))).not.toMatch(/example\.test|image\.png|ref\.png/);
  });
});
