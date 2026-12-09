import { AnalyticsController } from './analytics.controller';

describe('GET /analytics/v2/seasonal-patterns fallback (P7-18)', () => {
  const mongoFallback = [
    {
      month: 9,
      year: 2026,
      averageOnboardings: 4,
      peakOnboardings: 15,
      isAnomalous: true,
      label: 'Back to school',
    },
  ];

  it('falls back to MongoDB seasonal detection when ES throws', async () => {
    const analyticsService = {
      detectSeasonalPatterns: jest.fn().mockResolvedValue(mongoFallback),
    };
    const searchService = {
      isAvailable: jest.fn().mockReturnValue(true),
      detectSeasonalPatternsES: jest.fn().mockRejectedValue(new Error('ES index missing')),
    };
    const controller = new AnalyticsController(
      analyticsService as never,
      searchService as never,
      {} as never,
    );

    const result = await controller.getSeasonalPatternsV2();

    expect(result).toEqual(mongoFallback);
    expect(analyticsService.detectSeasonalPatterns).toHaveBeenCalledTimes(1);
  });

  it('falls back to MongoDB seasonal detection when ES returns empty array (e.g. failed aggregation)', async () => {
    const analyticsService = {
      detectSeasonalPatterns: jest.fn().mockResolvedValue(mongoFallback),
    };
    const searchService = {
      isAvailable: jest.fn().mockReturnValue(true),
      detectSeasonalPatternsES: jest.fn().mockResolvedValue([]),
    };
    const controller = new AnalyticsController(
      analyticsService as never,
      searchService as never,
      {} as never,
    );

    const result = await controller.getSeasonalPatternsV2();

    expect(result).toEqual(mongoFallback);
    expect(analyticsService.detectSeasonalPatterns).toHaveBeenCalledTimes(1);
  });
});
