const number = value => Number.isSafeInteger(value) && value >= 0;
export const displayTextIsValid = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 160
  && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value);

const styles = new Map([['neutral', 37], ['attention', 33], ['warning', 31]]);
const fields = new Set(['text', 'minTokens', 'maxTokensExclusive', 'atOrAfter', 'before']);

export const paint = (text, style) => styles.has(style) ? `\u001b[${styles.get(style)}m${text}\u001b[39m` : text;

function validCase(rule) {
  return rule && typeof rule === 'object' && !Array.isArray(rule)
    && Object.keys(rule).every(key => fields.has(key))
    && displayTextIsValid(rule.text)
    && ['minTokens', 'maxTokensExclusive', 'atOrAfter', 'before'].every(key =>
      !Object.hasOwn(rule, key) || number(rule[key]))
    && (rule.maxTokensExclusive === undefined || (rule.minTokens ?? 0) < rule.maxTokensExclusive)
    && (rule.before === undefined || (rule.atOrAfter ?? 0) < rule.before);
}

export function validPresentation(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !Object.keys(value).every(key => ['cases', 'requireUsage', 'style'].includes(key))) return false;
  if (Object.hasOwn(value, 'style') && !styles.has(value.style)) return false;
  if (!Object.hasOwn(value, 'cases')) return !Object.hasOwn(value, 'requireUsage') && styles.has(value.style);
  return (!Object.hasOwn(value, 'requireUsage') || typeof value.requireUsage === 'boolean')
    && Array.isArray(value.cases) && value.cases.length >= 1 && value.cases.length <= 32
    && Array.from(value.cases).every(validCase);
}

export function contributionText({ text, presentation }, { tokens, now }) {
  const known = number(tokens);
  const match = presentation?.cases?.find(rule =>
    (!(presentation.requireUsage || rule.minTokens !== undefined || rule.maxTokensExclusive !== undefined) || known)
    && (rule.minTokens === undefined || tokens >= rule.minTokens)
    && (rule.maxTokensExclusive === undefined || tokens < rule.maxTokensExclusive)
    && (rule.atOrAfter === undefined || now >= rule.atOrAfter)
    && (rule.before === undefined || now < rule.before));
  const label = match?.text ?? text;
  return label && paint(label, presentation?.style);
}
