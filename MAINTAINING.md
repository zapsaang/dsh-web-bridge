# Maintaining `@zapsaang/dsh-web-bridge`

Maintainer-only material: local toolchain, the release gate, verification
evidence, and the npm publishing workflow. This file is repository-only and is
**not** part of the npm tarball (`files` ships `lib` and `cordis.patch.yml`);
user documentation lives in [`README.md`](README.md).

## Toolchain

- Node `24.22.3`, npm `>=11.5.1`, pnpm `12.9.1` (development via corepack); `tar` plus the util-linux `flock` binary. The `promote-latest` CI job additionally installs `npm@11.21.1`: OIDC `npm dist-tag` requires npm `>=11.21.0` (or `>=12.2.0`), and Node `24.22.3` bundles npm 11.19.1.
- The formal Linux A7-A9 gate also needs `getfacl` (ACL inspection) and util-linux `setpriv` (cross-UID/group probes), plus privileges sufficient to switch UID/GID and supplementary groups. These are Linux gate tools, not plugin dependencies; the gate does not install tools or change system groups/accounts.
- The deployment target is Linux. The lease layer spawns the `flock(1)` helper, so the test suite needs it on `PATH`; on macOS it comes from Homebrew, which installs util-linux keg-only and therefore does **not** link `flock` into `PATH` for you:

```sh
export PATH="$(brew --prefix)/opt/util-linux/bin:$PATH"   # macOS only
flock --version                                           # must resolve before running tests
```

- Frozen install: `corepack pnpm install --frozen-lockfile`.
- Tests that bind a private `XDG_RUNTIME_DIR` need a private directory whose ancestor chain is real directories (`$HOME` works). `mktemp -d` already creates it `0700`, which is exactly what the lease directory check requires, so no `umask` change is needed. `/tmp` and `$TMPDIR` do **not** work on macOS: both live under `/var`, which is a symlink to `private/var`, and the ancestor rule rejects symlinks with `ERR_BRIDGE_LEASE_DIRECTORY`.

```sh
export XDG_RUNTIME_DIR="$(mktemp -d "$HOME/.dsh-test.XXXXXX")"
```

## Local release gate (all green before packing)

```sh
set -e                                          # any failed or BLOCKED gate stops before packing
corepack pnpm run typecheck && corepack pnpm run build && corepack pnpm run test
node --test .test-dist/test/dsh/*.test.js
corepack pnpm exec playwright install chromium   # project-pinned Chromium, before browser tests
node --test .test-dist/test/browser/*.test.js
corepack pnpm exec tsc -p tsconfig.test.json --outDir .test-dist-linux
node_path=$(node -p 'process.execPath')           # retain the pinned Node path across sudo
sudo -- env PATH="$PATH" "$node_path" scripts/check-socket-access-linux.mjs  # privileged Linux A7-A9
node scripts/check-examples.mjs                  # deployment examples vs overlay
node scripts/check-pack-files.mjs                # pack allowlist check
```

Run the formal entry on a privileged Linux runner before packing, not as a skipped developer test or a macOS substitute. The foreign-UID workers must be able to traverse every ancestor of the workspace and read the compiled output and `node_modules` — a private home directory (for example `0750` homes, the ubuntu-24.04 default) makes the worker die at module load with a misleading `MODULE_NOT_FOUND`; open the traverse bit (`sudo chmod o+x "$HOME"`) or run from a non-private path first. **BLOCKED is nonzero (exit 2), never PASS**; assertion/runtime failures exit 1. Even a formal A7-A9 PASS leaves deployment A10 NOT RUN until the actual deployment's path ACLs and connector credentials are verified.

### Current candidate checks

