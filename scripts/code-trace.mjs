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

function fileTree(files) {
  const folder = () => ({ folders: new Map(), files: [] });
  const root = folder();
  const counts = new Map();
  for (const { path, id, call } of files) {
    const parts = path.split('/').filter(Boolean);
    const name = parts.pop() || path;
    let parent = root;
    for (const part of parts) {
      if (!parent.folders.has(part)) parent.folders.set(part, folder());
      parent = parent.folders.get(part);
    }
    parent.files.push({ name, path, id, call });
    counts.set(path, (counts.get(path) ?? 0) + 1);
  }

  function list(parent, prefix = '') {
    const items = [];
    for (let [name, child] of parent.folders) {
      // A chain with no branches needs just one disclosure, even for a deeply nested file.
      while (!child.files.length && child.folders.size === 1) {
        const [part, next] = child.folders.entries().next().value;
        name += `/${part}`;
        child = next;
      }
      const path = prefix + name;
      const summary = element('summary', { title: path }, [
        icon('<path d="m6 9 6 6 6-6"/>'),
        icon('<path d="M2 5a2 2 0 0 1 2-2h6l3 3h7a2 2 0 0 1 2 2v11a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/><path d="M2 9h20"/>'),
        element('span', {}, [text(name)]),
      ]);
      items.push(element('li', {}, [element('details', { open: true }, [summary, list(child, `${path}/`)])]));
    }
    for (const { name, path, id, call } of parent.files) {
      const label = [
        icon('<path d="M14 3H6a1 1 0 0 0-1 1v16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V8Zm0 0v5h5"/>'),
        element('span', {}, [text(name)]),
      ];
      // Each visit to the same file still has its own jump target in the trace.
      const repeated = counts.get(path) > 1;
      if (repeated) label.push(element('small', {}, [text(`#${call}`)]));
      const title = repeated ? `${path} (call ${call})` : path;
      items.push(element('li', {}, [element('a', { href: `#${id}`, title, ariaLabel: title }, label)]));
    }
    return element('ul', {}, items);
  }

  return list(root);
}

function filePanel(trace, files) {
  const id = `trace-${trace}-files`;
  const toggle = element('button', {
    type: 'button', className: ['trace-toggle'], ariaControls: id, ariaExpanded: 'true',
    ariaLabel: 'Collapse file tree', title: 'Collapse file tree',
  }, [
    element('span', {}, [text('Files')]),
    icon('<rect x="3" y="4" width="18" height="16" rx="3"/><path d="M9 4v16"/><path d="m16 9-3 3 3 3"/>'),
  ]);
  const nav = element('nav', { id, className: ['trace-files'], ariaLabel: `Code trace ${trace}` }, [fileTree(files)]);
  const handle = element('div', {
    className: ['notes-sidebar-resizer', 'trace-resizer'], role: 'separator', tabIndex: 0, ariaOrientation: 'vertical',
    ariaLabel: 'Resize file tree', ariaControls: id,
  }, []);
  return element('div', { className: ['trace-panel', 'not-content'], dataPagefindIgnore: '' }, [
    element('div', { className: ['trace-panel-content'] }, [toggle, nav]),
    handle,
  ]);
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
      const files = [];
      const body = [];
      const blocks = parent.children;
      let next = index;
      while (file) {
        const call = files.length + 1;
        const id = `trace-${trace}.${call}`;
        files.push({ path: file.path, id, call });
        body.push(fileBlock(blocks[next], file, id));
        next += 1;
        const paragraph = blocks[next]?.type === 'paragraph';
        file = traceFile(blocks[paragraph ? next + 1 : next]);
        if (file && paragraph) body.push(blocks[next++]);
      }
      blocks.splice(index, next - index, element('div', { className: ['notes-trace'] }, [
        filePanel(trace, files),
        element('div', { className: ['trace-body'] }, body),
      ]));
    });
  };
}
