import type { Root, RootContent } from 'mdast';

/** Display-only fallback for the prose engine's mention runs. Never hand a mention to a link renderer. */
export function remarkMentions() {
  return (tree: Root, file: { value: unknown }) => {
    const source = String(file.value);
    if (!/mention:/i.test(source)) return;
    const text = (node: RootContent): string => 'value' in node ? node.value : 'children' in node ? node.children.map(text).join('') : '';
    const visit = (children: RootContent[]) => {
      for (const [index, node] of children.entries()) {
        if (node.type === 'link' && /^mention:/i.test(node.url)) {
          const previous = children[index - 1];
          const label = text(node);
          const start = node.position?.start.offset;
          let before = (start ?? 0) - 2;
          while (source[before] === '\\') before--;
          if (previous?.type === 'text' && previous.value.endsWith('@') && start && label.trim() &&
              /^mention:[A-Za-z0-9_-]{1,64}$/.test(node.url) && source[start - 2] !== '!' && (start - 2 - before) % 2 === 0 &&
              source.slice(start - 1, node.position?.end.offset) === `@[${label}](${node.url})`) {
            previous.value = previous.value.slice(0, -1);
            children[index] = { type: 'text', value: '@' + label, data: { hName: 'span', hProperties: { className: ['md-mention'] } } };
          } else children[index] = { type: 'text', value: label };
        } else if ('children' in node) visit(node.children);
      }
    };
    visit(tree.children);
  };
}
