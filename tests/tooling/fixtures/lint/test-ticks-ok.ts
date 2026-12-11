declare function flushMicrotasks(): Promise<void>;

export async function settled(): Promise<void> {
  await flushMicrotasks();
}
