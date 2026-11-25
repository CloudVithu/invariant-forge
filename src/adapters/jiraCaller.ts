import { asUserApi, jira, required, route, type ProductApi } from './productApi';

export interface CallerPermissions {
  isJiraAdmin: boolean;
  canBrowse: boolean;
  accountId: string;
  displayName: string;
}

/** The signed-in user's rights, as Jira reports them. Throws rather than assume anything. */
export async function verifyCallerPermissions(api: ProductApi = asUserApi()): Promise<CallerPermissions> {
  const permissions = required(
    await jira(api, route`/rest/api/3/mypermissions?permissions=ADMINISTER,ADMINISTER_PROJECTS,BROWSE_PROJECTS`),
    'your permissions',
  ).permissions;
  const me = required(await jira(api, route`/rest/api/3/myself`), 'your account');
  return {
    isJiraAdmin: permissions?.ADMINISTER?.havePermission === true,
    canBrowse: permissions?.BROWSE_PROJECTS?.havePermission === true,
    accountId: me.accountId,
    displayName: me.displayName,
  };
}
