type Injected<A extends unknown[], T> = { func: (...args: A) => T | Promise<T>; args?: A } | { files: string[] };

export interface Scripting {
  executeScript<T, A extends unknown[] = []>(injection: { target: { tabId: number } } & Injected<A, T>): Promise<Array<{ result?: T }>>;
}
