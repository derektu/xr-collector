export function deadline(ms: number): AbortSignal {
  return AbortSignal.timeout(ms);
}
