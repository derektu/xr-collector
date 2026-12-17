export function okAssertions(input: unknown) {
  const single = input as string;
  const literal = { kind: 'web', retries: 3 } as const;
  const widened = ({ kind: 'web' } as const) as { readonly kind: string };
  const angleConst = (<const>{ k: 1 }) as { k: number };
  const checked = (input as { id: string }) satisfies { id: string };
  return { single, literal, widened, angleConst, checked };
}
