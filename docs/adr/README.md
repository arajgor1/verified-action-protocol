# Architecture decision records

| ADR | Decision |
|---|---|
| [0001](0001-closed-decisions.md) | v0.1 scope decisions |
| [0002](0002-separate-status-dimensions.md) | Separate execution, verification and recovery status; derive outcome |
| [0003](0003-hand-maintained-types.md) | Hand-maintained TypeScript types checked against schemas |
| [0004](0004-sealed-lookup-and-fresh-keys.md) | Sealed destination lookups and per-attempt destination keys |
| [0005](0005-coordinator-owns-predicates.md) | Adapters read; the core evaluates predicates (split of `verify`) |
| [0006](0006-node-http-no-framework.md) | `node:http` gateway without a web framework |
| [0008](0008-request-key-retention.md) | Request-key retention, tombstones and purge |
| [0009](0009-verifiable-permissions.md) | Verifiable permissions: signed grant credentials, delegation and signed receipts (accepted, protocol 0.2) |
| [0010](0010-activity-cost-lineage.md) | Activity record, cost budgets and task lineage export (accepted, protocol 0.2) |
