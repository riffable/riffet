import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { expect, it } from 'vitest';
import { remarkMentions } from './remarkMentions';

const render = (children: string) => renderToStaticMarkup(createElement(ReactMarkdown, { children, remarkPlugins: [remarkMentions] }));

it('highlights literal member mentions without making them links', () => {
  const html = render('请@[小王](mention:u_A-1)，找@[李](mention:123) [文档](https://example.com)');
  expect(html.match(/class="md-mention"/g)).toHaveLength(2);
  expect(html.replace(/<[^>]+>/g, '')).toContain('请@小王，找@李 文档');
  expect(html.match(/href="[^"]*"/g)).toEqual(['href="https://example.com"']);
});

it('leaves escaped and invalid mentions readable and code untouched', () => {
  const html = render('\\@[转义](mention:user) @[错](mention:a!) [无](mention:abc) `@[示例](mention:id)`');
  expect(html).not.toMatch(/md-mention|href=/);
  expect(html.replace(/<[^>]+>/g, '')).toContain('@转义 @错 无 @[示例](mention:id)');
});
