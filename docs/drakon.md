# Review a DRAKON algorithm

[Open the Workbench controls](workbench.md#review-a-drakon-algorithm) at `/?scene=drakon&mode=plan&drawer=controls`. A starts loading. You open B. When A arrives late, should the application still show A?

The [Workbench adapter](../apps/workbench/src/drakon/language.ts) accepts a small structured silhouette. The application supplies the steps, branch order and answers. [StrateGL](plan-diagrams.md) measures labels and checks, renders and picks the resulting geometry. Neither component evaluates user code.

## Compare the three sources

The [source and cases](../apps/workbench/src/drakon/review.ts) model a request, a decision to display the response and cleanup. The late case opens B while A is in flight. The current case keeps A active. The retry case supplies a temporary failure followed by a successful reply. No network or timer is involved.

| Case | Retry? | Before | Guarded, Cancelled? | Inverted, Current? |
| --- | --- | --- | --- | --- |
| Late | No | Show A, visible A | Yes → Discard A, visible B | No → Discard A, visible B |
| Current | No | Show A, visible A | No → Show A, visible A | Yes → Show A, visible A |
| Retry | Yes, then No | Show A, visible A | No → Show A, visible A | Yes → Show A, visible A |

**Guarded** inserts a question and a discard action in Process. Both outcomes join before the address for Finish. **Inverted** changes the question, its predicate and the answer that continues downward. The two effects keep their physical positions.

Read a branch from its name down to an address or End. On the first attempt in **Retry**, take the right exit to Wait and the marked Request address. Continue at the matching name, then Load A again. The second answer leads down to the Process address. The numbered visits show both attempts. The renderer highlights the union of the local connections, so repeated visits and the common tail add no duplicate strokes. The address itself supplies the jump. The frame carries no execution traffic.

## Supported input

Use plain records and dense, plain arrays with their own data properties. The adapter copies the checked values so later edits to the source cannot change an existing sheet. Each title, branch, action, question, address and end has a unique nonblank string `id`. The prefix `sheet/` identifies installations and is reserved. Supply single-line `text` in the [embedded font](plan-diagrams.md#reserve-space-for-reading) except on addresses and the end. Branch names must be distinct and trimmed.

- A sheet has a `title` and at least two `branches` in reading order. A branch has a name (`id`, `text`), a possibly empty `body` and one `exit`.
- A body holds `action` and `fork` records in order. A fork has two nonempty action lists, `down` and `right`. They meet before the next body element or exit. Several forks in sequence are allowed.
- An exit is an `address` with a `target` branch ID, a `split` or the final `end`. Each arm of a split has a list of zero or more `actions` and its own `address`. The two addresses may name the same branch.
- A fork or split carries a question with `predicateKey` and boolean `downWhen`. The example knows `retry`, `cancelled` and `current`. An answer equal to `downWhen` takes the downward exit. The other answer turns right. Neither wording nor object key order sets the priority.

The adapter checks every branch before resolving addresses. It reports `invalid` for malformed or inconsistent input, `missing-address` for an unknown branch and `unsupported` for constructs or sizes outside the subset. These input diagnostics identify the location or step. Additional fields, coordinates, nested questions, empty arms of a merging fork and loops drawn inside a branch are outside this subset.

Before measuring text, the adapter counts segment references, including shared paths along the frame and at joins. It also checks the minimum drawing cost of the field, distinct segments, outlines, crossbars and non-space glyphs. The adapter counts glyphs once per distinct string, then charges each occurrence, including the target name at each address. Spaces affect width. The subsequent [geometry checks](plan-diagrams.md#reserve-space-for-reading) account for the field size, segments crossing cell boundaries and precision when packed.

The host edits structured data. File import, free-form editing and general program execution are outside this example.

## Build a sheet from data

This smaller example uses two branches. It can repeat the request or finish directly. In the Workbench source directory, pass the structured input to the [silhouette strategy](../apps/workbench/src/drakon/silhouette.ts).

```ts
import type { Sheet } from './drakon/language.js';
import { drawSheet } from './drakon/silhouette.js';

const input: Sheet = {
  title: { id: 'title', text: 'Load map' },
  branches: [
    {
      id: 'request',
      text: 'Request',
      body: [{ kind: 'action', id: 'load', text: 'Load A' }],
      exit: {
        kind: 'split',
        id: 'retry',
        text: 'Retry?',
        predicateKey: 'retry',
        downWhen: false,
        down: { actions: [], address: { kind: 'address', id: 'done', target: 'finish' } },
        right: {
          actions: [{ kind: 'action', id: 'wait', text: 'Wait' }],
          address: { kind: 'address', id: 'again', target: 'request' },
        },
      },
    },
    { id: 'finish', text: 'Finish', body: [], exit: { kind: 'end', id: 'end' } },
  ],
};

const { diagram } = drawSheet(input, 1);
```

[Mount the resulting diagram](engine.md#mounting-a-routed-plan). The strategy measures text at reading size, reserves space for both exit labels, packs each branch around its vertical stem and aligns the address row below the deepest path. When a longer path pushes the address row down, the lower answer stays beside the question. Extending an action or adding a branch requires no input coordinates. The [plan diagram limits](plan-diagrams.md) also apply to the generated frame and its shared strokes.

Use a new number on every edit attempt. The host checks a complete candidate before replacing the sheet. It resolves addresses by branch ID, so a renamed branch changes all corresponding address labels. The three review cases interpret only the actions of the full Load map example. For a different algorithm, supply its facts and action semantics in the application.

To check the adapter and the rendered paths, run `make test app=workbench` and `make test-webgl WEBGL_OPTIONS='workbench-drakon'` after setup. The browser checks compare actual pixels against the unhighlighted sheet, including unvisited exits and the outer frame.

## Reading rules and checks

The reference is V. D. Parondzhanov, [*Yazyk DRAKON. Kratkoe opisanie*](https://www.computer-museum.ru/books/drakon_language.pdf) (in Russian). Links count PDF pages from one. The printed page number is one lower. The last column describes checks in this implementation.

| Source | Reading rule and example | Counterexample and check |
| --- | --- | --- |
| [Fig. 4](https://www.computer-museum.ru/books/drakon_language.pdf#page=3), [p. 10](https://www.computer-museum.ru/books/drakon_language.pdf#page=10), [rules 2–5, 11](https://www.computer-museum.ru/books/drakon_language.pdf#page=28) | Give the algorithm a title such as Load map. Read the row of branch names. Distinguish rectangular actions, hexagonal questions, downward-pointing names, upward-pointing addresses and rounded terminals. | The adapter rejects Start as a title, duplicate names and custom address or end text. Drawing tests check the shapes. |
| [p. 5](https://www.computer-museum.ru/books/drakon_language.pdf#page=5), [pp. 8–9](https://www.computer-museum.ru/books/drakon_language.pdf#page=8), [rules 4–8](https://www.computer-museum.ru/books/drakon_language.pdf#page=28) | Enter at the left. An address names the branch to enter at its head. It may skip a branch. Finish at End on the rightmost stem. | A jump into an action, an early End, a final address or a step after an exit fails validation. |
| [p. 15](https://www.computer-museum.ru/books/drakon_language.pdf#page=15), [p. 18](https://www.computer-museum.ru/books/drakon_language.pdf#page=18), [rules 8–10](https://www.computer-museum.ru/books/drakon_language.pdf#page=28) | Keep the main route on a vertical stem from the name to the leftmost address or End. The example prefers the normal continuation. Equal priorities retain source order. | Drawing tests catch a long label or an inversion moving Show A to the right. Always putting Yes below would change the outcome. |
| [pp. 31–32](https://www.computer-museum.ru/books/drakon_language.pdf#page=31), [Fig. 22](https://www.computer-museum.ru/books/drakon_language.pdf#page=22) | Enter a question from above. Label the downward and right exits Yes and No in the chosen order. Show A and Discard A join once. Retry? has separate address exits. | Input cannot supply a second Yes. Tests check port sides, a single continuation after a join and separate exits without a false join. |
| [p. 24](https://www.computer-museum.ru/books/drakon_language.pdf#page=24), [rules 12–15](https://www.computer-museum.ru/books/drakon_language.pdf#page=28), [Fig. 22](https://www.computer-museum.ru/books/drakon_language.pdf#page=22) | Use continuous horizontal and vertical lines. Share the approach after a join, the header and the lower return line. | Geometry checks reject gaps, diagonals and independent intersections. Tests check owners so unrelated routes cannot share a run even under one ID. |
| [p. 9](https://www.computer-museum.ru/books/drakon_language.pdf#page=9), [p. 13](https://www.computer-museum.ru/books/drakon_language.pdf#page=13), [pp. 88–89](https://www.computer-museum.ru/books/drakon_language.pdf#page=88), [Figs. 86–87](https://www.computer-museum.ru/books/drakon_language.pdf#page=90) | A branch loop returns to itself or an earlier branch. Mark the returning address and its target name with triangles. The repeat may be the downward arm. | A left jump outside a cycle fails validation. Tests catch a lone flag or a marked forward address. |

The adapter requires a route from the first branch to every branch and a possible route from each branch to End. This does not guarantee termination for every sequence of answers. For a left jump from C to B, B must have a path back to C. For example, with A choosing B or C, B going to Done and C going to B, order A, B, C, Done is rejected. Ordering A, C, B, Done makes the jump forward. Giving B another exit to C in the original order makes C to B a genuine return.

English labels, aligned rows of names and addresses, spacing, a crossbar closing each triangular flag and the omission of the arrow on the outer return line are presentation choices. The frame connects the title to names and the bottoms of addresses. End stands apart from the lower line. Only local execution paths carry an accent. There is no wire across the sheet between an address and its destination.
