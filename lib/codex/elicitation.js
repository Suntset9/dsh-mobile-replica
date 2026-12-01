import { HttpError } from '../store.js';

const fail = () => {
  throw new HttpError(400, '表单值与 Codex 当前要求不一致');
};
export function elicitation(p) {
  const title = String(p.message || p.description || '工具请求输入').slice(0, 2400);
  const desktop = { title, server: p.serverName, desktop: true };
  const schema = p.requestedSchema;
  if (
    !['form', 'openai/form', 'openaiForm'].includes(p.mode) ||
    schema?.type !== 'object' ||
    !schema.properties
  )
    return desktop;
  const entries = Object.entries(schema.properties);
  if (entries.length > 48) return desktop;
  const fields = [];
  for (const [key, value] of entries) {
    if (
      !value ||
      !['string', 'integer', 'number', 'boolean', 'array'].includes(value.type) ||
      ['__proto__', 'constructor', 'prototype'].includes(key) ||
      value.format === 'password' ||
      value.writeOnly ||
      ['pattern', 'allOf', 'not', '$ref', 'exclusiveMinimum', 'exclusiveMaximum', 'multipleOf'].some(
        (k) => Object.hasOwn(value, k),
      )
    )
      return desktop;
    const schema = value.type === 'array' ? value.items : value;
    const options =
      schema?.enum?.map((v, i) => ({ value: v, label: value.enumNames?.[i] || v })) ??
      (schema?.oneOf || schema?.anyOf)?.map((o) => ({ value: o.const, label: o.title || o.const }));
    if (
      (value.type === 'array' && !options) ||
      options?.some((o) => typeof o.value !== 'string') ||
      options?.length > 200
    )
      return desktop;
    fields.push({
      key,
      label: String(value.title || key),
      description: String(value.description || ''),
      type: value.type,
      format: value.format,
      required: (p.requestedSchema.required || []).includes(key),
      options,
      default: value.default,
      min: value.minimum,
      max: value.maximum,
      minLength: value.minLength,
      maxLength: value.maxLength,
      minItems: value.minItems,
      maxItems: value.maxItems,
    });
  }
  return { title, server: p.serverName, fields };
}
export function elicitationResponse(form, a) {
  if ((form.desktop && a?.action === 'accept') || !['accept', 'decline', 'cancel'].includes(a?.action))
    return fail();
  if (a.action !== 'accept') return { action: a.action, content: null, _meta: null };
  if (!a.content || typeof a.content !== 'object' || Array.isArray(a.content)) return fail();
  if (Object.keys(a.content).some((k) => !form.fields.some((f) => f.key === k))) return fail();
  const values = [];
  for (const f of form.fields) {
    if (!Object.hasOwn(a.content, f.key)) {
      if (f.required) return fail();
      continue;
    }
    const v = a.content[f.key],
      numeric = f.type === 'number' || f.type === 'integer';
    if (
      numeric &&
      (!Number.isFinite(v) ||
        (f.type === 'integer' && !Number.isSafeInteger(v)) ||
        v < f.min ||
        v > f.max)
    )
      return fail();
    if (f.type === 'boolean' && typeof v !== 'boolean') return fail();
    if (
      f.type === 'string' &&
      (typeof v !== 'string' ||
        [...v].length < (f.minLength ?? 0) ||
        [...v].length > Math.min(f.maxLength ?? 12000, 12000))
    )
      return fail();
    if (
      f.type === 'string' &&
      v &&
      ((f.format === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v)) ||
        (f.format === 'date' && (!/^\d{4}-\d{2}-\d{2}$/.test(v) || !Number.isFinite(Date.parse(v)))) ||
        (f.format === 'date-time' && !Number.isFinite(Date.parse(v))) ||
        (f.format === 'uri' && !URL.canParse(v)))
    )
      return fail();
    if (
      f.type === 'array' &&
      (!Array.isArray(v) ||
        v.length < (f.minItems ?? 0) ||
        v.length > (f.maxItems ?? 200) ||
        new Set(v).size !== v.length)
    )
      return fail();
    if (f.options && (f.type === 'array' ? v : [v]).some((x) => !f.options.some((o) => o.value === x)))
      return fail();
    values.push([f.key, v]);
  }
  return { action: 'accept', content: Object.fromEntries(values), _meta: null };
}
