# herdr-mobile

- Checks: `bun run check` (types, structural perf lints in `scripts/lint.ts`, and unit tests). UI changes: check the flow in a phone-size browser on `bun scripts/demo.ts` (`HM_DEMO_TICK=50` for live updates).
- Deploy: after each merge to main, run `git checkout main && git pull && scripts/deploy.sh`. A merge is not done until deploy prints `deployed <hash>`.
- The service worker loads the page from the network first. Do not make page loads cache-first again: phones then keep the old build after a refresh.
