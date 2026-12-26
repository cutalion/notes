# notes

`notes` renders a folder of Markdown files as a local site with a sidebar, full-text search, Mermaid diagrams, highlighted code, [code traces](#trace-a-call-across-files), and pages for the source files your notes link to. You run it from the root of a repository. It needs no setup there and writes everything it builds to one hidden folder.

![A note with the notes tree on the left and the page contents on the right](.github/screenshots/reading.png)

| | | |
|---|---|---|
| ![A table that fits in the column and a wider one that grows into the margins](.github/screenshots/tables.png) | ![A sequence diagram in a frame with its title and zoom controls](.github/screenshots/diagram.png) | ![Folded sections and the notes tree floating over the text](.github/screenshots/folding.png) |
| Tables fit in the text column when they can and grow into the margins when they cannot. | Diagrams are drawn in the palette of the site, with a title, zoom, Fit width, and full screen. They fold, and give their source to the clipboard. | Sections fold by their headings, and an unpinned tree floats in on hover. |

## Install

`notes` needs Node 22.12 or newer. Install it from the git repository, either for one project or for your user:

```sh
npm install --save-dev github:cutalion/notes   # one project, run it with `npx notes`
npm install --global github:cutalion/notes     # every project, run it with `notes`
```

The install downloads about 700MB of dependencies, most of it Astro, Mermaid, and Pagefind.

## Use

Run the commands from the root of the repository that holds the notes:

```sh
notes dev            # serve the notes and reload open tabs when a note changes
notes build          # render every note and report the broken local links
notes serve          # build, then serve the result without watching
```

Each command takes the notes folder as an optional argument, for example `notes dev handbook`. Without it, the notes are read from `docs`.

`notes dev` and `notes serve` print the address of the site, `http://127.0.0.1:4321/` by default. When that port is busy and you did not ask for a port, the server takes the next free one. You can run `notes serve docs/foo` and `notes serve docs/bar` in separate terminals. Each site has its own pages, sidebar, and search results, even when both folders contain a file with the same name.

When you add, edit, or delete a note, open tabs for that site reload automatically once the pages, sidebar, and search index are ready.

`notes dev` reports a note with broken frontmatter and keeps serving the rest. It does not check links. `notes build` does: it lists each link to a missing note, heading, attachment, or source line as a warning. With `--strict`, such a link fails the build.

## Options

| Option | Default | Command line | Config file |
|---|---|---|---|
| Notes folder | `docs` | first argument | `dir` |
| Output folder | `.notes` | `--out` | `out` |
| Site title | `<repo folder> Notes` | `--title` | `title` |
| Site description | `Notes of <repo folder>` | | `description` |
| Port | 4321, or the next free one | `--port` | `port` |
| Fail on broken links | no | `--strict` | `strict` |
| Extra Markdown plugins | none | | `remarkPlugins` |

The config file is optional. It is `notes.config.mjs` in the repository root, and the command line overrides it:

```js
export default {
  dir: 'docs/notes',
  title: 'Shop Notes',
  port: 4400,
};
```

`remarkPlugins` takes [remark](https://github.com/remarkjs/remark) plugins, which run on every note. A plugin file lives in your repository, outside this package, so it cannot import the dependencies of `notes`.

## Write a note

A note is a `.md` file anywhere below the notes folder. It can start with YAML frontmatter:

```markdown
---
title: Refund flow
description: How a refund reaches the customer.
---

Body starts here.
```

The frontmatter and each of its fields are optional. Without a `title`, the note takes its title from the `# ` heading that opens it, or else from the file name. The sidebar groups notes by folder. Set `group` to put a note into another group.

`index.md` in the notes folder is the home page. Without it, the home page lists the notes by group.

A file or folder whose name starts with `_` or `.` is not part of the site. Use the `_` prefix for scripts and raw data that sit next to the notes.

Notes support tables, task lists, fenced code with highlighting, callouts such as `:::note` and `:::caution`, and `mermaid` code fences for diagrams.

### Fold code

Click the arrow beside the opening line to fold a JSON object or array, a module, a class, a method, or any indented block. Click the arrow or the ellipsis to open it again. You can also focus the arrow and press Enter or Space. This works in [code traces](#trace-a-call-across-files) too.

Blocks longer than 16 lines show the first 12. The button below the preview shows how many more lines you can reveal. Click it to expand the block, then **Collapse code** to return to the preview. Folding a group makes room for later lines.

The browser remembers your choices for each example until its code changes. **Copy code** and printing include the complete example. Fences marked `json`, `jsonc`, or `jsonl` use matching brackets even without indentation. Other languages use indentation.

![A JSON preview with the customer and first item folded](.github/screenshots/code.png)

### Move entities in an ER diagram

In a Mermaid `erDiagram`, drag a box or focus it and use the arrow keys. Hold Shift for larger steps. Move a box past any edge and the diagram grows to make room. Move it back and the extra space goes away.

Zoom out to spread boxes across the empty space around the diagram. Drag the background to pan. Connections switch sides as you move a box. Line up two boxes horizontally or vertically for a straight connection when the space between them is clear.

Connections spread out along the edges and leave room at the corners when space allows. Small movements keep the branches in order where possible. Other lines stay in place unless the box gets in their way. When you put the boxes back in their original positions, the lines and labels return too. The browser remembers the boxes, lines, and labels for each version of the diagram in this note.

Click **Reset layout** (the circular arrow) to restore the automatic layout. **1:1** resets pan and zoom separately. Copy gives you the original Mermaid code with its title.

To try the [banking profiles example](tests/fixture/docs/guide/banking-profiles.md), run these commands from a checkout with dependencies installed.

```sh
cd tests/fixture
node ../../bin/notes.mjs serve
```

Open **Banking profiles** under **guide**. Drag **Business** past the right edge, then put **BusinessRelationship** between **User** and **Business** [to connect all three in a row](.github/screenshots/banking-profiles.png). Try moving **Country** from above **Business** to below it to see the connection flip.

This demo uses JointJS for plain ER diagrams and supports `stroke` and `stroke-width` on entities. Diagrams with groups or other entity styles use the standard Mermaid renderer.

## Link notes and files

Link another note by its relative path and keep the `.md` extension: `[Refund flow](payments/refunds.md#timeline)`. The link then also works for a person or a tool that reads the Markdown file.

Link a text file of the repository by its relative path, with `#L12` for a line or `#L12-L20` for a range: ``[`Order`](../app/models/order.rb#L12)``. The site shows that file as a highlighted page. A file that is missing from the current checkout gets a page that says so.

Link an image or another binary file the same way. The site serves a repository file only when a note links it.

## Trace a call across files

This [example note](tests/fixture/docs/guide/order-lifecycle.md#capture) follows a payment from the capture job through the payment service to the order model. Choose a file in the tree to jump to its excerpt. If a file appears more than once, the numbers beside its name show which call each link opens. Click a folder to fold its branch, or click an excerpt's header to fold the code.

Drag the divider to resize the tree, or focus it and use the left and right arrow keys. Click **Files** to collapse the tree and the panel icon to bring it back. In a narrow column the tree moves above the code.

![A file tree beside three Ruby excerpts in call order](.github/screenshots/trace.png)

Add `trace` after the language of each code fence. Put the files in call order and start each excerpt with `# path`. Keep the class, method, and call, use `...` for skipped lines, and leave out closing `end` lines. You can put one short Markdown paragraph between consecutive excerpts. A heading or another kind of block ends the trace.

````markdown
```ruby trace
# app/jobs/capture_job.rb
class CaptureJob
  def perform(payment)
    return if payment.captured?
    Payments::Capture.call(payment)
```

```ruby trace
# [app/services/payments/capture.rb](../../app/services/payments/capture.rb#L3-L6)
module Payments
  class Capture
    def self.call(payment)
      result = payment.capture!
      payment.order.pay! if result.success?
```

The webhook can reach `Order#pay!` first. The order rejects a second call.

```ruby trace
# [app/models/order.rb](../../app/models/order.rb#L12-L16)
class Order
  ...
  def pay!
    raise ArgumentError, 'order is not pending' unless status == 'pending'

    @status = 'paid'
```
````

A plain path is a label. Use `# [path](target)` to add a link to a file relative to the note or to a web address. The numbers beside the code count lines in the excerpt. A source link such as `#L12-L16` takes you to the original lines.

## Notes and agents

`skills/notes/SKILL.md` teaches a coding agent where to put a note, how to link code and trace calls, how to title a diagram, and how to check the result with `notes build --strict`. Copy the `skills/notes` folder into the skills folder of your agent, for example `.claude/skills/notes` in your repository. In a project that has `notes` installed, the file is in `node_modules/notes/skills/notes`.

## What it writes

Everything goes to the output folder, `.notes` by default. Sites share the page shell. Each notes folder keeps its pages, caches, and search index in `sites/<folder>-<hash>`. The hash distinguishes paths such as `docs/foo` and `docs-foo`. The output folder ignores itself in git, so your `.gitignore` stays as it is. You can delete the output folder at any time. The next run builds it again.

The first run, and the first run after an update of `notes`, builds the page shell with Astro. That takes about five seconds and about 800MB of memory. After that, Astro does not run: `notes dev` starts in a few seconds, stays under 200MB, and shows a changed note in about a second.

## Develop

```sh
npm install
npm run check          # unit tests, then the Astro and TypeScript check
npm run test:browser   # builds the fixture notes and drives the site in Chromium
npm run test:fixture   # checks automatic reload and peak memory on the dev server
```

The tests use the small repository in `tests/fixture`. The browser tests need a Chromium that Playwright can find, or its path in `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`.
