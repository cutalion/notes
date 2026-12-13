import { visit } from 'unist-util-visit';

// Only the first line of a marked fence is a path. A later comment, even one that
// looks like a link, belongs to the code and must never expose a repository file.
export function traceFile(node) {
  if (node?.type !== 'code' || node.meta?.trim() !== 'trace' || node.lang === 'mermaid') return;
  const header = node.value.match(/^#[ \t]+([^\r\n]+)\r?\n/);
  if (!header) return;
  const label = header[1].trim();
  const code = node.value.slice(header[0].length);
  if (!label || !code.trim()) return;

  const link = label.match(/^\[(.+)\]\((\S+)\)$/);
  if (!link) return { path: label, code };
  const [, path, url] = link;
  const web = /^https?:\/\//i.test(url);
  const local = !/^(?:[a-z][\w+.-]*:|\/\/)/i.test(url);
  return { path, code, url: web || local ? url : undefined };
}

function element(hName, hProperties, children) {
  return { type: 'traceElement', data: { hName, hProperties }, children };
}

function text(value) {
  return { type: 'text', value };
}

function icon(paths) {
  return { type: 'html', value: `<svg aria-hidden="true" viewBox="0 0 24 24">${paths}</svg>` };
}

// A narrow label can wrap at a slash without inserting spaces into a copied path.
function pathParts(path) {
  return path.split(/(?<=\/)/).flatMap((part, index) => index ? [element('wbr', {}, []), text(part)] : [text(part)]);
}

function fileLink(path, id) {
  const slash = path.lastIndexOf('/');
  const label = [element('span', {}, [text(path.slice(slash + 1))])];
  if (slash > 0) label.push(element('small', {}, pathParts(path.slice(0, slash))));
  const link = element('a', { href: `#${id}`, title: path, ariaLabel: path }, label);
  return element('li', {}, [link]);
}

function fileBlock(node, { path, url, code }, id) {
  const summary = element('summary', { id, title: path }, [
    icon('<path d="m6 9 6 6 6-6"/>'),
    element('span', {}, pathParts(path)),
  ]);
  const children = [element('details', { open: true }, [summary, { ...node, value: code }])];
  if (url) {
    // A normal Markdown link goes through the same resolver as a link in the paragraph below.
    children.push({
      type: 'link',
      url,
      title: `Open ${path}`,
      data: { hProperties: { className: ['trace-source'], ariaLabel: `Open ${path}` } },
      children: [icon('<path d="M14 4h6v6m0-6L10 14M10 5H5a1 1 0 0 0-1 1v13a1 1 0 0 0 1 1h13a1 1 0 0 0 1-1v-5"/>')],
    });
  }
  return element('div', { className: ['trace-file', 'not-content'] }, children);
}

// A paragraph belongs to the trace only when there is a marked fence on each side.
// It stays Markdown, so inline code, emphasis, and links still work between calls.
export function remarkCodeTraces() {
  return (tree) => {
    let trace = 0;
    visit(tree, 'code', (node, index, parent) => {
      let file = traceFile(node);
      if (!file) return;
      trace += 1;
      const links = [];
      const body = [];
      const blocks = parent.children;
      let next = index;
      while (file) {
        const id = `trace-${trace}.${links.length + 1}`;
        links.push(fileLink(file.path, id));
        body.push(fileBlock(blocks[next], file, id));
        next += 1;
        const paragraph = blocks[next]?.type === 'paragraph';
        file = traceFile(blocks[paragraph ? next + 1 : next]);
        if (file && paragraph) body.push(blocks[next++]);
      }
      const nav = element('nav', {
        className: ['trace-files', 'not-content'],
        ariaLabel: `Code trace ${trace}`,
        dataPagefindIgnore: '',
      }, [element('ol', {}, links)]);
      blocks.splice(index, next - index, element('div', { className: ['notes-trace'] }, [
        nav,
        element('div', { className: ['trace-body'] }, body),
      ]));
    });
  };
}
