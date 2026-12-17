import {
  createAddSubscriptionExecutor,
  createCheckSubscriptionExecutor,
  JobManager,
  type JobExecutor,
  type JobManagerOptions,
  type SubscriptionPort,
} from '../../domain/jobs/index.js';
import { ItemCapturer } from '../../domain/sources/index.js';
import type { DocumentCollector } from '../../shared/documents/document-collector.js';
import { roleOf } from '../../shared/jobs/job-role.js';
import type { SourcePlugin, UrlCollectingPlugin } from '../../shared/sources/source-contract.js';
import { collectsByUrl, type SourceRegistry } from '../../shared/sources/source-registry.js';

export interface AssembleJobExecutorsOptions {
  sources: SourceRegistry;
  plugins: readonly SourcePlugin[];
  documents: DocumentCollector;
  subscriptions?: SubscriptionPort;
}

export type AssembledJobManagerOptions = Omit<JobManagerOptions, 'executors' | 'hasDocument'> & {
  plugins: readonly SourcePlugin[];
  documents: DocumentCollector;
};

function createItemExecutor(sources: SourceRegistry, plugin: UrlCollectingPlugin, documents: DocumentCollector): JobExecutor {
  const capturer = new ItemCapturer(plugin, documents);
  return {
    lane: 'capture',
    initialPhase: 'capture',
    classifyFailure: (_job, error) => plugin.urlCollection.classifyFailure(error),
    async execute(job, context) {
      const savedEarlier = job.checkpoint?.savedDocumentId !== undefined || context.previousPhase === 'save';
      const ref = job.source.id
        ? { key: job.source.id, url: job.source.url, title: job.source.title }
        : plugin.urlCollection.parseItem(job.source.url);
      const explicitAt = job.parentId === null ? job.createdAt : null;
      const parent = context.parent;
      const subscription = parent && roleOf(sources, parent) === 'check' && parent.source.id
        ? { id: parent.source.id, title: parent.source.title ?? '', url: parent.source.url }
        : undefined;
      const captured = await capturer.capture(ref, {
        explicitAt,
        documentStatus: job.documentStatus ?? 'published',
        savedEarlier,
        ...(job.publishedNotBefore ? { publishedNotBefore: job.publishedNotBefore } : {}),
        ...(subscription ? { subscription } : {}),
        signal: context.signal,
        beforeSave: async (item) => {
          if (context.stopReason() === 'subscription_removed') return false;
          context.updateSource({ title: item.title, publisher: item.publisher.name });
          context.setPhase('save');
          await context.flush();
          return true;
        },
        onSaved: (document) => {
          context.setCheckpoint({ savedDocumentId: document.id });
          context.emitEvent({
            eventType: 'document.saved', message: '文件已保存。', phase: 'save', documentId: document.id,
          });
        },
        beforeIndex: (document) => {
          context.updateSource({ title: document.title });
          context.setPhase('index');
        },
      });
      if (captured.kind === 'aborted') {
        return { kind: 'skipped', reason: 'subscription_removed' };
      }
      if (captured.kind === 'skipped') {
        return { kind: 'skipped', reason: captured.reason };
      }
      if (!captured.indexed) {
        context.emitEvent({
          eventType: 'document.index_failed', message: '文件已保存，搜尋更新失敗。',
          phase: 'index', documentId: captured.document.id,
        });
      }
      return {
        kind: 'completed',
        result: {
          outcome: captured.outcome,
          documentId: captured.document.id,
          saved: true,
          indexed: captured.indexed,
          ...(captured.indexMessage ? { indexMessage: captured.indexMessage } : {}),
        },
      };
    },
  };
}

export function assembleJobExecutors(options: AssembleJobExecutorsOptions): Map<string, JobExecutor> {
  const executors = new Map<string, JobExecutor>();
  const requireSubscriptions = (): SubscriptionPort => {
    if (!options.subscriptions) throw new Error('This job manager runs no subscription work');
    return options.subscriptions;
  };
  for (const plugin of options.plugins.filter(collectsByUrl)) {
    const itemKind = options.sources.jobKind(plugin.id, 'item');
    if (itemKind) {
      executors.set(itemKind, createItemExecutor(options.sources, plugin, options.documents));
    }
    const subscription = plugin.urlCollection.subscription;
    if (!subscription) continue;
    const addKind = options.sources.jobKind(plugin.id, 'add');
    if (addKind) {
      executors.set(addKind, createAddSubscriptionExecutor({
        sources: options.sources,
        subscriptions: requireSubscriptions,
        resolveTarget: (url, context) => subscription.resolveTarget(url, context),
        classifyFailure: (error) => plugin.urlCollection.classifyFailure(error),
      }));
    }
    const checkKind = options.sources.jobKind(plugin.id, 'check');
    if (checkKind) {
      executors.set(checkKind, createCheckSubscriptionExecutor({
        sources: options.sources,
        subscriptions: requireSubscriptions,
        listSubscriptionItems: (target, context) => subscription.listSubscriptionItems(target, context),
        isKnownDocument: (type, key) => options.documents.isKnown({ sourceType: type, sourceId: key }),
        classifyFailure: (error) => plugin.urlCollection.classifyFailure(error),
      }));
    }
  }
  return executors;
}

export function assembleJobManager({ plugins, documents, ...rest }: AssembledJobManagerOptions): JobManager {
  return new JobManager({
    ...rest,
    executors: assembleJobExecutors({
      sources: rest.sources,
      plugins,
      documents,
      ...(rest.subscriptions ? { subscriptions: rest.subscriptions } : {}),
    }),
    hasDocument: async (type, key) => (await documents.findExisting({ sourceType: type, sourceId: key })) !== null,
  });
}
