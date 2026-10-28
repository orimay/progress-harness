# Planning and splitting in worker prompts

User request, 2026-10-28 (task 048lh9d1ty66pztd38zg): plan before work like the superpowers
skills do, never bother the user just to offer approaches, and never split work so far that one
go would have cost less. Prompt text lives in `src/extension/harness.ts` (`workBeforeWrite`,
`noSubagentsRule`); tests in `src/extension/plan-split.test.ts`.

## Sources

- **superpowers `writing-plans`** (7.0.0): map files and responsibilities before tasks; "Task
  Right-Sizing" — a task is the smallest unit with its own test cycle worth a fresh reviewer's
  gate; fold setup, config, scaffolding and docs into the task that needs them; split only where
  a reviewer could reject one task while approving its neighbour.
- **superpowers `brainstorming`**: "a quick, clear task — do it, and say what you did"; questions
  only when the user has not worked out what they want. Our workers never talk to the user
  directly, so only the do-it-yourself half applies; real preference calls go to the question page.
- **superpowers `executing-plans` / `subagent-driven-development`**: a plan is executed task by
  task with review between tasks — the same shape as our children running one at a time.
- **Local skills**: `simplify` and `code-review` push the same way — smallest change, no
  speculative structure. No local skill covers decomposition beyond this.
- **Web**: Anthropic, "Building effective agents" (2024) — start with the simplest workflow, add
  orchestrator-worker decomposition only when subtasks can't be predicted up front and the gain
  outweighs latency and cost. Plan-and-Execute / ReAct literature (LangChain "Plan-and-Execute
  Agents", 2024; Wang et al., "Plan-and-Solve Prompting", ACL 2023) — an explicit plan before
  acting improves multi-step accuracy; replanning after each step beats one rigid deep plan.
  Measured here: every child restarts and re-reads brief and code (see the 2026-10-28 measurement
  on one-extend-per-round parents in `harness.ts`).

## Chosen design: one level at a time

- Worker plans silently: files, steps, check per step, logged as one `[decision]`. Never asks the
  user to pick an approach; small clear tasks skip planning.
- Split only when pieces cost less than one go. Fits one run → stays whole.
- When splitting, the parent files only its direct children, all in one command, and declares
  sibling order with `depends` edges. Each child decides its own split when it runs.

Why not a parent planning the whole tree up front: a deep plan is written before the code is
read, so lower levels are guesses that go stale (the replanning finding above); each extra level
filed early is a restart paid whether or not it was needed; and the tracker already brings the
parent back after its children, where it can file another round with real results in hand.
Dependencies between siblings are still planned up front, because they are known at that level
and cost nothing to declare.
