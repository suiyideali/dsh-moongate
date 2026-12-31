# dsh-moongate

[![](https://img.shields.io/badge/powered_by-dsh-4D6BFE?style=flat-square&logo=deepseek&logoColor=white)](https://github.com/deepseek-ai/deepseek-harness)

**A DeepSeek Harness approval gate: deterministic rules first, Flash for the grey area, and a human for everything else.**

`dsh-moongate` is a fork of [`dsh-approval-gate@0.5.0`](https://github.com/suiyideali/dsh-moongate). The data directory and permission preset stay the same.

> Since 0.9.0 the confirmation-learning stack has been removed (session memory, cross-session promotion, graduation, self-learning, semantic reuse, two-stage judging) together with the stop-loss observation log. Everything that remains has deterministic semantics. See [v0.9.0 release notes](docs/releases/v0.9.0.md).
>
> 0.9.3 fixes the DSH 0.3 panel outage (all panel APIs returned 503), silent config resets after a corrupt write, snapshots copying files outside the session, and more; see [v0.9.3 release notes](docs/releases/v0.9.3.md).
>
> 0.9.7 fixes the missing client UI (the "Approval" tab and the auto-approve notice strip) on DSH 0.4.1 and tightens `engines.dsh` to `>=0.3.0-0 <0.5.0-0`; see [v0.9.7 release notes](docs/releases/v0.9.7.md).

## What it does

DSH asks you to confirm every out-of-sandbox operation by default. `dsh-moongate` sits in the middle: **deterministic rules + model judgement + human fallback**. It will not decide to drop your production database, but it stops interrupting you for `git status`, writes inside the current project, or paths under directories you explicitly trust.

| Feature | Description |
| --- | --- |
| **Pipeline** | `DENY keywords → permanent-manual → read-only fast path → project trust → trusted roots → allow rules → Flash (SAFE / hard category / neutral) → human` |
| **Flash judgement** | Safe operations auto-approve; hard categories (deletion, credentials, remote/production, system, bulk) and neutral ones go to the human; timeouts retry once, then fail safe to the human |
| **Read-only fast path** | Strictly read-only `git status` / `gh pr view` / `ls` / `cat` / `grep` / `sed -n` pass immediately after install; whitelisted programs only, no pipes/redirection/command substitution, paths inside the session cwd, no rules or snapshots written |
| **Allow rules** | Match by tool / mode / description substring / operation signature; "Remember this operation" on any approval row writes one immediately |
| **Project trust** | Inside a trusted project root, `edit`/`write` and recognised test/build commands pass; `push` and out-of-root paths still ask |
| **Trusted roots** | Structured target paths (`edit`/`write` arguments, realpath-normalised) must all sit inside one configured root; `bash` requires its command directory to be inside the root and the session cwd. Paths merely mentioned in the reason no longer count |
| **Permanent manual** | `denyRules` matches go straight to the human; rejecting an operation adds a rule automatically so the same operation never asks twice |
| **DENY keywords** | 29 high-risk words by default (`rm -rf`, `force push`, `DROP TABLE`, `credential`, …), editable |
| **Shadow** | Records "would have been auto-approved" candidates but still asks; no rules, no snapshots |
| **Audit & snapshots** | Every decision goes to `audit.log`; auto approvals to `events.jsonl`; out-of-sandbox writes produce snapshots with evidence events |
| **Dashboard** | Stats, approval distribution, 7-day trend, top tools, per-project aggregation, filters and timeline |

Destructive, credential, remote/production, system and bulk operations are **never auto-approved**.

## Install

> **Recommended: install inside the DSH app.** Desktop users should use method one.
>
> Since 0.9.4 it works out of the box: the `auto-approve` preset ships with the plugin bundle. Restart DSH, pick **自动审批（Flash）** in the session permission dropdown, and you are done — no manual `cordis.patch.yml` edit is needed.

### Method 1: inside the DSH app (Desktop)

1. Open **Plugins** in the sidebar.
2. Open the add-plugin menu and choose **Install third-party plugin**.
3. Enter:

   ```text
   github:suiyideali/dsh-moongate
   ```

4. Install, then **Enable now**, then reload/refresh as prompted.
5. **Restart DSH** (quit and reopen on Desktop) and pick **自动审批（Flash）** in the session permission dropdown.
   The preset ships with the bundle. If the entry is missing (or the Settings → Initialize preset card says it is not active), use the one-click fallback below.

### Method 2: CLI (CLI-managed profiles only)

```sh
dsh plugin --profile <profile> add github:suiyideali/dsh-moongate
```

### Migrating from upstream

1. Back up `~/.dsh/auto-approve/`, the profile's `cordis.patch.yml` and `pnpm-workspace.yaml`.
2. Disable/remove `dsh-approval-gate` in plugin management and drop its line from `patchedDependencies`.
3. Install `dsh-moongate`, restart, and confirm only this approval plugin is enabled.
4. The data directory stays `~/.dsh/auto-approve/`; existing rules keep working and the `auto-approve` preset is unchanged.

> Do not enable `dsh-approval-gate` and `dsh-moongate` together — both claim `approval/request`.

### Method 3: patch the upstream package

The full diff lives in `patches/`. Apply it to `dsh-approval-gate@0.5.0` in a CLI-managed profile; keep the upstream package name and do not install the fork alongside it.

## Permission preset (ships with the plugin since 0.9.4)

Since 0.9.4 the plugin's `cordis.patch.yml` overrides the `permission` row from `dsh-base` by id, carrying the `auto-approve` preset in the bundle. Because `dsh-moongate` is listed after `@deepseek-ai/dsh-base` in `dsh.profile.bundles`, its patch is applied after the base `permission` row (no stock bundle after it redefines `permission`; DSH patches replace the whole `config` object, there is no deep merge). **After installing and restarting DSH, the session permission dropdown contains "自动审批（Flash）".**

You only need a fallback when:

- your profile's own `cordis.patch.yml` also defines `- id: permission` (the profile layer is applied after the bundles and replaces the whole preset table; if it lacks `auto-approve`, the bundle preset is shadowed);
- a DSH upgrade renamed the base row/package so the bundle patch no longer matches (DSH logs a patch warning).

In that case open **Approvals → Settings → Initialize preset**: the card expands automatically, click **Configure preset** (writes the running profile, DSH restart required). When the preset is live it shows "active ✓" and "Re-check" will not write a duplicate. You can also add this block to the profile's `cordis.patch.yml` manually:

```yaml
- id: permission
  name: '@deepseek-ai/dsh-permission-presets'
  config:
    presets:
      read-only:
        sandbox: read-only
        approval: ask
      workspace-write:
        sandbox: workspace-write
        approval: ask
      danger-full-access:
        sandbox: danger-full-access
        approval: never
      auto-approve:
        sandbox: workspace-write
        approval: ask
        name: 自动审批（Flash）
        description: Flash judgement with human fallback; dangerous operations always ask.
```

After a restart (quit and reopen DSH Desktop), **自动审批（Flash）** appears in the session permission dropdown.

### Duplicate instances (market hot-mount)

Installing/switching through the plugin market can leave two `dsh-moongate` entries in the running plugin tree (e.g. `include:dsh-moongate` plus a temporary `include:dsh-market:mkt-dsh-moongate` hot-mount row). Since 0.9.4 a single-instance guard makes the first loaded instance the owner (it handles approvals and panel routes); later instances stand down with a warning log — they never answer the same approval twice and never throw duplicate-route errors. If the owner is unloaded, the next instance takes over approval handling (panel routes are registered when an instance loads and are not re-registered on takeover, so a takeover owner handles approvals only).

> Because the 0.9.4 bundle patch carries a `permission` row override (not pure inserts), the plugin market cannot replay it as a hot-mount: installing/enabling 0.9.4 from the market defers to "restart DSH to apply" — that is expected, not an install failure.

## Quick start

1. Pick **自动审批（Flash）** in the session permission dropdown — it only affects that session.
2. Work normally: read-only commands, in-project writes, trusted roots and allow rules pass; Flash SAFE passes; everything uncertain or dangerous asks you.
3. To tighten or loosen:
   - **Remember this operation** on an approval row writes an allow rule; **Forget** removes it;
   - **Approvals → Settings → ⑤ Rules library**: search, inline edit, enable/disable, delete, export, copy evidence events;
   - **② Allow rules / ③ Permanent manual**: maintain deterministic rules by hand;
   - Click **Trust** on a project row to add it to project trust.

## Pipeline

```mermaid
flowchart TD
  A[approval/request] --> B{DENY keyword}
  B -- hit --> H[Human]
  B -- no --> C{denyRules}
  C -- hit --> H
  C -- no --> D{strictly read-only & inside cwd}
  D -- yes --> E[auto: readonly]
  D -- no --> F{project trust / trusted root}
  F -- hit --> G[auto: project/trust]
  F -- no --> I{allow rule}
  I -- hit --> J[auto: rule]
  I -- no --> K[Flash]
  K -- SAFE --> L[auto: flash-safe]
  K -- hard / neutral --> H
  H -- approve --> M[allowed-once]
  H -- reject --> N[rule added to denyRules]
```

- **DENY keywords**: substring match on reason/arguments; a hit goes to the human.
- **Permanent manual**: `denyRules` match tool / mode / category / substring / signature; never reaches Flash.
- **Read-only fast path**: strict read-only commands whose paths stay inside the session cwd; `cd` outside records `READONLY-OUTSIDE` and asks.
- **Project trust**: `edit`/`write` inside a trusted root, recognised test/build commands; bash must have a recognised intent and must not push or hit the network.
- **Trusted roots**: structured targets only (`edit`/`write` argument paths after realpath); `bash` uses the resolved command directory, and merely naming a root in the reason does not pass.
- **Allow rules**: `tool`, `mode`, `contains`, plus legacy `category` / `signature` matching.
- **Flash**: returns `SAFE` or `RISKY:<category>`; only SAFE auto-approves.
- **Rejection**: builds a `denyRules` entry from the operation fingerprint (tool + mode + category + fingerprint); the same operation goes straight to the human next time.

## Settings

Sticky sub-navigation: Initialize / Pipeline / ① DENY / ② Allow rules / ③ Permanent manual / ④ Flash / Shadow / ⑤ Rules library.

## Data files

All under `~/.dsh/auto-approve/`:

| File | Content |
| --- | --- |
| `allowlist.json` | Config plus `allowRules`, `denyRules`, `denyKeywords`, `hardCategories`, `trustRoots`, `projectTrust`, `shadow`, `denyEscalate*` |
| `events.jsonl` | Approval events (auto / escalate / manual-pending / manual-approved / manual-rejected / shadow-candidate); rotated to `events.jsonl.<timestamp>` past 20 MB, keeping 3 files; read lazily and incrementally, caching up to 20000 events in memory, with `/api/auto-approve/events` reporting `truncated:true` beyond that |
| `audit.log` | Per-decision audit (`DENY`, `ALLOW`, `PROJECT`, `TRUST`, `READONLY`, `RISKY`, `MANUAL`, `OUTCOME`, `DENYRULE`, `CONFIG`, `FAILED`, `DEGRADED`, …); rotated to `audit.log.<timestamp>` past 10 MB, keeping 3 files; judge failures record `attempts=` / `kind=` / `took=` |
| `snapshots/` | Content snapshots for auto-approved writes: session-cwd files only, sensitive names (`.env`, `id_rsa`, `.ssh`, …) skipped, dir 0700 / files 0600, auto-cleaned after 14 days |

0.9.0 no longer reads or writes `learning.json` / `memory.json`; old files are ignored and can be deleted.

## HTTP API

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/auto-approve/rules` | `{ warnings, degraded, degradedReason, config, predefined, setup }`; `degraded:true` after a corrupt config was quarantined |
| POST | `/api/auto-approve/rules` | `{ op, kind, value }` — set / add / remove / revert; numeric: `judgeTimeoutMs`, `denyEscalateConsecutive`, `denyEscalateTotal`; `kind:'judgeModel'` pins the judge model (`{provider,model}`, `remove` restores the default) |
| GET | `/api/auto-approve/events?session=…` | Session approval events |
| GET | `/api/auto-approve/project-stats` | Approvals aggregated by cwd |
| GET/POST | `/api/auto-approve/setup` | Detect / write the permission preset |

## Safety boundaries

- **Hard categories never auto-approve**, whatever Flash returns.
- **Rejection is strict**: when no fingerprint can be extracted, the whole category is blocked.
- **Fail safe**: Flash timeouts, errors and unparsable output all go to the human.
- **Shadow is side-effect free**: no rules, no counters, no snapshots.
- **Snapshots are minimal**: session-cwd files only, sensitive paths skipped, 0600 files / 0700 dir, auto-cleaned after 14 days.
- **A corrupt config never resets silently**: `allowlist.json` is quarantined as `allowlist.json.corrupt-<timestamp>` and auto-approval drops to human-only until a valid config is restored; writes are atomic (temp file + rename).
- **Panel APIs require host admission**: DSH 0.3+ uses `connection.admit()` (since 0.9.5 called from a dynamically injected `connection.authentication` child context — cordis redirects the internal `this.authentication` read to the caller context, and calling it from the plugin context threw `without inject` → every panel request 403), DSH 0.2 uses `connection.requestRejection()`; with neither, a local loopback fence still rejects cross-site requests. Unauthenticated `curl` gets 401/403 and admission errors get 500.

## Upgrading from 0.8

- Removed config keys are ignored: `selfLearn*`, `sessionMemory`, `promotionSessions`, `graduation*`, `twoStage`, `stage1*`, `semanticReuse`, `riskyThreshold`, `guard`.
- Legacy `allowRules` with `category` / `signature` still apply (the "legacy learned rule" branch remains); upgrading does not delete them.
- Behaviour change: manual approvals no longer accumulate learn counts or graduate. The same operation asks again unless you remember it or configure a rule/trust.

## Development

```sh
npm test
```

Runs `node --check` and `scripts/smoke.mjs` in a temporary `DSH_HOME`, exercising Shadow, rule hits, read-only paths, project trust, deny rules, rejection escalation and the HTTP API.
