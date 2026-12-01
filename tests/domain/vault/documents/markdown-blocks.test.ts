// Broken, saving an edit rewrites what the user did not touch: the escapes of a transcript, the markers
// of a list, the layout of a table or of a code fence.
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { unified } from 'unified';
import { describe, expect, it } from 'vitest';
import { keepUneditedBlocks } from '../../../../src/domain/vault/documents/markdown-blocks.js';

const TRANSCRIPT = `
The model isn't predictable. It's kind of like Snape's potions class.

\\>\\> As you're hiring PMs these days, is there anything you look for more and more? \\>\\> We are looking for PMs who \\[music\\] have an opinion.

about. A lot of people feel that Google lags behind the top two labs right now. \\>\\> I actually \\[music\\] think we do want to win the frontier conversation.

\\>\\> You have this framework around how far ahead to build. You call it the 602020 rule.
`;

const MIXED = `
# 標題

段落 *強調* 與 __粗體__。

* 項目一
* 項目二

| a | b |
|:-|-:|
| 1 | 2 |

~~~js
code
~~~

<div align="center">HTML</div>

1) 第一
2) 第二

- [ ] 待辦
- [x] 完成
`;

const editor = unified().use(remarkParse).use(remarkGfm).use(remarkStringify);
const asEditorWrites = (markdown: string) => String(editor.processSync(markdown));
const paragraphs = (markdown: string) => markdown.trim().split('\n\n');

describe('keeping the unedited blocks of a body', () => {
  it.each([['a transcript with escapes', TRANSCRIPT], ['headings, lists, a table, a code fence and HTML', MIXED]])(
    'returns the original bytes of %s the editor sends back untouched in its own serialization',
    (_name, original) => {
      const submitted = asEditorWrites(original);
      expect(submitted.trim()).not.toBe(original.trim());
      expect(keepUneditedBlocks(original, submitted)).toBe(original);
    },
  );

  const transcriptEdits: Array<[string, (blocks: string[]) => string[]]> = [
    ['replaces only the edited paragraph', (blocks) => blocks.with(1, 'Edited by hand.')],
    ['inserts a new paragraph between kept ones', (blocks) => blocks.toSpliced(2, 0, 'A new paragraph.')],
    ['drops a removed paragraph', (blocks) => blocks.toSpliced(0, 1)],
    ['writes a new first and last paragraph', (blocks) => ['First.', ...blocks, 'Last.']],
  ];

  it.each(transcriptEdits)('%s and keeps the bytes of every other transcript paragraph', (_name, edit) => {
    const submitted = edit(paragraphs(asEditorWrites(TRANSCRIPT))).join('\n\n');
    expect(keepUneditedBlocks(TRANSCRIPT, submitted)).toBe(`\n${edit(paragraphs(TRANSCRIPT)).join('\n\n')}\n`);
  });

  it('keeps a kept table, fence and list in their own markers when the paragraph between them is edited', () => {
    const submitted = asEditorWrites(MIXED).replace('段落 *強調* 與 **粗體**。', '段落改過了。');
    expect(keepUneditedBlocks(MIXED, submitted)).toBe(MIXED.replace('段落 *強調* 與 __粗體__。', '段落改過了。'));
  });

  it('writes a body for a document that had none', () => {
    expect(keepUneditedBlocks('', '## 新的段落\n')).toBe('\n## 新的段落\n');
  });
});
