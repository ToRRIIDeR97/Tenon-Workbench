# Documentation

Start with the root [README](../README.md) for setup and commands, and
[AGENTS.md](../AGENTS.md) for repository rules.

| Path | Contents |
| --- | --- |
| [architecture/](architecture/README.md) | Active desktop (Rust host) and OpenCode components and boundaries |
| [architecture/uml.md](architecture/uml.md) | Master UML views: component, deployment, class, activity, state machine, sequence, coverage index |
| [diagrams/](diagrams/) | Shared SVG diagrams and the scripts that generate them |
| [security/](security/threat-model.md) | Threat model, data classification, approval risk classes, Google planner |
| [product/](product/PRODUCT-BRIEF-V1.md) | Product brief, navigation map, and active feature plans |
| [adr/](adr/) | Architecture decision records; ADR-010 sets the OpenCode base and ADR-014 the Rust desktop host |
| [development/setup.md](development/setup.md) | Development setup pointers and dependency updates |
| [release-operations.md](release-operations.md) | Desktop candidate packaging and verification limits |
| [opencode-upstream.md](opencode-upstream.md) | Pinned OpenCode fork revision and change policy |
| [records/](records/) | Dated cleanup and audit records for the desktop app |
| [records/rust-migration-2026-12-19.md](records/rust-migration-2026-12-19.md) | Electron to Rust migration: benchmark, known gaps and roadmap |
| [records/feature-test-matrix.md](records/feature-test-matrix.md) | Every feature and how it is tested: covered, gap, manual or blocked |
| [records/test-baseline-2026-11-26.md](records/test-baseline-2026-11-26.md) | Baseline run of every test suite on 2026-11-26 |
| [product/feature-backlog.md](product/feature-backlog.md) | Ranked feature backlog after the mobile and sync programme |
| [records/manual-feature-checks-2026-11-27.md](records/manual-feature-checks-2026-11-27.md) | Manual feature checks in the desktop app, 2026-11-27 |
| [records/e2e-first-wave-2026-11-27.md](records/e2e-first-wave-2026-11-27.md) | App e2e first-wave time-outs and other flaky tests, measured and fixed |
| [archive/tauri/](archive/tauri/README.md) | Retired Tauri app: plans, checkpoints, handovers, contracts, and evidence |

ADR-004 and ADR-006 are superseded by ADR-010, and ADR-010's Electron host by ADR-014. ADR-005 and ADR-009 are
partially superseded; their status notes say what still holds. Some security
policies still use Tauri-era wording. Where they disagree with the architecture
document or threat model, those documents win. The latest scope audit is
[records/scope-audit-2026-10-02.md](records/scope-audit-2026-10-02.md).
