# Judge testing guide

Invariant proves whether a Jira workflow and its permissions can be abused, shows the exact run that abuses them, and computes the cheapest verified fix.

## Before you start

- Open the app as a **Jira administrator**. The admin page is under Jira's admin settings, in the **Apps** section.
- The first three steps use built-in blueprints. They need no projects, groups or configuration on your site, and they change nothing in Jira.
- Jira may ask you to let the app act on your behalf the first time you open it.

## The 60-second walkthrough

### 1. Watch an exploit (15 seconds)

Open **Invariant Compliance Prover**. The SOX 404 blueprint loads by itself.

1. `INV-DLK-03` is selected. Press **Play** and follow the issue into *Emergency Hold*.
2. Read the **lock table** below. One transition leaves the status (out-degree 1), so a dead-end lint passes. The status override admits one person, the transition guard admits two others, and **0 of 12 users** pass all three gates.
3. Select `INV-ESC-02` or `INV-SOD-01` and press **Play**. A contractor names themselves approver, then approves their own change.

### 2. Compare fixes and prove one (15 seconds)

Open **Minimum repair**. The solver runs by itself.

| Strategy | Cost | Required paths broken | Violations left |
|---|---:|---:|---:|
| Naive permission revocation | 54 | 3 | 3 |
| Chvatal greedy | 6 | 0 | 0 |
| Invariant exact 0-1 MILP + CEGAR | **4** | **0** | **0** |

1. In the path matrix, switch between **Invariant** and **Naive revocation** to see which teams lose work.
2. Press **Simulate patch and re-verify in digital twin**. The verdict turns to `NO VIOLATIONS FOUND IN 5 CHECKS`.
3. Press **Inspect the certificate**. It shows the SHA-256 digest, the properties checked, and that this is a simulation.
4. **Reset to unpatched baseline** brings the violations back.

Greedy ties with the exact solver on the HIPAA and FDA blueprints, and the screen says so. SOX is where they differ.

### 3. Ask Rovo, or an MCP client (15 seconds)

Open Rovo Chat, choose **Invariant Compliance Prover**, and use a conversation starter or paste:

> Load the SOX blueprint, then prove segregation of duties.

> Synthesize the minimum-blast-radius patch for the FDA blueprint and compare it with naive revocation.

In Claude Code or Cursor, with this site's **Invariant Proof MCP Server** connected through Atlassian MCP:

> Use the Invariant Proof MCP Server to run verify-governance-model on "sox" and list every violation with its invariant ID.

Every verdict comes from the same engine the screen uses. The **Certificate and controls** tab has these prompts with copy buttons. Rovo and MCP need to be available on your site.

### 4. Optional: your own site (15 seconds to start)

1. Choose **Live site**, enter one or two project keys, and press **Scan live Jira + Confluence**. The scan only reads.
2. On **Certificate and controls**, review what was inferred (contractors, transition types) and what could not be read. App accounts are named there: they are not reported as people who could break a rule, and their own automation is not checked.
3. Open any issue in a scanned project and look at **Invariant Compliance Gate**: the project's proof status, whether you may approve this issue and why, and who can read its linked Confluence pages.

#### Trying the runtime validator safely

1. After the scan, set the project to **Audit-open** on **Certificate and controls**.
2. In the workflow editor, add the validator **Invariant Formal Compliance Gate** to an approval transition. Do not add it to **Create**: it does not support that step, and enforce-closed would block all issue creation.
3. Make the transition. Audit-open never blocks; it logs what it would have blocked. Only the app's owner can read those logs (`forge logs`), so use the issue panel to see the same decision.
4. Switch to **Enforce-closed** and retry as the person who submitted the issue. The transition is refused with the reason.

**Use audit-open first.** Atlassian's validator documentation does not say whether a validator learns who is transitioning the issue. If Jira does not identify the user, enforce-closed blocks the transition and says so.

## If something looks wrong

| You see | It means |
|---|---|
| `PROOF WITHHELD: INPUT GAPS` | Part of the configuration could not be read. The diagnostics say which part. No certificate is issued. |
| `NO VIOLATIONS FOUND: 2 OF 5 CHECKS HAD SOMETHING TO TEST` (the numbers vary) | The other checks had nothing to apply to (for example no step recognised as an approval), or rest on an assumption (how a team-managed workflow sets resolution). They are neither passed nor proven. **Certificate and controls** says why for each, and lists no control as evidence unless all of its checks were tested. |
| `NO VIOLATIONS FOUND: EXIT NOT GUARANTEED` | No violation was found, but some status, or issue creation, depends on a rule that cannot be decided or on the Invariant validator allowing it. The diagnostics name it. |
| `PROOF WITHHELD: SEARCH INCOMPLETE` | The workflow is too dense to check in the time Forge allows. Nothing is certified. |
| A project listed as excluded | It uses a different workflow, permission scheme or security level. Scan it separately. |
| Confluence pages shown as unverified | The app is not installed on Confluence, or you cannot read those pages. |
| **Apply workflow patch live** is disabled | It needs a live scan and the Administer Jira permission. |
