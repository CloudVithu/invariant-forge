# Invariant

**A formal verifier for Jira governance.** Invariant checks workflows, permissions, issue security and linked Confluence pages together. It shows the exact run that breaks a control, and computes the cheapest fix it can prove.

Built on Atlassian Forge. No external network calls.

![A SOX change-control workflow whose Emergency Hold status traps every issue. The lock table shows that no user opens all three locks.](docs/screenshots/sox-deadlock-animator-lock-table.png)

## The problem

Regulated teams review workflow rules, permission schemes and page restrictions one at a time. Each can look correct while their combination is not:

- a contractor edits a picker field, and that field later makes them an approver;
- a status lets only one group out, while its only exit accepts a different group, so every issue that enters is stuck;
- a post function quietly clears the security level that protects health information.

Single-step permission checks and dead-end lints pass all three.

## What it does

| | |
|---|---|
| **Find** | Explores every reachable combination of status, people fields, resolution and security, and returns the shortest run that breaks an invariant |
| **Explain** | Plays that run on the workflow, with the permission that allowed each step and the state after it |
| **Fix** | Solves an exact 0-1 program for the cheapest set of changes, then verifies the patched model again |
| **Certify** | Issues a SHA-256 certificate only when a complete search found no violation |
| **Enforce** | Checks each transition at run time, including whether this person already submitted this issue |

Five invariant families: segregation of duties (`INV-SOD-01`), contractor escalation (`INV-ESC-02`), deadlock (`INV-DLK-03`), confidentiality (`INV-PHI-04`) and resolution integrity (`INV-INT-05`).

### Minimum repair

![Three repair strategies for the SOX blueprint: naive revocation costs 54 and still fails, greedy costs 6, the exact solver costs 4.](docs/screenshots/sox-minimum-repair-54-vs-6-vs-4.png)

Cost counts each edit plus the required work it breaks. On the SOX blueprint, naive revocation costs 54, breaks three required paths and still leaves three violations. The exact solver costs 4 and breaks none. Greedy finds 6 here, and ties with the exact solver on the HIPAA and FDA blueprints.

### Proof certificate

![A certificate for a simulated repair, with its digest and the properties checked.](docs/screenshots/simulated-repair-unsat-certificate.png)

### Issue panel

![The issue panel blocks a submitter from approving their own change and flags an exposed Confluence page.](docs/screenshots/issue-compliance-panel.png)

*Screenshots show the built app running its real resolvers. Blueprint data is synthetic, and the issue panel reads a mocked Jira site.*

## Architecture

```mermaid
flowchart LR
  subgraph Surfaces
    A[Admin and project pages]
    P[Issue panel]
    R[Rovo agent]
    M[MCP server]
    V[Workflow validator]
    T[Weekly privacy trigger]
  end
  subgraph Forge functions
    U[UI resolvers]
    S[Proof actions]
    G[Transition gate]
    L[Privacy lifecycle]
    E[Engine: quotient, checker, MILP, CEGAR]
    D[Jira and Confluence adapters]
  end
  K[(Forge KVS)]
  A --> U
  P --> U
  R --> S
  M --> S
  V --> G
  T --> L
  L --> K
  L -- account IDs --> Y[Atlassian Personal Data Reporting]
  U --> E
  U --> D
  S --> E
  G --> E
  G --> D
  U --> K
  S --> K
  G --> K
  D -- REST --> J[Jira and Confluence]
```

| Path | Contents |
|---|---|
| `src/engine/` | Quotient, three-valued guards, model checker, MILP solver, repair loop |
| `src/adapters/` | Reads Jira and Confluence into a model; turns a repair into workflow updates |
| `src/services/` | Rovo and MCP actions, transition gate, change-history analysis, storage, personal data lifecycle |
| `src/blueprints/` | SOX, HIPAA, FDA and compliant reference models |
| `ui/` | Admin workbench and issue panel |

## The mathematics

**Bisimulation quotient `U/~`.** Give each user a signature: the groups, (project, role) pairs and accounts the model names that apply to them, plus the contractor and clearance flags. Users with equal signatures are interchangeable: swapping them in any run gives another valid run. One class needs only a few representatives. The SOX blueprint's 12 users form 6 classes.

**Product automaton `M = W × P × S`.** Workflow, permissions and security are explored together, for one candidate user `u` per class:

```
state = (status, assignee, approver, reporter, resolution set, security active,
         submitted(u), approved(u))
```

Guards take **Kleene** values in {false, unknown, true}, where *all* is min and *any* is max. An unknown rule counts as possibly true when searching for violations and as not true when proving that somebody can always leave a status. Safety is over-approximated, and progress is never assumed. A chain of steps inside a status proves no more than its weakest step.

**The app's own validator** is read asymmetrically. The runtime gate blocks what this model proves wrong, so it cannot also be an input to that proof: when searching for violations it lets everything through, and findings behind it stay definite. At run time it can still refuse (no saved model, unknown actor, or your own submission), so it never counts as a guaranteed way out. A status whose only exits carry it makes the certificate `modulo-opaque-rules`; one with an ungated exit, such as *Reject*, stays `exact`. Another app's validator remains unknown.

