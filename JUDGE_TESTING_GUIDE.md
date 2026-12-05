# Judge testing guide

Invariant checks a Jira workflow together with its permissions. It looks for five kinds of problem, shows the steps that lead to each one, and suggests a low-cost fix. Its approval gate can also stop people approving work they submitted themselves.

## What you need

| To try | You need |
|---|---|
| The built-in examples (sections 1 to 3) | A Jira Cloud site where you are a Jira administrator. No spaces, groups or setup |
| The approval gate (section 4) | A **company-managed** test space where you can edit the workflow |
| Linked page checks (optional) | Confluence on the same site, with the app installed on it |
| Rovo (optional) | A site on a plan that includes Rovo. You then see **Ask Rovo** at the top of Jira. It did not appear on our free test site |
| An outside AI tool through MCP (optional) | A site administrator, and an MCP client such as Claude Code. A test site and a test account are recommended |

## 1. Install

1. Sign in to your site as an administrator, then open the **installation link** given with the submission.
2. Click **Get app** and follow the screens. Choose your site and **Jira**. To try linked page checks, install it on **Confluence** too.
3. If one installation says it failed, **try that one again**. In one of our tests, the Confluence installation failed the first time and succeeded the second time. We do not know why.

## 2. Open the app

1. Open Jira on your site at `https://YOUR-SITE.atlassian.net`. This is the address you chose when you made the site.
2. Click the **gear icon** and open Jira settings.
3. Open **Marketplace apps**.
4. In the left menu, under **Apps**, click **Invariant workflow checker**.

The same page may say that app management has moved to Administration. That message is from Jira. **Explore more apps** only searches the Marketplace, so the app will not be listed there.

## 3. Try a built-in example

The examples use invented people. Nothing in this section changes Jira.

### 3.1 Watch problems happen

**SOX 404** is selected when the app first opens. If another example is selected, click **SOX 404**. The result should say **6 problems found**.

1. On **Problems, step by step**, select **Workflow deadlock** (`INV-DLK-03`), if it is not already selected, and press **Play**. The work item moves into *Emergency Hold*.
2. Read the box below: **The diagram shows a way out, but nobody can use it.** One transition leaves the status, but the lock table shows that none of the 12 users can pass all the locks.
3. Select `INV-ESC-02` and press **Play**. A vendor engineer writes their own name into the approver field, submits the work and then approves it.

### 3.2 Compare fixes and test one

Open **Suggested fix** and wait for the three results. **Repair cost** is a score: a weight for each change, plus a weight for any needed work it would block. Lower is better.

| Way to fix | Repair cost | Needed work blocked | Problems left |
|---|---:|---:|---:|
| Just remove permissions | 54 | 3 | 3 |
| Quick pick | 6 | 0 | 0 |
| Lowest-cost fix | **4** | **0** | **0** |

The lowest cost means the lowest among the changes the app offers. In the HIPAA and FDA examples, **Quick pick** costs the same as the lowest-cost fix.

1. In **Work each group can still do**, compare **Lowest-cost fix** with **Remove permissions**.
2. Click **Test the fix on a copy**. The result changes to **No problems found in 5 checks**.
3. Click **Open Certificate and controls**. The record code starts `9bcc5a81` and ends `01630072`, and all five checks say **Passed**.
4. Read the note under **Related controls**. The matching of checks to controls is our own. No auditor has reviewed it, and it is not a finding of compliance.
5. Click **Undo the test changes**, in the yellow bar at the top of the page, to bring the problems back.

## 4. Try the approval gate in your own space

Use a test space. A **company-managed** space is needed here. In our test of a new team-managed space, the app found no step that it recognised as a submission or an approval.

To make one, open **Spaces** in the left menu and click **+**. Under **Space templates**, choose **Kanban** and click **Use template**. On **Name your space**, give it a name, check that **How your space is managed** says **Company-managed**, and type a **Key**, for example `IGT`. Click **Next**. On **Bring your team along**, click **I'll do this later**. The examples below use `IGT`; use your own key.

### 4.1 Prepare the workflow

The app guesses what each transition does from its **name**, so use these names.

