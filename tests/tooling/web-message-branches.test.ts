// Guards the developer, not the user: a screen that reads a server message's wording breaks when only the
// wording changes.
import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { filesUnder } from '../support/source-files.js';

const BRANCHING = /\.message\s*(?:[!=]==?|\??\.(?:startsWith|endsWith|includes|indexOf|match|slice)\()/u;

function messageBranches(): string[] {
  return filesUnder('src/transport/web').filter((file) => /\.tsx?$/u.test(file)).flatMap((file) => readFileSync(file, 'utf8').split('\n')
    .flatMap((line, index) => BRANCHING.test(line) ? [`${file}:${index + 1}`] : []));
}

it('never branches on the text of a server message', () => {
  expect(messageBranches(), 'Branch on structured fields such as ApiError.code, phase or kind instead of `.message`.').toEqual([]);
});
