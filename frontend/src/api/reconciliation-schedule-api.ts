/**
 * The tenant's daily reconciliation schedule: GET (operator) and PUT (policy-admin)
 * /api/v1/reconciliation/schedule.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { axiosInstance } from './data';
import { API_BASE } from './constants';
import type {
  IReconciliationSchedule,
  IReconciliationScheduleSettings,
} from '../interfaces/reconciliation.interface';

const SCHEDULE_API = `${API_BASE}/reconciliation/schedule`;

export const reconciliationScheduleKeys = {
  all: () => ['reconciliation', 'schedule'] as const,
};

export function useReconciliationSchedule(options?: { enabled?: boolean }) {
  return useQuery({
    queryKey: reconciliationScheduleKeys.all(),
    queryFn: async () => {
      const { data } = await axiosInstance.get<IReconciliationSchedule>(SCHEDULE_API);
      return data;
    },
    enabled: options?.enabled ?? true,
  });
}

export function useUpdateReconciliationSchedule() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: async (setting: IReconciliationScheduleSettings) => {
      const { data } = await axiosInstance.put<IReconciliationSchedule>(SCHEDULE_API, setting);
      return data;
    },
    onSuccess: (data) => qc.setQueryData(reconciliationScheduleKeys.all(), data),
  });
}
