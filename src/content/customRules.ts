/**
 * User-defined rules, stored in storage.sync under `customRules`.
 * Edited from the popup ("Rules" section), one entry per line.
 */

export interface CustomRules {
  /** domain ("*" = every site) → CSS selectors whose contents are never touched */
  excludeSelectors: Record<string, string[]>;

  /** regex sources; a text node matching any of them is skipped */
  excludePatterns: string[];

  /** regex sources with an `(?<amount>…)` group; extra price formats */
  extraPatterns: string[];
}

export interface CompiledRules {
  excludeSelector: string | null;
  excludePatterns: RegExp[];
  extraPatterns: RegExp[];

  /** entries that failed to compile, for the popup to show */
  errors: string[];
}

export const EMPTY_RULES: CustomRules = {
  excludeSelectors: {},
  excludePatterns: [],
  extraPatterns: [],
};

export function normalizeRules(raw: unknown): CustomRules {
  const input = (raw || {}) as Partial<CustomRules>;
  const lines = (value: unknown): string[] =>
    Array.isArray(value) ? value.map((item) => String(item).trim()).filter(Boolean) : [];
  const selectors: Record<string, string[]> = {};

  if (input.excludeSelectors && typeof input.excludeSelectors === 'object') {
    for (const [domain, list] of Object.entries(input.excludeSelectors)) {
      const clean = lines(list);

      if (clean.length > 0) {
        selectors[domain] = clean;
      }
    }
  }

  return {
    excludeSelectors: selectors,
    excludePatterns: lines(input.excludePatterns),
    extraPatterns: lines(input.extraPatterns),
  };
}

function compile(source: string, flags: string, errors: string[]): RegExp | null {
  try {
    return new RegExp(source, flags);
  } catch (error) {
    errors.push(`${source}: ${(error as Error).message}`);

    return null;
  }
}

function validSelector(selector: string, errors: string[]): boolean {
  try {
    document.querySelector(selector);

    return true;
  } catch {
    errors.push(`${selector}: invalid selector`);

    return false;
  }
}

export function compileRules(rules: CustomRules, domain: string): CompiledRules {
  const errors: string[] = [];
  const selectors = [
    ...(rules.excludeSelectors['*'] || []),
    ...(rules.excludeSelectors[domain] || []),
  ].filter((selector) => validSelector(selector, errors));

  const extraPatterns: RegExp[] = [];

  for (const source of rules.extraPatterns) {
    if (!source.includes('(?<amount>')) {
      errors.push(`${source}: needs an (?<amount>…) group`);
      continue;
    }

    const pattern = compile(source, 'giu', errors);

    if (pattern) {
      extraPatterns.push(pattern);
    }
  }

  return {
    excludeSelector: selectors.length > 0 ? selectors.join(', ') : null,
    excludePatterns: rules.excludePatterns
      .map((source) => compile(source, 'iu', errors))
      .filter((pattern): pattern is RegExp => pattern !== null),
    extraPatterns,
    errors,
  };
}