The working candidate is `0.1.0-rc.10` with the exact peer trio in `package.json` and README (DSH `0.3.0-rc.3`, Cordis `4.2.1`, Schemastery `3.20.1`); `0.1.0-rc.7` remains for DSH `0.3.0-rc.1`. Bridge runtime source and configuration are unchanged from `0.1.0-rc.7`. The maintainer runs the `0.1.0-rc.10` gates; no PASS is claimed here. The 2026-12-13 passes — the complete local gate set and isolated same-tarball install/boot/rollback acceptance for `0.1.0-rc.7`, plus the actual deployment's A10 checks on published `0.1.0-rc.6` (path ACLs, connector credentials, cross-UID access, real nginx ingress, real Chromium bootstrap, outer-edge denial) — are historical evidence (see Verification evidence) and do not verify `0.1.0-rc.10`. Authenticated outer-path acceptance, outer revocation of a real identity, and a physical device remain **NOT RUN**, so this is not a release or support verdict.

The focused runtime/manifest/deployment-documentation checks are:

```sh
node --test --test-name-pattern='T-P4: (engines and module format|peer dependencies)' test/pack/manifest.test.ts
node --test --test-name-pattern='T-P5' test/pack/examples.test.ts
node scripts/check-examples.mjs
```

Focused PASS results are scoped evidence, not a full-gate or deployment verdict. The examples checker always performs static checks and additionally runs `nginx -t` or `caddy validate` when that binary is on `PATH`; a printed SKIP means that syntax check was NOT RUN. Neither a syntax PASS nor a SKIP starts a profile, browser, or deployment. On 2026-12-13 both `nginx -t` and `caddy validate` ran against the examples with real binaries (via `nix shell`) and passed; deployment A10 was verified that day on the actual deployment running `0.1.0-rc.6`, while authenticated outer-path acceptance, outer revocation, and a physical device remain **NOT RUN**.

Historical `0.1.0-rc.7` CLI probes on 2026-12-13 used fresh isolated `DSH_HOME` directories. Nix Node 24.22.3 failed `web --help` with `node-addon-require-builtin unsupported: Unsupported/no-getter`. Under stock Node 24.22.3, the socket could serve requests before Token registered its provider. Before opening ingress, verify that a fresh private navigation completes bootstrap, retry `303`, and clean `200`. A live process or a non-navigation `401` alone cannot establish readiness.

Before opening ingress, require a fresh private/incognito navigation smoke test that completes bootstrap, retry `303`, and clean `200`. Socket/listener readiness alone is not Token readiness; keep ingress closed if that smoke fails rather than adding a bridge retry.

Acceptance must distinguish Token revocation from outer authorization. Record old-cookie rejection, the state when disconnect only partially fails, and re-login by a principal still authorized to obtain an entry URL separately. Permanent denial belongs to the outer access layer, which must deny the identity before any request reaches the bridge.

For every behavioral change, record the fixed plugin/peer/Node versions, command, expected and actual outcome, exit code, and redacted log path. A genuine behavioral red must execute the intended assertion; a whole-tree compile error or fixture initialization failure is not a behavioral red.

`prepack` runs `npm run build` as the pack gate, so `npm pack`/`npm publish` do not require pnpm on PATH.

### Upstream-sync dry runs

```sh
node scripts/sync-dsh-baseline.mjs --dry-run
node scripts/prepare-upstream-pr.mjs --check-only --json
node scripts/prepare-upstream-pr.mjs --dry-run
```

The sync command compares `latest`/`next` by default; add `--version <version>` for an explicit target. Its dry run modifies no files and runs no install or gates, and an already-synchronized baseline reports `skip`, not `upgrade`. `prepare-upstream-pr --check-only` only reports the decision. For a newer target, `--dry-run` invokes the real sync and verification before rolling back its file changes; none of these outputs is release-gate evidence by itself.

## Pack, inspect, dry-run

```sh
npm pack                                              # real tarball
tar -tzf ./zapsaang-dsh-web-bridge-0.1.0-rc.10.tgz    # inspect contents
npm publish ./zapsaang-dsh-web-bridge-0.1.0-rc.10.tgz --dry-run --tag rc --access public --registry https://registry.npmjs.org/
```

Do not pass `--provenance` locally; provenance comes from CI OIDC only, and a dry run is not proof of authentication or provenance. Per the npm docs, a relative tarball/folder package-spec must begin with an explicit `./` prefix; absolute paths are also accepted.

