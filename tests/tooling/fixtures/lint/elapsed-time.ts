declare function expect(value: unknown): {
  toBeLessThan(n: number): void;
  toBeGreaterThan(n: number): void;
  toBeGreaterThanOrEqual(n: number): void;
};

const started = Date.now();
expect(Date.now() - started).toBeLessThan(5_000);

const began = performance.now();
expect(performance.now() - began).toBeGreaterThan(100);

const elapsed = Date.now() - started;
expect(elapsed).toBeGreaterThanOrEqual(900);

const end = performance.now();
expect(end - began).toBeLessThan(1_000);
