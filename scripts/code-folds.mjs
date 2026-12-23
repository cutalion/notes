import { createScanner, SyntaxKind } from 'jsonc-parser';

const previewLines = 12;
const previewThreshold = 16;

// The code and its folds use the same two-column tab stops.
function indentation(line) {
  let width = 0;
  for (const character of line) {
    if (character === ' ') width += 1;
    else if (character === '\t') width += 2 - width % 2;
    else break;
  }
  return width;
}

// A snippet can stop in the middle of a method. In particular, traces leave off
// the closing lines, so the last non-blank line can close several folds at once.
function indentationFolds(lines) {
  const folds = new Map();
  const parents = [];
  let previous;
  for (let index = 0; index <= lines.length; index += 1) {
    const line = lines[index];
    const content = line?.trim();
    if (content === '') continue;
    const indent = line === undefined ? -1 : indentation(line);
    if (previous && indent > previous.indent) parents.push(previous);
    while (parents.length && parents.at(-1).indent >= indent) {
      const parent = parents.pop();
      // A closing line can join its opener. A line such as "} else {" belongs
      // to the next branch too, so it stays in place.
      const close = parent.indent === indent && /^(?:[}\])]+|end)[;,]?$/.test(content) ? content : '';
      folds.set(parent.index, { end: close ? index : previous.index, close });
    }
    previous = { index, indent };
  }
  return folds;
}

// JSON need not be indented. The scanner skips comments and treats a quoted
// bracket as part of a string, even in an incomplete example.
function jsonFolds(source, lines) {
  const folds = new Map();
  const stack = [];
  const scanner = createScanner(source, true);
  for (let token = scanner.scan(); token !== SyntaxKind.EOF; token = scanner.scan()) {
    const index = scanner.getTokenStartLine();
    if (token === SyntaxKind.OpenBraceToken || token === SyntaxKind.OpenBracketToken) {
      const closing = token === SyntaxKind.OpenBraceToken ? SyntaxKind.CloseBraceToken : SyntaxKind.CloseBracketToken;
      stack.push({ index, closing, nested: '' });
    } else if (token === SyntaxKind.CloseBraceToken || token === SyntaxKind.CloseBracketToken) {
      const parent = stack.pop();
      if (!parent || parent.closing !== token || index <= parent.index) continue;
      // Openers on one line share a single control, so "[{" folds to "[{ … }]".
      const outer = stack.at(-1);
      if (outer?.index === parent.index) outer.nested = parent.nested + source[scanner.getTokenOffset()];
      const column = scanner.getTokenStartCharacter();
      const suffix = lines[index].slice(column).trimEnd();
      // In an array of objects the next object may start on the very same line.
      const close = /^[}\]],?$/.test(suffix) ? parent.nested + suffix : '';
      if (index === parent.index + 1 && (!close || !lines[index].slice(0, column).trim())) continue;
      folds.set(parent.index, { end: close ? index : index - 1, close });
    }
  }
  // A pasted fragment may end before its outer object does.
  if (stack.length) {
    const indented = indentationFolds(lines);
    for (const { index } of stack) {
      if (indented.has(index)) folds.set(index, indented.get(index));
    }
  }
  return folds;
}

export const codeFolding = {
  name: 'code-folding',
  code() {
    const lines = this.source.split(/\r?\n/);
    const folds = ['json', 'jsonc', 'jsonl'].includes(this.options.lang)
      ? jsonFolds(this.source, lines)
      : indentationFolds(lines);
    for (const [start, { end, close }] of folds) {
      const { properties } = this.lines[start];
      properties['data-fold-end'] = end + 1;
      if (close) properties['data-fold-close'] = close;
    }
    // The preview should save more space than its button takes up.
    if (lines.length > previewThreshold) this.lines[previewLines - 1].properties['data-preview-end'] = '';
  },
};
