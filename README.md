# Invariant

**Find the hidden path through a Jira workflow.** Invariant checks workflows, permissions, issue security and linked Confluence pages together. It shows the steps that lead to each problem, suggests a low-cost fix and checks that fix again.

Built on Atlassian Forge. The app declares no outside addresses.

![A change-control example where Emergency Hold traps work. The diagram shows a way out, but the lock table shows that none of the 12 users can use it.](docs/screenshots/sox-stuck-work-lock-table.png)

## The problem

Teams review workflow rules, permission schemes and page restrictions one at a time. Each can look correct while their combination is not:

- a contractor edits a user field, and that field later makes them an approver;
- a status lets only one group out, while its only exit accepts a different group, so every work item that enters is stuck;
- a step quietly removes the security level that protects health information.

Reading the settings one at a time can miss all three.

## What it does

| | |
|---|---|
| **Find** | Explores the reachable combinations of status, people fields, resolution and security, and returns a short run of steps for each problem |
| **Explain** | Plays those steps on the workflow, with the permission that allowed each one and the state after it |
| **Fix** | Finds the lowest-cost set among the changes it offers, then checks the changed settings again |
| **Record** | Makes a SHA-256 record code only when a complete check finds no problem, and lists any check that had nothing to test |
| **Block** | On transitions where you add its approval gate, stops people approving work the history shows they submitted, and applies problems the last scan found for them |

The five checks:

| Check | What it means | ID |
|---|---|---|
| Segregation of duties | Nobody can both submit and approve the same item | `INV-SOD-01` |
| No contractor escalation | Nobody identified as external can approve or deploy | `INV-ESC-02` |
| Deadlock freedom | Work cannot get stuck, and somebody can create it | `INV-DLK-03` |
| Confidentiality | Confidential items and their linked pages stay with cleared people | `INV-PHI-04` |
| Resolution integrity | Done items have a resolution, and unfinished items do not | `INV-INT-05` |

### Suggested fix

![Three ways to fix the SOX example: just removing permissions costs 54 and leaves 3 problems, a quick pick costs 6, and the lowest-cost fix costs 4.](docs/screenshots/sox-suggested-fix-54-6-4.png)

Repair cost is a score: a weight for each change, plus a weight for any needed work it would block. On the SOX example, just removing permissions costs 54, blocks three pieces of needed work and still leaves three problems. The lowest-cost fix costs 4 and blocks none. A quick greedy pick costs 6 here, and the same as the lowest-cost fix on the HIPAA and FDA examples.

### Record of a check

![The record of a fix tested on a copy: a record code, five checks that passed, and related controls marked as not reviewed by an auditor.](docs/screenshots/sox-record-after-tested-fix.png)

**Related controls** are listed only when every check matched to them was tested and passed. The matching is our own. No auditor has reviewed it, and it is not a finding of compliance.

### Approval check on a work item

![The approval check on a work item blocks the person who submitted it, and shows the reason from the work item history.](docs/screenshots/approval-check-blocked.png)

*All screenshots are from the app installed on a test Jira site, taken on 29 November 2026, with the Jira menus cropped away. The first three use the built-in SOX example, whose people are invented. The first and third are each joined from two screen captures of one page. The last shows a real work item and a test account.*

## Architecture

```mermaid
flowchart LR
  subgraph Surfaces
    A[Admin and project pages]
    P[Approval check panel]
    R[Rovo agent]
    M[MCP server]
    V[Approval gate]
    T[Weekly privacy trigger]
  end
  subgraph Forge functions
    U[UI resolvers]
    S[Check actions]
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
| `src/blueprints/` | SOX, HIPAA, FDA and clean example models |
| `ui/` | Admin workbench and issue panel |

## The mathematics

**Bisimulation quotient `U/~`.** Give each user a signature: the groups, (project, role) pairs and accounts the model names that apply to them, plus the contractor and clearance flags. App accounts and people listed only as readers of a linked page are marked apart. Users with equal signatures are interchangeable: swapping them in any run gives another valid run. One class needs only a few representatives. The SOX blueprint's 12 users form 6 classes.

**Product automaton `M = W × P × S`.** Workflow, permissions and security are explored together, for one candidate user `u` per class:

```
state = (status, assignee, approver, reporter, resolution set, security active,
         submitted(u), approved(u))
