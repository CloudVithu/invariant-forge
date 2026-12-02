# Security and privacy

This document describes what the code in this repository does. Section 9 lists what is still open before a Marketplace listing.

## 1. Where it runs

- All computation runs in Forge functions on Atlassian infrastructure. All storage is Forge KVS.
- The interface is Forge Custom UI. Scripts and styles are bundled with the app. There are no external fonts, scripts, analytics or trackers.
- The manifest declares **no external hosts** and no relaxed content security policy. The app's own code makes **no external network call (0 B egress)**. `tests/adversarialHardening.test.ts` scans every file in `src/` and `ui/` for external addresses and network calls.
- The model checker and solver are plain TypeScript in this repository. They use no AI model and no third-party solver.
- Runtime dependencies: `@forge/api`, `@forge/bridge`, `@forge/kvs`, `@forge/resolver`, `react`, `react-dom`.
- Account IDs do go to one Atlassian service, Personal Data Reporting, through Forge's own `privacy` helper (section 4). It is not an external host.

### Scopes

| Scope | Used for |
|---|---|
| `manage:jira-configuration` | Reading, creating and updating workflows; workflow schemes, project roles, group members and security level members |
| `read:jira-work` | Projects, permission schemes, fields, resolutions, issues and their history, and the caller's permissions |
| `read:jira-user` | The caller's account and group names |
| `read:page:confluence` | Linked pages and their restriction state |
| `read:space:confluence` | Space permissions |
| `storage:app` | Forge KVS |
| `report:personal-data` | The weekly personal data report |

A test lists every REST call with the scopes Atlassian's OpenAPI documents accept for it. It fails if a call is uncovered, or if a scope could be removed.

On 29 November 2026, `forge eligibility` reported the production version as eligible for **Runs on Atlassian**. That result is for that version, so run it again after each deployment. Forge-hosted storage follows Atlassian's data residency for Forge apps; this app adds no storage of its own.

## 2. Data that leaves the app

| Destination | What | When |
|---|---|---|
| The signed-in user's browser | Models, verdicts, traces, names of people in them | The user opens a page |
| Atlassian Rovo | Results of the four check actions, including names in traces | The user asks the agent |
| **The user's MCP client** (for example Claude Code or Cursor) | The same action results | The user connects that client through Atlassian MCP and calls a tool |
| Atlassian Personal Data Reporting | Stored account IDs, each with the time its data was retrieved. No names | Weekly |

An MCP client is outside Atlassian, so a user who connects one sends those results to it. External access is off until an administrator turns it on for the app's installations. Each installation shows its own switch, so check every one, both when turning access on and when turning it off. In our test the sign-in asked for **Read, Write, and Search** on the user's behalf. That is more than the four tools need, and we have not verified how Atlassian limits it. The tool code makes no Jira or Confluence call; one tool replaces the caller's own working copy. That is the user's choice and is governed by the site's MCP settings. The app itself initiates no such transfer.

## 3. Data read

| From | What |
|---|---|
| Jira configuration | Projects, workflows, statuses, permission schemes, roles, security levels, groups and their members, field and resolution lists |
| Single accounts, during a scan | Account type and display name (`GET /rest/api/3/user`, as the user, who needs Browse users and groups), for at most 100 accounts that a role, a permission, a rule or the project lead names and no group listing described, including the person scanning where no listing did |
| A Jira issue | Status, security level, assignee, reporter, creator, project, remote links, and change history |
| Jira site information | Only when a work item has a link that may be to Confluence: the site's addresses (`GET /rest/api/3/serverInfo`), to confirm the link is for this site. A page number from any other site is not read. Not stored |
| Confluence | Title, space and restriction state of linked or named pages, and space permissions |

The app does not request issue summaries, descriptions, comments or attachments, or page bodies. Change history can contain old field values. It is processed in memory to find status changes and is not stored.

## 4. Data stored

| Key | Contents | Visible to |
|---|---|---|
| `working-model:<account>` `working-meta:` `repair-base:` `live-source:` `scan-report:` | The caller's own model, its origin, and the last scan's source and notes | That account only |
| `live-model:<project>` `live-meta:<project>` | The saved check the approval gate uses, called the enforced model: the configuration, its digest and scan time | Whole site: drives approval gate decisions and the approval check panel |
| `validator-mode:<project>` | `enforce-closed` or `audit-open` | Whole site |
| `privacy:registry` | Account IDs that own stored data and when it was retrieved, the projects with an enforced model, and the cycle's own timestamps | The app only |