A scoped package packs under a **flattened** filename — npm drops the leading `@` and turns the scope separator into a dash — so `@zapsaang/dsh-web-bridge` produces `zapsaang-dsh-web-bridge-<version>.tgz`.

## Verification evidence

**Candidate status:** `0.1.0-rc.10` targets DSH `0.3.0-rc.3` (Cordis `4.2.1`, Schemastery `3.20.1`) with unchanged bridge runtime source and config; `0.1.0-rc.7` remains the DSH `0.3.0-rc.1` candidate. No `0.1.0-rc.10` gate or deployment PASS is recorded in this file — the maintainer runs the gates. All entries below are historical: `0.1.0-rc.7` passed the full local gate set and an isolated same-tarball install/boot/rollback acceptance on 2026-12-13 (first entry), and the actual deployment's A10 checks on published `0.1.0-rc.6` passed the same day (second entry). Authenticated outer-path acceptance, outer revocation of a real identity, and a physical device remain **NOT RUN**; none of these entries is promoted into `0.1.0-rc.10` candidate evidence.

### 2026-12-13 local gate and isolated package acceptance (historical `0.1.0-rc.7`)

Candidate `0.1.0-rc.7`, peers DSH `0.3.0-rc.1` / Cordis `4.2.0` / Schemastery `3.20.0`, Node `24.22.3`, pnpm `12.9.1`, `main` working tree on `e8f713d`. CLI probes used the nodejs.org Node 24.22.3 build because the Nix 24.22.3 build fails `dsh web --help` with `node-addon-require-builtin unsupported`. Logs are under `/tmp/opencode/` and are not archived with the repository.

| Check | Exit | Result |
|---|---:|---|
| `corepack pnpm install --frozen-lockfile` | 0 | lockfile up to date |
| `typecheck` / `build` / `test` | 0 | 758 tests, 755 pass, 0 fail, 3 skipped (44.2 s) |
| compiled DSH suite | 0 | 84/84 |
| compiled browser suite | 0 | Chromium 7/7 |
| `check-examples.mjs` / `check-pack-files.mjs` | 0 | static examples pass; 32 packed files |
| `npm pack` | 0 | 32 files, 46,223 bytes, SHA-256 `bfe1483ce3d145ae75696845427d77f93c3e8717fecd144ac591649c8705bcf9` (the pre-README-update pack reproduced the earlier `92d59ec7…9c34`; the isolated acceptance was re-run on this final pack, because the tarball ships README while this file and `docs/` do not) |
| formal Linux A7-A9 (`sudo`, `--compiled-dir .test-dist`) | 0 | `groupPositive=4 strictNegative=2`; A10 NOT RUN; the `$HOME` traverse bit was opened for the run and restored to `0700` |
| `T-H14b` under root | 0 | 1/1 pass, 0 skipped, `EACCES` for the foreign UID |
| `A3` foreign-owner-only under root | 0 | 1/1 pass, 0 skipped, rejected before lock/probe/bind |

Isolated acceptance in a fresh `DSH_HOME` with that exact tarball: default activation (bundle auto-added, row enabled), `disabled: true` in the user layer persisted across a reinstall, a missing `authorities` overlay produced the actionable validation error with no socket, and the correctly overlaid boot created a `0600` socket, served a `200` bootstrap page with a `Secure` `dsh-auth-*` cookie, `303 → /` on the marker retry, and a clean `200` root page; `SIGINT` removed the socket and released the flock.

Rollback from that candidate to `0.1.0-rc.6` + DSH `0.2.2-rc.5` in a second isolated `DSH_HOME`: the old instance started with a `0600` socket, relayed `401` for non-navigation requests, `403` for an untrusted Host, rejected the candidate's cookie (`401`), completed its own bootstrap (`200` / `303` / `200`), and released the lease on exit.

### 2026-12-13 actual deployment (A10), real ingress, and real browser

The live deployment on this host was inspected rather than simulated: DSH `0.2.2-rc.5` serving on `127.0.0.1:3080` with the published plugin `0.1.0-rc.6`, the bridge socket under `/run/dsh-web`, nginx in a rootless podman container on the host network (`proxy_pass http://unix:/dsh-web/session-bridge.sock:/`), and a cloudflared tunnel in front of it.

