# AGENTS.md

This file provides guidance to coding agents (Claude, Cursor, Codex, and others) working in this repository. `CLAUDE.md` is only a pointer here.

This app is on Cru's **Pipeline v2**. Merging to `main` deploys nothing. See [How this app ships](#how-this-app-ships).

## Quick Reference

```bash
npm test                                          # Run tests with coverage
npm run test:watch                                # Watch mode (re-runs on change)
npx vitest run tests/unit/core/answer-processor   # Run a single test file (partial path match)
npm run typecheck                                 # TypeScript checking
npm run lint                                      # ESLint
npm run lint:fix                                  # ESLint with auto-fix
npm run build                                     # Bundle to dist/handler.js via esbuild
```

## The loop

Branch off `main` and open a pull request. This repo's ruleset (cru-terraform `applications/family-life/github.tf`) requires two checks by job name, so don't rename either job:

- `test` in `.github/workflows/ci.yml`: install, typecheck, lint, build and test.
- `Validate PR Title` in `.github/workflows/conventional-commits.yml`: the title must be a Conventional Commit (`feat:`, `fix:`, `deps:`, `ci:`).

Squash merge. The title becomes the commit subject and the changelog line.

Work items, error reports and release events are in the Flightdeck project `FLLAMB`. Put an item's key (`FLLAMB-12`) in the PR title or the branch name, and the PR moves that item.

A person merges the Dependabot PRs. Auto-merge isn't set up. Don't add it before the ruleset requires both checks, because GitHub would then merge a bump without waiting for its tests. Stage can't catch a bad bump today either (see [Environments](#environments)).

## What This Does

Syncs WTR (Weekend to Remember) event registrations from ERT (Event Registration Tool) to Salesforce `Staging_Involvement__c`. Runs every 15 minutes via EventBridge.

## Architecture

**Data flow:** ERT REST API → filter/transform → insert into SF staging object

- `src/index.ts` — Named exports of handlers for Datadog wrapper (e.g., `registrationsToSF`)
- `src/handlers/registrations-to-sf.ts` — EventBridge entry point, creates services, runs registrationsToSF, reports errors to Flightdeck
- `src/core/orchestrator.ts` — Main registrationsToSF flow: read SSM cursor → find ministry/activity → fetch conferences → process each → update cursor
- `src/core/conference-processor.ts` — Per-conference: fetch detail, build block lookups, fetch registrations (paginated), transform each registrant, bulk insert to SF
- `src/core/registration-transformer.ts` — Maps an ERT registrant to a `StagingInvolvementRecord`
- `src/core/answer-processor.ts` — Extracts contact/tag fields from block answers using `profileType` and `blockTagType`
- `src/core/field-mapping.ts` — Constants: `TAG_TO_SF_FIELD` map, `CHURCH_ADDRESS_FIELD_MAP`, `EVENT_TYPE_MAP`, status/type helper functions

**Services** (`src/services/`):
- `ErtService` — fetch-based REST client, API key auth, handles pagination
- `SalesforceService` — jsforce v3, OAuth 2.0 client_credentials flow, batched inserts
- `SsmService` — AWS SSM Parameter Store for `lastImportDate` cursor

Services are created via `createServices()` which returns a `Services` type used for dependency injection throughout the sync flow.

**Types** (`src/types/`): `ert.ts` defines all ERT API shapes (ministries, conferences, registrations, answers, pagination). `salesforce.ts` defines `StagingInvolvementRecord` and `InsertResult`.

**Utilities** (`src/utils/`): `logging.ts` provides a structured JSON `logger` with debug/info/warn/error levels (controlled by `LOG_LEVEL` env var). `html.ts` has HTML escaping.

## Key Business Rules

