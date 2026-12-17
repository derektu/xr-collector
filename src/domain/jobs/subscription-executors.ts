import type {
  FailureClass,
  ListedItem,
  RequestContext,
  SubscriptionTarget,
} from '../../shared/sources/source-contract.js';
import type { SourceRegistry } from '../../shared/sources/source-registry.js';
import { discoveredEvent } from './job-activity.js';
import type { JobExecutor } from './job-executor.js';
import type { SubscriptionPort } from './subscription-port.js';

export interface AddSubscriptionExecutorOptions {
  sources: SourceRegistry;
  subscriptions: () => SubscriptionPort;
  resolveTarget: (url: string, context: RequestContext) => Promise<SubscriptionTarget>;
  classifyFailure: (error: { code: string }) => FailureClass;
}

export interface CheckSubscriptionExecutorOptions {
  sources: SourceRegistry;
  subscriptions: () => SubscriptionPort;
  listSubscriptionItems: (target: SubscriptionTarget, context: RequestContext) => AsyncIterable<ListedItem>;
  isKnownDocument: (type: string, key: string) => Promise<boolean>;
  classifyFailure: (error: { code: string }) => FailureClass;
}

/** Creates the `JobExecutor` that resolves and subscribes a subscription address. */
export function createAddSubscriptionExecutor(options: AddSubscriptionExecutorOptions): JobExecutor {
  return {
    lane: 'discovery',
    initialPhase: 'resolve',
    classifyFailure: (_job, error) => options.classifyFailure(error),
    async execute(job, context) {
      const target = job.checkpoint?.target ?? await options.resolveTarget(job.source.url, { signal: context.signal });
      context.shutdownSignal.throwIfAborted();
      const declared = options.sources.subscription(job.source.type);
      if (!declared) throw new Error(`Source type ${job.source.type} has no subscriptions`);
      const settings = job.checkpoint?.settings ?? { ...declared.defaults };
      const result = await options.subscriptions().subscribe(job.source.type, target, settings);
      const { subscription, check } = result;
      context.updateSource({ id: subscription.id, title: subscription.title });
      return {
        kind: 'completed',
        result: {
          outcome: result.outcome,
          subscriptionId: subscription.id,
          ...(check ? { followUpJobId: check.job.id } : {}),
        },
      };
    },
  };
}

/** Creates the `JobExecutor` that discovers a subscription's items and enqueues child item jobs. */
export function createCheckSubscriptionExecutor(options: CheckSubscriptionExecutorOptions): JobExecutor {
  return {
    lane: 'discovery',
    initialPhase: 'discover',
    classifyFailure: (_job, error) => options.classifyFailure(error),
    skipOnResume: (job) => {
      if (!job.source.id) return Promise.resolve(null);
      return options.subscriptions().stopped(job.source.type, job.source.id);
    },
    async execute(job, context) {
      const type = job.source.type;
      const id = job.source.id;
      if (!id) throw new Error(`Check job ${job.id} has no subscription id`);
      const itemWords = options.sources.require(type).item;
      const itemKind = options.sources.jobKind(type, 'item');
      if (!itemKind) throw new Error(`Source type ${type} has no item jobs`);
      const subscriptions = options.subscriptions();
      const plan = await subscriptions.planCheck(type, id, context.now());
      if ('stopped' in plan) return { kind: 'skipped', reason: plan.stopped };
      const target = { ...plan.target, title: job.source.title ?? plan.target.title, url: job.source.url };
      const discovery = await plan.select(
        options.listSubscriptionItems(target, { signal: context.signal }),
        (key) => options.isKnownDocument(type, key),
      );
      context.shutdownSignal.throwIfAborted();
      const reason = context.stopReason() ?? await subscriptions.stopped(type, id);
      if (reason) return { kind: 'skipped', reason };
      context.emitEvent(discoveredEvent(discovery.items.length, itemWords));
      const items = context.enqueueChildren(discovery.items.map((found) => ({
        kind: itemKind,
        source: { type, id: found.key, url: found.url, title: found.title || null },
        documentStatus: plan.documentStatus,
        publishedNotBefore: discovery.publishedNotBefore,
      })), 'capture');
      await context.flush();
      if (context.stopReason()) {
        return { kind: 'waiting_children', items };
      }
      const stopped = await subscriptions.checked(type, id, {
        candidates: new Set(discovery.candidates),
        collecting: new Set(discovery.items.map((found) => found.key)),
      });
      return { kind: 'waiting_children', items, ...(stopped ? { stopReason: stopped } : {}) };
    },
  };
}
