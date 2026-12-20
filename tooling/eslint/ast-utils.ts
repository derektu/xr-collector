export interface AstLike {
  type: string;
}

export function isAstLike(value: unknown): value is AstLike {
  return typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string';
}
