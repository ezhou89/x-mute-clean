# x-mute

**Auto-mute the reply spammers on the accounts you follow, everywhere you use X.**

<!-- TODO: DEMO GIF — terminal running `x-mute run` (dry-run) → score line `score @user keyword="reset pls" tier=sharp … → mute` (when scoring is on) plus the per-cycle summary line `read · matched · acted · skipped · queued · unapplied` → `x-mute run --live` → `x-mute status` -->

> **Status: unreleased.** x-mute has not yet run against live X traffic, and real-world use is unmeasured.

## Why

Big accounts attract the same reply spam over and over: "reset pls" under every Codex post, crypto bait, engagement farming. Browser extensions can hide it, but only in that one browser, and only while it's open.

x-mute works at the account level instead. You pick a few accounts that reliably draw the spam (we call them lightning rods) and the phrases to watch for. x-mute finds those replies and mutes the people who wrote them on your X account. The mute then applies on the mobile apps, on web, and in every client, including places you never see those accounts.

## What you get

- **Rule-based, headless muting.** A short `rules.yaml` of watched accounts and phrases. x-mute runs as a poller on your machine or a small server (Railway config included).
- **Mutes that follow you everywhere.** These are real X mutes, so they apply on iOS, Android, and web, not just in one browser.
- **Safe by default.** Dry-run unless you pass `--live`. Per-cycle, per-hour, and daily-spend circuit breakers. Never mutes anyone you follow. Blocks always wait for your manual `review`. `x-mute undo` reverses only mutes x-mute made itself. It never touches mutes you made yourself, and it does not undo blocks.
- **Built for pay-per-use API costs.** Your keywords go into the X search query, so X filters server-side and you only pay for likely matches. Every hit is still re-checked locally before anything is muted. See [Cost](#cost).

> ⚠️ **Start narrow.** With scoring off, every match is an automatic mute (with scoring on, broad phrases go to review instead). A bare `reset` rule will also catch people reporting real bugs. Prefer phrases like `"reset pls"` or `"please reset"`. Broader phrases like `"codex reset"` catch more legit product talk — read a dry run's match log before going live.

## Quickstart

```bash
git clone https://github.com/ezhou89/x-mute && cd x-mute
npm ci && npm run build            # Node 22
cp rules.example.yaml rules.yaml   # edit watched accounts + phrases
export X_CLIENT_ID=your-client-id  # from your X developer app
node dist/cli/index.js setup       # OAuth + snapshot your existing mutes and follows
node dist/cli/index.js run         # dry run, nothing is muted
node dist/cli/index.js run --live  # when the matches look right
```

You'll need an X developer app (OAuth 2.0, public client) and pay-per-use API credits. Full walkthrough in [Setup](#setup).

## Cost

X restructured its API in February 2026. **There is no free tier and no
Basic/Pro subscription** — access is pay-per-use credits, billed against your
developer account.

| Operation | Price |
| --- | --- |
| Read a post | $0.005 |
| Read mutes/blocks | $0.001 |
| Read own data | $0.001 |
| User-interaction write (mute/block) | $0.015 |

x-mute puts your keywords in the search query itself, not only in the local
matcher, so X filters server-side and you only pay for likely matches:

```
(to:exampleaccount) ("reset pls" OR "reset please" OR "reset plz" OR "pls reset" OR "please reset" OR "codex reset") -"my codex reset" -"used my" -banked -"rolled back" -expired -expires -"didn't get" -"did not get" -"never got" -missing -business -"used the reset" -"after the reset"
```

That is the exact query x-mute builds from `rules.example.yaml`, including its
exclusion phrases (see below).

Every returned post is still re-checked locally before anything is muted. X's
tokenizer is not our matcher, so the query is a *lossy prefilter*, not the
final decision.

### Worked example (measured)

Measured on one week of public replies to `@thsottiaux` (Oct 1–8, 2026), using
free public search counts — not a paid live run of x-mute:

| Scenario | Posts / 7d | Read cost / mo (×$0.005) |
| --- | ---: | ---: |
| No prefilter (`to:` only) | 57,569 | **~$1,234/mo** |
| Bare `reset` prefilter | 7,963 | **~$171/mo** |
| Narrowed phrases (incl. `"codex reset"`) | 316 | **~$6.77/mo** |

Narrowing cut reads **182×** versus reading every reply. Failing to narrow
costs orders of magnitude more on a lightning-rod account.

**Mutes dominate once reads are under control.** That same week matched 278
unique accounts. At $0.015 per mute write, first-time mutes are about
**$4.17/week (~$17.87/mo)** if new beggars keep arriving at that rate — an
upper bound (followed users, existing mutes, and caps reduce it; dry-run
writes nothing). On busy accounts, mute writes usually cost more than the
prefiltered reads.

**Phrase choice still matters for who gets muted.** Broader phrases like
`"codex reset"` have a higher false-positive rate (legit bug reports and
"I used my reset" talk) than `"reset pls"` / `"please reset"`. Keep them in
the example rules if you want coverage, but always read a dry run's match
log before `--live`.

**Exclusion phrases** cut false positives without dropping the keyword.
Each watched rule may list `exclude:` phrases that use the same tokenizer as
keywords. If any exclusion matches, the keyword hit is skipped. When they
fit inside the 512-character search query, x-mute also appends them as
`-"phrase"` / `-word` to save reads; the local check is always authoritative
(X's tokenizer is lossy). Example:

```yaml
watched:
  - username: exampleaccount
    keywords: ["reset pls", "codex reset"]
    exclude: ["my codex reset", "used my", "banked", "rolled back"]
    action: mute
```

### Scoring

Set `scoring.enabled: true` in `rules.yaml` to combine phrase matches with
**local behavioral signals** (no extra paid reads by default):

| Signal | Meaning |
| --- | --- |
| `author_duplicate` | Same account posted the same normalized text before |
| `swarm_duplicate` | Same text seen from several different accounts |
| `cross_rod` | Same account matched under 2+ watched lightning rods |
| `fast_reply` | Reply within `fastReplySeconds` of the parent post |

**Reply speed is free:** search requests `referenced_tweets` (ids only, no
`referenced_tweets.id` expansion) plus `created_at` on the matched tweet.
Parent time comes from the parent snowflake id — not an extra post read.
Expanding the parent tweet would cost another post read ($0.005) and is not
used.

**Phrase tiers.** Optional `sharp:` on a watched rule lists a subset of
`keywords`. Sharp phrases use `weights.phraseMatchSharp` (default 3, equal to
the mute threshold) so a match alone auto-mutes. Everything else is **broad**
(`phraseMatch`, default 1) and goes to review unless other signals push the
score over `mute`. Example: `sharp: ["reset pls", "reset please", "please reset"]`.
`"reset pls"` cleared ≥90% precision (n≥10) on the labeled week;
`"reset please"` (~88%) and `"please reset"` (~89%) fall just short of that
bar and are kept sharp as a deliberate coverage trade-off. `"codex reset"` stays broad.

Decisions: score ≥ `thresholds.mute` → auto-mute (or queue if `action: block`);
score ≥ `thresholds.review` → **review queue**; below → ignore. Dry-run prints
tier + score breakdown. `node dist/cli/index.js review` approves (mute/block) or rejects
(not-spam cooldown). Follow allowlist and spend/action caps still apply.

Volumes vary by account and week. Size `limits.maxSpendUsdPerDay` for
**reads + mutes** on *your* watched accounts after a dry run — see
[Safety](#safety).

## Setup

1. Create an app at [developer.x.com](https://developer.x.com).
2. In the app's settings, enable **OAuth 2.0** and set the app type to
   **Public client**.
3. Set the callback URL to exactly:

   ```
   http://127.0.0.1:8723/callback
   ```

4. Export the app's Client ID:

   ```bash
   export X_CLIENT_ID=your-client-id
   ```

5. Install and build:

   ```bash
   npm ci && npm run build
   ```

6. Copy the example rules file and edit it for the accounts and keywords you
   want to watch:

   ```bash
   cp rules.example.yaml rules.yaml
   ```

7. Authorize x-mute against your X account. This prints an authorization
   URL; open it in your browser and approve. x-mute waits for X's redirect
   on `127.0.0.1:8723`, then snapshots your existing mutes so they're never
   touched by `undo`:

   ```bash
   node dist/cli/index.js setup
   ```

8. Do a dry run first and read the output — nothing is muted yet:

   ```bash
   node dist/cli/index.js run
   ```

9. Once the matches look right, go live:

   ```bash
   node dist/cli/index.js run --live
   ```

## Commands

Run every command as `node dist/cli/index.js <command>`:

| Command | What it does |
| --- | --- |
| `setup` | Authorize with X and snapshot your existing mutes and follows |
| `run` | Poll and log each cycle (dry run); with scoring on, also print a `score … → mute/review/ignore` line per keyword match |
| `run --live` | Poll and act |
| `run --once` | Run one poll cycle, then exit (combine with `--live` to act) |
| `status` | Print today's spend (UTC), actions in the last hour, pending matches, and queued review items |
| `undo [n]` | Unmute the last `n` accounts x-mute muted (default 10) |
| `review` | Approve or reject queued items (gray-zone mutes and explicit blocks) |

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `X_CLIENT_ID` | none | Your X app's Client ID; needed by `setup` and for token refresh |
| `X_MUTE_DB` | `./state.db` | SQLite file holding OAuth tokens and x-mute's history |
| `X_MUTE_RULES` | `./rules.yaml` | Rules file to load |

## Safety

- **Dry-run is the default.** `node dist/cli/index.js run` only logs what it *would* do.
  Acting on the world requires the explicit `--live` flag — it is never a
  config value you can leave flipped after testing.
- **Action circuit breaker.** Hard caps on actions per cycle and per hour
  (`limits.maxActionsPerCycle`, `limits.maxActionsPerHour`). A too-broad rule
  combined with autonomous muting is the disaster case this guards against —
  on breach, x-mute stops the poller and prints the reason (`HALTED: …`)
  to stderr rather than continuing.
- **Spend circuit breaker.** A daily cost ceiling (`limits.maxSpendUsdPerDay`,
  default **$5.00** in `rules.example.yaml`). It is checked against **all recorded
  API spend for that UTC day**: post reads, mute/block writes, user
  lookups, and follow-list and mute-list reads, including spend recorded by
  `setup`, `undo`, and `review`. Size it from a dry run: a busy day can
  spike (in the measured week above, the busiest day peaked around **$2.38**
  in reads+mutes on Oct 6 with narrowed phrases). When the ceiling is hit, x-mute **halts the
  poller** rather than keeping spend going — raise the limit or narrow rules,
  then restart.
- **Follow allowlist.** x-mute never mutes someone you follow; the skip is
  counted under `skipped` in the cycle summary. This also applies when you approve items in `review`. The
  allowlist is refreshed only when `run` starts, and only if it is more than
  24 hours old. A long-running poller does not refresh it, so someone you
  followed after it started is not protected until the poller is restarted
  after the list is more than 24 hours old.
- **Pre-existing mutes are protected.** Anyone you had already muted before
  running `setup` is recorded separately and is never touched by
  `undo`.
- **`undo` exists.** `x-mute undo [n]` unmutes the last `n` accounts x-mute
  itself muted (default 10). It only ever reverses x-mute's own mutes. Blocks
  approved through `review` are not undone; unblock those in X yourself.
- **The circuit breakers guard the poller only.** `maxActionsPerCycle`,
  `maxActionsPerHour`, and `maxSpendUsdPerDay` gate the autonomous poll loop.
  `undo` and `review` are human-invoked, one command at a time, and are not
  gated by them.

## Known limitations

These are documented, deliberate gaps — not bugs waiting to be fixed:

- **`re-set` does not match `reset`.** Matching is whole-word; internal
  punctuation breaks the match.
- **Cyrillic homoglyphs are not folded.** `rеset` (Cyrillic е) will not match
  `reset`.
- **Quoting a keyword to criticize it is a false positive.** `why do people
  reply "reset"` matches, even though the author isn't spamming.
- **`to:username` does not catch replies to other commenters deeper in a
  thread.** Discovery is via `to:` search, not full `conversation_id`
  walking, so only direct replies to the watched account are seen.
- **Downtime beyond 7 days is an unrecoverable gap.** X's search only reaches
  back 7 days, so replies older than that are gone for good if x-mute wasn't
  running to catch them.

## Deploying to Railway

x-mute ships with a `railway.json` that builds with Nixpacks and starts the
poller in `--live` mode.

**Railway's container filesystem is ephemeral.** Every redeploy wipes local
disk. Since x-mute stores OAuth tokens and its entire action history in a
SQLite file, deploying without a persistent volume destroys your
authorization and history on the next deploy.

Before your first deploy:

1. Create a volume on the service and mount it (for example, at `/data`).
2. Set the environment variable so x-mute's database lives on that volume:

   ```
   X_MUTE_DB=/data/state.db
   ```

3. Put your `rules.yaml` on the volume too and point x-mute at it:

   ```
   X_MUTE_RULES=/data/rules.yaml
   ```

4. Set `X_CLIENT_ID` so x-mute can refresh its OAuth token.
5. Authorize on your own machine (`node dist/cli/index.js setup`), then copy
   that `state.db` onto the volume at `/data/state.db` before the service
   starts. `setup` waits for X's redirect on `127.0.0.1:8723`, so it cannot
   complete on the deployed service.

## License

AGPL-3.0-only. See [LICENSE](./LICENSE).

Contributions are accepted under the [Developer Certificate of Origin
(DCO)](https://developercertificate.org/) — no CLA. Sign off your commits
with `git commit -s`.
