/**
 * The drift thresholds of a reconciliation run (maxDriftsBeforeAlert,
 * criticalDriftAlertThreshold): reached when the run found at least that many drifts, or that
 * many CRITICAL drifts, counted per drift and not per identity. 0 turns a threshold off.
 */
import { driftThresholdAlerts } from './reconciliation-alerts';
import type { SystemDrift } from './workflow-types';

const drift = (severity: SystemDrift['severity']) => ({ severity }) as SystemDrift;

/** Two identities: one with a CRITICAL and a LOW drift, one with a CRITICAL drift. */
const results = [{ drifts: [drift('CRITICAL'), drift('LOW')] }, { drifts: [drift('CRITICAL')] }];

describe('driftThresholdAlerts', () => {
  it('names each threshold the run reached, with its limit and what was found', () => {
    expect(
      driftThresholdAlerts({ maxDriftsBeforeAlert: 3, criticalDriftAlertThreshold: 2 }, results),
    ).toEqual({
      totalDrifts: 3,
      criticalDrifts: 2,
      ignoredDrifts: 0,
      alerts: [
        { threshold: 'maxDriftsBeforeAlert', limit: 3, found: 3 },
        { threshold: 'criticalDriftAlertThreshold', limit: 2, found: 2 },
      ],
    });
  });

  it('names none below the thresholds', () => {
    expect(
      driftThresholdAlerts({ maxDriftsBeforeAlert: 4, criticalDriftAlertThreshold: 3 }, results)
        .alerts,
    ).toEqual([]);
  });

  it('counts CRITICAL drifts, not identities whose worst drift is CRITICAL', () => {
    const oneIdentity = [{ drifts: [drift('CRITICAL'), drift('CRITICAL')] }];
    expect(
      driftThresholdAlerts({ maxDriftsBeforeAlert: 0, criticalDriftAlertThreshold: 2 }, oneIdentity)
        .alerts,
    ).toEqual([{ threshold: 'criticalDriftAlertThreshold', limit: 2, found: 2 }]);
  });

  it('treats 0 as off', () => {
    expect(
      driftThresholdAlerts({ maxDriftsBeforeAlert: 0, criticalDriftAlertThreshold: 0 }, results)
        .alerts,
    ).toEqual([]);
    expect(
      driftThresholdAlerts({ maxDriftsBeforeAlert: 0, criticalDriftAlertThreshold: 0 }, []).alerts,
    ).toEqual([]);
  });

  // An ignored drift is a risk an admin accepted (DriftService.recordDetection keeps it ignored
  // while its values hold): it does not count towards a threshold; an open one counts every run
  describe('leaving out the drifts an admin ignored', () => {
    const ignored = (severity: SystemDrift['severity']) =>
      ({ severity, ignored: true }) as SystemDrift;
    const config = { maxDriftsBeforeAlert: 3, criticalDriftAlertThreshold: 2 };

    it('raises nothing when only ignored drifts are over the thresholds', () => {
      const onlyIgnored = [
        { drifts: [ignored('CRITICAL'), ignored('LOW')] },
        { drifts: [ignored('CRITICAL'), ignored('HIGH')] },
      ];
      expect(driftThresholdAlerts(config, onlyIgnored, true)).toEqual({
        totalDrifts: 0,
        criticalDrifts: 0,
        ignoredDrifts: 4,
        alerts: [],
      });
    });

    it('still alerts on the open drifts at the thresholds with ignored ones present', () => {
      const mixed = [
        { drifts: [drift('CRITICAL'), ignored('CRITICAL'), drift('LOW')] },
        { drifts: [drift('CRITICAL'), ignored('MEDIUM')] },
      ];
      expect(driftThresholdAlerts(config, mixed, true)).toEqual({
        totalDrifts: 3,
        criticalDrifts: 2,
        ignoredDrifts: 2,
        alerts: [
          { threshold: 'maxDriftsBeforeAlert', limit: 3, found: 3 },
          { threshold: 'criticalDriftAlertThreshold', limit: 2, found: 2 },
        ],
      });
    });

    it('counts a drift without the flag (an older activity build answered it) as open', () => {
      expect(driftThresholdAlerts(config, results, true).totalDrifts).toBe(3);
    });

    it('counts every drift, the ignored ones too, when not asked to leave them out (a history from before the patch)', () => {
      const onlyIgnored = [{ drifts: [ignored('CRITICAL'), ignored('CRITICAL'), ignored('LOW')] }];
      expect(driftThresholdAlerts(config, onlyIgnored)).toEqual({
        totalDrifts: 3,
        criticalDrifts: 2,
        ignoredDrifts: 0,
        alerts: [
          { threshold: 'maxDriftsBeforeAlert', limit: 3, found: 3 },
          { threshold: 'criticalDriftAlertThreshold', limit: 2, found: 2 },
        ],
      });
    });
  });
});
