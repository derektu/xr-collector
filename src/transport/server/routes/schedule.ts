import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { CollectionScheduler } from '../../../domain/subscriptions/index.js';
import { API_ROUTES } from '../../../shared/api/api-routes.js';
import type { CollectionSchedule, CollectionScheduleView } from '../../../shared/subscriptions/subscription-types.js';
import { serve } from '../api-route.js';
import type { NetworkGuard } from './network.js';
import { requestedEnabled } from './query-params.js';

export type ScheduleManagement = Pick<CollectionScheduler, 'getSchedule' | 'updateSchedule' | 'runNow'>;

export function registerScheduleRoutes(app: FastifyInstance, schedule: ScheduleManagement, network: NetworkGuard): void {
  const scheduleView = (value: CollectionSchedule): CollectionScheduleView => ({ ...value, connectivity: network.status() });
  serve(app, API_ROUTES.schedule, async () => ({
    schedule: scheduleView(await schedule.getSchedule()),
  }));

  serve(app, API_ROUTES.setSchedule, async (request: FastifyRequest<{ Body: unknown }>) => {
    const enabled = requestedEnabled(request.body, '自動檢查開關必須是 true 或 false。');
    return { schedule: scheduleView(await schedule.updateSchedule({ enabled })) };
  });
}
