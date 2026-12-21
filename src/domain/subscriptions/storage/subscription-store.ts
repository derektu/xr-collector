import path from 'node:path';
import type { NoteChange } from '../../../shared/api/changes.js';
import { readJsonFile } from '../../../shared/lib/json-file.js';
import { SerialQueue } from '../../../shared/lib/serial.js';
import type { SubscriptionRecord } from '../../../shared/subscriptions/subscription-types.js';
import type { VaultFiles } from '../../../shared/vault/vault-files.js';
import {
  removalsFromJson,
  subscriptionsFromJson,
  subscriptionsToJson,
  type SubscriptionFileSpec,
  type SubscriptionRemoval,
} from './subscription-files.js';
import { subscriptionContent } from './subscription-fields.js';

export type SubscriptionPatch = Partial<Omit<SubscriptionRecord, 'id' | 'addedAt'>>;

export function applySubscriptionPatch(current: SubscriptionRecord, patch: SubscriptionPatch): SubscriptionRecord {
  const next: SubscriptionRecord = { ...current, ...patch };
  if (next.outOfRange?.length === 0) delete next.outOfRange;
  if (next.failures?.length === 0) delete next.failures;
  return next;
}

export interface SubscriptionStore {
  list(): Promise<SubscriptionRecord[]>;
  get(id: string): Promise<SubscriptionRecord | null>;
  updateWith(change: (subscriptions: readonly SubscriptionRecord[]) => Map<string, SubscriptionPatch>): Promise<SubscriptionRecord[]>;
  add(subscription: SubscriptionRecord): Promise<SubscriptionRecord>;
  remove(id: string): Promise<boolean>;
  update(id: string, patch: SubscriptionPatch): Promise<SubscriptionRecord | null>;
  removals?(): Promise<SubscriptionRemoval[]>;
}

export interface JsonSubscriptionStoreOptions {
  now?: () => Date;
  noteChange?: NoteChange;
}

export class JsonSubscriptionStore implements SubscriptionStore {
  private readonly mutations = new SerialQueue();
  private readonly spec: SubscriptionFileSpec;
  private readonly file: string;
  private readonly filePath: string;
  private readonly now: () => Date;
  private readonly noteChange: NoteChange;

  constructor(private readonly files: VaultFiles, readonly type: string, options: JsonSubscriptionStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.noteChange = options.noteChange ?? (() => undefined);
    this.spec = files.sources.requireSubscribing(type).urlCollection.subscription;
    this.file = this.spec.storage.subscriptionsFile;
    this.filePath = path.join(files.root, ...this.file.split('/'));
  }

  async list(): Promise<SubscriptionRecord[]> {
    await this.mutations.idle();
    return this.readSubscriptions();
  }

  async get(id: string): Promise<SubscriptionRecord | null> {
    return (await this.list()).find((subscription) => subscription.id === id) ?? null;
  }

  async removals(): Promise<SubscriptionRemoval[]> {
    await this.mutations.idle();
    return removalsFromJson(this.spec, await this.readFile());
  }

  add(subscription: SubscriptionRecord): Promise<SubscriptionRecord> {
    return this.mutations.run(async () => {
      const subscriptions = await this.readSubscriptions();
      const existing = subscriptions.find((candidate) => candidate.id === subscription.id);
      if (existing) return existing;
      subscriptions.push(subscription);
      const removed = removalsFromJson(this.spec, await this.readFile()).filter((record) => record.id !== subscription.id);
      await this.write([subscription.id], subscriptions, removed);
      return subscription;
    });
  }

  remove(id: string): Promise<boolean> {
    return this.mutations.run(async () => {
      const subscriptions = await this.readSubscriptions();
      const subscription = subscriptions.find((candidate) => candidate.id === id);
      if (!subscription) return false;
      const removed = removalsFromJson(this.spec, await this.readFile()).filter((record) => record.id !== id);
      removed.push({ id, title: subscription.title, url: subscription.url, removedAt: this.now().toISOString() });
      await this.write([id], subscriptions.filter((candidate) => candidate.id !== id), removed);
      return true;
    });
  }

  update(id: string, patch: SubscriptionPatch): Promise<SubscriptionRecord | null> {
    return this.mutations.run(async () => {
      const subscriptions = await this.readSubscriptions();
      const index = subscriptions.findIndex((subscription) => subscription.id === id);
      if (index < 0) return null;
      const current = subscriptions[index];
      if (!current) return null;
      const updated = this.stamped(current, applySubscriptionPatch(current, patch));
      subscriptions[index] = updated;
      await this.write([id], subscriptions);
      return updated;
    });
  }

  updateWith(change: (subscriptions: readonly SubscriptionRecord[]) => Map<string, SubscriptionPatch>): Promise<SubscriptionRecord[]> {
    return this.mutations.run(async () => {
      const subscriptions = await this.readSubscriptions();
      const patches = change(subscriptions);
      const updated: SubscriptionRecord[] = [];
      const next = subscriptions.map((subscription) => {
        const patch = patches.get(subscription.id);
        if (!patch) return subscription;
        const changed = this.stamped(subscription, applySubscriptionPatch(subscription, patch));
        updated.push(changed);
        return changed;
      });
      if (updated.length > 0) await this.write(updated.map((subscription) => subscription.id), next);
      return updated;
    });
  }

  private readFile(): Promise<unknown> {
    return readJsonFile(this.filePath);
  }

  private async readSubscriptions(): Promise<SubscriptionRecord[]> {
    return subscriptionsFromJson(this.spec, await this.readFile()).sort((left, right) => left.addedAt.localeCompare(right.addedAt));
  }

  private async write(changed: readonly string[], subscriptions: SubscriptionRecord[], removed?: SubscriptionRemoval[]): Promise<void> {
    await this.files.writeJson(this.file, subscriptionsToJson(this.spec, await this.readFile(), subscriptions, removed));
    for (const id of changed) this.noteChange({ kind: 'subscription', type: this.type, id });
  }

  private stamped(before: SubscriptionRecord, after: SubscriptionRecord): SubscriptionRecord {
    return subscriptionContent(before) === subscriptionContent(after) ? after : { ...after, updatedAt: this.now().toISOString() };
  }
}