Models from a live scan contain **personal data**: account IDs, display names, group names, project roles, and an inferred contractor and clearance flag. Contractor status is inferred from group names and account type. It can be wrong and should be reviewed. A scan's model also lists the person who ran it, and labels app accounts and people who appear only as readers of a linked Confluence page. Blueprint people are invented and are never reported. Every per-account key also contains its owner's account ID, whatever model it holds.

Per-account keys are built from the account ID in the Forge invocation context, never from a request, so one user's calls cannot name another user's keys. The per-project keys are shared on purpose: they are what the site enforces.

Loading a different model deletes the previous live source, scan notes and repair baseline that it no longer needs.

### Weekly reporting and erasure

A scheduled trigger runs `privacy.reportPersonalData` once a week (`src/services/privacyLifecycle.ts`).

1. **Collect.** Owners of per-account data, and every person named in a stored live model or live source, including rules and grants. Each is sent with the age of the oldest stored copy.
2. **Report** in batches of at most 90, one at a time. A rate limit stops the run. Any other failed batch is skipped, so it cannot block the rest.
3. **`closed` accounts are erased.** Their per-account keys are deleted. In every other stored model their user entry is removed, and each remaining mention of the ID (rules, grants, per-reader group names) becomes a placeholder that matches nobody. Another user's live source that names them is deleted, so that user must scan again before a live apply. An enforced model left with nobody in it is deleted. A changed enforced model loses its recorded digest.
4. **`updated` accounts** have stored display names replaced by the account ID. The next scan reads the current name.
5. An account leaves the registry only when erasure fully succeeds. Otherwise the next run tries again.

Each registry entry is written before the data it describes. Because KVS writes here are not transactional, the run also lists stored keys by prefix to recover any entry that two simultaneous writes lost. A second run within six days does nothing.

### Deleting data yourself

Both controls are in the **Data and privacy** card on **Certificate and controls**.

| Control | Who | Deletes | Does not delete |
|---|---|---|---|
| **Delete my stored working data** | Any signed-in user, for their own account only | Their five per-account keys and registry entry | Enforced models and other users' copies, even where those name the user. Using the app again stores a new working copy |
| **Purge enforced model** | Jira administrator, from a live scan | That project's `live-model` and `live-meta`, and its approval gate mode if asked | Copies saved for other projects by the same scan, and users' working data |

After a purge, a project in `enforce-closed` blocks every transition that has the approval gate until it is scanned again. In `audit-open` those transitions pass unchecked. The interface states which applies before asking for confirmation.

## 5. Who can do what

| Action | Requirement |
|---|---|
| Load an example, check, trace, test a fix on a copy | Signed in |
| Scan live | Signed in; every read uses the caller's own permissions (`api.asUser()`) |
| Make a scan the enforced model | **Administer Jira**, and no unread part that could hide a problem |
| Change the approval gate mode | **Administer Jira** |
| Create an example as a workflow in Jira | **Administer Jira**, and every group and field it needs already exists |
| Apply workflow changes to Jira | **Administer Jira**, confirmed in the interface |
| Delete your own stored data | Signed in |
| Purge a project's enforced model | **Administer Jira**, confirmed in the interface |
| See the approval check panel | Permission to view that work item; it is read as the user first |

Administrator checks run on the server against Jira, on every call. The interface only mirrors them.

## 6. Acting as the app

The app's own code calls `api.asApp()` for **two** things, both inside the approval gate (the `jira:workflowValidator` function):

1. Reading an issue's creator, status and change history. The gate must see the whole history, whoever is transitioning.
2. Only when the person transitioning was not in the last scan, or was listed only as a reader of a linked page: reading that person's account type, active flag and groups (from two Jira endpoints that must agree), and whether they hold the project roles (or are the project lead) that the scanned configuration names. The person is also refused if the scanned configuration shows no way for them to take the step, because it then no longer describes their access. It is used for that one decision, held in memory and not stored. If any of it cannot be read completely, the transition is treated as unverified: enforce-closed blocks it and audit-open logs it. The reason carries fixed text and at most an HTTP status.

The result is an allow or a block with a reason. The reason can name a transition, its statuses and its time.

