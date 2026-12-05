# herdr-mobile

- Checks: `bun run check` (types, structural perf lints in `scripts/lint.ts`, and unit tests). UI changes: check the flow in a phone-size browser on `bun scripts/demo.ts` (`HM_DEMO_TICK=50` for live updates).
- Land: this repo uses the `.land` queue, not GitHub PRs. Commit on a branch, then `land submit --repo . --wait`. The queue runs `repo-guard` and `scripts/lint.ts` before it accepts the commit, then `bun run check` and `actions-policy check` on the batch before it pushes `main`. The daemon is the `land-herdr-mobile` user unit; run it with `TMPDIR=~/.cache/land-tmp`, because `bun install` in the verify worktree goes over the `/tmp` quota.
- Deploy: after each landing, run `git checkout main && git pull && scripts/deploy.sh`. A landing is not done until deploy prints `deployed <hash>`.
- README media: `bun scripts/demo.ts & bun scripts/readme-media.ts` makes `docs/readme/` from sample data. Use only made-up names. Approve new images with `repo-guard approve-binary`.
- The service worker loads the page from the network first. Do not make page loads cache-first again: phones then keep the old build after a refresh.