| Invariant | Property |
|---|---|
| `INV-SOD-01` | ∀u. AG ¬(submitted(u) ∧ approved(u)) |
| `INV-ESC-02` | ∀u ∈ Contractors. AG ¬(executes(u, approve) ∨ executes(u, deploy)) |
| `INV-DLK-03` | ∀s ∉ DONE. AG (at(s) → EF ¬at(s)), and ∃u. enabled(u, create) |
| `INV-PHI-04` | ∀u ∉ Cleared. AG (confidential → ¬views(u)); AG (confidential → AX confidential); ∀p ∈ LinkedPages. viewers(p) ⊆ Cleared |
| `INV-INT-05` | AG (status ∈ DONE ↔ resolution set) |

**Repair as an exact 0-1 program.** Each available change `j` costs its edit weight plus the weight of every required path it breaks by itself:

```
min  Σ c_j z_j
s.t. Σ_{j ∈ B_i} z_j ≥ 1                                    trace i must be defeated
     Σ_{j ∈ R_i} z_j − Σ_{j ∈ B_i} z_j ≤ |R_i| − 1           the same, for traces that need changes R_i
     Σ_{j ∈ F_k} z_j ≤ |F_k| − 1                             never empty a guard
     z ∈ {0,1}ⁿ
```

Depth-first **branch and bound** prunes with the larger of two lower bounds: a dual packing bound (feasible `y ≥ 0` with `Aᵀy ≤ c`, so `yᵀb ≤ cᵀz` by **weak duality**) and the best single-row fractional cover.

**CEGAR.** Solve, apply, verify. Every violation that remains becomes a new constraint that every violation-free choice satisfies, so each program is a relaxation of the true problem. The first optimum that verifies is therefore a minimum-cost repair over the changes offered.

**Certificate.** SHA-256 over the canonical model, the invariants, the class count and the explored-state count. It ties a verdict to an exact configuration. It is a fingerprint to reproduce by running the checker again, not a standalone proof object.

## Privacy and permissions

- **Seven scopes**, with no Confluence write access and no organization-admin access. A test fails if a REST call is uncovered or a scope could be removed.
- **Weekly erasure cycle.** Stored account IDs are reported to Atlassian with `privacy.reportPersonalData`. Closed accounts are erased from stored data, and out-of-date names are removed.
- **Self-service deletion.** Anyone can delete their own working data. An administrator can purge a project's enforced model.

Details and open items: [SECURITY_AND_PRIVACY.md](SECURITY_AND_PRIVACY.md).

## Run the checks

Node 22.18 or later.

```bash
npm install
npm run check
```

This type-checks, runs the tests, compares 100 random programs against the HiGHS solver, builds both interfaces and runs `forge lint`.

- The HiGHS step needs Python with SciPy. Its interpreter path is set in `package.json`; change it to yours.
- `forge lint` needs a Forge login. Without either: `npm run typecheck && npm test && npm run build`.

The tests include randomized comparison of the quotient against brute force, deliberately hostile 25-status, 80-transition workflows, time-budget checks, contrast checks for both themes, and a static scan for external addresses and forbidden endpoints.

## Codegeist 2026

| Category or bonus | What qualifies |
|---|---|
| **Apps for Specialized Industries** | SOX, HIPAA and FDA 21 CFR Part 11 controls in finance, healthcare and life sciences |
| **Best Rovo agents** | `rovo:agent` with four deterministic actions; the agent may not state a verdict an action did not return |
| **Best app with Atlassian MCP** | `rovo:mcp` server exposing the same four tools |
| **Best Marketplace published app** | **Not yet published.** Needs an approved listing; see the open items in [SECURITY_AND_PRIVACY.md](SECURITY_AND_PRIVACY.md#9-open-items-before-a-marketplace-listing) |

## Limits

- **Not yet run on a live site.** The app is registered with Forge but not deployed.
- **Live scans infer** contractor status, clearance, transition types and required work from names and current access. Review them before relying on a result.
- **One configuration at a time.** Projects are proved together only if they share a workflow, permission scheme and security level. Only the default workflow and one security level are analyzed.
- **Third-party and some native rules cannot be decided,** including Jira's own separation-of-duties rule. They are treated as unknown, and the certificate says `modulo-opaque-rules`.
- **Very dense workflows may not finish** within Forge's time limit. The result then says so and certifies nothing.
- **Validator identity.** Atlassian does not document whether validators learn who is acting. Start in audit-open mode.
- **Recognizing the validator** relies on the rule format in Atlassian's Workflows v2 documentation. It has not been checked against a live scan.
- **Do not put the validator on the Create transition.** In enforce-closed it blocks every issue creation.
- A certificate is evidence for a control, not a certification of compliance.

## More

[Judge testing guide](JUDGE_TESTING_GUIDE.md) · [Security and privacy](SECURITY_AND_PRIVACY.md)
