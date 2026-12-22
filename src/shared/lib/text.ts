/** Shortens text to `max` characters, keeping its start (`head`) or its end (`tail`) and marking the cut with `…`. */
export function limitText(text: string, max: number, keep: 'head' | 'tail'): string {
  const characters = [...text];
  if (characters.length <= max) return text;
  return keep === 'head'
    ? `${characters.slice(0, max - 1).join('')}…`
    : `…${characters.slice(characters.length - (max - 1)).join('')}`;
}
