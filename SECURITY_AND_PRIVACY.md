# Security and privacy

This document describes what the code in this repository does. Section 9 lists what still has to change before a Marketplace listing.

## 1. Where it runs

- All computation runs in Forge functions on Atlassian infrastructure. All storage is Forge KVS.
- The interface is Forge Custom UI. Scripts and styles are bundled with the app. There are no external fonts, scripts, analytics or trackers.
- The manifest declares **no external hosts** and no relaxed content security policy. The app's own code makes **no external network call (0 B egress)**. `tests/adversarialHardening.test.ts` scans every file in `src/` and `ui/` for external addresses and network calls.
- The model checker and solver are plain TypeScript in this repository. They use no AI model and no third-party solver.
- Runtime dependencies: `@forge/api`, `@forge/bridge`, `@forge/kvs`, `@forge/resolver`, `react`, `react-dom`.

The design targets **Runs on Atlassian**. Atlassian assigns that badge, and it has not been assessed: run `forge eligibility` after deploying. Forge-hosted storage follows Atlassian's data residency for Forge apps; this app adds no storage of its own.

## 2. Data that leaves the app

| Destination | What | When |
|---|---|---|
| The signed-in user's browser | Models, verdicts, traces, names of people in them | The user opens a page |
| Atlassian Rovo | Results of the four proof actions, including names in traces | The user asks the agent |
| **The user's MCP client** (for example Claude Code or Cursor) | The same action results | The user connects that client through Atlassian MCP and calls a tool |

An MCP client is outside Atlassian, so a user who connects one sends those results to it. That is the user's choice and is governed by the site's MCP settings. The app itself initiates no such transfer.

## 3. Data read

| From | What |
|---|---|
| Jira configuration | Projects, workflows, statuses, permission schemes, roles, security levels, groups and their members, field and resolution lists |
| A Jira issue | Status, security level, assignee, reporter, creator, project, remote links, and change history |
| Confluence | Title, space and restriction state of linked or named pages, and space permissions |

The app does not request issue summaries, descriptions, comments or attachments, or page bodies. Change history can contain old field values. It is processed in memory to find status changes and is not stored.

## 4. Data stored

| Key | Contents | Visible to |
|---|---|---|
| `working-model:<account>` `working-meta:` `repair-base:` `live-source:` `scan-report:` | The caller's own model, its origin, and the last scan's source and notes | That account only |
| `live-model:<project>` `live-meta:<project>` | The configuration the validator enforces, its digest and scan time | Whole site: drives validator decisions and the issue panel |
| `validator-mode:<project>` | `enforce-closed` or `audit-open` | Whole site |

Models contain **personal data**: account IDs, display names, group names, project roles, and an inferred contractor and clearance flag. Contractor status is inferred from group names and account type. It can be wrong and should be reviewed.

Per-account keys are built from the account ID in the Forge invocation context, never from a request, so one user's calls cannot name another user's keys. The per-project keys are shared on purpose: they are what the site enforces.

## 5. Who can do what

| Action | Requirement |
|---|---|
| Load a blueprint, verify, trace, simulate | Signed in |
| Scan live | Signed in; every read uses the caller's own permissions (`api.asUser()`) |
| Make a scan the enforced model | **Administer Jira**, and a scan with no gap that blocks proof |
| Change validator mode | **Administer Jira** |
| Create a demo workflow | **Administer Jira**, and every group and field it needs already exists |
| Apply a workflow patch | **Administer Jira**, confirmed in the interface |
| See the issue panel | Permission to view that issue; it is read as the user first |

Administrator checks run on the server against Jira, on every call. The interface only mirrors them.

## 6. Acting as the app

`api.asApp()` has exactly **one** use: reading an issue's creator, status and change history inside the `jira:workflowValidator` function. A validator must see the whole history, whoever is transitioning. The result is an allow or a block with a reason. The reason can name a transition, its statuses and its time.

If neither the invocation context nor the event identifies the user, the validator asks Jira once, as the user (`/rest/api/3/myself`). If that fails, the user stays unknown and the transition is blocked. A test asserts that `asApp()` appears nowhere else.

## 7. Writes to Jira

There are two, both by an administrator, both as that user.

1. **Create a demo workflow** (`POST /rest/api/3/workflows/create`). No project uses it. It is not created if any guard would be missing.
2. **Update a workflow** (`POST /rest/api/3/workflows/update`). It is refused when the configuration changed since the scan, another project shares the workflow, the scan has gaps that block proof, the safety check cannot finish, or the partial patch would add a violation or strand a project. The app then rescans and enforces what Jira holds, not what was proposed.

Permission schemes, security levels, groups and Confluence are never written. Those changes are listed as manual steps. The app has no Confluence write scope and no organization-admin scope.

## 8. Failure behavior and logs

- The validator fails closed. Only the exact stored value `audit-open` relaxes it.
- No certificate is issued for an unfinished search or an unreadable configuration.
- In audit-open mode the app logs the issue key, the status IDs and the reason a transition would have been blocked. It writes no other logs. Forge logs are visible to the app's developer, subject to the customer's log-access setting.
- Forge's missing-consent error is passed to Forge, which then shows its consent screen.

## 9. Known gaps before a Marketplace listing

1. **Personal data reporting is not implemented.** Atlassian's [user privacy guidelines](https://developer.atlassian.com/platform/forge/user-privacy-guidelines/) require apps that store account IDs to report them and to act on the answers. This needs the `report:personal-data` scope.
2. **Five scopes are not needed by any current call:** `write:jira-work`, `read:workflow:jira`, `write:workflow:jira`, `read:permission-scheme:jira` and `read:issue-security-scheme:jira`. The 26 distinct calls are covered by `read:jira-work`, `read:jira-user`, `manage:jira-configuration`, `read:page:confluence` and `read:space:confluence`, plus `storage:app` for KVS.
3. **Stored models do not expire,** and there is no delete button. A new scan overwrites the old one.
4. **Not yet run on a live site.** The evidence so far is automated tests against recorded API shapes and Atlassian's published schemas.
5. A privacy policy, terms, support contact and vulnerability-reporting address are still to be published.
