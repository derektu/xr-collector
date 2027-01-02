import {
  JobManager,
  type JobExecutor,
  type JobManagerOptions,
} from '../../domain/jobs/index.js';
import { ItemCapturer } from '../../domain/sources/index.js';
import type { DocumentCollector } from '../../shared/documents/document-collector.js';
import { roleOf } from '../../shared/jobs/job-role.js';
import type { SourcePlugin, UrlCollectingPlugin } from '../../shared/sources/source-contract.js';
import { collectsByUrl, type SourceRegistry } from '../../shared/sources/source-registry.js';

export type AssembledJobManagerOptions = Omit<JobManagerOptions, 'executors' | 'hasDocument'> & {
  plugins: readonly SourcePlugin[];
  documents: DocumentCollector;
};

function createItemExecutor(
  sources: SourceRegistry,
  plugin: UrlCollectingPlugin,
  documents: DocumentCollector,
  itemKind: string,
): JobExecutor {
  const capturer = new ItemCapturer(plugin, documents);
  return {
    lane: 'capture',
    initialPhase: 'capture',
    classifyFailure: (_job, error) => plugin.urlCollection.classifyFailure(error),
    retry: (job, enqueue) => {
      const ref = job.source.id
        ? { key: job.source.id, url: job.source.url, title: job.source.title }
        : plugin.urlCollection.parseItem(job.source.url);
      return enqueue({
        kind: itemKind,
        type: plugin.id,
        source: { id: ref.key, url: ref.url, title: job.source.title },
        parentId: null,
        documentStatus: job.documentStatus ?? 'published',
        retryOf: job.id,
      });
    },
    async execute(job, context) {
      const savedEarlier = job.checkpoint?.kind === 'item' || context.previousPhase === 'save';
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
          context.setCheckpoint({ kind: 'item', savedDocumentId: document.id });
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
      if (captured.indexed) {
        return {
          kind: 'completed',
          result: {
            kind: 'item',
            outcome: captured.outcome,
            documentId: captured.document.id,
            indexed: true,
          },
        };
      }
      context.emitEvent({
        eventType: 'document.index_failed', message: '文件已保存，搜尋更新失敗。',
        phase: 'index', documentId: captured.document.id,
      });
      return {
        kind: 'completed',
        result: {
          kind: 'item',
          outcome: captured.outcome,
          documentId: captured.document.id,
          indexed: false,
          indexMessage: captured.indexMessage,
        },
      };
    },
  };
}

export function assembleJobManager({ plugins, documents, ...rest }: AssembledJobManagerOptions): JobManager {
  const manager = new JobManager({
    ...rest,
    hasDocument: async (type, key) => (await documents.findExisting({ sourceType: type, sourceId: key })) !== null,
  });
  for (const plugin of plugins.filter(collectsByUrl)) {
    const itemKind = rest.sources.jobKind(plugin.id, 'item');
    if (itemKind) {
      manager.registerExecutor(itemKind, createItemExecutor(rest.sources, plugin, documents, itemKind));
    }
  }
  return manager;
}
