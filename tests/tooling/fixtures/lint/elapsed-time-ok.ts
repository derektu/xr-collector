declare function expect(value: unknown): { toBeLessThan(n: number): void };

const past = new Date(Date.now() - 60_000);
expect(past.getTime()).toBeLessThan(Date.now());
