# Handoff: Blora Node SDK injected application agents

Finish and submit the requested PR. First inspect the current state. Do not reopen or reimplement finished work.

## Clean checkout

Work only in:

```text
/tmp/blora-agent-injection-pr.ld3aZx
```

Branch:

```text
feat/node-application-agent-injection
```

Base:

```text
origin/main = dc812f822ae51db86f20724f66ca09efe2634814
```

Do not commit or push from `/root/work/Blora-Agent`. That worktree contains extensive unrelated changes. Do not include `sdks/node/browser.test.js` or any unrelated file.

## Requested outcome

Add `createAgent(principal, callbacks)` to the Node application backend while preserving the existing `agentOptions` stdio implementation. TypeScript and runtime validation must require exactly one of the two options. Export structural `ApplicationAgent`, `ApplicationSession`, and `ApplicationRun` contracts. Reuse the existing event and run-result types. Keep all browser HTTP/SSE URLs and payloads unchanged.

The adapter remains responsible for authentication-derived principal isolation, per-user Agent reuse, request ledger and idempotency, event filtering, approval/question callbacks, authorization checks, close behavior, and interruption persistence. Only the stdio branch configures provider, workspace, and SQLite. Host-created Agents handle their own provider, workspace, and storage.

Update `docs/protocols/browser-sdk.md` to state that injected Agents must isolate sessions by user, expose stable increasing event sequences, and support cancellation scoped to one run. Do not wrap beta.1 `cancelActiveRun()` as `ApplicationRun.cancel()`. Do not implement CrewRouter, real device integration, remote access, relaying, pairing, TOTP, Daemon endpoints, or npm publication.

## Existing implementation

The clean checkout already has modifications to:

- `sdks/node/application-backend.js`
- `sdks/node/application-backend.d.ts`
- `docs/protocols/browser-sdk.md`

It also has an untracked test:

- `sdks/node/test/application-backend-injected.test.js`

The offline fake-Agent test currently has five passing tests. It covers per-user initialization and isolation, run submission/status, resumable SSE without duplicate output, request-ID idempotency, interruption without retry, run-scoped cancellation, approval defaults/timeouts/host authorization, and shutdown/decision races.

The last five-test run passed. A full SDK run in the dirty worktree passed 24 tests with one embedded fallback test skipped and zero failures, including the real Chrome application-backend smoke test.

There is a temporary untracked worker binary at `sdks/node/worker/linux-x64/blora-agent-worker`. It is ignored and must not be committed. It was copied from the main worktree so embedded tests run.

## Verification

From the clean checkout, run `git diff --check` and inspect the complete diff.

Run:

```sh
cd /tmp/blora-agent-injection-pr.ld3aZx/sdks/node
BLORA_BIN=/root/work/Blora-Agent/target/debug/blora \
BLORA_DAEMON_BIN=/root/work/Blora-Agent/target/debug/blora \
BLORA_BROWSER_PLAYWRIGHT=/tmp/blora-agent-injection-tools/system-chrome.mjs \
npm test
```

Report the exact pass, skip, and failure counts. The test needs loopback access for the stdio and Daemon compatibility paths. The system Chrome launcher exists at `/tmp/blora-agent-injection-tools/system-chrome.mjs`.

Run the strict TypeScript contract check:

```sh
/tmp/blora-agent-injection-tools/node_modules/.bin/tsc \
  --noEmit --strict --exactOptionalPropertyTypes \
  --module nodenext --target es2022 \
  --typeRoots /tmp/blora-agent-injection-tools/node_modules/@types \
  /tmp/blora-agent-injection-tools/contract.mts
```

Review the acceptance coverage rather than relying only on green tests. In particular verify that an expired cancel cannot cancel a newer run, reconnecting after a sequence does not repeat output, and a pending approval cannot be allowed during or after shutdown.

## Commit and PR

Commit only these four files:

- `docs/protocols/browser-sdk.md`
- `sdks/node/application-backend.d.ts`
- `sdks/node/application-backend.js`
- `sdks/node/test/application-backend-injected.test.js`

Suggested commit message:

```text
feat(sdk): support injected application agents
```

Push over HTTPS. The origin remote is `https://github.com/BloretCrew/Blora-Agent.git`. This credential form has worked:

```sh
git -c credential.helper= \
  -c 'credential.helper=!gh auth git-credential' \
  push origin HEAD:refs/heads/feat/node-application-agent-injection
```

Create a PR against `main`. A PR-body draft is at `/tmp/blora-agent-injection-tools/pr-body.md`. Update it with the exact final test result.

Verify PR creation through `gh pr view`. If CI checks start, inspect them and fix failures within scope. Do not merge the PR and do not publish npm.

## Final response

Return:

- PR URL
- commit SHA
- exact changed-file list
- exact test command and pass/skip/fail counts
- TypeScript result
- any remaining reviewer concern or unverified behavior

Do not claim the PR exists until `gh pr view` confirms it.
