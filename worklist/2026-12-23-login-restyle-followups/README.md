# Login restyle follow-ups (2026-12-23)

Status: **done — all eight items are complete (2026-12-24).**

Started after PR #101 (login restyle, `1f5d84b`) merged to `main`.

This note is the single tracker for the eight follow-ups raised after the login
restyle merged. Work through the list in order, one item per branch and pull
request. Do not mix items, do not change login logic, and tick the list as each
item lands.

## Drift guard

- One item per branch and pull request. Stop and re-rank if an item grows past
  the scope written here.
- No change to login logic, API calls, lockout or validation. These follow-ups
  cover UI, tests, docs and operations only.
- Keep the visual contract from PR #101: banner-faithful backdrop, flat top line
  chart, rising arrow chart tilted onto the floor grid via
  `matrix(1 0.56 0 1 1344 340)`, and light/dark themes driven by the
  `.login-shell` CSS variables. Do not redraw or re-tilt either chart.
- Item 4 must not break theming: the drawing reads CSS variables from the page,
  so one plain `<img>` of a single SVG loses the light/dark colors. Use two
  theme files or a lazily loaded module, and check both themes.
- Do not delete remote branches or change GitHub settings (item 7) without the
  user's explicit yes. Item 3 ends with a recommendation per branch, never a
  silent delete.
- Tests added in items 2 and 8 move the test-count pins in `README.md`,
  `handoff.md` and `SESSION_NOTES.md` in the same commit. A new test file also
  needs its measured duration in `scripts/testDurations.json` and
  `npm run shards:build`.
- Checks before each pull request: `npx tsc --noEmit` for client or test
  changes, `npm run ci:local -- --only static-checks`, `npm run check:ci-parity`,
  `npm run build` plus `npm run check:bundle-budget` for client changes, and
  only the touched test file. The full suite runs in CI.
- A markdown-only commit skips the CI workflow (`.github/workflows/ci.yml`
  `paths`), so a note-only pull request has no checks to wait for.

## Ranked todo (do in this order)

- [x] 1. Check the sign-in page on small screens, with a keyboard, and for text contrast; fix what fails.
- [x] 2. Add a guard so the restyled page cannot silently break in light or dark mode.
- [x] 3. Triage the five feature branches still on GitHub.
- [x] 4. Take the decorative drawing out of the startup JavaScript — closed as not worth it (see §4).
- [x] 5. Share the sign-in color rules as app theme tokens.
- [x] 6. Dispatch the restore drill once and record the result.
- [x] 7. Ask the user to turn on automatic branch delete after merge.
- [x] 8. Pin the sign-in theme rules and the tilted chart in tests.

## 1. Small screens, keyboard and text contrast

- **Why:** the restyle was only viewed at 1280x720. Every user sees this page
  first.
- **Known now (2026-12-23):** `LoginBackdrop` already marks its wrapper
  `aria-hidden="true"`, so screen readers skip the drawing. The stylesheet has
  one responsive rule, `@media (max-width: 1023px)`, for `.login-art`. A first
  look at 360x800 showed no horizontal scroll and the card fits at 335 px wide.
- **Work:** view the page at 360x800, 768x1024, 1024x768 and 1440x900 in light
  and dark. Check tab order (email, password, show/hide, forgot, keep me logged
  in, sign in), visible focus ring on every control, text contrast on muted
  labels and placeholders, and that the card never overlaps or clips on small
  screens. Fix CSS or markup only.
- **Stop rule:** if a fix needs `LoginModal` logic, stop and ask first.
- **Done when:** screenshots at those sizes in both themes look correct, focus
  is visible everywhere, and no text is cut off.
- **Result (2026-12-23):** fixed in PR #103 (`f1a6f2b`): raised light contrast
  and added the keyboard focus ring.
- **Checks:** tsc, static-checks, build plus bundle budget, relevant login/UI
  test.

## 2. Guard so the restyled page cannot silently break

- **Why:** CI has no check for the look. A CSS change could drop the card or the
  backdrop and every check would still pass.
- **Known now:** `tests/uiUxMediumPriority.test.ts` mounts `LoginModal` with the
  test harness and already clicks the Sign In button.
- **Work:** add a test that mounts the login screen and asserts the restyle
  stays: `.login-shell`, `.login-card`, `.login-primary`, the backdrop wrapper
  with `aria-hidden="true"`, the SVG viewBox `0 0 1480 672`, and the tilted
  group `matrix(1 0.56 0 1 1344 340)`. This overlaps item 8: one test file with
  the needed assertions is enough, do not duplicate.
- **Done when:** the test fails if the backdrop, card classes or tilt are
  removed, and passes on the current page in both themes.
- **Checks:** touched test file, tsc, static-checks; move test-count pins if a
  test is added.

## 3. Triage the five branches still on GitHub

- **Why:** they are old work with no open pull requests, and nobody can tell
  what is still real.
- **Branches on 2026-12-23:** `damaged-stock-window` (`32f40fa`),
  `feat/dashboard-premount-prewarm` (`25ed808`),
  `feat/physical-stock-audit-window` (`8f99832`),
  `fix/reconcile-0087-verifier` (`5f50547`), `stock-valuation-window`
  (`399e26e`).
