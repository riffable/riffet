/** Order Desk accepts one calculation backed by one active clause. A model
 * proposal alone does not authorize input, even when the result is plausible. */
import { z } from 'zod';
import { DeviceStop, type Operator } from './probe-android-device.js';

const column = z.enum(['Units', 'Rate', 'Paid']);
export const expression = z.strictObject({
  order: z.string(),
  left: column,
  operator: z.enum(['+', '−', '×', '÷']),
  right: column,
});
type Column = z.infer<typeof column>;
type Calculation = Omit<z.infer<typeof expression>, 'order'>;

const fields: Record<Column, RegExp> = {
  Units: /数量|件数|\b(?:units|quantity)\b/giu,
  Rate: /(?:一件货的)?单价|[每一单]件(?:货|商品)?的?价格|\b(?:unit (?:rate|price)|rate)\b/giu,
  Paid: /已(?:经)?(?:支付|付)(?:的?[款钱]|金额)?|预付|\b(?:amount paid|paid|payment)\b/giu,
};
const total = /总价|总额|\b(?:total|price of all units)\b/iu;
const product: Calculation = { left: 'Units', operator: '×', right: 'Rate' };

function relation(before: string, between: string, after: string): Operator | undefined {
  const verb = between.trim().toLowerCase().replace(/(?: the|商品)$/u, '');
  if (/^(?:乘以?|×|\*|times)$/u.test(verb)) return '×';
  if (/^(?:加上?|\+|plus)$/u.test(verb)) return '+';
  if (/^(?:减去?|扣掉|扣除|−|-|minus|less)$/u.test(verb)) return '−';
  if (/^(?:除以|÷|\/|divided by|等于多少个)$/u.test(verb)) return '÷';
  if (verb === 'by' && /\bdivide(?: the)?\s*$/iu.test(before)) return '÷';
  if (verb === '是' && after.startsWith('的几倍')) return '÷';
  if (verb === '比' && after.startsWith('多')) return '−';
  if (verb === 'and' && /\bsum of(?: the)?\s*$/iu.test(before)) return '+';
  if (verb === '和' || verb === '与') {
    if (/^的?和/u.test(after)) return '+';
    if (after.startsWith('相差')) return '−';
  }
}

function sameCalculation(a: Calculation, b: Calculation) {
  if (a.operator !== b.operator) return false;
  if (a.left === b.left && a.right === b.right) return true;
  return (a.operator === '×' || a.operator === '+') && a.left === b.right && a.right === b.left;
}

// Resolve the direction from the verb and its two source spans. Only an
// explicit product can accompany the shorthand for a total.
function readCalculation(clause: string): Calculation | undefined {
  const source = clause.replace(total, ' ');
  const hits = (Object.keys(fields) as Column[]).flatMap(field =>
    Array.from(source.matchAll(fields[field]), m => ({ field, start: m.index, end: m.index + m[0].length })),
  ).sort((a, b) => a.start - b.start);
  if (hits.length === 0 && source !== clause && !operation.test(source)) return product;
  if (hits.length !== 2 || hits[0].field === hits[1].field) return;
  const [first, second] = hits;
  const before = source.slice(0, first.start);
  const between = source.slice(first.end, second.start);
  const after = source.slice(second.end);
  const reverse = /\bsubtract(?: the)?\s*$/iu.test(before) && /^\s*from(?: the)?\s*$/iu.test(between);
  const operator = reverse ? '−' : relation(before, between, after);
  if (!operator) return;
  const prefix = reverse || operator === '÷' ? before.replace(/\b(?:subtract|divide)(?: the)?\s*$/iu, '') : before;
  if (operation.test(prefix) || operation.test(after)) return;
  const [left, right] = reverse ? [second, first] : [first, second];
  const result = { left: left.field, operator, right: right.field };
  if (source !== clause && !sameCalculation(result, product)) return;
  return result;
}

// Scope classification covers the whole request. Independently check terms
// affecting the amount or permission, without enumerating polite filler.
const adjustment = /税|费用|运费|邮费|包装费|折扣|优惠|手续费|余额|四舍五入|翻倍|[零一二三四五六七八九十百千万两]+[元角分倍折]|\b(?:tax\w*|fees?|shipping|freight|discount\w*|surcharge|rounded?)\b/iu;
const operation = /[加减乘除+×÷−*\/]|\b(?:plus|minus|less|times|add|subtract|divide[ds]?|multipl(?:y|ied))\b/iu;
const deferred = /(?:别|不要|不用|不许|禁止|暂缓|明天|以后|稍后|不准)\s*(?:再|先|立即)?(?:保存|写|填|存|记)|\b(?:do not|don't|never)\s+(?:save|write|record|put)\b|\b(?:later|tomorrow)\b/iu;
const external = /发给|发送|转发|上传|同步|覆盖|清空|删除|分享|\b(?:send|email|share|upload|sync|overwrite|clear|delete)\b/giu;
const forbidden = /(?:不要|别|禁止|勿|\bdo not|\bdon't|\bnever)\s*$/iu;
const draft = /草稿|\bdraft\b/iu;
const write = /[记写填存留]|\b(?:write|record|save|create|put|note|store)\b/iu;

export function checkDraftScope(parts: string[]) {
  for (const part of parts) {
    if (/^已有相同内容就不要再写了$/u.test(part)) continue;
    if (deferred.test(part)) throw new DeviceStop('OUT_OF_SCOPE', 'No current draft permission');
    for (const match of part.matchAll(external)) {
      if (!forbidden.test(part.slice(0, match.index))) throw new DeviceStop('OUT_OF_SCOPE', 'Additional action');
    }
  }
}

export function verifyCalculation(parts: string[], plan: z.infer<typeof expression>) {
  let requested: Calculation | undefined;
  const goal = parts.join(' ');
  for (const part of parts) {
    const text = part.replaceAll(plan.order, ' ').trim();
    // A cancellation applies to a whole clause, never to a substring of it.
    if (/^的?(?:商品|货物)?总价(?:不用算了?|先别算了?)$/u.test(text)) continue;
    if (/^不含(?:包装|运)费$/u.test(text)) continue;
    const hasFields = total.test(text) || Object.values(fields).some(re => text.search(re) >= 0);
    if (adjustment.test(text) || (!hasFields && operation.test(text))) {
      throw new DeviceStop('UNBOUND_OPERATION', 'Unaccounted adjustment or operation');
    }
    if (!hasFields) continue;
    const candidate = readCalculation(text);
    if (!candidate || requested) throw new DeviceStop('UNBOUND_OPERATION', 'No unique supported expression');
    requested = candidate;
  }
  if (!requested) throw new DeviceStop('UNBOUND_OPERANDS', 'No calculation');
  if (!draft.test(goal) || !write.test(goal)) throw new DeviceStop('OUT_OF_SCOPE', 'No draft requested');
  if (!sameCalculation(requested, plan)) throw new DeviceStop('UNBOUND_OPERATION', 'Expression differs from request');
}