| Check | Result |
|---|---|
| Path ACLs (`getfacl -p` + `stat`) | `/` `755 root:root`, `/run` `755 root:root`, `/run/dsh-web` `02710 ricardom:dsh-bridge`, socket `0660 ricardom:dsh-bridge`, lock `0600`; every layer carries only base `user::`/`group::`/`other::` entries |
| Connector credentials | `dsh-bridge` is GID `989` with member `xerath`; both `nginx` and `cloudflared` processes run as host uid `30033` with `Groups: 989 999 30033` |
| Cross-UID socket, trusted Host | owner and connector (xerath) receive `401`; a non-member (`nobody`) receives `EACCES` |
| Cross-UID socket, untrusted Host | connector receives `403` |
| Real nginx syntax | `podman exec nginx-core nginx -t` → syntax ok, test successful (exit 0); the vhost keeps `proxy_set_header Host $host` |
| Real ingress end to end | through `https://dsh.01.myeva.cc` resolved to the local listener: non-navigation `401`, document navigation `200` bootstrap (283 B), marker retry `303 → /`, clean `200` (42,046 B, `text/html`) |
| Real browser | a fresh Playwright Chromium context (host-resolver map to `127.0.0.1`) loaded the deployment: `200 /`, `303 /`, `200 /`, assets and `/api/settings/describe` `200`, one `Secure`/`HttpOnly` `dsh-auth-*` cookie, title `DeepSeek Harness`, no page errors |
| Outer identity | unauthenticated `GET https://dsh-devbox-eva01.trojango.link/` → `302` to `trojangolink.cloudflareaccess.com` with `www-authenticate: Cloudflare-Access`; three such requests left the nginx access log unchanged (4989 → 4989), so they never reached the ingress or the bridge |
| Example configs with real binaries | `nix shell nixpkgs#nginx nixpkgs#caddy` then `node scripts/check-examples.mjs`: PASS `nginx -t`, PASS `caddy validate`, PASS static examples |

Still **NOT RUN**: accepting an authenticated outer identity (no Access credential was used), revoking a real outer identity and confirming the denial, and any physical-device check. The deployment also still runs the published `0.1.0-rc.6`; the candidate was not installed into it, so this verifies the deployment contract, not a candidate rollout.

### Historical local baseline

Historical local baseline (2026-11-08; Linux, Node 24.21.0, `@deepseek-ai/dsh` `0.2.2-rc.1`, Cordis `4.1.0`, Schemastery `3.19.0`, util-linux `flock` 2.41.5), not current group-feature proof or a current release verdict: `typecheck` and `build` clean; default gate 540 tests → 537 pass, 0 fail, 3 skipped; DSH suite 62/62; browser suite 7/7; `check-pack-files.mjs` PASS (30 packed files). The three skips are T-H14b (needs `setpriv` to drop to a foreign UID), A7-A9 (needs a real Linux `/proc` and Unix DAC), and the foreign-owner A3 case (needs root). A host sandbox that blocks `chmod` of the setgid bit also fails the group-mode fixtures; run that gate outside such a sandbox. The `flock` dependency is the one environment prerequisite that is easy to miss: without it the whole lease layer fails with `ERR_BRIDGE_LEASE_FLOCK` rather than a clear "tool missing" message.

Later historical local gate (2026-11-08, authority normalization + header boundary + examples): `typecheck` and `build` clean; default gate **677 tests → 674 pass, 0 fail, 3 skipped** (the example gate has a positive and a negative control); DSH suite **69/69**; browser suite **7/7**; `check-examples.mjs` **PASS**; `check-pack-files.mjs` **PASS (32 packed files)** — the two extra files over the pre-authority baseline are `lib/lib/authority.js` and `lib/lib/authority.d.ts`. The browser fixture now passes `--no-proxy-server` so a host system proxy cannot intercept the offline resolver map. Deployment examples are static-checked only; `nginx -t`, `caddy validate`, and real-environment acceptance remain deployment-side (see the README records table).

### Functional evidence (same UID only)

