/** Public surface of the live Jira integration. */
export { verifyCallerPermissions, type CallerPermissions } from './jiraCaller';
export { loadIssueHistory } from './jiraIssue';
export { buildJiraPatchPreviewAndApply, channelOf, type PatchOperation, type PatchOptions, type PatchResult } from './jiraPatch';
export { scanLiveJiraGovernance, SYNTHETIC_USER_ID, type LiveScanResult, type LiveSource, type ScanOptions } from './jiraScan';
export { seedDemoWorkflowToJira, type SeedResult } from './jiraSeed';
