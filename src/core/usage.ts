import type { TokenUsage, UsageSnapshot } from './types.js';

export const numeric = (value: unknown): number | undefined => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
export function sumUsage(items: (TokenUsage | undefined)[]): TokenUsage | undefined {
  const result: TokenUsage = {};
  for (const item of items) for (const key of Object.keys(item ?? {}) as (keyof TokenUsage)[]) {
    const value = numeric(item?.[key]); if (value !== undefined) result[key] = (result[key] ?? 0) + value;
  }
  return Object.keys(result).length ? result : undefined;
}
export function subtractUsage(total?: TokenUsage, baseline?: TokenUsage): TokenUsage | undefined {
  if (!total || !baseline) return undefined;
  const result: TokenUsage = {};
  for (const key of Object.keys(total) as (keyof TokenUsage)[]) {
    const a = numeric(total[key]), b = numeric(baseline[key]);
    if (a !== undefined && b !== undefined && a >= b) result[key] = a - b;
  }
  return Object.keys(result).length ? result : undefined;
}
export function mergeUsage(previous: UsageSnapshot | undefined, next: UsageSnapshot): UsageSnapshot {
  return {...previous, ...Object.fromEntries(Object.entries(next).filter(([, value]) => value !== undefined)), observedAt: next.observedAt};
}
