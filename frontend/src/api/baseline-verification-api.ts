/**
 * The check of access baselines a migration backfilled: its overview, the start of the tenant's
 * check (reads accounts, changes nothing) and a policy-admin's decision per identity, made on the
 * list of one check (`checkedAt`; 409 when a later check replaced it). Backend:
 * `modules/mover` BaselineVerificationController (policy-admin and super-admin).
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { axiosInstance } from '@api/data';
import { API_BASE } from '@api/constants';
import { moverKeys } from '@api/hr-movers-api';
import { accessChangeKeys } from '@api/access-change-api';
import { POLL_INTERVALS } from '../config/polling';
import type { IBaselineFindingRef, IBaselineVerificationOverview } from '../interfaces';

const BASELINE_API = `${API_BASE}/movers/baseline-verification`;

export const baselineVerificationKeys = {
  overview: () => [...moverKeys.all, 'baseline-verification'] as const,
};

/**
 * The overview; refetched while the check runs or a decided removal is being applied (a record
 * in `removing`), so the list shows the outcome without a reload. `enabled` false asks nothing:
 * for a user below policy-admin, whom every route of the check refuses.
 */
export function useBaselineVerification(options?: { enabled?: boolean }) {
  return useQuery({
    enabled: options?.enabled ?? true,
    queryKey: baselineVerificationKeys.overview(),
    queryFn: async () => {
      const { data } = await axiosInstance.get<IBaselineVerificationOverview>(BASELINE_API);
      return data;
    },
    refetchInterval: (query) => {
      const data = query.state.data;
      const removing =
        Array.isArray(data?.items) && data.items.some((item) => item.status === 'removing');
      return data?.running === true || removing ? POLL_INTERVALS.BASELINE_CHECK_MS : false;
    },
  });
}

export function useStartBaselineCheck() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async () => {
      const { data } = await axiosInstance.post<{ workflowId: string }>(`${BASELINE_API}/run`, {});
      return data;
    },
    onSuccess: () => qc.invalidateQueries({ queryKey: baselineVerificationKeys.overview() }),
  });
}

export function useDecideBaselineVerification() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (vars: {
      identityId: string;
      remove: IBaselineFindingRef[];
      /** The check time of the list the decision was made on (the item's `checkedAt`). */
      checkedAt: string;
      comment?: string;
    }) => {
      const body = {
        remove: vars.remove,
        checkedAt: vars.checkedAt,
        ...(vars.comment ? { comment: vars.comment } : {}),
      };
      const { data } = await axiosInstance.post<{ workflowId: string }>(
        `${BASELINE_API}/${encodeURIComponent(vars.identityId)}/decide`,
        body,
      );
      return data;
    },
    onSuccess: (_data, vars) => {
      void qc.invalidateQueries({ queryKey: baselineVerificationKeys.overview() });
      void qc.invalidateQueries({ queryKey: accessChangeKeys.preview(vars.identityId) });
    },
    // 409: a later check replaced the findings, or a decision is being applied: reload the list
    onError: (err) => {
      if (isConflict(err)) {
        void qc.invalidateQueries({ queryKey: baselineVerificationKeys.overview() });
      }
    },
  });
}

/** The API refused the request with 409 Conflict. */
export function isConflict(err: unknown): boolean {
  return (err as { response?: { status?: number } })?.response?.status === 409;
}