- **Insert-only** to SF staging object (no upsert). SF consumes and removes records after processing.
- **Conference isolation**: `Promise.allSettled` — one conference failing doesn't affect others.
- **Registration filtering**: Skip blank name (checks answers before giving up), skip incomplete (`!registration.completed`).
- **Status calculation**: completed+withdrawn=Canceled, completed+checkedIn=Attended, completed=Registered, else Incomplete.
- **Post-event suppression**: once a conference's event end has passed (local zone, DST-aware — `hasEventEnded` in `field-mapping.ts`), only `Canceled` records are sent; everything else is dropped and counted as `registrantsSuppressedPostEvent`. FamilyLife request (Aug 2026): post-event, SF only needs withdrawals — any other resend carries a stale status that clobbers statuses they set after event close. Fails open: a missing or unparseable end time sends the record. `scripts/reconcile.ts` disables suppression (it must still find records lost pre-event) but holds post-event non-Canceled missing records for manual review instead of inserting them.
- **FL Registration Type**: Prefer `fl_registration_type` tag answer, fall back to parsing registrant type name (Military/Pastor/Attendee).
- **Church address tag**: Note triple 's' in `fl_church_addresss` — this is the actual ERT tag name, not a typo.
- **DATE vs DATETIME columns**: ERT sends every registration timestamp as true UTC, but the SF fields they land in are not all the same type, and a Salesforce DATE column carries no timezone — it keeps whatever calendar date it is handed. Handing one a UTC instant files the *GMT* date, so anything after 20:00 Eastern lands a day late. Which helper to use is decided by the SF column type, not by the ERT value:

  | SF field | SF type | Helper |
  |---|---|---|
  | `Date_Registered__c`, `Date_Cancelled__c` | **DATE** | `utcTimestampToSalesforceDate` (Eastern calendar date) |
  | `Date_Check_In__c`, `ERT_Last_Updated__c`, `Involvement_Registration_Created_Date__c` | DATETIME | `utcTimestampToSalesforce` (precision only) |
  | `Event_Start_Date__c`, `Event_End_Date__c` | DATETIME | `localTimeToSalesforce` (zone-aware; conference times are zone-less wall clock) |

  Re-verify the type before adding a date field — `.../sobjects/Staging_Involvement__c/describe`. Reported by FamilyLife (Mona Horton) Sep 2026; 400 of 2,000 sampled rows were a day late. Fixed in PR #22. Historical records were left as-is.
- **Downstream `Registration__c` is FamilyLife's, not ours**: `Check_in_Date__c` and `ERT_Updated__c` there are DATE columns fed from our DATETIME staging fields. That reduction happens in Salesforce and uses GMT, so it has the same off-by-a-day symptom. We send those correctly; a fix has to come from the FamilyLife SF side.
- **Field lengths**: All string fields are truncated to their real SF column length by `enforceFieldLengths` in `registration-transformer.ts`, driven by `SF_FIELD_MAX_LENGTHS` in `field-mapping.ts` (generated from the production describe endpoint). An over-length value fails the whole `allOrNone` insert, blocking every record in the run. Regenerate the map after SF schema changes.
- **Phone answers**: Sanitized to digits and phone punctuation. A value still over 15 chars, or with no digits, is dropped and logged rather than truncated — a clipped phone number is a wrong one.

## Configuration

Config loaded from env vars via `getConfig()` in `src/config/index.ts` (cached after first call). Required env vars: `ERT_BASE_URL`, `ERT_API_KEY`, `SF_LOGIN_URL`, `SF_CLIENT_ID`, `SF_CLIENT_SECRET`, `SSM_LAST_IMPORT_DATE_PARAM`. Use `resetConfig()` in tests to clear the cache.

## Error reporting

Errors go to Flightdeck (project FLLAMB), not rollbar.com. Flightdeck speaks Rollbar's protocol, so the app uses the official `rollbar` npm package, pointed at Flightdeck. The Lambda's Terraform (`flightdeck = { project = "FLLAMB", errors = true }`) sets these in stage and production:

| Variable | What it is |
|---|---|
| `ROLLBAR_ACCESS_TOKEN` | The server token (SSM parameter, loaded by the secrets wrapper) |
| `ROLLBAR_ENDPOINT` | Where to send errors (`https://flightdeck.cru.org/api/1/item/`) |
| `ENVIRONMENT` | `staging` or `production` |

