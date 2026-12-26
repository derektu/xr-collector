export class JobKeys {
  private readonly keyOf = new Map<string, string>();
  private readonly holderOf = new Map<string, string>();

  holder(key: string): string | undefined {
    return this.holderOf.get(key);
  }

  take(id: string, key: string): void {
    const previousKey = this.keyOf.get(id);
    if (previousKey !== undefined) this.holderOf.delete(previousKey);
    const previousHolder = this.holderOf.get(key);
    if (previousHolder !== undefined) this.keyOf.delete(previousHolder);
    this.keyOf.set(id, key);
    this.holderOf.set(key, id);
  }

  release(id: string): void {
    const key = this.keyOf.get(id);
    if (key === undefined) return;
    this.keyOf.delete(id);
    this.holderOf.delete(key);
  }

  yieldStoppedCheck(checkKey: string): void {
    const holder = this.holderOf.get(checkKey);
    if (holder === undefined) return;
    this.holderOf.delete(checkKey);
    this.keyOf.delete(holder);
  }
}
