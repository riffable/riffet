/** Reject group-wide targets and characters that can escape a Feishu mention attribute. */
export const isOpenId = (id: unknown): id is string => typeof id === 'string' && /^ou_[A-Za-z0-9]+$/.test(id);

export function mentionIds(ids: readonly string[] | undefined, botOpenId?: string): string[] {
  return [...new Set(ids?.filter(id => isOpenId(id) && id !== botOpenId))];
}

/** Leave the spelling readable without giving model or user text the ability to notify anyone. */
export const escapeMentionMarkup = (text: string): string =>
  text.replace(/(?:<|&(?:lt|#0*60|#x0*3c);)(?=\s*\/?at(?=[\s/>]))/gi, '＜');
