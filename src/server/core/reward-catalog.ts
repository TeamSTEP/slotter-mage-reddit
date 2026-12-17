export type RewardCatalog = {
  version: string;
  ids: string[];
  aliases: Record<string, string>;
  retired: string[];
};

// Versioned reward catalog exported from the Unity project (RedditConfig
// StreakRewardPool). Keep in sync with reward-catalog.json, which the Unity
// exporter regenerates; scripts/unity-import.mjs validates the manifest that
// ships with a WebGL build. IDs are stable: display-name changes keep the ID,
// renames are declared as aliases, removals as retired.
export const REWARD_CATALOG: RewardCatalog = {
  version: '1',
  ids: ['runicbolt', 'frostbite', 'stonewall'],
  aliases: {},
  retired: [],
};

export function normalizeCardId(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toLowerCase() : '';
}

export function validateRewardCatalog(catalog: RewardCatalog): void {
  if (!catalog.version) throw new Error('Reward catalog version is required');
  const ids = new Set<string>();
  for (const raw of catalog.ids) {
    const id = normalizeCardId(raw);
    if (!id) throw new Error('Reward catalog contains an empty id');
    if (id !== raw) throw new Error(`Reward catalog id "${raw}" is not normalized`);
    if (ids.has(id)) throw new Error(`Reward catalog duplicate id "${id}"`);
    ids.add(id);
  }
  const retired = new Set<string>();
  for (const raw of catalog.retired) {
    const id = normalizeCardId(raw);
    if (!id || id !== raw) throw new Error(`Reward catalog retired id "${raw}" is not normalized`);
    if (ids.has(id)) throw new Error(`Reward catalog retired id "${id}" is also active`);
    if (retired.has(id)) throw new Error(`Reward catalog duplicate retired id "${id}"`);
    retired.add(id);
  }
  for (const [rawAlias, rawTarget] of Object.entries(catalog.aliases)) {
    const alias = normalizeCardId(rawAlias);
    const target = normalizeCardId(rawTarget);
    if (!alias || alias !== rawAlias) throw new Error(`Reward catalog alias "${rawAlias}" is not normalized`);
    if (ids.has(alias) || retired.has(alias)) throw new Error(`Reward catalog alias "${alias}" collides with a catalog id`);
    if (!ids.has(target)) throw new Error(`Reward catalog alias "${alias}" targets unknown id "${rawTarget}"`);
  }
}

validateRewardCatalog(REWARD_CATALOG);

export type CardResolution =
  | { kind: 'known'; canonical: string }
  | { kind: 'retired'; normalized: string }
  | { kind: 'unknown'; normalized: string };

export function resolveCardId(raw: unknown, catalog: RewardCatalog = REWARD_CATALOG): CardResolution {
  const normalized = normalizeCardId(raw);
  if (!normalized) return { kind: 'unknown', normalized };
  if (catalog.ids.includes(normalized)) return { kind: 'known', canonical: normalized };
  const aliasTarget = catalog.aliases[normalized];
  if (aliasTarget) return { kind: 'known', canonical: aliasTarget };
  if (catalog.retired.includes(normalized)) return { kind: 'retired', normalized };
  return { kind: 'unknown', normalized };
}

/** Distinct normalized (trimmed, lower-cased) non-empty IDs, order preserved. */
export function dedupeCardIds(ids: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of ids ?? []) {
    const id = normalizeCardId(raw);
    if (id && !seen.has(id)) {
      seen.add(id);
      result.push(id);
    }
  }
  return result;
}

export function countDistinctCardIds(ids: readonly string[] | undefined): number {
  return dedupeCardIds(ids).length;
}
