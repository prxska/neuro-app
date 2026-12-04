import type { SummaryRequestItem } from './remoteAi';

export const SUMMARY_CONTRACT = 'neuroflex-rounds-v1';

export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b))
      .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

export interface PrecomputedRound {
  contractVersion: string;
  modelRevision: string;
  input: SummaryRequestItem;
  summary: string;
  source: 'model_verified_template' | 'deterministic_fallback';
}

export function readPrecomputedRound(
  value: unknown, input: SummaryRequestItem, modelRevision: string | undefined,
): PrecomputedRound | null {
  if (!modelRevision || !value || typeof value !== 'object') return null;
  const stored = value as Partial<PrecomputedRound>;
  if (
    stored.contractVersion !== SUMMARY_CONTRACT || stored.modelRevision !== modelRevision ||
    typeof stored.summary !== 'string' || !stored.summary ||
    (stored.source !== 'model_verified_template' && stored.source !== 'deterministic_fallback') ||
    canonicalJson(stored.input) !== canonicalJson(input)
  ) return null;
  return stored as PrecomputedRound;
}