Fresh compiled configuration/group checks passed **24/24**, and readiness checks passed **27/27**. Independent real-server probes observed zero HTTP response bytes on all four pre-ready events at both chmod and final-stat barriers; after validation, navigation/API returned **200** and WebSocket upgrade returned **101**, with accepted-connection closure and the original successful native close callback observed on disposal. The public built `apply` with real pinned DSH passed native cookie bootstrap and protected `/api/native-probe` checks, **401 without a cookie / 200 with the issued cookie**, for omitted and explicit strict and both group directory modes (`02710`, `02750`). These same-UID results are **not cross-UID acceptance** or production ACL/credential evidence. The pinned DSH and browser regression suites passed **60/60** and **7/7**, respectively.

### Soak status

- **PASS (24h bounded soak)**: Full 24-hour (1,440 minutes / 86,391 s) T-H15 soak completed cleanly under `MALLOC_ARENA_MAX=2` (log `soak-24h-rc1.jsonl`): **11,236,697** stub HTTP requests + **2,787,054** real-DSH navigations (each with native token exchange & session bootstrap) + **1,069,102** DSH API probes, **5,050,525** SSE events across 33,750 sessions, **1,072,337** WebSocket messages across 21,609 sessions, **25,058** slow readers, **1,281,146** mid-upload aborts, **1,439** bridge hot-reloads (1/min) and **479** real DSH cold reloads (1/3 min).
- **0 readiness failures**: Every post-reload readiness probe (testing full 401 $\rightarrow$ token exchange $\rightarrow$ bootstrap $\rightarrow$ cookie issuance $\rightarrow$ clean 200 cycle) and the final shutdown probes passed within milliseconds (`counters.readinessFailures === 0`).
- **Bounded RSS plateau (0.72% second-half growth)**: With `MALLOC_ARENA_MAX=2`, RSS settled into a stable working plateau at ~247.5 MB by hour 2 and grew from 251.0 MB at hour 12 to 252.8 MB at hour 24 (+1.8 MB / +0.72% over the entire second half, well inside the $\le 5\%$ pass threshold). glibc malloc arena fragmentation retention was completely bounded over 24 hours of sustained load.
- **V8 JS heap bounded**: `heapUsed` hovered strictly within the baseline window (20–35 MB; `firstMean` 25.9 MB, `lastMean` 31.7 MB, average ~27.5 MB) with complete garbage collection and zero closure or event listener leaks.
- **FDs flat (zero leak)**: File descriptors stayed flat (`firstMean` 61 vs `lastMean` 62, `growthRatio: 1.006`), closing cleanly with zero lingering sockets or pipes on shutdown.
- Historical note: Prior 2-hour shortened soak (`soak-2h.jsonl`) had confirmed the initial slope reduction under `MALLOC_ARENA_MAX=2`. The 24-hour soak now provides certified empirical production evidence for `0.1.0-rc.1`.
- Harness note: persistent connections register with bounded shutdown; harness exits 0 with complete summary telemetry.
- T-H14b (other-UID DAC denial) passes under root; it is a permanent test that skips in non-privileged environments where `setpriv` cannot drop to a foreign UID.

## Releasing

Maintainer instructions, not a record of completed actions. The package already exists on the registry — the maintainer bootstrapped it interactively (`0.0.0-stage` placeholder, then `0.1.0-alpha.1`), so releases now go through the tag-triggered workflow below. Published versions are immutable; every fix needs a new version. The working candidate is `0.1.0-rc.10` for DSH `0.3.0-rc.3` (Cordis `4.2.1`, Schemastery `3.20.1`), keeping the synchronous `webserver/entry-url` bootstrap and bridge config unchanged from `0.1.0-rc.7` (which remains for DSH `0.3.0-rc.1`). The maintainer runs the `0.1.0-rc.10` gates; the 2026-12-13 local-gate, isolated-package, and deployment A10 passes are historical `0.1.0-rc.7` / `0.1.0-rc.6` evidence, not a release verdict or support claim for `0.1.0-rc.10`. Earlier releases retain their historical migration notes in README. README changes only reach the npm page if they land before packing/publishing that version.

