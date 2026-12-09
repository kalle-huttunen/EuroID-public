/**
 * Pure merge-order and source-key helpers for ReconciliationService.
 * Resolves the primary HR source, sorts remaining sources by connector/config priority,
 * and collects granular profile + customAttributes.<key> paths from sources.
 */
import type { LinkedAccount } from './schemas/identity.schema';

const CUSTOM = 'customAttributes.';

/** Collect every profile key and customAttributes.<key> path carried across `sources`. */
export function collectSourceKeys(sources: LinkedAccount[]): string[] {
  const collected = new Set<string>();
  for (const s of sources) {
    const raw = s.rawData || {};
    for (const [k, v] of Object.entries(raw)) {
      if (k === 'customAttributes' && typeof v === 'object' && v !== null && !Array.isArray(v)) {
        for (const customKey of Object.keys(v as Record<string, unknown>)) {
          collected.add(`${CUSTOM}${customKey}`);
        }
      } else {
        collected.add(k);
      }
    }
  }
  return [...collected].sort();
}

/**
 * Resolve the primary HR source: one whose record declares the primary contract
 * (contractType), else one whose connector is tagged PRIMARY, else one with the primary-hr role,
 * else any HR source. Several at that level are ordered by configured source priority.
 */
export function resolvePrimaryHrSource(
  sources: LinkedAccount[],
  connectorPriorityMap?: Map<string, { priority: number; contractTag?: string }>,
  hrSourceTags: string[] = [],
  sourcePriorityOrder: string[] = [],
): LinkedAccount | undefined {
  const hrSources = sources.filter(
    (s) =>
      hrSourceTags.some((hr) => s.sourceName.toLowerCase().includes(hr)) ||
      s.sourceRole === 'primary-hr' ||
      s.sourceRole === 'secondary-hr',
  );
  const levels = [
    hrSources.filter((s) => s.contractType === 'primary'),
    hrSources.filter(
      (s) => connectorPriorityMap?.get(s.sourceName.toLowerCase())?.contractTag === 'PRIMARY',
    ),
    hrSources.filter((s) => s.sourceRole === 'primary-hr'),
    hrSources,
  ];
  const candidates = levels.find((level) => level.length > 0) ?? [];
  const orderOf = (s: LinkedAccount): number => {
    const index = sourcePriorityOrder.indexOf(s.sourceName.toLowerCase());
    return index === -1 ? 999 : index;
  };
  const priorityOf = (s: LinkedAccount): number =>
    connectorPriorityMap?.get(s.sourceName.toLowerCase())?.priority ?? orderOf(s);
  return [...candidates].sort(
    (a, b) =>
      priorityOf(a) - priorityOf(b) ||
      orderOf(a) - orderOf(b) ||
      a.sourceName.localeCompare(b.sourceName),
  )[0];
}

/** Merge order: primary HR contract first, then others by ingestPriority or sourcePriorityOrder. */
export function getSourceMergeOrder(
  sources: LinkedAccount[],
  primary: LinkedAccount | undefined,
  connectorPriorityMap?: Map<string, { priority: number; contractTag?: string }>,
  sourcePriorityOrder: string[] = [],
): LinkedAccount[] {
  const rest = primary
    ? sources.filter(
        (s) =>
          s !== primary &&
          !(s.sourceName === primary.sourceName && s.externalId === primary.externalId),
      )
    : sources;
  const sorted = [...rest].sort((a, b) => {
    const aKey = a.sourceName.toLowerCase();
    const bKey = b.sourceName.toLowerCase();
    const aP =
      connectorPriorityMap?.get(aKey)?.priority ??
      (sourcePriorityOrder.indexOf(aKey) === -1 ? 999 : sourcePriorityOrder.indexOf(aKey));
    const bP =
      connectorPriorityMap?.get(bKey)?.priority ??
      (sourcePriorityOrder.indexOf(bKey) === -1 ? 999 : sourcePriorityOrder.indexOf(bKey));
    return aP - bP;
  });
  return primary ? [primary, ...sorted] : sorted;
}
