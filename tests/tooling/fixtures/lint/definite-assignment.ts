export function delayedBinding(): string {
  let delayed!: string;
  delayed = 'ready';
  return delayed;
}

export class Holder {
  private current!: { id: string };
  name!: string;

  init(value: { id: string }, name: string): void {
    this.current = value;
    this.name = name;
  }
}