The published name is **scoped** (`@zapsaang/dsh-web-bridge`). npm rejects the unscoped `dsh-web-bridge` with a 403 because it is too similar to the existing `dsh-webbridge` package, and that similarity check cannot be appealed — so do not "simplify" the name back to unscoped. The scope is also part of the Cordis load contract: the profile loader resolves the patch row's `name` as a bare module specifier, so `package.json`, `cordis.patch.yml`, and the plugin's exported `name` must always move together. The unscoped name has never been published; the bootstrap created the scoped `@zapsaang/dsh-web-bridge`.

### First publication (bootstrap, already done)

The package was bootstrapped once by the maintainer with an interactive login (2FA) and an explicit tarball publish — `0.1.0-alpha.1` and the `0.0.0-stage` placeholder are on the registry — so this step is not needed again:

```sh
npm login --registry=https://registry.npmjs.org/
npm publish ./zapsaang-dsh-web-bridge-0.1.0-alpha.1.tgz --tag alpha --access public --registry https://registry.npmjs.org/
```

### npm Trusted Publisher

Once the package exists, configure the Trusted Publisher on the `@zapsaang/dsh-web-bridge` npm package for the next unpublished version: GitHub owner `zapsaang`, repository `dsh-web-bridge` (the npm scope and the repository name deliberately differ — the package is scoped, the repo is not), workflow filename `publish.yml`, and an **empty** Environment field; on new settings select **Allow npm publish** and also enable **Allow npm dist-tag** (stage-only is the default); the dist-tag permission is what lets the `promote-latest` job move `latest` over OIDC, and it is independent of the publish permission. The workflow deliberately declares no `environment:`, so the two sides must stay consistent — naming an environment here that the job does not use (or the reverse) makes npm reject the OIDC exchange. Existing connections cannot change their provider fields, but their allowed actions can be updated in place; if the settings UI refuses the change, delete and recreate the connection and land the next publish within 48 hours to validate it. An initial successful OIDC release must land within 2 days of configuration or it expires and must be recreated. See https://docs.npmjs.com/trusted-publishers/.

### Release workflow (`.github/workflows/publish.yml`)

- Two triggers: pushing a tag named `v<version>` (for example `v0.1.0-rc.10`) publishes automatically, and manual `workflow_dispatch` stays available. Dispatch inputs: `expected_version` (required, must match `package.json`, format `X.Y.Z-(alpha|rc).N`) and `publish` (boolean, default `false`). A tag trigger always publishes; a dispatch publishes only with `publish: true` on `refs/heads/main`.
- The tag name is the single source of truth for the version. The version-resolution step strips an optional `v` prefix, exports it as `EXPECTED_VERSION`, and `scripts/check-release.mjs` then requires the ref to be either `refs/heads/main` or a tag naming exactly that version, plus a manifest carrying the same version. Tag-only glob filters (`v*`) are deliberate: Actions branch/tag filters are globs, not regexes, so the strict `X.Y.Z-(alpha|rc).N` check lives in the guard.

```sh
git switch main && git pull --ff-only
git tag -a v0.1.0-rc.10 -m "0.1.0-rc.10"
git push origin v0.1.0-rc.10
```