First open the workflow editor. Go to `https://YOUR-SITE.atlassian.net/plugins/servlet/project-config/IGT/workflows`, with your own key in place of `IGT`, and click **Edit workflow**. This is **Space settings** > **Workflows**.

1. Click **Add status** and add **In Review** and **Approved**. We tested with both in the **In progress** category, and with **Allow transitions from any status** left off.
2. Click **Add Transition** and add these. In each, choose **From statuses** and **To status**, type the **Name**, and click **Create**:

| Name | From | To |
|---|---|---|
| Submit for approval | In Progress | In Review |
| Approve | In Review | Approved |
| Reject | In Review | In Progress |

3. Do not add a transition that lets any status move straight to **Approved**.
4. Click **Update workflow**, wait for **Workflow updated**, then click **Close**.

### 4.2 Scan the space

1. Go back to the tab where the app is open, or open the app again as in section 2. You do not need to refresh: each scan reads your current Jira settings.
2. Click **Live site**. In **Project keys (optional)**, type your space key, for example `IGT`. Leave **Confluence page IDs (optional)** empty. Click **Scan live Jira + Confluence**. The scan only reads Jira.
3. Look for **Saved this scan for** your key. If your settings let one person submit and approve, the problem list shows it.
4. On **Certificate and controls**, read **Notes about this check**. It lists what the app guessed and what it did not check. A name that starts **Example:** stands for several people with the same relevant access. **Any other licensed user** stands for people who are in none of the groups the app read. On a new site it can appear next to your own name.

### 4.3 Add the gate

1. Open the workflow editor again, as in 4.1, and click the **Approve** label on the diagram.
2. In the panel on the right, click **+** beside **Validate details**. Choose **Invariant approval gate**, click **Select**, then click **Add**. It needs no settings.
3. Click **Update workflow**, wait for **Workflow updated**, then click **Close**.

**Add it to Approve only. Never add it to Create**: the gate does not support that step, and in enforce-closed mode it would block all new work items.

Go back to the app and scan again, as in 4.2. The problem count stays the same, because the search for problems does not count on the gate to stop anything. A note labelled **Approval gate** names **Approve**.

### 4.4 See it block self-approval

The mode under **Approval gate mode** is **Enforce-closed** unless you change it.

1. Click **+ Create** at the top of Jira. Choose your space and the work type **Task**, type a summary such as `Gate test 1`, and click **Create**. Open the new work item.
2. Use the status button on the work item to choose **In Progress**, then **Submit for approval**. Jira may say **Changes saved, but work item not visible**. This is normal: the board has no column for **In Review**.
3. Click the app's **hexagon icon**, below the title, and choose **Invariant approval check**. Wait for it to load. It should say **Blocked: prior submitter or creator**.
4. Use the status button to choose **Approve**. Jira should say that the transition failed, with a message that starts **Invariant approval gate:** and explains that you cannot also approve it. The status stays **In Review**.
5. Optional: ask a second person, who neither created nor submitted the item, to approve it. In our test, a second account could. If the approval check says **Not assessed** for that person, see the last table in this guide.

**Audit-open** mode never blocks. It records what it would have blocked in the app's logs, which only the app's owner can read.

When you finish, remove the rule from the workflow if you do not want it to stay.

### 4.5 Linked pages (optional)

1. In Confluence, click **Create**, choose a page, give it a title such as `Gate test page`, and click **Publish**. Copy the page's address from the address bar. A short address that contains `/wiki/x/` also works.
2. On your work item, click **+** under the title and choose **Add web link**. Paste the address and save it.
3. In **Invariant approval check**, click **Check again**. It shows who the linked page may be open to. **Unverified** is a normal result, and the reason appears below it. In our test, a page in a personal space showed it.

## 5. Ask Rovo

Rovo needs a site on a plan that includes it. It did not appear on our free test site, so we tested this on another site. If your site has it, click **Ask Rovo** at the top of Jira. At the top of the Rovo panel, click the agent's name or the small arrow beside it, and choose **Invariant workflow checker**. Try:

> Load the SOX example, then check segregation of duties.

> Load the clean example, check it, and give me its record code.

Rovo asks you to confirm before it loads an example. Loading replaces your own working copy in the app. It does not change Jira.

The clean example's record code starts `16f0ba13` and ends `0961b96a`. The SOX example has problems, so it has no record code.