- **Work:** for each branch, check if its commits are already in `origin/main`
  (squash-merged via a pull request) or hold unmerged work. Report one line per
  branch: open a PR, update, or delete, with the evidence.
- **Done when:** the user has a recommendation for all five branches. No
  branch is deleted or closed without their yes.
- **Result (2026-12-24):** all five branches were already merged or redundant;
  with the user's yes all five were deleted. Only `main` remains on GitHub.
- **Checks:** none (read-only).

## 4. Take the decorative drawing out of the startup JavaScript

**Closed 2026-12-23 — not worth it.** Measured on `main` at `f1a6f2b`: `npm run build` then `npm run check:bundle-budget` gave 207.8 kB gzip startup total. Rebuilding with the `LoginBackdrop` import and `<LoginBackdrop />` removed from `LoginModal.tsx` gave 205.2 kB gzip (56 startup chunks instead of 57), so the drawing adds 2.60 kB gzip: chunk `shared-common-LoginBackdrop` is 9.30 kB, 2.60 kB gzip. The saving is above the 1 kB line, but both ways to take it out of startup JavaScript cost first paint or theme fidelity: a lazy module draws the backdrop only after an extra chunk load, and a CSS background needs two copied theme SVGs plus an extra image request that can land after first paint. The stop rule closes the item with no code change.

- **Why:** the startup script at PR #101 was 207.8 kB gzip against a 235 kB
  budget. The inline SVG adds weight for every user before they sign in.
- **Known now:** `client/src/components/common/LoginBackdrop.tsx` (328 lines)
  is imported by `LoginModal.tsx` and draws with CSS variables on `.login-shell`
  and `.dark .login-shell`.
- **Work:** measure what the component adds first (`npm run build` then
  `npm run check:bundle-budget`, compare with the 207.8 kB baseline). If it is
  worth it, move the art to a static asset under `client/public/` used as a CSS
  background with separate light and dark files, or load the module lazily.
  Keep both themes identical and do not flash on first paint.
- **Stop rule:** if the saving is under about 1 kB gzip, or the change costs
  theme fidelity or first paint, mark the item "not worth it" with the
  measurement and close it.
- **Done when:** the drawing renders in both themes and the measured startup
  total is lower; record before and after in this note.
- **Checks:** build plus bundle budget, tsc, static-checks, login/UI tests,
  screenshots of both themes.

## 5. Share the sign-in color rules as app theme tokens

- **Why:** the new page looks finished in both themes; older screens may look
  inconsistent next to it.
- **Known now:** the login theme block sits in `client/src/index.css` under
  `LOGIN PAGE THEME (scoped to .login-shell...)`, with `.dark .login-shell`
  overrides.
- **Work:** audit which of those variables duplicate existing app theme values.
  Move only shared values to a common theme block. Reuse them on one other
  surface (start with the app shell header or sidebar) only if it is safe. Keep
  login-only values scoped to `.login-shell`.
- **Done when:** shared values have one definition, login keeps its exact look,
  and one other surface either uses the tokens or is listed as unchanged with a
  reason.
- **Checks:** tsc, static-checks, build plus bundle budget, UI tests, screenshots
  of login in both themes.

## 6. Dispatch the restore drill once and record the result

- **Why:** `restore-drill` is skipped on pull requests; a fresh result proves
  the backup restore works now.
- **Known now:** the job already runs on `schedule` (Mondays 03:00 UTC) and
  `workflow_dispatch` in `.github/workflows/ci.yml`.
- **Work:** dispatch CI on `main` once, wait for `restore-drill`, and record the
  run URL, date and result here.
- **Done when:** the run is recorded; if it fails, open a fix item with the
  first failing step.
- **Result (2026-12-24):** [CI run 700](https://github.com/yogneoz/ISP-Inventory-Management-System/actions/runs/51492591436)
  on `main` (`f1a6f2b`), `restore-drill` job success, completed 02:35:21 UTC
  ([job log](https://github.com/yogneoz/ISP-Inventory-Management-System/actions/runs/51492591436/job/159131802685)).
- **Checks:** none in the repo.

## 7. Ask for automatic branch delete after merge

- **Why:** PR #101's branch had to be deleted by hand, and three local branches
  later showed "gone".
- **Work:** ask the user to enable "Automatically delete head branches" in the
  repository settings; confirm it after they do.
- **Confirmed (2026-12-24):** "Automatically delete head branches" is on (`delete_branch_on_merge: true`).
- **Done when:** the setting is on, or the user says no and the item closes.
- **Checks:** none.

## 8. Pin the sign-in theme rules and tilt in tests

- **Why:** the existing UI test checks behavior, not the new look.
- **Work:** see item 2. Assert the light and dark theme variables exist on
  `.login-shell` and `.dark .login-shell` in the stylesheet, and assert the
  tilted chart transform. Keep the test in `tests/uiUxMediumPriority.test.ts`
  or a small new `tests/loginRestyle.test.ts`.
- **Done when:** removing a theme override or changing the tilt fails the test.
- **Checks:** touched test file, tsc, static-checks; test-count pins and
  durations if a new file is added.