**Limits of the runtime decision.** Somebody in the last scan is judged from what that scan read, so scan again after changing permissions, groups, roles or a workflow. For somebody the scan missed, the check that the scanned configuration shows a way for them to take the step counts any assignee, reporter, approver and security situation, because the issue's actual values of those are not read. Separately from that check, anybody judged external is refused on a step classed as an approval or deployment. Both the step's class and who counts as external are inferred from names and account type, and can be wrong.

If neither the invocation context nor the event identifies the user, the gate asks Jira once, as the user (`/rest/api/3/myself`). If that fails, the user stays unknown and the transition is blocked. A test asserts that `asApp()` appears nowhere else in `src/`.

Separately, Forge's `privacy.reportPersonalData` helper sends its request as the app. The weekly trigger that calls it runs with no user, and reads, rewrites and deletes only the app's own storage.

## 7. Writes to Jira

There are two, both by an administrator, both as that user.

1. **Create an example as a workflow** (`POST /rest/api/3/workflows/create`). No project uses it. It is not created if any guard would be missing.
2. **Update a workflow** (`POST /rest/api/3/workflows/update`). It is refused when the configuration changed since the scan, another project shares the workflow, not all projects could be checked, a new scan could not read parts that could hide a problem, the safety check cannot finish, or applying only the workflow changes would add a problem or leave a project stuck. The app then scans again and saves what Jira holds, not what was proposed.

Neither write has been tried on a real site.

Permission schemes, security levels, groups and Confluence are never written. Those changes are listed as manual steps. The app has no Confluence write scope and no organization-admin scope.

## 8. Failure behavior and logs

- The approval gate fails closed. Only the exact stored value `audit-open` relaxes it.
- No record code (certificate) is made when problems are found, when the search does not finish, or when something unread could hide a problem.
- In audit-open mode the app logs the issue key, the status IDs and the reason a transition would have been blocked. The weekly privacy run logs counts and, after a failure, an HTTP status: no account, name or model. The app writes no other logs. Forge logs are visible to the app's developer, subject to the customer's log-access setting.
- Forge's missing-consent error is passed to Forge, which then shows its consent screen.

## 9. Open items before a Marketplace listing

**Closed in code:** personal data reporting with closed-account erasure, seven minimal scopes, and self-service and administrator deletion.

**Published:** a [privacy policy](https://github.com/CloudVithu/invariant-legal/blob/main/privacy.md) and a [support page](https://github.com/CloudVithu/invariant-legal/blob/main/support.md), which says how to report a security problem.

**Seen on real Jira,** up to 2 December 2026:

- One scheduled weekly run on a development install, on 28 November. It reported 20 accounts, with no failed batch and no erasure failure. This used the weekly trigger, the reporting call and the storage key search. No account needed erasing or updating.
- Deleting your own working data, and purging an enforced model, on a second site.
- The install by sharing link on a second and a third site. The third followed the judge guide step by step on 1 and 2 December: the approval gate blocked a self-approval, and a linked Confluence page was read by its full and by its short address. To tell whether a link is for this site, the app reads the site's own addresses (`GET /rest/api/3/serverInfo`) and reads no page number from any other site.
- MCP with Claude Code on the second site, on 30 November: all four tools, with the app on Jira and Confluence. The record codes, problem counts, problem steps and suggested fix that we compared matched the app.
- The lookup of a person missing from the last scan, with an earlier version: for one such person, the gate blocked their self-approval. Long group lists and roles filled through a group were not tried.

The [README](README.md#what-has-been-tried-on-real-jira) lists what else has and has not been tried.

**Still open:**

1. **Not yet seen on a real site:** erasing a closed account, replacing an out-of-date name, applying a workflow change, creating an example workflow, blocking a person identified as external, and MCP with any other client. The scope table comes from Atlassian's published OpenAPI documents.
2. **The reporting period is fixed at one week.** Atlassian can ask for another through a `Cycle-Period` response header, which the Forge helper does not return.
3. **No age-based expiry.** Data stays until it is replaced, deleted with the controls above, or its account is reported closed. Uninstalling has not been tested. The privacy policy repeats Atlassian's statement that Forge storage keeps app data for 28 days after an app is uninstalled.
4. **A save during the weekly run can restore a copy** that the run had just cleaned. A later run finds it and reports it again.
5. **Very large installations are untested** against the scheduled trigger's time limit (55 seconds by default). An interrupted run is repeated the following week.
6. No separate terms of use are published, and the app has not been submitted for a Marketplace listing.