```

Guards take **Kleene** values in {false, unknown, true}, where *all* is min and *any* is max. An unknown rule counts as possibly true when searching for violations and as not true when proving that somebody can always leave a status. Safety is over-approximated, and progress is never assumed. A chain of steps inside a status proves no more than its weakest step.

**The app's own approval gate** is read asymmetrically. The gate blocks what this model finds wrong, so it cannot also be an input to that search: when searching for violations it lets everything through, and findings behind it stay definite. At run time it can still refuse (no saved check, a person whose access cannot be established, or your own submission), so it never counts as a guaranteed way out. A status whose only exits carry it makes the result `modulo-opaque-rules`; one with an ungated exit, such as *Reject*, stays `exact`. Another app's validator remains unknown.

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

**Record code.** In the code and exports this is the certificate digest: SHA-256 over the canonical model, the invariants, the class count and the explored-state count. It ties a verdict to an exact configuration. It is a fingerprint to reproduce by running the checker again, not a standalone proof object.

## Privacy and permissions

- **Seven scopes**, with no Confluence write access and no organization-admin access. A test fails if a REST call is uncovered or a scope could be removed.
- **No outside addresses.** The manifest declares none. On 29 November 2026, `forge eligibility` reported the production version as eligible for Runs on Atlassian.
- **Weekly erasure cycle.** Stored account IDs are reported to Atlassian with `privacy.reportPersonalData`. The code erases closed accounts from stored data and removes out-of-date names.
- **Self-service deletion.** Anyone can delete their own working data. An administrator can purge a project's saved check.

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

| Category or bonus | What it rests on |
|---|---|
| **Apps for Specialized Industries** | Checks for change control in finance, healthcare and life sciences, with SOX, HIPAA and FDA 21 CFR Part 11 examples. Not compliance certification |
| **Best Agents** | `rovo:agent` with four actions backed by the app's own engine. The agent is instructed to report only what they return |
| **Best app with Atlassian MCP** | `rovo:mcp` server with the same four tools. Tried with Claude Code on a test site: see below |

## Licences

Invariant's two screens include open-source code: `react`, `react-dom`, `lodash`, `tslib` and `iframe-resizer`. Their licence texts are in [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt), and the same file is shipped inside both built screens.

## What has been tried on real Jira

Up to 2 December 2026, on a development install, on a second site installed through a sharing link, and on a third, new site on which the judge guide was followed step by step:

- the built-in examples, a suggested fix tested on a copy, and the record code;
- live scans of company-managed spaces and one team-managed space;
- the approval gate in audit-open and in enforce-closed, including a blocked self-approval and an approval by a second account, and the blocked self-approval again on the third site;
- the work item panel, and reading a linked Confluence page by its full address and by its short address (`/wiki/x/`);
- the judge guide, sections 1 to 4.5, followed by someone who had not used the app, on a new free Jira site (1 and 2 December);
- with an earlier version, the approval gate judging one person who was missing from the last scan;
- deleting your own data, purging a saved check, and one weekly privacy report;
- Rovo, on the development site only. It does not appear on a free Jira site;
- MCP with Claude Code on the second site, on 30 November: all four tools, with the app on Jira and Confluence and tool access on for both.

**Not tried on real Jira:** MCP with any other client; applying a workflow change from the app; creating an example workflow from the app; blocking a person identified as external; a confidential item with a linked Confluence page; and erasing a closed account.

## Limits

- **MCP is an Atlassian Preview feature.** Tool access stays off until an administrator turns it on for every installation of the app. In our test the sign-in asked for Read, Write, and Search, which is more than the four tools need. Steps are in the [judge testing guide](JUDGE_TESTING_GUIDE.md#6-optional-connect-an-ai-tool-through-mcp).
- **Rovo's answers are written by AI and can be wrong.** In one test it made up a record code. The app now says plainly when none exists, and the three tests that followed were correct. That does not guarantee later answers. Compare it with the app.
- **Live scans infer** who is external, who is cleared, what each transition does (from its name) and which work is needed. Review them before relying on a result.
- **One configuration at a time.** Projects are checked together only if they share a workflow, permission scheme and security level. Only the default workflow and one security level are analyzed.
- **Large sites.** A scan lists at most the first 25 projects, and applying a workflow change is refused where not all were listed. At most 100 single accounts are looked up for their type.
- **App automations are not checked.** App accounts count when checking whether work can move, but are not reported as people who could break a rule.
- **Third-party and some native rules cannot be decided,** including Jira's own separation-of-duties rule. They are treated as unknown, and the result is marked `modulo-opaque-rules`.
- **Very large workflows may not finish** within Forge's time limit. The result then says so and certifies nothing.
- **The approval gate** judges people in the last scan from what that scan read, so scan again after changing permissions, groups, roles or a workflow. See [SECURITY_AND_PRIVACY.md](SECURITY_AND_PRIVACY.md#6-acting-as-the-app).
- **Do not put the gate on the Create transition.** In enforce-closed it blocks every new work item.
- **A listed control is not a certification of compliance.**
- Times in the gate's messages are in UTC.

## More

[Judge testing guide](JUDGE_TESTING_GUIDE.md) · [Security and privacy](SECURITY_AND_PRIVACY.md)