The code version is `GIT_SHA`, the full commit hash the v2 build passes into the image. Local builds have no `GIT_SHA`, so they fall back to the git short hash esbuild writes into `process.env.SOURCEMAP_VERSION`.

All of it lives in `src/config/rollbar.ts`. Each rule below comes from a real mistake:

- **Point the SDK at `ROLLBAR_ENDPOINT`.** Without it, errors go to rollbar.com, where nobody sees them.
- **Fail closed.** No notifier is built unless the token and the endpoint are both set. Locally and in CI they are absent, and that is normal: nothing is reported and nothing warns. A missing token never fails startup.
- **Flush before the handler returns.** The handler reports with `reportError(err)`, then `await flushErrors()`, which waits for queued reports but never more than 5 seconds. The SDK's own `wait` has no time limit.
- **Never pass a raw event or an ERT or Salesforce response** as extra data to `reportError`. They carry tokens and personal data. Pass plain fields only (ids, counts).
- `captureUncaught` and `captureUnhandledRejections` stay off. The handler catches and reports on its own.
- Never build your own HTTP error reporter, and never commit a token.

What is reported today: only the error that fails a whole run (the handler's `catch`). That includes a failed conference gather, which aborts the run. A conference whose details fail to fetch is only logged as a warning.

## Testing

- Vitest with v8 coverage. Tests in `tests/unit/` mirror the `src/` structure.
- Vitest globals enabled — no need to import `describe`, `it`, `expect`, etc.
- Test setup loads `.env.test` via dotenv (`tests/setup.ts`).
- Pure function tests (answer-processor, registration-transformer, field-mapping) use fixture factories from `tests/fixtures/` — no mocking.
- Fixture factories (all accept partial overrides): `makeRegistration()`, `makeRegistrant()`, `makeAnswer()` in `registrations.ts`; `makeConferenceDetail()` in `conferences.ts`; `makeBlockLookups()` in `blocks.ts`.
- Service tests mock `global.fetch` (ERT, SF) and `@aws-sdk/client-ssm` (SSM) via `vi.mock`.

## Build

- Docker-based Lambda image, built by `build.sh` (forwards `$DOCKER_ARGS`)
- esbuild bundles to CJS (`dist/handler.js`), `@aws-sdk/*` externalized (available in Lambda runtime)
- Datadog for metrics/logs, secrets-lambda-extension for runtime secrets
- Node 24 (see `.tool-versions`)

## How this app ships

This app is on Cru's **Pipeline v2**. The image is built **once** from `main`, and that exact artifact is deployed to stage and then promoted to production. The same image bytes run in both.

- **Merging to `main` deploys nothing.** `.github/workflows/pipeline-v2.yml` has no `push:` trigger. It runs on a nightly schedule (`cron '0 5 * * *'`, 05:00 UTC) and on `workflow_dispatch`. A merged commit sits on `main` until one of those runs. This is true of a docs-only commit too.
- **A build makes a candidate, and the candidate deploys to stage on its own.** Start one on demand with `cru app build -n family-life` (or `gh workflow run pipeline-v2.yml --ref main`), or wait for the nightly build. If `main` has not moved, the build reuses the existing candidate instead of rebuilding.
- **A green pipeline run is not a deployed candidate.** The `Deploy to release-candidate` job only asks the deploy gate (`deploys.cru.org/gate`) to start `deploy-candidate.yml` in [`cru-deploy`](https://github.com/CruGlobal/cru-deploy). The deploy itself is a separate run in that repo: `gh run list -R CruGlobal/cru-deploy --workflow deploy-candidate.yml`.
- **Promote to production** with `cru app promote -n family-life`. It ships the candidate stage is running. The CLI signs you in with Okta and sends the request through the deploy gate, which allows it only for the developers listed in this app's Terraform in `cru-terraform`. Push access to this repo does not count.
- **Roll back** with `cru app rollback -n family-life <release>`, also through the deploy gate. `<release>` is a `release-*` tag or just its build number. `cru app deploys -n family-life --env production` lists them.
- **Ship one urgent fix** with `cru app hotfix -n family-life <commit>` when `main` holds other work that isn't ready for production. Merge the fix to `main` first. The hotfix puts only that commit on top of the release production runs, builds it and deploys it to stage. Then promote as usual.
- **Check what is running** with `cru app status -n family-life` (stage and production) or `cru app deploys -n family-life`.
- **Deploys, promotes and failed builds are announced in Slack**, in the deploy notifications channel.
- **There is no migration step.** The app has no database of its own.
- **`release-*` image tags are permanent.** They are the deploy history. There is no Release Please and no `CHANGELOG.md` bump. The PR title (a Conventional Commit, checked by `Validate PR Title` in `conventional-commits.yml`) becomes the squash commit subject and feeds `deploys.cru.org/changelog`.

### The image is environment-neutral

The build bakes in two identity values, both the same in every environment: `DD_VERSION` (from the Dockerfile `ARG VERSION`, which the v2 build sets to the build stamp) and `GIT_SHA` (the commit the candidate is built from). Everything else that differs by environment arrives at **runtime**. The `aws/lambda/app` Terraform module sets `PROJECT_NAME` and `ENVIRONMENT` as function env vars, and the secrets-lambda-extension loads the `/ecs/family-life/<env>/*` SSM parameters into the environment at cold start. Do **not** re-add `ARG`/`ENV` lines for `PROJECT_NAME`, `ENVIRONMENT` or `BUILD_NUMBER` to the Dockerfile. That would bake an environment into the image and break build-once/promote.

## Infrastructure & secrets

The Terraform is in `CruGlobal/cru-terraform` under `applications/family-life/`: repo settings and the image registry at the top, and the function, its schedule and its settings in `stage/` and `prod/`. Changes there need a DevOps review.

Secrets live in the platform, never in a file in this repo:

```bash
cru app secrets read -n family-life -e <staging|production> --keys <KEY>
cru app secrets create -n family-life -e <staging|production> -k <KEY> -v -   # value on stdin
```

A changed secret reaches the function at its next cold start. A copy that is still warm keeps the old value.

## Do not

- Add a `push:` trigger to `pipeline-v2.yml`.
- Remove the `VERSION` or `GIT_SHA` build args from the Dockerfile, or `$DOCKER_ARGS` from `build.sh`. The pipeline passes its tags and the version through them.

## Conventions

- **Path alias**: `@` maps to `./src` in both vitest and esbuild. Use `@/services/ert` style imports.
- **Unused vars**: Prefix with `_` to satisfy ESLint (`argsIgnorePattern: '^_'`).
- **`noImplicitAny: false`**: Implicit `any` is allowed but `@typescript-eslint/no-explicit-any` is warn-level.

## Scripts

- `scripts/reconcile.ts` — Compare ERT against the SF staging object and report (or with `--apply`, insert) registrations that never arrived. Dry run by default; post-event non-Canceled records are held for manual review, never auto-inserted. `scripts/` is outside `tsconfig` — typecheck it explicitly with `npx tsc --noEmit ... scripts/reconcile.ts`.
  ```bash
  npx tsx scripts/reconcile.ts [--since <ISO-8601>] [--apply]
  ```
- `scripts/run-from-date.ts` — Run the sync locally with a custom `lastImportDate` cursor (requires assumed AWS role for env vars). SSM update is stubbed.
  ```bash
  npx tsx scripts/run-from-date.ts <ISO-8601-date>
  # Example: npx tsx scripts/run-from-date.ts 2026-03-11T20:00:00Z
  ```

## Environments

**Objects:** `Staging_Involvement__c` is what this Lambda writes. (`Staging_Involvement_Object__c` does not exist — that name 404s on the describe endpoint.) FamilyLife's downstream object is `Registration__c`.

**Stage has been broken since 2026-04-28.** Verified 2026-09-08. The Lambda runs on schedule (`lambda-trigger-family-life-stage`, `cron(0 13-23 ? * MON-FRI *)`, ENABLED) and fails every time at `getConferenceIds`:

```
ERT API error 401 for /integrations/conferences: Invalid authorization code: ...5e54
```

`/ecs/family-life/stage/ERT_API_KEY` has not changed since 2026-02-24, so ERT invalidated the key on their side. Needs a replacement from the ERT team. Not IP allowlisting — a local run and the Lambda get the identical error with the identical key fingerprint. Stage Salesforce (`familylife--uat`) creds also fail locally with `invalid_client_id`; untested inside the Lambda because the run dies at ERT first. Expect a second failure there after the key is replaced.

Because the cursor is only written after a successful insert, `/parameters/family-life/stage/ERTSyncLastImportDate` is frozen at `2026-04-28T15:00:07.484Z`. **Consequence: a candidate that deploys to stage verifies nothing,** because every run dies at ERT before it reaches new code. Under Pipeline v1, PRs #20, #21 and #22 were all labeled `On Staging` and deployed to stage without ever executing there.

**Reading logs.** Both environments send their logs to Datadog: `service:family-life env:stage` and `service:family-life env:prod`. Nothing goes to CloudWatch, and the `family-life-stage` SSO role has no CloudWatch permissions anyway. To run the stage function once and see its log right away, use the invoke log tail:

```bash
aws lambda invoke --function-name family-life-stage-registrationsToSF \
  --log-type Tail --payload '{"source":"aws.events","detail-type":"Scheduled Event","detail":{}}' \
  --cli-binary-format raw-in-base64-out /tmp/out.json \
  --query 'LogResult' --output text | base64 -d
```

A thrown handler error surfaces in the response as `Runtime.ExitError: Runtime exited without providing a reason` — that is the Datadog wrapper, not an init crash. The real error is only in the log tail.

**Verifying a transform change without stage.** `processConference` fetches from ERT and *returns* records; the orchestrator is what inserts. So the real pipeline can be run against **production** ERT read-only, writing nothing to Salesforce. Build a `Services` object containing only `ert` (`{ ert } as unknown as Services`), call `processConference` per conference, and correlate each record back to its source registration via ``record.Involvement_External_Id__c === `ERTREG-${registration.id}` ``. Correlate on that, not on `Involvement_Registration_Created_Date__c` — created and completed can straddle midnight and produce false failures. This verified PR #22 across 5,211 records / 86 conferences.

Credentials from `cru app secrets read -e production --keys ...` into a file, then `set -a; . file; set +a`. Do not `eval` with `sed 's/^/export /'` if values could contain shell metacharacters. Delete the file afterward.

## Leftovers you can ignore

Stale references a reader (human or agent) may still trip over:

- **The `staging` branch and the `On Staging` label are retired.** Pipeline v2 has no long-lived `staging` branch and no merge-bot. Deploys go through `cru-deploy`, not a branch merge. The branch may still exist on the remote until it is deleted. Do not merge into it or add the label: the branch still has the old workflow, so a push to it starts a v1 build and deploy.
- **No `build-deploy-lambda.yml`, no `merge-bot.yml`.** The v1 build and deploy workflow and the merge-bot config were removed when the app moved to v2. The only build workflow is `pipeline-v2.yml`.
- **Older PRs and commit messages describe the v1 flow** (label a PR `On Staging` to deploy stage, merge to `main` to deploy production). That flow no longer applies.
- **`version` in `package.json`** never changes. Releases are the `release-*` image tags.

## If you're not sure what to do

Ask before you guess. Open a ticket with DevOps Engineering for anything about the pipeline, the Terraform or secrets.

## Assumed Roles

At the beginning of every conversation, and when resuming conversations, check the following environment variables to see if you have assumed an AWS role:
- ENVIRONMENT: Could be `staging` or `production`, and gives you an idea of which role you have assumed.
- AWS_ACCESS_KEY_ID: If set with a value length > 0, means you have actually assumed the role.
