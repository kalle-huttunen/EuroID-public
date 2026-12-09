/**
 * An entitlement_catalog model for unit tests of code that reads catalog names
 * (activeRequestGrants): `find(filter, projection)` over plain rows, with the
 * `.lean()` and `.exec()` chain Mongoose offers. It understands the filters that code sends:
 * equality, `$in` (of values, or of regexes such as the case-insensitive name match) and
 * `$type: 'string'`. The real query is covered by
 * modules/access-requests/active-request-grants.integration.spec.ts on MongoDB.
 */
type Row = Record<string, unknown>;

function matches(row: Row, filter: Record<string, unknown>): boolean {
  return Object.entries(filter).every(([field, cond]) => {
    const value = row[field];
    if (cond && typeof cond === 'object' && !Array.isArray(cond)) {
      const c = cond as { $in?: unknown[]; $type?: string };
      if (c.$type === 'string' && typeof value !== 'string') return false;
      if (
        c.$in &&
        !c.$in.some((v) => (v instanceof RegExp ? v.test(String(value ?? '')) : v === value))
      ) {
        return false;
      }
      return true;
    }
    return value === cond;
  });
}

export function catalogModelOf(rows: () => Row[]): { find: jest.Mock } {
  return {
    find: jest.fn((filter: Record<string, unknown>) => {
      const result = () => rows().filter((row) => matches(row, filter));
      const chain = {
        lean: () => chain,
        exec: async () => result(),
      };
      return chain;
    }),
  };
}
