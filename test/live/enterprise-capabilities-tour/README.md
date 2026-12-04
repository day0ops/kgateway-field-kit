# enterprise-capabilities-tour live acceptance scripts

Hand-run `curl`/`kubectl` scripts that confirm a **live cluster** actually behaves the way
`config/walkthroughs/enterprise-capabilities-tour.yaml` claims it does - one script per lab
(`lab-003.sh` .. `lab-014.sh`), same hostnames/statuses/headers as that walkthrough's own
`steps`, plus a `run-all.sh` that runs them all and reports pass/fail.

**These are not part of `bun test` and are not run in CI.** This repo's automated tests are
all dry-run/unit style (`bun test test/**/*.test.js`) - there is no live Kubernetes cluster in
CI to run these against. This directory is a separate, SE-run tool: a pre-handoff sanity check
you run yourself, by hand, before handing a generated runbook to a customer - not an automated
gate anything depends on.

## What you need

- A cluster with this project's base install done (`kgwfk base install`, profile
  `enterprise-capabilities-tour`) and the screen(s) you want to check already run live in the
  `enterprise-capabilities-tour` walkthrough, so that screen's `setup` resources currently exist
  on the cluster. See "Resource lifecycle" below before running more than one lab at a time -
  **most screens tear down the previous screen's resources**, so most labs can only pass while
  the tour is currently sitting at (or past, for the few screens nothing later tears down) that
  screen.
- `kubectl` pointed at that cluster, plus `curl`, `jq`, `base64`, and (for lab 005) `openssl`
  on your PATH.
- Network reachability from wherever you run these to each dedicated Gateway's LoadBalancer
  address - typically your own laptop, the same way you'd run the generated runbook's own
  `curl` commands.

## Running

The normal way to use these is **one lab script right after that screen finishes** in a live
walkthrough run, before moving on to the next screen - the same moment you'd eyeball the TUI's
own pass/fail result, just double-checked from a second, independent tool:

```bash
cd test/live/enterprise-capabilities-tour
./lab-007.sh           # right after finishing the 'mtls-termination' screen, before moving on
```

`./run-all.sh` runs every lab in order and reports a final pass/fail summary, but per "Resource
lifecycle" below, most labs will only pass if you've deployed every screen's resources
independently of the walkthrough's own progression (e.g. while developing/debugging the
walkthrough itself) - not after a normal, complete, in-order live run, where only a few screens'
resources are still present at the end. `run-all.sh` prints a reminder of this before it starts.

Each script prints a `PASS`/`FAIL` line per check and exits non-zero if anything failed.
`run-all.sh` runs every script and exits non-zero if any lab failed.

Override the resource names a script looks up via environment variables if your cluster
doesn't use this tour's defaults (e.g. a different namespace):

| Variable                    | Default                     | Used by               |
| --------------------------- | --------------------------- | --------------------- |
| `TOUR_NAMESPACE`            | `kgateway-system`           | every script          |
| `TLS_TERMINATION_GATEWAY`   | `tls-termination-gateway`   | lab-003               |
| `SNI_MATCHING_GATEWAY`      | `sni-matching-gateway`      | lab-004               |
| `WORKSHOP_BACKEND_GATEWAY`  | `workshop-backend-gateway`  | lab-005, 006, 009-014 |
| `MTLS_TERMINATION_GATEWAY`  | `mtls-termination-gateway`  | lab-007               |
| `MULTI_TENANT_MTLS_GATEWAY` | `multi-tenant-mtls-gateway` | lab-008               |
| `CONTROL_PLANE_DEPLOYMENT`  | `enterprise-kgateway`       | lab-006               |

## Resource lifecycle

Every screen in `config/walkthroughs/enterprise-capabilities-tour.yaml` after this one, in tour
order, tears down the previous screen's `setup` resources before applying its own (the same
apply-test-cleanup rhythm the workshop itself uses) - so a lab's resources are normally only live
while the tour is sitting at that exact screen, or at a later screen nothing tears it down from:

| Lab | Screen                   | Torn down when...                                   |
| --- | ------------------------ | --------------------------------------------------- |
| 003 | tls-termination          | screen 004 (sni-matching) begins                    |
| 004 | sni-matching             | screen 007 (mtls-termination) begins                |
| 005 | jwt-validation           | screen 006 (observability) begins                   |
| 006 | observability            | never - deploys nothing of its own; always runnable |
| 007 | mtls-termination         | screen 008 (multi-tenant-mtls) begins               |
| 008 | multi-tenant-mtls        | never - persists through the end of the tour        |
| 009 | buffering                | screen 010 (timeouts-retries) begins                |
| 010 | timeouts-retries         | screen 011 (global-policy-attachment) begins        |
| 011 | global-policy-attachment | screen 012 (backend-config-policy) begins           |
| 012 | backend-config-policy    | screen 013 (rate-limiting) begins                   |
| 013 | rate-limiting            | screen 014 (waf) begins                             |
| 014 | waf                      | never - persists through the end of the tour        |

**After a complete, in-order live run of the whole tour, only labs 006, 008, and 014 still have
their resources live.** Running `lab-003.sh`/`004`/`005`/`007`/`009`/`010`/`011`/`012`/`013` at
that point is expected to fail (or error outright, e.g. a `kubectl get secret`/`get pods` call
finding nothing) - that's the teardown chain working as designed, not a bug in the walkthrough
or in these scripts.

## Notes

- Every dedicated Gateway in this tour terminates TLS with a cert-manager
  `selfsigned-issuer`-issued certificate, which a plain `curl` never trusts. Every `https://`
  request in these scripts passes `-k`, regardless of whether the corresponding walkthrough
  step sets `insecure: true` (that field only controls the live TUI engine's own request
  options, not whether your local `curl` trusts the chain).
- `lab-005.sh` mints its own test JWT the same way `features/auth-jwt-local/runbook.js`
  documents for an SE: it reads the cluster's signing-key Secret live and signs a token with
  it. The private key is never printed or written anywhere but a short-lived temp file, deleted
  immediately after signing.
- `lab-007.sh`/`lab-008.sh` extract client certificates/keys from the cert-manager-issued
  Secrets those screens' `setup` features create, into a temp directory removed on exit.
- `lab-013.sh`'s rate-limiting check fires a burst of 15 requests and asserts the tally (at
  most 10 succeed, at least one is rate-limited) rather than a single request/response -
  mirroring the walkthrough's own `traffic-split` step. It tallies with plain integer counters,
  not an associative array (`declare -A`) - macOS ships bash 3.2 at `/bin/bash` by default, which
  rejects `declare -A` outright, and `#!/usr/bin/env bash` doesn't guarantee a newer one.
