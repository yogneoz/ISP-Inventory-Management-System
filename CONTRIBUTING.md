# Contributing

Short version: work on a branch, open a pull request, wait for the checks, then
squash-merge. `main` refuses direct pushes.

## Get a working tree

```bash
npm ci
cp .env.example .env          # then edit the values you need
npm run setup:pg -- --force   # schema + demo data for the app database
npm test                      # the suite, against its own database
```

`npm test` never touches the database named by `.env`. It derives an isolated
`<database>_test` (or uses `TEST_DATABASE_URL`), applies `scripts/schema.sql`,
seeds the BS calendar and runs there. `npm run doctor` prints every target, the
variable that decided it, and the calendar row counts of both databases.

## Branch, pull request, merge

1. Start from an up-to-date `main`:

   ```bash
   git checkout main && git pull --ff-only origin main
   git checkout -b fix/short-description
   ```

2. Make the change in small commits. One idea per commit. The history reads
   `type(scope): subject` — `fix(test): …`, `feat(ci): …`, `docs: …`.

3. Push the branch and open a pull request:

   ```bash
   git push -u origin fix/short-description
   gh pr create --fill
   ```

4. Wait for every check. A pull request shows 16 names:

   | Check | What it proves |
   | --- | --- |
   | `static-checks` | typecheck plus the repository convention gates |
   | `static-checks-windows` | the same gates on Windows (paths, CRLF) |
   | `mobile-expo` | the Expo app installs and typechecks with its own compiler |
   | `docker-build` | the Dockerfile builds and the image answers `/api/health` |
   | `partition-window` | the partition window arithmetic and its alarm |
   | `build-and-boot-timing` | fresh install, production build, startup budget |
   | `test-suite (1/6)` … `(6/6)` | the suite in six duration-balanced shards |
   | `test-suite-unsharded` | the whole suite in one process (scheduled runs only) |
   | `docs-count-gate` | every current-state test count matches the real suite |
   | `restore-drill` | backup and restore invariants (scheduled runs only) |
   | `arm auto-merge` | arms Dependabot's weekly update (skipped on other pull requests) |

   A skipped scheduled-only job is normal on a pull request; a red or cancelled
   check never is.

5. Merge with a squash merge, and let it wait for the required checks:

   ```bash
   gh pr merge --auto --squash --delete-branch
   ```

   Without `gh`, the same button is on the pull request page. `main` refuses a
   direct `git push` (GitHub error GH013) because the branch is protected; that
   is the point, not a workaround to find.

## Dependency updates merge themselves

`.github/dependabot.yml` opens the weekly `github-actions` batch as a pull
request. `.github/workflows/dependabot-auto-merge.yml` arms that pull request
with `gh pr merge --auto --merge`, so it lands by itself when the checks pass and
nobody presses merge. It asks for a merge commit, the method the release history
uses.

`gh run list --workflow=dependabot-auto-merge.yml --limit 5` shows each arming
run and what it concluded.

The step needs `contents: write` as well as `pull-requests: write`. With the
pull-request permission alone, the token answers `Resource not accessible by
integration` from `enablePullRequestAutoMerge`.

The monthly npm batches are not armed: they are grouped to be reviewed first. To
arm any pull request by hand, run the same workflow with its number:

```bash
gh workflow run dependabot-auto-merge.yml -f pr=<number>
```

## Run the suite locally

* `npm test` — the whole suite, about 25 minutes, then the docs-count gate.
* `npm test -- --shard 2/6` — one CI shard, the same file list the CI job runs.
  Use it to reproduce a failing shard without a push.
* `npx tsx --test tests/someFile.test.ts` — one file. A database suite run this
  way needs the ledger-purge bypass in `DATABASE_URL`; the runner adds it, a
  bare `npx tsx` does not, and the test says so when it refuses.
* `npm run ci:local` — the four reproducible CI jobs as one command.
* `npm run doctor` — which database each command would touch.

## Test counts in the docs

`README.md`, `handoff.md` and `SESSION_NOTES.md` state the current suite size,
and `npm test` fails when a claim disagrees with the run that just finished. Do
not edit those numbers by hand:

```bash
npm run docs:sync-tests -- 3379
```

## Shard plan

`scripts/testShardPlan.json` assigns every test file to exactly one shard, and
`check:shard-plan` fails on a file that is missing or on a hand-edited plan.

* A new test file needs a measured duration before it can enter the plan:
  run `npm run test:durations`, then `npm run shards:build`.
* To rebalance from real CI numbers instead, download a run's artifacts and
  merge them:

  ```bash
  gh run download <run-id> -p 'shard-durations-*' -D shard-timings
  npm run shards:refresh -- shard-timings
  npm run shards:build
  git add scripts/testDurations.json scripts/testShardPlan.json
  ```

  Commit both files together; the plan is a pure function of the duration table.

## Database precedence, in one line

Setup and seed commands (`setup:pg`, `seed:*`, `doctor`) rank `POSTGRES_DB`
above `DATABASE_URL`; `npm test` overrides `POSTGRES_DB` for every child with
the isolated test database. When in doubt, `npm run doctor`.
