import { blockKey, foldedBlocks, rememberBlockFold } from './block-state';

function disclosure(className: string) {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = className;
  button.innerHTML = '<svg aria-hidden="true" viewBox="0 0 24 24"><path d="m6 9 6 6 6-6"/></svg>';
  return button;
}

export function installCodeFolding() {
  const storageKey = `notes:codeFolds:${location.pathname}`;
  const stored = foldedBlocks(storageKey);
  const occurrences = new Map<string, number>();
  const hidden = 'onbeforematch' in document ? 'until-found' : true;

  for (const block of document.querySelectorAll<HTMLElement>('.notes-code')) {
    const code = block.querySelector<HTMLElement>('pre > code');
    if (!code?.querySelector('[data-fold-end], [data-preview-end]')) continue;
    const lines = [...code.querySelectorAll<HTMLElement>('.line')];
    const limit = lines.findIndex((line) => line.hasAttribute('data-preview-end')) + 1;
    if (limit) lines[limit - 1].removeAttribute('data-preview-end');

    // Repeated snippets fold independently, even when their source is identical.
    const hash = blockKey(code.textContent ?? '');
    const occurrence = (occurrences.get(hash) ?? 0) + 1;
    occurrences.set(hash, occurrence);
    const key = `${hash}:${occurrence}`;
    const folded = new Map<number, number>();
    const toggle = limit ? disclosure('notes-code-toggle') : undefined;
    const label = document.createTextNode('');
    let expanded = stored.has(key);

    // The preview counts visible lines. Folding a method makes room for the next
    // one, without losing the folds inside either method.
    const draw = () => {
      let visible = 0;
      let hiddenUntil = 0;
      for (const [index, line] of lines.entries()) {
        const inside = index < hiddenUntil;
        if (!inside) {
          visible += 1;
          hiddenUntil = folded.get(index) ?? 0;
        }
        const hide = inside || (limit > 0 && !expanded && visible > limit);
        if (hide !== Boolean(line.hidden)) line.hidden = hide ? hidden : false;
      }
      if (!toggle) return;
      const more = visible - limit;
      toggle.hidden = more <= 0;
      toggle.setAttribute('aria-expanded', String(expanded));
      if (!toggle.hidden) label.data = expanded ? 'Collapse code' : `Show ${more} more ${more === 1 ? 'line' : 'lines'}`;
    };

    const file = block.closest('.trace-file');
    if (file) code.style.setProperty('--notes-line-number-width', `${String(lines.length).length}ch`);
    for (const [index, line] of lines.entries()) {
      const end = Number(line.dataset.foldEnd);
      if (!end) continue;
      // CSS counters skip hidden rows. The next row still has its original number.
      if (file && lines[end]) lines[end].style.counterSet = `line ${end}`;
      const button = disclosure('notes-code-fold');
      const id = `${key}:${index}`;
      const setFolded = (closed: boolean) => {
        if (closed) folded.set(index, end);
        else folded.delete(index);
        button.setAttribute('aria-expanded', String(!closed));
        button.title = `${closed ? 'Unfold' : 'Fold'} lines ${index + 1}–${end}`;
        button.setAttribute('aria-label', button.title);
      };
      setFolded(stored.has(id));
      button.addEventListener('click', () => {
        setFolded(!folded.has(index));
        draw();
        rememberBlockFold(storageKey, id, folded.has(index));
      });
      // Only the highlighted text belongs in pre.textContent, which Copy code uses.
      line.append(button);
    }

    if (toggle) {
      toggle.append(label);
      block.append(toggle);
      toggle.addEventListener('click', () => {
        expanded = !expanded;
        draw();
        // The file heading accounts for the sticky tree above a narrow trace.
        if (!expanded) (file?.querySelector('summary') ?? block).scrollIntoView({ block: 'nearest' });
        rememberBlockFold(storageKey, key, expanded);
      });
    }

    // Find in page should open only the folds that conceal the match.
    code.addEventListener('beforematch', (event) => {
      const line = event.target as HTMLElement;
      const index = lines.indexOf(line);
      for (const [start, end] of folded) {
        if (start < index && index < end) lines[start].querySelector('button')?.click();
      }
      if (line.hidden && !expanded) toggle?.click();
    });
    draw();
  }
}
