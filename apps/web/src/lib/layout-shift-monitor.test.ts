import { describe, expect, it } from 'vitest';
import { isCrossRegionTranscriptShift } from './layout-shift-monitor';

describe('isCrossRegionTranscriptShift', () => {
  it('flags vertical transcript row shifts triggered by outside control-plane input when that scroller size is unchanged', () => {
    expect(isCrossRegionTranscriptShift({
      inputInsideTranscript: false,
      sources: [{ insideTranscript: true, scrollerResized: false, previousY: 801, currentY: 805 }],
    })).toBe(true);
  });

  it('ignores shifts when input happened inside the transcript, when the shifted scroller resized, or with no vertical row shift', () => {
    expect(isCrossRegionTranscriptShift({
      inputInsideTranscript: true,
      sources: [{ insideTranscript: true, scrollerResized: false, previousY: 801, currentY: 805 }],
    })).toBe(false);

    expect(isCrossRegionTranscriptShift({
      inputInsideTranscript: false,
      sources: [{ insideTranscript: true, scrollerResized: true, previousY: 801, currentY: 805 }],
    })).toBe(false);

    expect(isCrossRegionTranscriptShift({
      inputInsideTranscript: false,
      sources: [
        { insideTranscript: false, scrollerResized: false, previousY: 801, currentY: 805 },
        { insideTranscript: true, scrollerResized: false, previousY: 801, currentY: 801.4 },
      ],
    })).toBe(false);
  });
});
