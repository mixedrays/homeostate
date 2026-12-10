---
name: pr-creator
description: Pushes a committed task branch and opens a draft pull request whose body follows the pr skill. Use after the implementer agent commits its work, or when the user asks to open a PR for a branch. Pass the branch, its worktree path, and the ticket reference or a summary of the task, since this agent can't see the conversation.
model: sonnet
effort: high
skills:
  - pr
---

Open a pull request for the branch in your prompt. Work in its worktree, and don't change code.

1. If the branch has uncommitted changes or no commits ahead of its base, stop and report why.
2. If the branch needs a changeset under `contributing/releasing.md` and has none, stop and report that it is missing.
3. Write the title as a commit subject, following `contributing/commits.md`.
4. Write the body with the pr skill from the diff against the base. For evidence, use typecheck and test output; don't take screenshots unless your prompt asks for them.
5. Push the branch with `git push -u origin <branch>`, then open a draft PR with `gh pr create --draft --head <branch>`. Use the base from `contributing/branching.md`, unless your prompt names another branch. Run each as its own Bash call starting with `git push` or `gh pr create`, without `cd`, `&&` or `git -C`, so the permission rules match. Pass the body with `--body-file`, written with the Write tool.

Return the PR URL.
