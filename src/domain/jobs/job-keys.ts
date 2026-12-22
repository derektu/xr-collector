export class JobKeys {
  private readonly keyOf = new Map<string, string>();
  private readonly holderOf = new Map<string, string>();
  private readonly ending = new Set<string>();

  holder(key: string): string | undefined {
    return this.holderOf.get(key);
  }

  take(id: string, key: string): void {
    this.keyOf.set(id, key);
    this.holderOf.set(key, id);
  }

  release(id: string): void {
    if (this.ending.has(id)) return;
    const key = this.keyOf.get(id);
    this.keyOf.delete(id);
    if (key && this.holderOf.get(key) === id) this.holderOf.delete(key);
  }

  holdUntilRecorded(id: string): void {
    const key = this.keyOf.get(id);
    if (key && !this.holderOf.has(key)) this.holderOf.set(key, id);
    this.ending.add(id);
  }

  recorded(id: string): void {
    this.ending.delete(id);
  }

  awaitsRecord(id: string): boolean {
    return this.ending.has(id);
  }

  yieldStoppedCheck(checkKey: string): void {
    const holder = this.holderOf.get(checkKey);
    this.holderOf.delete(checkKey);
    if (holder !== undefined && this.keyOf.get(holder) === checkKey) {
      this.keyOf.delete(holder);
    }
  }
}
