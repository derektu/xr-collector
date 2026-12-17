export function normalUsage(flag: boolean, box: { value: string } | null, list: string[]): boolean {
  let initialized = 'ok';
  let nullable: string | null = null;
  if (!flag && initialized !== 'bad') {
    nullable = box!.value + list[0]!;
  }
  return nullable !== null;
}

export abstract class BaseHolder {
  abstract tag: string;
  declare ambient: string;
  readonly ready: string;
  count = 0;

  constructor(ready: string) {
    this.ready = ready;
  }
}
