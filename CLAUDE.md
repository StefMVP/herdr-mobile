# herdr-mobile

- Check: `bun run check`. For UI changes, also check the flow in a phone-size browser on `bun scripts/demo.ts` (`HM_DEMO_TICK=50` for live updates).
- Land: commit on a branch, then `land submit --repo . --wait` (no GitHub PRs). If you start the `land-herdr-mobile` daemon, set `TMPDIR=~/.cache/land-tmp`: `bun install` goes over the `/tmp` quota.
- Deploy: after each landing, run `git checkout main && git pull && scripts/deploy.sh`. A landing is not done until deploy prints `deployed <hash>`.
- After `herdr-core server restart` or any core change, run `bun scripts/smoke.ts --since <ms before the restart>`: it fails unless Mobile streamed a live terminal after reconnecting.
- README media: `bun scripts/demo.ts & bun scripts/readme-media.ts` makes `docs/readme/` from sample data. Use only made-up names. Approve new images with `repo-guard approve-binary`.
