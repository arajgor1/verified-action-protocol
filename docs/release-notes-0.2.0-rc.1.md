# VAP 0.2.0-rc.1 release notes

> **Experimental release.** Protocol 0.2 and the APIs may change. Servers accept 0.1 and 0.2
> requests.

## What is new

VAP now shows who authorized an agent, what it was allowed to do and what it cost, and lets
another organization check that without trusting the server that ran the action.

- **Verifiable permissions ([ADR 0009](adr/0009-verifiable-permissions.md)).** A grant can be
  issued as a signed Ed25519 credential for one receiving deployment, with scope, risk ceiling,
  expiry and an optional delegation depth. Delegation chains (up to 4 links) can only narrow
  authority. Each issuer publishes its keys and a signed revocation list; receivers check every
  link before accepting a credential and again before every dispatch, cap what each issuer may
  grant, and wait (instead of acting) when a revocation list cannot be reached. Receipts and
  lineage exports can be returned signed. The new `@verified-action-protocol/credentials`
  package verifies credentials, receipts and lineage with no dependency beyond `node:crypto`.
- **Activity record ([ADR 0010](adr/0010-activity-cost-lineage.md)).** Every request is recorded,
  allowed or refused, with a reason from a closed list. Repeated refusals under one grant are
  flagged for operators and can suspend the task.
- **Cost budgets.** Actions declare a cost estimate; grants and tasks set a cap. VAP reserves the
  estimate before dispatch, settles it against the cost the destination reports, and refuses work
  that would pass the cap or whose cost cannot be estimated.
- **Task lineage export.** `vap lineage export` writes a task's full history (authority, plans,
  decision gates, execution, effects, evidence, cost and refused requests) as W3C PROV-JSON,
  Mermaid, or one offline HTML page.

## Get started

```bash
git clone https://github.com/arajgor1/verified-action-protocol.git && cd verified-action-protocol
docker compose -f examples/quickstart/compose.yaml run --rm demo      # recovery demo
docker compose -f examples/quickstart/compose.yaml run --rm connect   # SDK example
docker compose -f examples/quickstart/compose.yaml down -v            # remove everything
```

Docker with Compose v2 is all you need. Details: the [README](../README.md),
[connect.md](connect.md) and [deployment-docker.md](deployment-docker.md).

## What is in the release

- **npm packages 0.2.0-rc.1** under `@verified-action-protocol`: protocol, credentials (new),
  core, SDK (client and `vap` CLI), PostgreSQL store and adapters. **Do not install `@vap/*`:**
  that scope belongs to an unrelated publisher.
- **Container image:** `ghcr.io/arajgor1/verified-action-protocol@sha256:caab1c4744ee153d02fbb93b31beb3904609d53b6bb084f94d99fc700b85160a`
  (`linux/amd64`, tag `0.2.0-rc.1`), with SBOM and license inventory attached to the release.
- **Database migrations** `0002` to `0004` (activity record, credentials registry, cost ledger),
  applied automatically by the migration job.
- **Supported deployment:** the image by digest as separate Docker containers with PostgreSQL and
  an OIDC issuer ([deployment-docker.md](deployment-docker.md)). The managed Google Cloud
  deployment and the browser adapter remain experimental.

## What was tested

- **Test suites:** 226 tests, 0 failures, on the release source (unit, conformance, faults,
  security, MCP, browser, demo and benchmark), including issuer and receiver deployments
  exchanging credentials, revocation before and after acceptance, a revoked middle link, an
  unreachable revocation list, issuer key rotation, cost caps under concurrent acceptance and
  lineage exports validated against PROV-JSON.
- **Release gates:** secret and identifier scans of the source, its history, every package and
  the schema bundle; image scans with 0 fixable HIGH or CRITICAL findings; the package tarballs
  installed into an empty project; the CI-failure demo and fault scenarios run with the API and
  worker taken from the release image.

## Security notes

SECURITY-NOTES-PENDING

## Limitations

No exactly-once remote effects, universal undo, prompt-injection immunity or compliance claims.
A signed receipt states what the issuing deployment recorded; it is not independent attestation.
Credentials identify subjects by the receiver's authentication, and counting limits are enforced
per receiver. See [limitations.md](limitations.md).

## Feedback

Issues and pull requests are welcome; see CONTRIBUTING.md.