**Rovo writes its answers with AI and can be wrong.** Compare codes and numbers with the app's screens. The **Certificate and controls** tab has more prompts with copy buttons.

## 6. Optional: connect an AI tool through MCP

MCP lets an outside AI tool use the same four tools: **Check workflow rules**, **Show problem steps**, **Suggest a low-cost fix** and **Load an example**. Atlassian marks this feature as Preview. We tested all four tools with Claude Code on one test site on 30 November 2026, with the app on both Jira and Confluence. We have not tested other MCP clients.

**Before you start**

- Tool results go to the AI tool you connect. After a live scan, results from your own working copy can name real people, so name a built-in example in your requests.
- The sign-in page asks for **Read, Write, and Search** on your behalf. That is more than these four tools need. The app's tool code makes no Jira or Confluence call, and only **Load an example** writes anything: it replaces your own working copy. We have not verified how Atlassian limits the access it grants. Use a test site and a test account.

**Turn tool access on**

1. Open `admin.atlassian.com` and go to **Apps**, your site, then **Connected apps**.
2. Open **Invariant**. If the app is installed on both Jira and Confluence, there are two entries.
3. On each entry, scroll to **TOOLS**, click **Enable tools** and confirm. You need to turn tools on for **every** Invariant entry. In our test, while the Confluence entry was off, the tool list did not load.
4. Check that each entry says **Enabled**. Do not rely on one switch changing the other: in our tests a newly added Confluence entry started off. Once, turning on the Jira entry also turned on the Confluence entry.

**Connect Claude Code**

1. In an empty folder, run this as one line:

   ```
   claude mcp add --transport http invariant https://mcp.atlassian.com/forge/cb47c25c-5876-42a2-a8a4-a34347f3e9c2
   ```

2. Start `claude`, enter `/mcp`, choose **invariant** and sign in. Choose only your test site.
3. The list should show four tools. Let Claude Code ask before each tool use.

**Try it**

> Use only the invariant tools. Check the model "sox", list every problem with its check ID, and say whether there is a record code.

> Use only the invariant tools. Check the model "clean" and give its exact record code.

The SOX example has 6 problems and no record code. The clean example's code is the one given in section 5. An AI tool writes the answer and can be wrong, so compare it with the app's screens.

**When you finish**

1. Click **Disable tools** on every Invariant entry, and check that each says **Disabled**. In our test, turning off the Jira entry did not turn off the Confluence entry.
2. Run `claude mcp remove invariant` in the same folder.
3. Remove Claude Code's access at `id.atlassian.com/manage-profile/apps`.

## If something looks wrong

| You see | What it means |
|---|---|
| **Not certified: parts of the settings could not be read** | Something unread could hide a problem. The notes say which part. There is no record code |
| **No problems found: 2 of 5 checks had something to test** (the numbers vary) | The other checks had nothing to apply to, or depend on an assumption. They have not passed. **Certificate and controls** gives each reason |
| **No problems found, but we could not show work can always move on** | A step depends on a rule the app cannot decide, or on the approval gate letting it through. The notes name it |
| **Not certified: the search did not finish** | The workflow was too large to check in the time available. Nothing is certified |
| A space listed as **Excluded** | It uses a different workflow, permission scheme or security level. Scan it separately |
| No control under **Related controls** | A control is listed only when all of its checks were tested and passed. **Not shown** gives the reason |
| **Not scanned yet** in the approval check | There is no saved check for this space. A Jira administrator needs to scan it. In enforce-closed mode, the gate blocks until then |
| The gate says your account was **not in any group or role** read by the last scan, or that your access cannot be established | Scan the space again |
| **Not assessed** in the approval check, for a person who joined after the last scan | The app did not read that person, so it does not say they may approve. Add them under **Space settings**, **People**, **Add people** (role **Member**), scan the space again, then reload the work item. The gate still checks their real access when they click **Approve** |
| **Unverified** beside a linked page | The reason is written below it |
| **Apply the workflow changes to Jira and scan again** is greyed out | It needs a live scan and the Administer Jira permission |
| An MCP client says it could not load the tools | Turn tools on for every Invariant entry, wait a minute, then reconnect |
