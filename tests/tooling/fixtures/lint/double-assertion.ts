export function badAssertions(input: object) {
  const a = input as unknown as string;
  const b = (input as unknown) as number;
  const c = (<unknown>input) as boolean;
  const d = <string>(input as unknown);
  const e = <number>(<unknown>input);
  return { a, b, c, d, e };
}
