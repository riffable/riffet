import type { ToolGroupId } from '@contracts';
import { expect, it } from 'vitest';
import { toggleToolGroup } from './ToolsPicker';

const phones = [{ id: 'one', platform: 'android' }, { id: 'two', platform: 'android' }, { id: 'mac', platform: 'mac' }] as const;
const available = () => true;
const choose = (picked: ToolGroupId[], group: ToolGroupId, on = true) =>
  toggleToolGroup(picked, group, on, phones, 'delegate', available);

it('requires a separate launch grant and revokes it only for the affected device', () => {
  const other: ToolGroupId[] = ['device:two', 'share-screen:two', 'share-open:two'];
  const picked = choose(other, 'device:one');
  expect(choose(picked, 'share-open:one')).toEqual(picked);
  const screen = choose(picked, 'share-screen:one');
  expect(screen).toEqual([...picked, 'share-screen:one']);
  const both = choose(screen, 'share-open:one');
  expect(both).toEqual([...screen, 'share-open:one']);
  expect(choose(both, 'share-open:one', false)).toEqual(screen);
  expect(choose(both, 'share-screen:one', false)).toEqual(picked);
  expect(choose(both, 'device:one', false)).toEqual(other);
  expect(choose(choose(both, 'device:one', false), 'device:one')).toEqual(picked);
});

it('does not grant navigation in a remote, new or delegated session or on a non-Android device', () => {
  const screen: ToolGroupId[] = ['device:one', 'share-screen:one'];
  for (const access of [undefined, 'received'] as const) {
    expect(toggleToolGroup(screen, 'share-open:one', true, phones, access, available)).toEqual(screen);
  }
  expect(choose(['device:mac'], 'share-screen:mac')).toEqual(['device:mac']);
  expect(choose([], 'call-screen:one')).toEqual([]);
});