- The tag must point at a commit that is already on `main`: `verify` re-checks ancestry with `git merge-base --is-ancestor` against `origin/main`, which is why its checkout uses `fetch-depth: 0`. It must also contain the workflow file you intend to run — a tag on an older commit runs that commit's workflow revision.
- Keep the trigger in `publish.yml`. The npm Trusted Publisher is bound to that workflow **filename** (plus its empty environment field), so a second workflow file would require reconfiguring the publisher (and an initial OIDC publish within 2 days of that change). That is also why `promote-latest` is a job in this file rather than its own workflow.
- Job `verify`: full gates (typecheck/build/default tests plus the explicit compiled DSH and browser suites), project-pinned Chromium install, and the compiled privileged formal Linux A7-A9 matrix via `sudo` with the pinned Node path, then real `npm pack` and tarball inspection, `npm publish <tarball> --dry-run`, uploads the tarball as an artifact. A BLOCKED formal gate stops the job before packing; deployment A10 is separate.
- Job `publish`: runs when the trigger is a tag, or when a dispatch passes `publish: true` on `main`; permissions `contents: read, id-token: write`; OIDC Trusted Publisher authentication, no `NPM_TOKEN`. Publishes the exact verified tarball artifact (checksum re-verified), never a rebuild.
- Job `promote-latest`: runs only after `publish` succeeded. It reads the registry's current `latest`, derives the channel of the released version from its version string (`alpha` for `-alpha.N`, `rc` for `-rc.N`, `stable` for no suffix), and runs `npm dist-tag add @zapsaang/dsh-web-bridge@<version> latest` when the released version is strictly newer **and** its channel does not regress (`alpha -> rc -> stable` one-way forward promotion is automatic; `rc -> alpha`, `stable -> rc`, or `stable -> alpha` skip with `channel-downgrade`). Any other state — no `latest`, an unparsable current tag such as `0.0.0-stage`, an equal or older version, or a channel downgrade — is a no-op that exits 0 with the reason in the run summary. It authenticates with OIDC (`contents: read, id-token: write`, no `NPM_TOKEN`) and installs `npm@11.21.1` because Node 24.22.3's npm 11.19.1 cannot manage dist-tags over OIDC; the publish job keeps using the bundled npm. npm normally answers the publish request before the version document is readable ("being processed and may take a few minutes"), so the job polls the version document for up to 180 attempts × 10 s (30 minutes; `PROMOTE_LATEST_PUBLISH_ATTEMPTS` / `PROMOTE_LATEST_PUBLISH_DELAY_MS`) before moving `latest`; a version that never appears still fails closed. It likewise polls the updated dist-tags endpoint for up to 180 attempts × 10 s (30 minutes; `PROMOTE_LATEST_UPDATE_ATTEMPTS` / `PROMOTE_LATEST_UPDATE_DELAY_MS`) to allow CDN replication to converge before verifying the moved tag. The job is idempotent, so if it fails after the publish succeeded, `Re-run failed jobs` re-runs only `promote-latest`.
- `latest` never moves backwards across channels (`stable -> rc/alpha` or `rc -> alpha`); reverting `latest` backwards remains a deliberate manual maintainer action with an authenticated CLI:

```sh
npm dist-tag add @zapsaang/dsh-web-bridge@<version> latest
```

- There is no GitHub Environment, so a tag push publishes **unattended** — no approval step, matching the tag-triggered OIDC setup in the other `zapsaang` npm packages. The gates on this path are the deliberate tag push itself, job `verify`, and the release guard's requirement that the tag name equals the reviewed `package.json` version. Restoring a required-reviewer gate means re-adding `environment: npm` here, setting the same environment in the npm Trusted Publisher config, and allowing the `v*` tag pattern under that environment's "Deployment branches and tags" — a `main`-only rule there blocks a tag-triggered job before OIDC runs.
- Automatic provenance applies only when **both** the GitHub repository and the npm package are public.
- After an authorized publish, verify separately, e.g. for `0.1.0-rc.10`:

```sh
npm view @zapsaang/dsh-web-bridge@0.1.0-rc.10 version dist.attestations --json
npm view @zapsaang/dsh-web-bridge dist-tags --json
```

  and inspect the version page (https://www.npmjs.com/package/@zapsaang/dsh-web-bridge/v/0.1.0-rc.10) for the provenance indicator. The `promote-latest` job records the current `latest`, the released version, and the move/skip reason in the run summary; `npm view @zapsaang/dsh-web-bridge dist-tags --json` is the registry-side check.

### Installing from npm

Check what actually exists: `npm view @zapsaang/dsh-web-bridge dist-tags --json`. Prefer explicit versions (`@zapsaang/dsh-web-bridge@0.1.0-rc.10`) or `@rc`; on a first publication the tag layout can vary, so inspect the registry rather than assuming `latest` exists or that `alpha` can never point at the newest version. `latest` is moved forward automatically by CI within the same channel or one-way along `alpha -> rc -> stable`, and never downgrades channels automatically; moving backwards across channels requires a manual maintainer action.
