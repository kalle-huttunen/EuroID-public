/**
 * BASELINE_VERIFICATION_PAGE_SIZE is the Mongo `limit` of each page of the backfilled baseline
 * check, where 0 means no limit: a value that is no positive integer would put every identity in
 * one page and one workflow history, so it falls back to the default.
 */
function pageSizeWith(value: string | undefined): number {
  const saved = process.env.BASELINE_VERIFICATION_PAGE_SIZE;
  try {
    if (value === undefined) delete process.env.BASELINE_VERIFICATION_PAGE_SIZE;
    else process.env.BASELINE_VERIFICATION_PAGE_SIZE = value;
    let size = NaN;
    jest.isolateModules(() => {
      size = (require('./defaults') as typeof import('./defaults')).BASELINE_VERIFICATION_PAGE_SIZE;
    });
    return size;
  } finally {
    if (saved === undefined) delete process.env.BASELINE_VERIFICATION_PAGE_SIZE;
    else process.env.BASELINE_VERIFICATION_PAGE_SIZE = saved;
  }
}

describe('BASELINE_VERIFICATION_PAGE_SIZE', () => {
  it('is 25 unless set, and the value set when it is a positive integer', () => {
    expect(pageSizeWith(undefined)).toBe(25);
    expect(pageSizeWith('10')).toBe(10);
  });

  it('falls back to 25 for 0, a negative number or no number, never an unlimited page', () => {
    for (const value of ['0', '-5', 'many', '']) {
      expect(pageSizeWith(value)).toBe(25);
    }
  });
});
