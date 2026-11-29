# Judge testing guide

Invariant checks a Jira workflow together with its permissions. It looks for five kinds of problem, shows the steps that lead to each one, and suggests a low-cost fix. Its approval gate can also stop people approving work they submitted themselves.

## What you need

| To try | You need |
|---|---|
| The built-in examples (sections 1 to 3) | A Jira Cloud site where you are a Jira administrator. No spaces, groups or setup |
| The approval gate (section 4) | A **company-managed** test space where you can edit the workflow |
| Linked page checks (optional) | Confluence on the same site, with the app installed on it |
| Rovo (optional) | Rovo available on your site |

## 1. Install

1. Sign in to your site as an administrator, then open the **installation link** given with the submission.
2. Click **Get app** and follow the screens. Choose your site and **Jira**. To try linked page checks, install it on **Confluence** too.
3. If one installation says it failed, **try that one again**. In one of our tests, the Confluence installation failed the first time and succeeded the second time. We do not know why.

## 2. Open the app

1. Click the **gear icon** and open Jira settings.
2. Open **Marketplace apps**.
3. In the left menu, under **Apps**, click **Invariant workflow checker**.

The same page may say that app management has moved to Administration. That message is from Jira. **Explore more apps** only searches the Marketplace, so the app will not be listed there.

## 3. Try a built-in example

The examples use invented people. Nothing in this section changes Jira.

### 3.1 Watch problems happen

Click **SOX 404**. The result should say **6 problems found**.

1. On **Problems, step by step**, select **Workflow deadlock** (`INV-DLK-03`) and press **Play**. The work item moves into *Emergency Hold*.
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
5. Click **Undo the test changes** to bring the problems back.

## 4. Try the approval gate in your own space

Use a test space. A **company-managed** space is needed here. In our test of a new team-managed space, the app found no step that it recognised as a submission or an approval.

### 4.1 Prepare the workflow

The app guesses what each transition does from its **name**, so use these names.

1. Add the statuses **In Review** and **Approved**. We tested with both in the **In progress** category.
2. Add these transitions:

| Name | From | To |
|---|---|---|
| Submit for approval | In Progress | In Review |
| Approve | In Review | Approved |
| Reject | In Review | In Progress |

3. Do not add a transition that lets any status move straight to **Approved**.
4. Save the workflow.

### 4.2 Scan the space

1. In the app, click **Live site**, enter the space key under **Project keys**, and click **Scan live Jira + Confluence**. The scan only reads Jira.
2. Look for **Saved this scan for** your key. If your settings let one person submit and approve, the problem list shows it.
3. On **Certificate and controls**, read **Notes about this check**. It lists what the app guessed and what it did not check. A name that starts **Example:** stands for several people with the same relevant access.

### 4.3 Add the gate

1. In the workflow editor, select the **Approve** transition and add a rule.
2. Under **Validate details**, choose **Invariant approval gate**. It needs no settings.
3. Save the workflow.

**Add it to Approve only. Never add it to Create**: the gate does not support that step, and in enforce-closed mode it would block all new work items.

After you scan again, a note labelled **Approval gate** names **Approve**.

### 4.4 See it block self-approval

The mode under **Approval gate mode** is **Enforce-closed** unless you change it.

1. Create a work item, move it to **In Progress**, then choose **Submit for approval**.
2. On the work item, click the app's **hexagon icon** and choose **Invariant approval check**. It should say **Blocked: prior submitter or creator**.
3. Choose **Approve**. Jira should say that the transition failed, with a message that starts **Invariant approval gate:** and explains that you cannot also approve it. The status stays **In Review**.
4. Optional: ask a second person, who neither created nor submitted the item, to approve it. In our test, a second account could.

**Audit-open** mode never blocks. It records what it would have blocked in the app's logs, which only the app's owner can read.

When you finish, remove the rule from the workflow if you do not want it to stay.

### 4.5 Linked pages (optional)

1. Add a Confluence page to the work item as a web link.
2. Open **Invariant approval check** again. It shows who the linked page may be open to. If it says **Unverified**, the reason appears below it.

## 5. Ask Rovo

Open Rovo Chat and choose the agent **Invariant workflow checker**. Try:

> Load the SOX example, then check segregation of duties.

> Load the clean example, check it, and give me its record code.

Rovo asks you to confirm before it loads an example. Loading replaces your own working copy in the app. It does not change Jira.

The clean example's record code starts `cb19c398` and ends `e873a86d`. The SOX example has problems, so it has no record code.

**Rovo writes its answers with AI and can be wrong.** Compare codes and numbers with the app's screens. The **Certificate and controls** tab has more prompts with copy buttons.

The app also declares an MCP server with the same four tools. It has **not yet been tested** on a real site, so this guide has no steps for it.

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
| **Unverified** beside a linked page | The reason is written below it |
| **Apply the workflow changes to Jira and scan again** is greyed out | It needs a live scan and the Administer Jira permission |
