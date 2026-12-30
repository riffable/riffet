import { describe, expect, it } from 'vitest';
import { classifyFileCard, fileExtension, splitFilenameForDisplay } from './AttachmentFileCard';

describe('AttachmentFileCard helpers', () => {
  it('classifies the eight non-image file categories by extension and MIME type', () => {
    expect(classifyFileCard('spec.pdf')).toBe('pdf');
    expect(classifyFileCard('notes.md')).toBe('doc');
    expect(classifyFileCard('Timeline.tsx')).toBe('code');
    expect(classifyFileCard('metrics.csv')).toBe('sheet');
    expect(classifyFileCard('release.tar.gz')).toBe('archive');
    expect(classifyFileCard('voice.m4a')).toBe('audio');
    expect(classifyFileCard('demo.mp4')).toBe('video');
    expect(classifyFileCard('data.bin', 'application/octet-stream')).toBe('generic');
    expect(classifyFileCard('report', 'application/pdf')).toBe('pdf');
    expect(classifyFileCard('payload', 'application/json')).toBe('code');
  });

  it('splits filename stem and extension so truncation always keeps the extension visible', () => {
    expect(splitFilenameForDisplay('architecture-specification-final-v2.pdf')).toEqual({
      stem: 'architecture-specification-final-v2',
      ext: '.pdf',
    });
    expect(splitFilenameForDisplay('README')).toEqual({ stem: 'README', ext: '' });
    expect(splitFilenameForDisplay('.gitignore')).toEqual({ stem: '.gitignore', ext: '' });
    expect(fileExtension('path/to/File.DOCX')).toBe('docx');
  });
});
