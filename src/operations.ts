/**
 * Hand-written GraphQL operations with matching response types. The schema
 * source of truth is Graphql/Core/**.gql in the monorepo; keep field
 * selections in sync when the schema changes.
 */

export interface GqlAccount {
    id: string
    name: string
    slug: string
    planCode: string
    billingStatus: string
    projectCount: number
    maxProjects: number
    canUseApi: boolean
    /** Paid published-site slots (legacy billing) on the live subscription. */
    paidSiteQuantity: number
    /** Paid published-app slots (legacy billing) on the live subscription. */
    paidAppQuantity: number
    /** Who bills the organization's plan: STRIPE (the web), APPLE (the App Store), or null. */
    billingProvider?: "STRIPE" | "APPLE" | null
}

export interface GqlCurrentUser {
    id: string
    email: string
    username: string
    accounts: GqlAccount[]
    currentAccount: GqlAccount | null
}

export const currentUserQuery = `
  query CliCurrentUser {
    currentUser {
      id
      email
      username
      accounts { id name slug planCode billingStatus projectCount maxProjects canUseApi paidSiteQuantity paidAppQuantity billingProvider }
      currentAccount { id name slug planCode billingStatus projectCount maxProjects canUseApi paidSiteQuantity paidAppQuantity billingProvider }
    }
  }
`
export interface CurrentUserData {
    currentUser: GqlCurrentUser
}

export interface GqlProject {
    id: string
    accountId: string
    name: string
    environmentCount: number
    createdTime: string
}

export const projectsQuery = `
  query CliProjects($input: ProjectsConnectionInput!) {
    projects(input: $input) {
      nodes { id accountId name environmentCount createdTime }
    }
  }
`
export interface ProjectsData {
    projects: { nodes: GqlProject[] }
}

export interface GqlProjectKernelStatus {
    projectId: string
    /** Vendored at repo creation; null = the repo predates tracking. */
    vendoredKernelRef: string | null
    /** What the project's template currently publishes; null = unknown. */
    currentKernelRef: string | null
    /** Null when either side is unknown. */
    upToDate: boolean | null
    /** kernel-contract.json version in the project's repository; null/absent = unknown (absent on older servers). */
    projectContractVersion?: number | null
    /** The contract a project created today starts on; null/absent = unknown. */
    currentContractVersion?: number | null
    /** The server's drift warning (the adoption gate's comparison); null/absent = nothing to say. */
    contractWarning?: string | null
    /** The starter baseline's contract (what a push must be on, or move forward from); null/absent = unknown or older server. */
    starterContractVersion?: number | null
    /** The hosted-repo commit of the starter baseline; null = the default branch; absent on older servers. */
    starterRef?: string | null
    /** Accepted forward moves of the starter baseline, oldest first; absent on older servers. */
    starterMoves?: GqlStarterBaselineMove[] | null
}

export interface GqlStarterBaselineMove {
    adoptionId: string
    fromContractVersion: number | null
    toContractVersion: number | null
    fromRef: string | null
    toRef: string
    /** The kernel stamps the starter moved between; absent on older servers, null when not recorded. */
    fromTemplateRef?: string | null
    toTemplateRef?: string | null
    movedTime: string
}

export const projectKernelStatusQuery = `
  query CliProjectKernelStatus($input: ProjectKernelStatusInput!) {
    projectKernelStatus(input: $input) {
      projectId
      vendoredKernelRef
      currentKernelRef
      upToDate
      projectContractVersion
      currentContractVersion
      contractWarning
      starterContractVersion
      starterRef
      starterMoves { adoptionId fromContractVersion toContractVersion fromRef toRef fromTemplateRef toTemplateRef movedTime }
    }
  }
`

/** `kernel upgrade`'s target: the kernel the platform serves now, prepared in the project's repository. */
export const prepareStarterUpgradeMutation = `
  mutation CliPrepareStarterUpgrade($input: PrepareStarterUpgradeInput!) {
    prepareStarterUpgrade(input: $input) { projectId ref branch contractVersion templateRef starterContractVersion }
  }
`
export interface PrepareStarterUpgradeData {
    prepareStarterUpgrade: {
        projectId: string
        ref: string
        branch: string
        contractVersion: number
        templateRef: string
        starterContractVersion: number | null
    }
}
export interface ProjectKernelStatusData {
    projectKernelStatus: GqlProjectKernelStatus
}

export const requestKernelRefreshMutation = `
  mutation CliRequestKernelRefresh($input: RequestKernelRefreshInput!) {
    requestKernelRefresh(input: $input) {
      task { id label status }
      branch
      replacedCount
      addedCount
      removedCount
      conflictPaths
      fromKernelRef
      toKernelRef
    }
  }
`
export const ensureKernelCurrentMutation = `
  mutation CliEnsureKernelCurrent($input: EnsureKernelCurrentInput!) {
    ensureKernelCurrent(input: $input) { state toKernelRef conflictPaths mergedFileCount }
  }
`
export interface EnsureKernelCurrentData {
    ensureKernelCurrent: {
        state: "CURRENT" | "AUTO_MERGED" | "NEEDS_AGENT" | "IN_PROGRESS"
        toKernelRef: string | null
        conflictPaths: string[]
        mergedFileCount: number
    }
}

export interface RequestKernelRefreshData {
    requestKernelRefresh: {
        task: { id: string; label: string; status: string }
        branch: string
        replacedCount: number
        addedCount: number
        removedCount: number
        conflictPaths: string[]
        fromKernelRef: string
        toKernelRef: string
    }
}

export const createCliLoginMutation = `
  mutation CliCreateCliLogin($input: CreateCliLoginInput!) {
    createCliLogin(input: $input) { userCode verificationUrl deviceCode expiresAt pollIntervalSeconds }
  }
`
export interface CreateCliLoginData {
    createCliLogin: {
        userCode: string
        verificationUrl: string
        deviceCode: string
        expiresAt: string
        pollIntervalSeconds: number
    }
}

export const pollCliLoginMutation = `
  mutation CliPollCliLogin($input: PollCliLoginInput!) {
    pollCliLogin(input: $input) { status token email accountId accountName }
  }
`
export interface PollCliLoginData {
    pollCliLogin: {
        status: "PENDING" | "APPROVED" | "DENIED" | "EXPIRED" | "CLAIMED"
        token: string | null
        email: string | null
        accountId: string | null
        accountName: string | null
    }
}

export const createAccountMutation = `
  mutation CliCreateAccount($input: CreateAccountInput!) {
    createAccount(input: $input) { id name slug planCode billingStatus projectCount maxProjects canUseApi paidSiteQuantity paidAppQuantity }
  }
`
export interface CreateAccountData {
    createAccount: GqlAccount
}

// Organization members (the console's Team page, same server rules):
// listing is open to every member; inviting and removing need an owner or
// admin, and an API key (the CLI's included) can invite and remove only
// MEMBER-role people (owners and admins are a person's call, in the console).
export interface GqlAccountTeamMember {
    id: string
    userId: string
    accountId: string
    role: "OWNER" | "ADMIN" | "MEMBER"
    projectScope: "ALL_PROJECTS" | "SELECTED_PROJECTS"
    grantedProjectIds: string[]
    email: string
    firstName: string
    lastName: string
}
export interface GqlAccountInvite {
    id: string
    accountId: string
    invitedEmail: string
    invitedRole: "OWNER" | "ADMIN" | "MEMBER"
    status: "PENDING" | "ACCEPTED" | "REVOKED" | "EXPIRED"
    expiresAt: string
    sentAt: string
}
const teamMemberFields = "id userId accountId role projectScope grantedProjectIds email firstName lastName"
const accountInviteFields = "id accountId invitedEmail invitedRole status expiresAt sentAt"
export const accountMembersQuery = `
  query CliAccountMembers {
    accountTeamMembers { ${teamMemberFields} }
    accountPendingInvites { ${accountInviteFields} }
  }
`
export interface AccountMembersData {
    accountTeamMembers: GqlAccountTeamMember[]
    accountPendingInvites: GqlAccountInvite[]
}
export const createAccountInvitesMutation = `
  mutation CliCreateAccountInvites($input: CreateAccountInvitesInput!) {
    createAccountInvites(input: $input) { ${accountInviteFields} }
  }
`
export interface CreateAccountInvitesData {
    createAccountInvites: GqlAccountInvite[]
}
export const removeAccountMemberMutation = `
  mutation CliRemoveAccountMember($input: RemoveAccountMemberInput!) {
    removeAccountMember(input: $input) { ${teamMemberFields} }
  }
`
export interface RemoveAccountMemberData {
    removeAccountMember: GqlAccountTeamMember
}
export const revokeAccountInviteMutation = `
  mutation CliRevokeAccountInvite($input: RevokeAccountInviteInput!) {
    revokeAccountInvite(input: $input) { ${accountInviteFields} }
  }
`
export interface RevokeAccountInviteData {
    revokeAccountInvite: GqlAccountInvite
}

// The caller's first organization: created ("<first name>'s workspace")
// only when they have none; otherwise their current one, created=false.
// The server derives its idempotency keys from the user id.
export const ensureFirstOrganizationMutation = `
  mutation CliEnsureFirstOrganization {
    ensureFirstOrganization { created account { id name slug planCode billingStatus projectCount maxProjects canUseApi paidSiteQuantity paidAppQuantity } }
  }
`
export interface EnsureFirstOrganizationData {
    ensureFirstOrganization: { created: boolean; account: GqlAccount }
}

export const createProjectMutation = `
  mutation CliCreateProject($input: CreateProjectInput!) {
    createProject(input: $input) { id accountId name environmentCount createdTime }
  }
`
export interface CreateProjectData {
    createProject: GqlProject
}


export interface GqlEnvironment {
    id: string
    projectId: string
    name: string
    mode: "SANDBOX" | "DEVELOPMENT" | "PRODUCTION"
    isDefault: boolean
}

export const environmentsQuery = `
  query CliEnvironments($input: EnvironmentsConnectionInput!) {
    environments(input: $input) {
      nodes { id projectId name mode isDefault }
    }
  }
`
export interface EnvironmentsData {
    environments: { nodes: GqlEnvironment[] }
}

export interface GqlDeploy {
    id: string
    projectId: string
    environmentId: string
    environmentName: string
    environmentMode: string
    status: string
    stage: string | null
    resultUrl: string | null
    failureReason: string | null
    createdTime: string
    finishedAt: string | null
    /** Who or what created it: CLI_PUSH, CLI_DEPLOY, CONSOLE, PROMOTION, AUTO_PRODUCTION, ... */
    trigger: string | null
    branch: string | null
    commitSha: string | null
    failureStage: string | null
    failureClass: string | null
    /** A command that prints the failed deploy's log. */
    logCommand: string | null
    backendOutcome: string | null
    backendServingCommitSha: string | null
    /** Which path the deployer took: full, partial-backend, config-only, no-backend-change, frontend-only, client-only, dev-service (absent on older servers). */
    pipeline?: string | null
    /** Why a deploy that has not started is waiting (absent on older servers). */
    holdReason?: string | null
    /** Each stage transition, oldest first (the one-deploy query only). */
    stageHistory?: GqlBuildStageEvent[]
}

const deployFields = `
  id projectId environmentId environmentName environmentMode status stage resultUrl failureReason createdTime finishedAt
  trigger branch commitSha failureStage failureClass logCommand backendOutcome backendServingCommitSha
  pipeline holdReason
`

export const deployLogQuery = `
  query CliDeployLog($input: EnvironmentDeployByIdInput!) {
    environmentDeployById(input: $input) { id status failureReason buildLog }
  }
`
export interface DeployLogData {
    environmentDeployById: { id: string; status: string; failureReason: string | null; buildLog: string | null }
}

export const requestDeployMutation = `
  mutation CliRequestDeploy($input: UserDidRequestEnvironmentDeployInput!) {
    userDidRequestEnvironmentDeploy(input: $input) { ${deployFields} }
  }
`
export interface RequestDeployData {
    userDidRequestEnvironmentDeploy: GqlDeploy
}

/**
 * `spaceboy start`: asks the platform to deploy the untouched starter to the
 * new project's development environment in the background. Null when the
 * platform does not (switched off, or the project was already pushed to).
 */
export const requestStarterPredeployMutation = `
  mutation CliRequestStarterPredeploy($input: UserDidRequestStarterPredeployInput!) {
    userDidRequestStarterPredeploy(input: $input) { id status environmentId }
  }
`
export interface RequestStarterPredeployData {
    userDidRequestStarterPredeploy: { id: string; status: string; environmentId: string } | null
}

export const environmentDeploysQuery = `
  query CliDeploys($input: EnvironmentDeploysInput!) {
    environmentDeploys(input: $input) { ${deployFields} }
  }
`
export interface EnvironmentDeploysData {
    environmentDeploys: GqlDeploy[]
}

export const environmentDeployByIdQuery = `
  query CliDeployById($input: EnvironmentDeployByIdInput!) {
    environmentDeployById(input: $input) { ${deployFields} stageHistory { stage at steps { name ms } } }
  }
`
export interface EnvironmentDeployByIdData {
    environmentDeployById: GqlDeploy
}

/** A warning recorded on a deploy that went ahead (same shape as a refusal). */
export interface GqlDeployNotice {
    code: string
    message: string
    nextCommand: string
    url: string
}

/** Read on its own, so an older API without the field only loses the notices. */
export const environmentDeployNoticesQuery = `
  query CliDeployNotices($input: EnvironmentDeployByIdInput!) {
    environmentDeployById(input: $input) { id notices { code message nextCommand url } }
  }
`
export interface EnvironmentDeployNoticesData {
    environmentDeployById: { id: string; notices: GqlDeployNotice[] }
}

export const cancelDeployMutation = `
  mutation CliCancelDeploy($input: UserDidCancelEnvironmentDeployInput!) {
    userDidCancelEnvironmentDeploy(input: $input) { ${deployFields} }
  }
`
export interface CancelDeployData {
    userDidCancelEnvironmentDeploy: GqlDeploy
}

export interface GqlEnvironmentInfrastructure {
    id: string
    environmentId: string
    status: string
    deploySlug: string
    hostingUrl: string | null
    graphqlUrl: string | null
    failureReason: string | null
    /** The environment's real mode (platforms with test personas); production rules key off it. */
    environmentMode?: "SANDBOX" | "DEVELOPMENT" | "PRODUCTION" | null
}

const infrastructureFields = `
  id environmentId status deploySlug hostingUrl graphqlUrl failureReason environmentMode
`

export const environmentInfrastructureQuery = `
  query CliEnvironmentInfrastructure($input: EnvironmentDeployInput!) {
    environmentInfrastructure(input: $input) { ${infrastructureFields} }
  }
`
export interface EnvironmentInfrastructureData {
    environmentInfrastructure: GqlEnvironmentInfrastructure | null
}

export const requestTeardownMutation = `
  mutation CliRequestEnvironmentTeardown($input: UserDidRequestEnvironmentTeardownInput!) {
    userDidRequestEnvironmentTeardown(input: $input) { ${infrastructureFields} }
  }
`
export interface RequestTeardownData {
    userDidRequestEnvironmentTeardown: GqlEnvironmentInfrastructure
}

export const requestJobsTickMutation = `
  mutation CliRequestEnvironmentJobsTick($input: UserDidRequestEnvironmentJobsTickInput!) {
    userDidRequestEnvironmentJobsTick(input: $input) { environmentId requestedAt }
  }
`
export interface RequestJobsTickData {
    userDidRequestEnvironmentJobsTick: { environmentId: string; requestedAt: string }
}

/** One claimed (job, due time) from the environment's job_runs ledger. */
export interface GqlEnvironmentJobRun {
    id: string
    jobName: string
    scheduledFor: string
    startedAt: string
    finishedAt: string | null
    /** RUNNING, SUCCEEDED or FAILED. */
    status: string
    error: string | null
}

export const environmentJobRunsQuery = `
  query CliEnvironmentJobRuns($input: EnvironmentJobRunsInput!) {
    environmentJobRuns(input: $input) {
      runs { id jobName scheduledFor startedAt finishedAt status error }
      totalCount
    }
  }
`
export interface EnvironmentJobRunsData {
    environmentJobRuns: { runs: GqlEnvironmentJobRun[]; totalCount: number }
}

export interface GqlBuildStageEvent {
    stage: string
    at: string
    /** Sub-step timings of the stage (deploys only), in the order recorded. */
    steps?: { name: string; ms: number }[] | null
}

export interface GqlIosBuild {
    id: string
    projectId: string
    environmentId: string
    environmentName: string
    kind: "TESTFLIGHT"
    status: string
    stage: string | null
    stageHistory: GqlBuildStageEvent[]
    githubRunUrl: string | null
    testflightUrl: string | null
    /** What the build left out on purpose (own bundle ID without --allow-app-changes). */
    notice?: string | null
    failureReason: string | null
    /** FAILED builds: CUSTOMER (the project's build) or PLATFORM (a step of Spaceboy's). */
    failureClass?: "CUSTOMER" | "PLATFORM" | null
    createdTime: string
    finishedAt: string | null
}

export interface GqlAndroidBuild {
    id: string
    projectId: string
    environmentId: string
    environmentName: string
    kind: "APK"
    status: string
    stage: string | null
    stageHistory: GqlBuildStageEvent[]
    githubRunUrl: string | null
    apkDownloadUrl: string | null
    failureReason: string | null
    /** FAILED builds: CUSTOMER (the project's build) or PLATFORM (a step of Spaceboy's). */
    failureClass?: "CUSTOMER" | "PLATFORM" | null
    createdTime: string
    finishedAt: string | null
}

const iosBuildFields = `
  id projectId environmentId environmentName kind status stage stageHistory { stage at }
  githubRunUrl testflightUrl notice failureReason failureClass createdTime finishedAt
`

const androidBuildFields = `
  id projectId environmentId environmentName kind status stage stageHistory { stage at }
  githubRunUrl apkDownloadUrl failureReason failureClass createdTime finishedAt
`

export const requestIosBuildMutation = `
  mutation CliRequestIosBuild($input: UserDidRequestIosBuildInput!) {
    userDidRequestIosBuild(input: $input) { ${iosBuildFields} }
  }
`
export interface RequestIosBuildData {
    userDidRequestIosBuild: GqlIosBuild
}

export const iosBuildByIdQuery = `
  query CliIosBuildById($input: IosBuildByIdInput!) {
    iosBuildById(input: $input) { ${iosBuildFields} }
  }
`
export interface IosBuildByIdData {
    iosBuildById: GqlIosBuild
}

export const iosBuildsQuery = `
  query CliIosBuilds($input: IosBuildsInput!) {
    iosBuilds(input: $input) { ${iosBuildFields} }
  }
`
export interface IosBuildsData {
    iosBuilds: GqlIosBuild[]
}

export const cancelIosBuildMutation = `
  mutation CliCancelIosBuild($input: UserDidCancelIosBuildInput!) {
    userDidCancelIosBuild(input: $input) { ${iosBuildFields} }
  }
`
export interface CancelIosBuildData {
    userDidCancelIosBuild: GqlIosBuild
}

export const requestAndroidBuildMutation = `
  mutation CliRequestAndroidBuild($input: UserDidRequestAndroidBuildInput!) {
    userDidRequestAndroidBuild(input: $input) { ${androidBuildFields} }
  }
`
export interface RequestAndroidBuildData {
    userDidRequestAndroidBuild: GqlAndroidBuild
}

export const androidBuildByIdQuery = `
  query CliAndroidBuildById($input: AndroidBuildByIdInput!) {
    androidBuildById(input: $input) { ${androidBuildFields} }
  }
`
export interface AndroidBuildByIdData {
    androidBuildById: GqlAndroidBuild
}

export const androidBuildsQuery = `
  query CliAndroidBuilds($input: AndroidBuildsInput!) {
    androidBuilds(input: $input) { ${androidBuildFields} }
  }
`
export interface AndroidBuildsData {
    androidBuilds: GqlAndroidBuild[]
}

export const cancelAndroidBuildMutation = `
  mutation CliCancelAndroidBuild($input: UserDidCancelAndroidBuildInput!) {
    userDidCancelAndroidBuild(input: $input) { ${androidBuildFields} }
  }
`
export interface CancelAndroidBuildData {
    userDidCancelAndroidBuild: GqlAndroidBuild
}

/** A mobile build's log (known credential patterns and the build's stored secrets masked by the server). */
export interface GqlMobileBuildLog {
    buildId: string
    available: boolean
    text: string
    truncated: boolean
    failedSteps: string[]
    note: string | null
    failureClass?: "CUSTOMER" | "PLATFORM" | null
}

const mobileBuildLogFields = "buildId available text truncated failedSteps note failureClass"

export const iosBuildLogQuery = `
  query CliIosBuildLog($input: IosBuildByIdInput!) {
    iosBuildLog(input: $input) { ${mobileBuildLogFields} }
  }
`
export interface IosBuildLogData {
    iosBuildLog: GqlMobileBuildLog
}

export const androidBuildLogQuery = `
  query CliAndroidBuildLog($input: AndroidBuildByIdInput!) {
    androidBuildLog(input: $input) { ${mobileBuildLogFields} }
  }
`
export interface AndroidBuildLogData {
    androidBuildLog: GqlMobileBuildLog
}

export interface GqlPromotion {
    id: string
    projectId: string
    sourceEnvironmentId: string
    sourceBranch: string
    targetBranch: string
    origin: string
    status: string
    prNumber: number | null
    prUrl: string | null
    reviewCycles: number
    verdict: string | null
    reviewSummary: string | null
    mergeCommitSha: string | null
    environmentDeployId: string | null
    failureReason: string | null
    createdTime: string
    finishedAt: string | null
}

const promotionFields = `
  id projectId sourceEnvironmentId sourceBranch targetBranch origin status prNumber prUrl
  reviewCycles verdict reviewSummary mergeCommitSha environmentDeployId failureReason createdTime finishedAt
`

export const requestPromotionMutation = `
  mutation CliRequestRepoPromotion($input: UserDidRequestRepoPromotionInput!) {
    userDidRequestRepoPromotion(input: $input) { ${promotionFields} }
  }
`
export interface RequestPromotionData {
    userDidRequestRepoPromotion: GqlPromotion
}

export const repoPromotionByIdQuery = `
  query CliRepoPromotionById($input: RepoPromotionByIdInput!) {
    repoPromotionById(input: $input) { ${promotionFields} }
  }
`
export interface RepoPromotionByIdData {
    repoPromotionById: GqlPromotion
}

export const repoPromotionsQuery = `
  query CliRepoPromotions($input: RepoPromotionsInput!) {
    repoPromotions(input: $input) { ${promotionFields} }
  }
`
export interface RepoPromotionsData {
    repoPromotions: GqlPromotion[]
}

export interface GqlPromotionEvent {
    id: string
    promotionId: string
    kind: string
    message: string
    metadata: string | null
    createdTime: string
}

export const repoPromotionEventsQuery = `
  query CliRepoPromotionEvents($input: RepoPromotionByIdInput!) {
    repoPromotionEvents(input: $input) { id promotionId kind message metadata createdTime }
  }
`
export interface RepoPromotionEventsData {
    repoPromotionEvents: GqlPromotionEvent[]
}

export interface GqlBillingOffering {
    code: "FREE" | "SITE" | "APP" | "BUSINESS"
    name: string
    /** The provider's price for this organization; null when it cannot be shown right now. */
    monthlyPriceUsd: number | null
    /** Annual prepay total (whole USD, ~17% off). 0 for Free; null when it cannot be shown right now. */
    annualPriceUsd: number | null
    /** Human cadence label, e.g. "per site / month". */
    cadence: string
    description: string
    features: string[]
    featured: boolean
}

export const billingOfferingsQuery = `
  query CliBillingOfferings($accountId: ID) {
    billingOfferings(accountId: $accountId) { code name monthlyPriceUsd annualPriceUsd cadence description features featured }
  }
`
export interface BillingOfferingsData {
    billingOfferings: GqlBillingOffering[]
}

export interface GqlIntegrationConnection {
    id: string
    provider: string
    label: string
    status: string
    detail: string | null
    failureReason: string | null
}

export interface GqlIntegrationBinding {
    id: string
    provider: string
    projectId: string | null
    posture: string | null
    connectionId: string
}

export const integrationsQuery = `
  query CliIntegrations($input: IntegrationConnectionsInput!, $bindingsInput: IntegrationBindingsInput!) {
    integrationConnections(input: $input) { id provider label status detail failureReason }
    integrationBindings(input: $bindingsInput) { id provider projectId posture connectionId }
  }
`
export interface IntegrationsData {
    integrationConnections: GqlIntegrationConnection[]
    integrationBindings: GqlIntegrationBinding[]
}

export interface GqlVibeSession {
    id: string
    environmentId: string
    status: "REQUESTED" | "PROVISIONING" | "READY" | "FAILED" | "STOPPED"
    bootstrapStage: string | null
    estimatedSecondsRemaining: number | null
    failureReason: string | null
    createdTime: string
}

const vibeSessionFields = `
  id environmentId status bootstrapStage estimatedSecondsRemaining failureReason createdTime
`

export const vibeSessionQuery = `
  query CliVibeSession($input: VibeSessionInput!) {
    vibeSession(input: $input) { ${vibeSessionFields} }
  }
`
export interface VibeSessionData {
    vibeSession: GqlVibeSession | null
}

export const launchVibeSessionMutation = `
  mutation CliLaunchVibeSession($input: UserDidLaunchVibeSessionInput!) {
    userDidLaunchVibeSession(input: $input) { ${vibeSessionFields} }
  }
`
export interface LaunchVibeSessionData {
    userDidLaunchVibeSession: GqlVibeSession
}

export const stopVibeSessionMutation = `
  mutation CliStopVibeSession($input: UserDidStopVibeSessionInput!) {
    userDidStopVibeSession(input: $input) { ${vibeSessionFields} }
  }
`
export interface StopVibeSessionData {
    userDidStopVibeSession: GqlVibeSession
}

export interface GqlChatMessage {
    id: string
    conversationId: string
    role: "USER" | "ASSISTANT" | "SYSTEM"
    status: "STREAMING" | "COMPLETE" | "FAILED" | "CANCELED"
    text: string
    /** User uploads on USER messages, agent-generated images on ASSISTANT. */
    attachments: Array<{
        assetId: string
        name: string
        contentType: string
        url: string | null
    }>
    error: string | null
    commitSha: string | null
    createdTime: string
}

const chatMessageFields = `
  id conversationId role status text error commitSha createdTime
  attachments { assetId name contentType url }
`

export const createAccountAssetUploadMutation = `
  mutation CliCreateAccountAssetUpload($input: CreateAccountAssetUploadInput!) {
    createAccountAssetUpload(input: $input) {
      asset { id name contentType }
      uploadUrl
    }
  }
`
export interface CreateAccountAssetUploadData {
    createAccountAssetUpload: {
        asset: { id: string; name: string; contentType: string }
        uploadUrl: string
    }
}

export const finalizeAccountAssetMutation = `
  mutation CliFinalizeAccountAsset($input: FinalizeAccountAssetInput!) {
    finalizeAccountAsset(input: $input) { id name contentType status }
  }
`
export interface FinalizeAccountAssetData {
    finalizeAccountAsset: {
        id: string
        name: string
        contentType: string
        status: string
    }
}

export const sendChatMessageMutation = `
  mutation CliSendChatMessage($input: SendChatMessageInput!) {
    sendChatMessage(input: $input) {
      conversation { id title }
      userMessage { ${chatMessageFields} }
      assistantMessage { ${chatMessageFields} }
    }
  }
`
export interface SendChatMessageData {
    sendChatMessage: {
        conversation: { id: string; title: string | null }
        userMessage: GqlChatMessage
        assistantMessage: GqlChatMessage
    }
}

export const chatMessagesQuery = `
  query CliChatMessages($input: ChatMessagesInput!) {
    chatMessages(input: $input) { ${chatMessageFields} }
  }
`
export interface ChatMessagesData {
    chatMessages: GqlChatMessage[]
}

export const chatConversationsQuery = `
  query CliChatConversations($input: ChatConversationsInput!) {
    chatConversations(input: $input) { id title status createdTime }
  }
`
export interface ChatConversationsData {
    chatConversations: Array<{
        id: string
        title: string | null
        status: string
        createdTime: string
    }>
}

export interface GqlAccountAgentProposedAction {
    id: string
    kind: string
    consequenceClass: "REVERSIBLE" | "SPEND" | "DESTROY"
    title: string
    summary: string
    status: "PROPOSED" | "EXECUTED" | "DENIED" | "FAILED"
    costEstimateUsd: number | null
    resultSummary: string | null
    error: string | null
    resolvedAt: string | null
}

export interface GqlAccountMessage {
    id: string
    conversationId: string
    role: "USER" | "ASSISTANT"
    status: "STREAMING" | "COMPLETE" | "FAILED" | "CANCELED"
    text: string
    /** One entry per tool call the account agent made during the turn. */
    activity: Array<{
        label: string
        kind: string | null
        elapsedMs: number | null
    }>
    /** Confirmation-protocol cards proposed during the turn. */
    proposedActions: GqlAccountAgentProposedAction[]
    /** A structured question ending the turn (options render as a list). */
    prompt?: GqlAccountAgentUserPrompt | null
    error: string | null
    durationMs: number | null
    createdTime: string
}

export interface GqlAccountAgentUserPrompt {
    question: string
    options: Array<{ id: string; label: string; description: string | null }>
    allowFreeText: boolean
    allowMultiple: boolean
    /** QUESTION (default) or WIZARD (web-only guided setup card). */
    kind: string | null
}

const accountMessageFields = `
  id conversationId role status text error durationMs createdTime
  activity { label kind elapsedMs }
  proposedActions { id kind consequenceClass title summary status costEstimateUsd resultSummary error resolvedAt }
  prompt { question options { id label description } allowFreeText allowMultiple kind }
`

export const sendAccountAgentMessageMutation = `
  mutation CliSendAccountAgentMessage($input: SendAccountAgentMessageInput!) {
    sendAccountAgentMessage(input: $input) {
      conversation { id title }
      userMessage { ${accountMessageFields} }
      assistantMessage { ${accountMessageFields} }
    }
  }
`
export interface SendAccountAgentMessageData {
    sendAccountAgentMessage: {
        conversation: { id: string; title: string | null }
        userMessage: GqlAccountMessage
        assistantMessage: GqlAccountMessage
    }
}

export const accountAgentMessagesQuery = `
  query CliAccountAgentMessages($input: AccountAgentMessagesInput!) {
    accountAgentMessages(input: $input) { ${accountMessageFields} }
  }
`
export interface AccountAgentMessagesData {
    accountAgentMessages: GqlAccountMessage[]
}

export const resolveAccountAgentActionMutation = `
  mutation CliResolveAccountAgentAction($input: ResolveAccountAgentActionInput!) {
    resolveAccountAgentAction(input: $input) { ${accountMessageFields} }
  }
`
export interface ResolveAccountAgentActionData {
    resolveAccountAgentAction: GqlAccountMessage
}

export interface GqlCustomDomain {
    id: string
    accountId: string
    projectId: string
    projectName: string
    environmentId: string
    environmentName: string
    hostname: string
    targetKind?: "SITE" | "FUNCTION" | "WEB_OUTPUT"
    targetName?: string | null
    /** The environment's primary site domain (older servers omit it). */
    isPrimary?: boolean
    status:
        | "PENDING_VERIFICATION"
        | "PENDING_DNS"
        | "PROVISIONING_CERTIFICATE"
        | "ACTIVE"
        | "ERROR"
    verificationRecordName: string
    verificationRecordValue: string
    dnsVerified: boolean
    lbIpAddress: string
    platformHostname: string | null
    errorMessage: string | null
    lastCheckedAt: string | null
    createdTime: string
}

export interface GqlLinkableEnvironment {
    environmentId: string
    environmentName: string
    environmentMode: "SANDBOX" | "DEVELOPMENT" | "PRODUCTION"
    projectId: string
    projectName: string
    hostingUrl: string | null
}

const customDomainFields = `
  id accountId projectId projectName environmentId environmentName hostname status
  targetKind targetName isPrimary
  verificationRecordName verificationRecordValue dnsVerified lbIpAddress platformHostname
  errorMessage lastCheckedAt createdTime
`

export const customDomainsQuery = `
  query CliCustomDomains($input: CustomDomainsInput!) {
    customDomains(input: $input) {
      domains { ${customDomainFields} }
      linkableEnvironments {
        environmentId environmentName environmentMode projectId projectName hostingUrl
      }
    }
  }
`
export interface CustomDomainsData {
    customDomains: {
        domains: GqlCustomDomain[]
        linkableEnvironments: GqlLinkableEnvironment[]
    }
}

export const addCustomDomainMutation = `
  mutation CliAddCustomDomain($input: UserDidAddCustomDomainInput!) {
    userDidAddCustomDomain(input: $input) { ${customDomainFields} }
  }
`
export interface AddCustomDomainData {
    userDidAddCustomDomain: GqlCustomDomain
}

export const checkCustomDomainMutation = `
  mutation CliCheckCustomDomain($input: UserDidCheckCustomDomainInput!) {
    userDidCheckCustomDomain(input: $input) { ${customDomainFields} }
  }
`
export interface CheckCustomDomainData {
    userDidCheckCustomDomain: GqlCustomDomain
}

export const removeCustomDomainMutation = `
  mutation CliRemoveCustomDomain($input: UserDidRemoveCustomDomainInput!) {
    userDidRemoveCustomDomain(input: $input) { ${customDomainFields} }
  }
`
export interface RemoveCustomDomainData {
    userDidRemoveCustomDomain: GqlCustomDomain
}

export const setPrimaryCustomDomainMutation = `
  mutation CliSetPrimaryCustomDomain($input: UserDidSetPrimaryCustomDomainInput!) {
    userDidSetPrimaryCustomDomain(input: $input) { ${customDomainFields} }
  }
`
export interface SetPrimaryCustomDomainData {
    userDidSetPrimaryCustomDomain: GqlCustomDomain
}

export interface GqlCicdCheck {
    id: string
    label: string
    detail: string
    status: "HEALTHY" | "ATTENTION" | "FAILING" | "NO_DATA"
    url: string | null
}

export interface GqlCicdGroup {
    id: string
    title: string
    status: "HEALTHY" | "ATTENTION" | "FAILING" | "NO_DATA"
    checks: GqlCicdCheck[]
}

export interface GqlCicdHealth {
    projectId: string
    overall: "HEALTHY" | "ATTENTION" | "FAILING" | "NO_DATA"
    generatedAt: string
    groups: GqlCicdGroup[]
}

export const cicdHealthQuery = `
  query CliCicdHealth($input: CicdHealthInput!) {
    cicdHealth(input: $input) {
      projectId
      overall
      generatedAt
      groups {
        id
        title
        status
        checks { id label detail status url }
      }
    }
  }
`
export interface CicdHealthData {
    cicdHealth: GqlCicdHealth
}

export interface GqlProjectTheme {
    brandPrimary: string
    brandPrimaryDark: string | null
    radius: "SHARP" | "SOFT" | "ROUND"
    density: "COMPACT" | "COMFORTABLE" | "SPACIOUS"
    fontFamily: string
    mode: "LIGHT" | "DARK" | "SYSTEM"
}

export const projectThemeQuery = `
  query CliProjectTheme($input: ProjectThemeInput!) {
    projectTheme(input: $input) {
      available
      theme { brandPrimary brandPrimaryDark radius density fontFamily mode }
    }
  }
`
export interface ProjectThemeQueryData {
    projectTheme: { available: boolean; theme: GqlProjectTheme }
}

export const updateProjectThemeMutation = `
  mutation CliUpdateProjectTheme($input: UserDidUpdateProjectThemeInput!) {
    userDidUpdateProjectTheme(input: $input) {
      brandPrimary
      brandPrimaryDark
      radius
      density
      fontFamily
      mode
    }
  }
`
export interface UpdateProjectThemeData {
    userDidUpdateProjectTheme: GqlProjectTheme
}

export interface GqlSetupBriefAsk {
    id: string
    statement: string
    tier: string
    status: string
}

export interface GqlSetupLiveDeploy {
    deployId: string
    status: string
    resultUrl: string | null
}

/**
 * One checkpoint of the setup journey's plan. Status and kind vocabularies
 * are server-owned append-only strings (pending | building |
 * awaiting_review | accepted; landing | page | app | ...).
 */
export interface GqlSetupCheckpoint {
    id: string
    kind: string
    title: string
    status: string
    handoffNote: string | null
}

export interface GqlSetupDraft {
    id: string
    status:
        | "DRAFT"
        | "PLAN_READY"
        | "QUEUED"
        | "PROVISIONING"
        | "CONFIGURING"
        | "GENERATING"
        | "COMPLETED"
        | "FAILED"
    name: string | null
    templateKey: string | null
    model: string | null
    planSummary: string | null
    briefStatus: GqlSetupBriefAsk[]
    /** The ordered checkpoint plan; empty until the plan is prepared. */
    checkpoints: GqlSetupCheckpoint[]
    agentNarration: string | null
    estimatedCostMicros: number | null
    projectId: string | null
    /** MIGRATE drafts: the repo migration startProjectSetup kicked off. */
    migrationId: string | null
    failureReason: string | null
    liveDeploy: GqlSetupLiveDeploy | null
    /** The wizard's step payloads as a JSON object string (includes the visionGeneration marker). */
    stepDataJson: string
    createdTime: string
    finishedAt: string | null
}

const setupDraftFields = `
  id status name templateKey model planSummary estimatedCostMicros projectId migrationId failureReason createdTime finishedAt
  stepDataJson
  briefStatus { id statement tier status }
  checkpoints { id kind title status handoffNote }
  agentNarration
  liveDeploy { deployId status resultUrl }
`

export const upsertSetupDraftMutation = `
  mutation CliUpsertProjectSetupDraft($input: UpsertProjectSetupDraftInput!) {
    upsertProjectSetupDraft(input: $input) { ${setupDraftFields} }
  }
`
export interface UpsertSetupDraftData {
    upsertProjectSetupDraft: GqlSetupDraft
}

export const generateProjectVisionMutation = `
  mutation CliGenerateProjectVision($input: GenerateProjectVisionInput!) {
    generateProjectVision(input: $input) { ${setupDraftFields} }
  }
`
export interface GenerateProjectVisionData {
    generateProjectVision: GqlSetupDraft
}

export const prepareSetupPlanMutation = `
  mutation CliPrepareProjectSetupPlan($input: PrepareProjectSetupPlanInput!) {
    prepareProjectSetupPlan(input: $input) { ${setupDraftFields} }
  }
`
export interface PrepareSetupPlanData {
    prepareProjectSetupPlan: GqlSetupDraft
}

export const startProjectSetupMutation = `
  mutation CliStartProjectSetup($input: StartProjectSetupInput!) {
    startProjectSetup(input: $input) { ${setupDraftFields} }
  }
`
export interface StartProjectSetupData {
    startProjectSetup: GqlSetupDraft
}

export const retryProjectSetupMutation = `
  mutation CliRetryProjectSetup($input: RetryProjectSetupInput!) {
    retryProjectSetup(input: $input) { ${setupDraftFields} }
  }
`
export interface RetryProjectSetupData {
    retryProjectSetup: GqlSetupDraft
}

export const cancelProjectSetupMutation = `
  mutation CliCancelProjectSetup($input: CancelProjectSetupInput!) {
    cancelProjectSetup(input: $input) { ${setupDraftFields} }
  }
`
export interface CancelProjectSetupData {
    cancelProjectSetup: GqlSetupDraft
}

export const saveSetupStepMutation = `
  mutation CliSaveProjectSetupStep($input: SaveProjectSetupStepInput!) {
    saveProjectSetupStep(input: $input) { ${setupDraftFields} }
  }
`
export interface SaveSetupStepData {
    saveProjectSetupStep: GqlSetupDraft
}

export const startNextCheckpointMutation = `
  mutation CliStartNextProjectCheckpoint($input: StartNextProjectCheckpointInput!) {
    startNextProjectCheckpoint(input: $input) { ${setupDraftFields} }
  }
`
export interface StartNextCheckpointData {
    startNextProjectCheckpoint: GqlSetupDraft
}

// The non-gating "looks good": marks every checkpoint under review as
// accepted, valid even while later checkpoints build. startNext, by
// contrast, is the *resume* for a paused or stalled chain and fails when
// everything is already built.
export const acceptReviewedCheckpointsMutation = `
  mutation CliAcceptReviewedCheckpoints($input: AcceptReviewedCheckpointsInput!) {
    acceptReviewedCheckpoints(input: $input) { ${setupDraftFields} }
  }
`
export interface AcceptReviewedCheckpointsData {
    acceptReviewedCheckpoints: GqlSetupDraft
}

export const setupDraftByIdQuery = `
  query CliProjectSetupDraftById($input: ProjectSetupDraftByIdInput!) {
    projectSetupDraftById(input: $input) { ${setupDraftFields} }
  }
`
export interface SetupDraftByIdData {
    projectSetupDraftById: GqlSetupDraft
}

export const setupDraftsQuery = `
  query CliProjectSetupDrafts($input: ProjectSetupDraftsInput!) {
    projectSetupDrafts(input: $input) { ${setupDraftFields} }
  }
`
export interface SetupDraftsData {
    projectSetupDrafts: GqlSetupDraft[]
}

export interface GqlSetupEvent {
    id: string
    kind: string
    message: string
    /** JSON string; SITE_PUBLISHING events carry the publish outcome here. */
    metadata: string | null
    createdTime: string
}

export const setupEventsQuery = `
  query CliProjectSetupEvents($input: ProjectSetupDraftByIdInput!) {
    projectSetupEvents(input: $input) { id kind message metadata createdTime }
  }
`
export interface SetupEventsData {
    projectSetupEvents: GqlSetupEvent[]
}

export interface GqlSetupEstimate {
    breakdown: Array<{ label: string; units: number }>
    modelEstimates: Array<{ model: string; estimatedCostMicros: number; estimatedMinutes: number }>
    estimatedCostMicros: number
    estimatedMinutes: number
    /** The model the server would route this draft to (composer for wizard builds, the flagship for migrations). */
    recommendedModel: string
}

export const setupEstimateQuery = `
  query CliProjectSetupEstimate($input: ProjectSetupDraftByIdInput!) {
    projectSetupEstimate(input: $input) {
      breakdown { label units }
      modelEstimates { model estimatedCostMicros estimatedMinutes }
      estimatedCostMicros
      estimatedMinutes
      recommendedModel
    }
  }
`
export interface SetupEstimateData {
    projectSetupEstimate: GqlSetupEstimate
}

export interface GqlRepoMigration {
    id: string
    projectId: string
    status:
        | "QUEUED"
        | "ANALYZING"
        | "PROVISIONING"
        | "MIGRATING"
        | "VERIFYING"
        | "FIXING"
        | "AWAITING_REVIEW"
        | "ACCEPTED"
        | "REJECTED"
        | "FAILED"
    sourceOwner: string
    sourceName: string
    sourceRef: string | null
    platform: string | null
    templateKey: string | null
    model: string | null
    prUrl: string | null
    failureReason: string | null
    createdTime: string
    finishedAt: string | null
}

const repoMigrationFields = `
  id projectId status sourceOwner sourceName sourceRef platform templateKey model prUrl failureReason createdTime finishedAt
`

export const repoMigrationByIdQuery = `
  query CliRepoMigrationById($input: RepoMigrationByIdInput!) {
    repoMigrationById(input: $input) { ${repoMigrationFields} }
  }
`
export interface RepoMigrationByIdData {
    repoMigrationById: GqlRepoMigration
}

export interface GqlRepoMigrationEvent {
    id: string
    kind: string
    message: string
    createdTime: string
}

export const repoMigrationEventsQuery = `
  query CliRepoMigrationEvents($input: RepoMigrationByIdInput!) {
    repoMigrationEvents(input: $input) { id kind message createdTime }
  }
`
export interface RepoMigrationEventsData {
    repoMigrationEvents: GqlRepoMigrationEvent[]
}

export interface GqlSetupModelOption {
    model: string
    name: string
    vendor: string
    tagline: string
    recommended: boolean
}

export const projectSetupModelsQuery = `
  query CliProjectSetupModels {
    projectSetupModels { model name vendor tagline recommended }
  }
`
export interface ProjectSetupModelsData {
    projectSetupModels: GqlSetupModelOption[]
}

export interface GqlProjectTemplate {
    key: string
    name: string
    description: string
    platform: string
    capabilities: string[]
    intent: string | null
}

export const projectTemplatesQuery = `
  query CliProjectTemplates {
    projectTemplates { key name description platform capabilities intent }
  }
`
export interface ProjectTemplatesData {
    projectTemplates: GqlProjectTemplate[]
}

export const usageSummaryQuery = `
  query CliUsageSummary($input: UsageSummaryInput!) {
    usageSummary(input: $input) {
      creditBalanceUsd planCreditBalanceUsd minimumTopUpUsd maximumTopUpUsd
      autoTopUpEnabled hasSavedPaymentMethod autoTopUpFailed autoTopUpThresholdUsd autoTopUpAmountUsd
      autoTopUpMonthlyCapUsd autoTopUpChargedThisMonthUsd
    }
  }
`
export interface UsageSummaryData {
    usageSummary: {
        creditBalanceUsd: number
        planCreditBalanceUsd: number
        minimumTopUpUsd: number
        maximumTopUpUsd: number
        autoTopUpEnabled: boolean
        hasSavedPaymentMethod: boolean
        autoTopUpFailed: boolean
        autoTopUpThresholdUsd: number
        autoTopUpAmountUsd: number
        /** Absent on servers before the monthly cap. */
        autoTopUpMonthlyCapUsd?: number
        autoTopUpChargedThisMonthUsd?: number
    }
}

/**
 * What app builds can actually be paid from: paid-in credit only (granted
 * credit cannot fund a build). A separate query so a server that predates
 * the field costs nothing but this line.
 */
export const usageBuildCreditsQuery = `
  query CliUsageBuildCredits($input: UsageSummaryInput!) {
    usageSummary(input: $input) { buildCreditsUsd }
  }
`
export interface UsageBuildCreditsData {
    usageSummary: { buildCreditsUsd: number }
}

/**
 * The `topup --wait` watch: credited state is detected by a NEW TOPUP ledger
 * entry (id not seen before checkout), never by balance deltas — a running
 * build debits concurrently, and server/client clock skew makes timestamps
 * unreliable.
 */
export const usageTopUpWatchQuery = `
  query CliUsageTopUpWatch($input: UsageSummaryInput!) {
    usageSummary(input: $input) {
      creditBalanceUsd planCreditBalanceUsd minimumTopUpUsd maximumTopUpUsd
      recentEntries { id entryType amountUsd createdTime }
    }
  }
`
export interface UsageTopUpWatchData {
    usageSummary: {
        creditBalanceUsd: number
        planCreditBalanceUsd: number
        minimumTopUpUsd: number
        maximumTopUpUsd: number
        recentEntries: Array<{
            id: string
            entryType: string
            amountUsd: number
            createdTime: string
        }>
    }
}

export const createUsageTopUpCheckoutSessionMutation = `
  mutation CliCreateUsageTopUpCheckoutSession($input: CreateUsageTopUpCheckoutSessionInput!) {
    createUsageTopUpCheckoutSession(input: $input) { url }
  }
`
export interface CreateUsageTopUpCheckoutSessionData {
    createUsageTopUpCheckoutSession: { url: string }
}

export const chargeUsageTopUpMutation = `
  mutation CliChargeUsageTopUp($input: ChargeUsageTopUpInput!) {
    chargeUsageTopUp(input: $input) { amountUsd creditBalanceUsd }
  }
`
export interface ChargeUsageTopUpData {
    chargeUsageTopUp: { amountUsd: number; creditBalanceUsd: number }
}

export const setAutoTopUpMutation = `
  mutation CliSetAutoTopUp($input: SetAutoTopUpInput!) {
    setAutoTopUp(input: $input) { autoTopUpEnabled hasSavedPaymentMethod autoTopUpMonthlyCapUsd }
  }
`
export interface SetAutoTopUpData {
    setAutoTopUp: { autoTopUpEnabled: boolean; hasSavedPaymentMethod: boolean; autoTopUpMonthlyCapUsd?: number }
}

export const createBillingOfferingCheckoutMutation = `
  mutation CliCreateBillingOfferingCheckout($input: CreateBillingOfferingCheckoutInput!) {
    createBillingOfferingCheckout(input: $input) { url mode }
  }
`
export interface CreateBillingOfferingCheckoutData {
    /**
     * mode CHECKOUT: url is a Stripe Checkout page to open. mode SWAPPED:
     * the live subscription was updated in place (or charged the saved
     * card directly) and url is just the success destination.
     */
    createBillingOfferingCheckout: { url: string; mode: "CHECKOUT" | "SWAPPED" }
}

export interface GqlAgentRun {
    id: string
    accountId: string
    projectId: string | null
    environmentId: string | null
    kind: "SETUP" | "CHAT"
    status: "RUNNING" | "COMPLETED" | "FAILED" | "CANCELED"
    setupDraftId: string | null
    conversationId: string | null
    chatMessageId: string | null
    model: string | null
    startedAt: string
    finishedAt: string | null
    durationMs: number | null
    lastHeartbeatAt: string | null
    currentLabel: string | null
    failureReason: string | null
    interrupted: boolean
    costMicros: number | null
    tokenUsage: {
        inputTokens: number | null
        outputTokens: number | null
        cacheReadTokens: number | null
        cacheWriteTokens: number | null
    } | null
    timeBreakdown: {
        readingMs: number | null
        editingMs: number | null
        searchingMs: number | null
        commandsMs: number | null
        imageMs: number | null
        otherMs: number | null
    } | null
    phaseStats: string | null
    steps: Array<{
        label: string
        kind: string | null
        filePaths: string[] | null
        elapsedMs: number | null
        /** The command line, for shell steps — the diagnostic signal. */
        detail: string | null
        durationMs: number | null
    }> | null
}

const agentRunFields = `
  id accountId projectId environmentId kind status setupDraftId conversationId chatMessageId
  model startedAt finishedAt durationMs lastHeartbeatAt currentLabel failureReason interrupted
  costMicros
  tokenUsage { inputTokens outputTokens cacheReadTokens cacheWriteTokens }
  timeBreakdown { readingMs editingMs searchingMs commandsMs imageMs otherMs }
  phaseStats
  steps { label kind filePaths elapsedMs detail durationMs }
`

export const agentRunsQuery = `
  query CliAgentRuns($input: AgentRunsConnectionInput!) {
    agentRuns(input: $input) {
      nodes { ${agentRunFields} }
      pageInfo { hasNextPage endCursor }
    }
  }
`
export interface AgentRunsData {
    agentRuns: {
        nodes: GqlAgentRun[]
        pageInfo: { hasNextPage: boolean; endCursor: string | null }
    }
}

export const agentRunByIdQuery = `
  query CliAgentRunById($input: AgentRunByIdInput!) {
    agentRunById(input: $input) { ${agentRunFields} }
  }
`
export interface AgentRunByIdData {
    agentRunById: GqlAgentRun
}

export const agentRunTranscriptQuery = `
  query CliAgentRunTranscript($input: AgentRunTranscriptInput!) {
    agentRunTranscript(input: $input) {
      runId
      cursorRunId
      totalEvents
      events
    }
  }
`
export interface GqlAgentRunTranscript {
    runId: string
    cursorRunId: string
    totalEvents: number
    /** Run event rows exactly as the SDK recorded them, JSON-encoded. */
    events: string[]
}
export interface AgentRunTranscriptData {
    agentRunTranscript: GqlAgentRunTranscript
}

export interface GqlTaskCiVerification {
    /** VERIFYING | GREEN | FIX_DISPATCHED | CLOSED_ON_PIPELINE */
    state: string
    mergeCommitSha: string | null
}

export interface GqlTrackedTask {
    id: string
    kind: string
    origin: string | null
    label: string
    status: string
    rawStatus: string
    stage: string | null
    projectId: string | null
    environmentId: string | null
    workspaceConversationId: string | null
    resultSummary: string | null
    costEstimateUsd: number | null
    agentNarration: string | null
    agentSteps: Array<{ label: string; kind: string | null; elapsedMs: number | null }>
    /** Post-merge repo-CI verdict, for tasks whose work merged to main. */
    ciVerification: GqlTaskCiVerification | null
    cancelRequested: boolean
    createdTime: string
    startedAt: string | null
    finishedAt: string | null
}

const trackedTaskFields = `
  id kind origin label status rawStatus stage projectId environmentId
  workspaceConversationId resultSummary costEstimateUsd agentNarration
  agentSteps { label kind elapsedMs }
  ciVerification { state mergeCommitSha }
  cancelRequested createdTime startedAt finishedAt
`

export const trackedTaskQuery = `
  query CliTrackedTask($input: TrackedTaskByIdInput!) {
    trackedTask(input: $input) { ${trackedTaskFields} }
  }
`
export interface TrackedTaskData {
    trackedTask: GqlTrackedTask
}

export interface GqlTrackedTaskEvent {
    id: string
    kind: string
    message: string
    metadataJson: string | null
    createdTime: string
}

export const trackedTaskEventsQuery = `
  query CliTrackedTaskEvents($input: TrackedTaskByIdInput!) {
    trackedTaskEvents(input: $input) { id kind message metadataJson createdTime }
  }
`
export interface TrackedTaskEventsData {
    trackedTaskEvents: GqlTrackedTaskEvent[]
}

export const projectTrackedTasksQuery = `
  query CliProjectTrackedTasks($input: ProjectTrackedTasksInput!) {
    projectTrackedTasks(input: $input) { ${trackedTaskFields} }
  }
`
export interface ProjectTrackedTasksData {
    projectTrackedTasks: GqlTrackedTask[]
}

export const accountActivityTasksQuery = `
  query CliAccountActivityTasks($input: AccountActivityInput!) {
    accountActivity(input: $input) {
      tasks { ${trackedTaskFields} }
    }
  }
`
export interface AccountActivityTasksData {
    accountActivity: { tasks: GqlTrackedTask[] }
}

export const launchProjectTaskMutation = `
  mutation CliLaunchProjectTask($input: LaunchProjectTaskInput!) {
    launchProjectTask(input: $input) { ${trackedTaskFields} }
  }
`
export interface LaunchProjectTaskData {
    launchProjectTask: GqlTrackedTask
}

export const trackWorkspaceRunMutation = `
  mutation CliTrackWorkspaceRun($input: TrackWorkspaceRunInput!) {
    trackWorkspaceRun(input: $input) { ${trackedTaskFields} }
  }
`
export interface TrackWorkspaceRunData {
    trackWorkspaceRun: GqlTrackedTask
}

export interface GqlAgentActionCatalogEntry {
    kind: string
    toolName: string
    description: string
    parametersSchemaJson: string
    consequenceClass: "REVERSIBLE" | "SPEND" | "DESTROY"
}

export const agentActionCatalogQuery = `
  query CliAgentActionCatalog {
    agentActionCatalog { kind toolName description parametersSchemaJson consequenceClass }
  }
`
export interface AgentActionCatalogData {
    agentActionCatalog: GqlAgentActionCatalogEntry[]
}

export interface GqlChatAgentAction {
    id: string
    conversationId: string
    /** The assistant message the proposal is anchored to, when known. */
    messageId: string | null
    kind: string
    consequenceClass: "REVERSIBLE" | "SPEND" | "DESTROY"
    title: string
    summary: string
    status: "PROPOSED" | "EXECUTED" | "DENIED" | "FAILED"
    costEstimateUsd: number | null
    resultSummary: string | null
    error: string | null
    resolvedAt: string | null
    /** Set when executing minted a tracked task. */
    mintedTaskId: string | null
    /** When present, each choice is its own confirm button (choiceId rides the approve). */
    choices: Array<{ id: string; label: string; description: string | null }> | null
    createdTime: string
}

const chatAgentActionFields =
    "id conversationId messageId kind consequenceClass title summary status costEstimateUsd "
    + "resultSummary error resolvedAt mintedTaskId choices { id label description } createdTime"

export const proposeChatAgentActionMutation = `
  mutation CliProposeChatAgentAction($input: ProposeChatAgentActionInput!) {
    proposeChatAgentAction(input: $input) { ${chatAgentActionFields} }
  }
`
export interface ProposeChatAgentActionData {
    proposeChatAgentAction: GqlChatAgentAction
}

export const chatAgentActionsQuery = `
  query CliChatAgentActions($input: ChatAgentActionsInput!) {
    chatAgentActions(input: $input) { ${chatAgentActionFields} }
  }
`
export interface ChatAgentActionsData {
    chatAgentActions: GqlChatAgentAction[]
}

export const resolveChatAgentActionMutation = `
  mutation CliResolveChatAgentAction($input: ResolveChatAgentActionInput!) {
    resolveChatAgentAction(input: $input) { ${chatAgentActionFields} }
  }
`
export interface ResolveChatAgentActionData {
    resolveChatAgentAction: GqlChatAgentAction
}

export interface GqlAgentReadTool {
    name: string
    description: string
    parametersSchemaJson: string
}

export const agentReadToolsQuery = `
  query CliAgentReadTools {
    agentReadTools { name description parametersSchemaJson }
  }
`
export interface AgentReadToolsData {
    agentReadTools: GqlAgentReadTool[]
}

export const runAgentReadToolQuery = `
  query CliRunAgentReadTool($input: RunAgentReadToolInput!) {
    runAgentReadTool(input: $input) { resultJson }
  }
`
export interface RunAgentReadToolData {
    runAgentReadTool: { resultJson: string }
}

export interface GqlAgentWriteTool {
    name: string
    description: string
    parametersSchemaJson: string
}

export const agentWriteToolsQuery = `
  query CliAgentWriteTools {
    agentWriteTools { name description parametersSchemaJson }
  }
`
export interface AgentWriteToolsData {
    agentWriteTools: GqlAgentWriteTool[]
}

export const runAgentWriteToolMutation = `
  mutation CliRunAgentWriteTool($input: RunAgentWriteToolInput!) {
    runAgentWriteTool(input: $input) { resultJson }
  }
`
export interface RunAgentWriteToolData {
    runAgentWriteTool: { resultJson: string }
}

export interface GqlDevAppSession {
    accessToken: string
    tokenType: string
    expiresInSeconds: number
    email: string
    graphqlUrl: string
    environmentId: string
    /** Absent from platforms older than test personas. */
    persona?: string
    personaRoles?: string[]
    testSession?: boolean
}

export const mintDevAppSessionMutation = `
  mutation CliMintDevAppSession($input: MintDevAppSessionInput!) {
    mintDevAppSession(input: $input) {
      accessToken tokenType expiresInSeconds email graphqlUrl environmentId persona personaRoles testSession
    }
  }
`
export interface MintDevAppSessionData {
    mintDevAppSession: GqlDevAppSession
}

export interface GqlFoundationPlanStep {
    id: string
    key: string
    label: string
    prompt: string
    after: string[]
    failurePolicy: "AUTO_FIX_ONCE" | "PARK_IMMEDIATELY"
    status:
        | "PENDING"
        | "QUEUED"
        | "RUNNING"
        | "VERIFYING"
        | "LANDED"
        | "SKIPPED"
        | "PARKED"
        | "CANCELED"
    taskId: string | null
    landedSha: string | null
}

export interface GqlFoundationPlanShip {
    status: "PENDING" | "SHIPPING" | "VERIFYING" | "SHIPPED" | "PARKED" | "CANCELED"
    taskId: string | null
    shippedSha: string | null
    parkReason: string | null
}

export interface GqlFoundationPlan {
    id: string
    projectId: string
    name: string
    status: "DRAFT" | "RUNNING" | "COMPLETED" | "PARKED" | "CANCELED"
    parkedAtStepKey: string | null
    steps: GqlFoundationPlanStep[]
    ship: GqlFoundationPlanShip
    createdTime: string
    startedAt: string | null
    finishedAt: string | null
}

const foundationPlanFields =
    "id projectId name status parkedAtStepKey createdTime startedAt finishedAt "
    + "steps { id key label prompt after failurePolicy status taskId landedSha } "
    + "ship { status taskId shippedSha parkReason }"

export const createFoundationPlanMutation = `
  mutation CliCreateFoundationPlan($input: CreateFoundationPlanInput!) {
    createFoundationPlan(input: $input) { ${foundationPlanFields} }
  }
`
export interface CreateFoundationPlanData {
    createFoundationPlan: GqlFoundationPlan
}

export const startFoundationPlanMutation = `
  mutation CliStartFoundationPlan($input: StartFoundationPlanInput!) {
    startFoundationPlan(input: $input) { ${foundationPlanFields} }
  }
`
export interface StartFoundationPlanData {
    startFoundationPlan: GqlFoundationPlan
}

export const cancelFoundationPlanMutation = `
  mutation CliCancelFoundationPlan($input: CancelFoundationPlanInput!) {
    cancelFoundationPlan(input: $input) { ${foundationPlanFields} }
  }
`
export interface CancelFoundationPlanData {
    cancelFoundationPlan: GqlFoundationPlan
}

export const retryFoundationPlanStepMutation = `
  mutation CliRetryFoundationPlanStep($input: RetryFoundationPlanStepInput!) {
    retryFoundationPlanStep(input: $input) { ${foundationPlanFields} }
  }
`
export interface RetryFoundationPlanStepData {
    retryFoundationPlanStep: GqlFoundationPlan
}

export const retryFoundationPlanShipMutation = `
  mutation CliRetryFoundationPlanShip($input: RetryFoundationPlanShipInput!) {
    retryFoundationPlanShip(input: $input) { ${foundationPlanFields} }
  }
`
export interface RetryFoundationPlanShipData {
    retryFoundationPlanShip: GqlFoundationPlan
}

export const foundationPlanQuery = `
  query CliFoundationPlan($input: FoundationPlanByIdInput!) {
    foundationPlan(input: $input) { ${foundationPlanFields} }
  }
`
export interface FoundationPlanData {
    foundationPlan: GqlFoundationPlan
}

export function connectionInput(first: number): Record<string, unknown> {
    return {
        pagination: { first },
        sort: [{ fieldName: "rowCreatedAt", direction: "desc" }],
    }
}

// ---------------------------------------------------------------- adoption

export type GqlRepoAdoptionStatus =
    | "AWAITING_UPLOAD"
    | "VALIDATING"
    | "BLOCKED"
    | "AWAITING_CONFIRMATION"
    | "WRITING"
    | "AWAITING_REVIEW"
    | "ACCEPTED"
    | "REJECTED"
    | "CANCELLED"
    | "FAILED"

export interface GqlRepoAdoptionFinding {
    severity: "BLOCKING" | "WARNING" | "INFO"
    rule: string
    path: string | null
    line: number | null
    message: string
}

export interface GqlRepoAdoptionReport {
    verdict: "CLEAN" | "NEEDS_ACKNOWLEDGEMENT" | "BLOCKED"
    digest: string
    fileCount: number
    totalBytes: number
    symlinkCount: number
    executableCount: number
    kernelContractVersion: number | null
    templateKernelContractVersion: number | null
    templateRef: string | null
    ruleCounts: { rule: string; count: number }[]
    findings: GqlRepoAdoptionFinding[]
    findingsTruncated: boolean
    kernelDriftPaths: string[]
    templateModifiedPaths: string[] | null
    templateDeletedPaths: string[] | null
}

export interface GqlRepoAdoption {
    id: string
    projectId: string
    status: GqlRepoAdoptionStatus
    sourceLabel: string | null
    kernelBaseRef: string | null
    archiveByteSize: number
    archiveSha256: string
    templateRef: string | null
    report: GqlRepoAdoptionReport | null
    branch: string | null
    commitSha: string | null
    prNumber: number | null
    prUrl: string | null
    failureReason: string | null
    createdTime: string
    /** Who started it (absent on older servers). */
    requestedByUserId?: string | null
    /** Set when accepting this push moves the starter baseline (absent on older servers). */
    starterContractVersion?: number | null
    starterPreviousContractVersion?: number | null
    /** The kernel stamps of that move (absent on older servers, and on a restored baseline). */
    starterTemplateRef?: string | null
    starterPreviousTemplateRef?: string | null
    /**
     * A push confirmed with deployAfterAccept: the deploy the server
     * requested when it accepted the merge, or why a gate refused it
     * (absent on older servers).
     */
    deployId?: string | null
    deployRefusal?: string | null
    deployTarget?: "DEVELOPMENT" | null
}

const repoAdoptionFields = `
    id projectId status sourceLabel kernelBaseRef archiveByteSize archiveSha256 templateRef
    branch commitSha prNumber prUrl failureReason createdTime requestedByUserId
    starterContractVersion starterPreviousContractVersion starterTemplateRef starterPreviousTemplateRef
    deployId deployRefusal deployTarget
    report {
        verdict digest fileCount totalBytes symlinkCount executableCount
        kernelContractVersion templateKernelContractVersion templateRef
        ruleCounts { rule count }
        findings { severity rule path line message }
        findingsTruncated kernelDriftPaths templateModifiedPaths templateDeletedPaths
    }
`

export const createRepoAdoptionMutation = `
  mutation CliCreateRepoAdoption($input: CreateRepoAdoptionInput!) {
    createRepoAdoption(input: $input) { uploadUrl uploadExpiresAt adoption { ${repoAdoptionFields} } }
  }
`
export interface CreateRepoAdoptionData {
    createRepoAdoption: { uploadUrl: string; uploadExpiresAt: string; adoption: GqlRepoAdoption }
}

export const submitRepoAdoptionMutation = `
  mutation CliSubmitRepoAdoption($input: RepoAdoptionByIdInput!) {
    submitRepoAdoption(input: $input) { ${repoAdoptionFields} }
  }
`
export interface SubmitRepoAdoptionData {
    submitRepoAdoption: GqlRepoAdoption
}

export const confirmRepoAdoptionMutation = `
  mutation CliConfirmRepoAdoption($input: ConfirmRepoAdoptionInput!) {
    confirmRepoAdoption(input: $input) { ${repoAdoptionFields} }
  }
`
export interface ConfirmRepoAdoptionData {
    confirmRepoAdoption: GqlRepoAdoption
}

export const acceptRepoAdoptionMutation = `
  mutation CliAcceptRepoAdoption($input: RepoAdoptionByIdInput!) {
    acceptRepoAdoption(input: $input) { ${repoAdoptionFields} }
  }
`
export const rejectRepoAdoptionMutation = `
  mutation CliRejectRepoAdoption($input: RepoAdoptionByIdInput!) {
    rejectRepoAdoption(input: $input) { ${repoAdoptionFields} }
  }
`
export const cancelRepoAdoptionMutation = `
  mutation CliCancelRepoAdoption($input: RepoAdoptionByIdInput!) {
    cancelRepoAdoption(input: $input) { ${repoAdoptionFields} }
  }
`

/** What one more publish of a project needs (null: nothing; it is covered). */
export const projectDeployShapeQuery = `
  query CliProjectDeployShape($input: ProjectDeployShapeInput!) {
    projectDeployShape(input: $input) { publishPurchaseOffering }
  }
`

export interface ProjectDeployShapeData {
    projectDeployShape: { publishPurchaseOffering: "SITE" | "APP" | "BUSINESS" | null }
}

const usageBillingFields = `
  model status canManageBilling priceSentence includedSentence hasPaymentMethod periodStart periodEnd
  projectPrice { amount currency interval } capacityPrice { amount currency interval }
  includedPerProject { key label unit amount }
  monthlyTotal { amount currency interval }
  nextInvoice { date amount currency }
  invoices { id number date amount currency status hostedUrl }
  publishedProjects {
    projectId projectName publishedTime capacity capacityRemovedAtPeriodEnd
    monthlyPrice { amount currency interval }
    usageState overLimitSince includedRoomExemptUntil pausedTime
    usage { key label unit used included percent }
    addCapacityCommand
  }
  autoCapacityMax paymentFailedTime paymentGraceEndsTime
  freeDevelopmentEnvironments freeDevelopmentEnvironmentsInUse { projectId projectName asleepSince }
  freeDevelopmentAvailable freeDevelopmentOrganizationsPerPerson freeDevelopmentInOtherOrganizations { accountId organizationName projectId projectName }
  actions { billingPageUrl publishCommand addCapacityCommand }
  deployMinutes { used included resetsTime exhausted sentence }
  agentChargeCeilingUsd agentChargeCeilingIsDefault agentChargesLast30DaysUsd
  cancelsAt cancellationNotice monthlyTotalGoingForward { amount currency interval }
  savedCards { purpose brand last4 expMonth expYear paysFor howToReplace }
  alwaysOnPrice { amount currency interval }
  alwaysOn { projectId projectName environmentId functions monthlyPrice { amount currency interval } turnOffCommand }
`

/** Per-project billing: status, prices, published projects with their room, invoices, actions. */
const plannedLapseFields = `projectId environmentId deploySlug status lapsedTime offlineTime finalWarningTime deleteNotBefore noticesDelivered finalWarningDeliveredTime deletionHeldReason`

/** Friction 48: what pays for each project's production, and the lapse sweep's plan. */
export const billingCoverageQuery = `
  query CliBillingCoverage($input: UsageBillingInput!) {
    billingCoverage(input: $input) {
      paidSiteQuantity paidAppQuantity complimentaryAppSlots complimentaryEnterprise pooledSlots projectsMonthlyTotalUsd
      projects { projectId projectName servesProduction coveredBy detail monthlyPriceUsd renewsOn stripeSubscriptionId lapse { ${plannedLapseFields} } }
      plannedLapseActions { ${plannedLapseFields} }
    }
  }
`
export interface BillingPlannedLapseAction {
    projectId: string
    environmentId: string
    deploySlug: string
    status: string
    lapsedTime: string
    offlineTime: string
    finalWarningTime: string
    deleteNotBefore: string
    noticesDelivered: number
    finalWarningDeliveredTime: string | null
    deletionHeldReason: string | null
}
export interface BillingProjectCoverage {
    projectId: string
    projectName: string
    servesProduction: boolean
    coveredBy: "OWN_SUBSCRIPTION" | "PUBLICATION" | "POOLED_SLOT" | "FREE_TIER" | "NONE"
    detail: string
    monthlyPriceUsd: number | null
    /** The next renewal date (YYYY-MM-DD) of what covers it, when known. */
    renewsOn?: string | null
    stripeSubscriptionId: string | null
    lapse: BillingPlannedLapseAction | null
}
export interface BillingCoverage {
    paidSiteQuantity: number
    paidAppQuantity: number
    complimentaryAppSlots: number
    complimentaryEnterprise: boolean
    pooledSlots: number
    /** What its own subscriptions and publications add up to each month (null: cannot be shown right now). */
    projectsMonthlyTotalUsd?: number | null
    projects: BillingProjectCoverage[]
    plannedLapseActions: BillingPlannedLapseAction[]
}
export interface BillingCoverageData {
    billingCoverage: BillingCoverage
}

export const usageBillingQuery = `
  query CliUsageBilling($input: UsageBillingInput!) {
    usageBilling(input: $input) { ${usageBillingFields} }
  }
`

export const publishProjectMutation = `
  mutation CliPublishProject($input: PublishProjectInput!) {
    publishProject(input: $input) { published alreadyPublished checkoutUrl price { amount currency interval } checkoutExpiresAt checkoutReused checkoutReplacedExpired billing { ${usageBillingFields} } }
  }
`

export const addProjectCapacityMutation = `
  mutation CliAddProjectCapacity($input: ProjectCapacityInput!) {
    addProjectCapacity(input: $input) { ${usageBillingFields} }
  }
`

export const removeProjectCapacityMutation = `
  mutation CliRemoveProjectCapacity($input: ProjectCapacityInput!) {
    removeProjectCapacity(input: $input) { ${usageBillingFields} }
  }
`

export const resumeUsageSubscriptionMutation = `
  mutation CliResumeUsageSubscription($input: ResumeUsageSubscriptionInput!) {
    resumeUsageSubscription(input: $input) { ${usageBillingFields} }
  }
`

export interface ResumeUsageSubscriptionData {
    resumeUsageSubscription: GqlUsageBilling
}

export const setAutoCapacityMutation = `
  mutation CliSetAutoCapacity($input: SetAutoCapacityInput!) {
    setAutoCapacity(input: $input) { ${usageBillingFields} }
  }
`

export interface GqlBillingPrice {
    amount: number
    currency: string
    interval: string
}

export interface GqlBillingUsageDimension {
    key: "DB_STORAGE" | "FILE_STORAGE" | "COMPUTE" | "EGRESS"
    label: string
    unit: string
    used: number
    included: number
    percent: number
}

export interface GqlBillingPublishedProject {
    projectId: string
    projectName: string
    publishedTime: string
    capacity: number
    capacityRemovedAtPeriodEnd: number
    monthlyPrice: GqlBillingPrice
    usageState: "OK" | "WARNING" | "OVER"
    overLimitSince: string | null
    /** Set while platform staff exempt the project from included-room limits. */
    includedRoomExemptUntil?: string | null
    pausedTime: string | null
    usage: GqlBillingUsageDimension[]
    addCapacityCommand: string
}

export interface GqlUsageBilling {
    model: "USAGE" | "LEGACY"
    status: "NONE" | "INCOMPLETE" | "ACTIVE" | "PAST_DUE" | "CANCELED"
    /** Owners and admins of an organization with a billing customer: `spaceboy billing manage` works. */
    canManageBilling: boolean
    priceSentence: string
    includedSentence: string
    hasPaymentMethod: boolean
    periodStart: string | null
    periodEnd: string | null
    projectPrice: GqlBillingPrice
    capacityPrice: GqlBillingPrice
    includedPerProject: Array<{ key: string; label: string; unit: string; amount: number }>
    monthlyTotal: GqlBillingPrice
    nextInvoice: { date: string; amount: number; currency: string } | null
    invoices: Array<{
        id: string
        number: string | null
        date: string
        amount: number
        currency: string
        status: string
        hostedUrl: string | null
    }>
    publishedProjects: GqlBillingPublishedProject[]
    autoCapacityMax: number
    paymentFailedTime: string | null
    paymentGraceEndsTime: string | null
    freeDevelopmentEnvironments: number
    freeDevelopmentEnvironmentsInUse: Array<{ projectId: string; projectName: string; asleepSince: string | null }>
    /** The same computation a development deploy makes: the organization's allowance and the per-person cap (absent on older servers). */
    freeDevelopmentAvailable?: boolean
    freeDevelopmentOrganizationsPerPerson?: number
    freeDevelopmentInOtherOrganizations?: Array<{ accountId: string; organizationName: string; projectId: string; projectName: string }>
    actions: {
        billingPageUrl: string
        publishCommand: string
        addCapacityCommand: string
    }
    /** Deploy minutes this month: a ceiling, never charged (absent on older servers, null on the existing billing). */
    deployMinutes?: { used: number; included: number; resetsTime: string; exhausted: boolean; sentence: string } | null
    /** The bound on agent-approved charges per 30 days (null: none; absent on older servers). */
    agentChargeCeilingUsd?: number | null
    agentChargeCeilingIsDefault?: boolean
    agentChargesLast30DaysUsd?: number
    /** When the subscription is set to end (a cancellation scheduled for the period end); null while it renews; absent on older servers. */
    cancelsAt?: string | null
    /** The plain sentence about that cancellation; null while it renews. */
    cancellationNotice?: string | null
    /** What will be charged per month going forward (0 once set to end). */
    monthlyTotalGoingForward?: GqlBillingPrice
    /** The saved cards (owners and admins): the subscription's, and the credit top-ups' (managed separately). */
    savedCards?: GqlBillingSavedCard[]
    /** Always-on (keep-warm): the provider's price per function (null: not offered or cannot be shown); absent on older servers. */
    alwaysOnPrice?: GqlBillingPrice | null
    /** Production environments keeping functions warm (included in monthlyTotal); absent on older servers. */
    alwaysOn?: GqlBillingAlwaysOn[]
}

export interface GqlBillingAlwaysOn {
    projectId: string
    projectName: string
    environmentId: string
    functions: string[]
    monthlyPrice: GqlBillingPrice | null
    turnOffCommand: string
}

export interface GqlBillingSavedCard {
    purpose: "PUBLISHED_PROJECTS" | "CREDIT_TOP_UPS"
    brand: string | null
    last4: string | null
    expMonth: number | null
    expYear: number | null
    paysFor: string
    howToReplace: string
}

/** The card/invoice portal; owners and admins only, opened only on request. */
export const createBillingPortalSessionMutation = `
  mutation CliCreateBillingPortalSession($input: CreateBillingPortalSessionInput!) {
    createBillingPortalSession(input: $input) { url }
  }
`

export interface CreateBillingPortalSessionData {
    createBillingPortalSession: { url: string }
}

export interface UsageBillingData {
    usageBilling: GqlUsageBilling
}

export interface PublishProjectData {
    publishProject: {
        published: boolean
        alreadyPublished: boolean
        checkoutUrl: string | null
        /** The monthly price THIS organization's publish charges (null: cannot be shown right now). */
        price?: { amount: number; currency: string; interval: string } | null
        checkoutExpiresAt?: string | null
        /** The link already open for this project was returned (no second checkout). */
        checkoutReused?: boolean | null
        /** The project's previous link expired unpaid; this one is new. */
        checkoutReplacedExpired?: boolean | null
        billing: GqlUsageBilling
    }
}

export interface AddProjectCapacityData {
    addProjectCapacity: GqlUsageBilling
}

export interface RemoveProjectCapacityData {
    removeProjectCapacity: GqlUsageBilling
}

export interface SetAutoCapacityData {
    setAutoCapacity: GqlUsageBilling
}

export const repoAdoptionQuery = `
  query CliRepoAdoption($input: RepoAdoptionByIdInput!) {
    repoAdoption(input: $input) { ${repoAdoptionFields} }
  }
`
export interface RepoAdoptionData {
    repoAdoption: GqlRepoAdoption
}

export const repoAdoptionsQuery = `
  query CliRepoAdoptions($input: RepoAdoptionsInput!) {
    repoAdoptions(input: $input) { ${repoAdoptionFields} }
  }
`
/**
 * The adoption fields `kernel upgrade` needs to find the project's starter:
 * the preflight compares against the hosted repository at the parent of
 * the first ACCEPTED adoption (the pre-adoption starter tree), or the
 * default branch before any (RepoAdoptionService.templateBaselineRef).
 */
export const repoAdoptionParentsQuery = `
  query CliRepoAdoptionParents($input: RepoAdoptionsInput!) {
    repoAdoptions(input: $input) { id status parentSha createdTime }
  }
`

export interface RepoAdoptionParentsData {
    repoAdoptions: { id: string; status: GqlRepoAdoptionStatus; parentSha: string | null; createdTime: string }[]
}

export interface RepoAdoptionsData {
    repoAdoptions: GqlRepoAdoption[]
}

// --- Project secrets (custom secrets staged into deployed environments) ---

export interface GqlProjectSecretEnvironmentState {
    environmentId: string
    environmentName: string
    target: "DEVELOPMENT" | "PRODUCTION"
    isSet: boolean
    /** Resolution order: ENVIRONMENT (its own), then CLASS (every development / production environment), then PROJECT (all). */
    source: "ENVIRONMENT" | "CLASS" | "PROJECT" | "NONE"
    /** A keyed fingerprint of the value (server HMAC; never the value). Null for callers who may not set secrets. */
    fingerprint: string | null
    updatedTime: string | null
}

export interface GqlProjectSecret {
    id: string
    projectId: string
    name: string
    environmentIds: string[] | null
    /** Absent from servers older than per-environment values. */
    environments?: GqlProjectSecretEnvironmentState[]
    createdTime: string
    updatedTime: string
}

const projectSecretFields = `id projectId name environmentIds createdTime updatedTime`
const projectSecretEnvironmentFields = `environments { environmentId environmentName target isSet source fingerprint updatedTime }`

export const projectSecretsWithEnvironmentsQuery = `
  query CliProjectSecretsByEnvironment($input: ProjectSecretsInput!) {
    projectSecrets(input: $input) { ${projectSecretFields} ${projectSecretEnvironmentFields} }
  }
`

export interface GqlProjectSecretValueChange {
    environmentId: string
    environmentName: string
    target: "DEVELOPMENT" | "PRODUCTION"
    change: "CREATED" | "UPDATED" | "UNCHANGED" | "REMOVED"
    fingerprint: string | null
    previousFingerprint: string | null
    redeployNeeded: boolean
    /** A development / production write left this environment alone: it has its own value. */
    keptOwnValue: boolean
}

export interface GqlProjectSecretWritePayload {
    secret: GqlProjectSecret | null
    created: boolean
    deleted: boolean
    changes: GqlProjectSecretValueChange[]
    allEnvironments: boolean
    classes: ("DEVELOPMENT" | "PRODUCTION")[]
    defaultedToDevelopment: boolean
}

const projectSecretWriteFields = `secret { ${projectSecretFields} ${projectSecretEnvironmentFields} } created deleted allEnvironments classes defaultedToDevelopment changes { environmentId environmentName target change fingerprint previousFingerprint redeployNeeded keptOwnValue }`

export const setProjectSecretValueMutation = `
  mutation CliSetProjectSecretValue($input: SetProjectSecretValueInput!) {
    setProjectSecretValue(input: $input) { ${projectSecretWriteFields} }
  }
`
export interface SetProjectSecretValueData {
    setProjectSecretValue: GqlProjectSecretWritePayload
}

export const unsetProjectSecretValueMutation = `
  mutation CliUnsetProjectSecretValue($input: UnsetProjectSecretValueInput!) {
    unsetProjectSecretValue(input: $input) { ${projectSecretWriteFields} }
  }
`
export interface UnsetProjectSecretValueData {
    unsetProjectSecretValue: GqlProjectSecretWritePayload
}

export interface GqlProjectSecretsDoctorReport {
    manifestFound: boolean
    declaredNames: string[]
    environments: {
        environmentId: string
        environmentName: string
        target: "DEVELOPMENT" | "PRODUCTION"
        missing: string[]
        unsetHere: string[]
    }[]
    secrets: { name: string; sameEverywhere: boolean; environments: GqlProjectSecretEnvironmentState[] }[]
    warnings: {
        code: "VALUE_ALTERED_IN_DELIVERY" | "PRODUCTION_VALUE_IN_DEVELOPMENT"
        name: string
        environmentIds: string[]
        message: string
    }[]
}

export const projectSecretsDoctorQuery = `
  query CliProjectSecretsDoctor($input: ProjectSecretsInput!) {
    projectSecretsDoctor(input: $input) {
      manifestFound declaredNames
      environments { environmentId environmentName target missing unsetHere }
      secrets { name sameEverywhere ${projectSecretEnvironmentFields} }
      warnings { code name environmentIds message }
    }
  }
`
export interface ProjectSecretsDoctorData {
    projectSecretsDoctor: GqlProjectSecretsDoctorReport
}

export interface GqlProjectEnvironmentSummary {
    id: string
    name: string
    target: "DEVELOPMENT" | "PRODUCTION"
    isDefault: boolean
    isMine: boolean
    url: string | null
    status: string
}

export const projectEnvironmentsQuery = `
  query CliProjectEnvironments($input: ProjectEnvironmentsInput!) {
    projectEnvironments(input: $input) { id name target isDefault isMine url status }
  }
`
export interface ProjectEnvironmentsData {
    projectEnvironments: GqlProjectEnvironmentSummary[]
}

/** Keep-warm, sold as always-on, for one environment (production only; empty functions = off). */
export interface GqlEnvironmentKeepWarm {
    environmentId: string
    projectId: string
    mode: "SANDBOX" | "DEVELOPMENT" | "PRODUCTION"
    functions: string[]
    /** BILLED (always-on on the subscription), COMPLIMENTARY or NOT_AVAILABLE. */
    billing: "BILLED" | "COMPLIMENTARY" | "NOT_AVAILABLE"
    maxFunctions: number
    /** The provider's monthly price per kept-warm function (null: cannot be shown right now). */
    monthlyPriceUsd: number | null
    monthlyTotalUsd: number | null
    /** What this change added to the monthly bill (charged now, prorated). */
    chargedMonthlyUsd: number
    note: string
    receipt: string | null
    nextCommand: string | null
}

const environmentKeepWarmFields =
    "environmentId projectId mode functions billing maxFunctions monthlyPriceUsd monthlyTotalUsd chargedMonthlyUsd note receipt nextCommand"

export const environmentKeepWarmQuery = `
  query CliEnvironmentKeepWarm($input: EnvironmentKeepWarmInput!) {
    environmentKeepWarm(input: $input) { ${environmentKeepWarmFields} }
  }
`
export interface EnvironmentKeepWarmData {
    environmentKeepWarm: GqlEnvironmentKeepWarm
}

export const setEnvironmentKeepWarmMutation = `
  mutation CliSetEnvironmentKeepWarm($input: UserDidSetEnvironmentKeepWarmInput!) {
    userDidSetEnvironmentKeepWarm(input: $input) { ${environmentKeepWarmFields} }
  }
`
export interface SetEnvironmentKeepWarmData {
    userDidSetEnvironmentKeepWarm: GqlEnvironmentKeepWarm
}

/** The background worker of one environment (production of a published project only). */
export interface GqlEnvironmentWorker {
    environmentId: string
    projectId: string
    mode: "SANDBOX" | "DEVELOPMENT" | "PRODUCTION"
    /** The add-on is on. */
    enabled: boolean
    /** The project's repobot.deploy.json declares WORKER (null: not known). */
    declared: boolean | null
    /** The production deploy has the worker function (null: not known). */
    deployed: boolean | null
    /** Cloud Run holds the worker's one always-on instance, ready (null: not known). */
    running: boolean | null
    billing: "BILLED" | "COMPLIMENTARY" | "NOT_AVAILABLE"
    /** What the worker costs a month (null: cannot be shown right now; 0: complimentary). */
    monthlyPriceUsd: number | null
    /** What this change added to the monthly bill (charged now, prorated). */
    chargedMonthlyUsd: number
    note: string
    receipt: string | null
    nextCommand: string | null
}

const environmentWorkerFields =
    "environmentId projectId mode enabled declared deployed running billing monthlyPriceUsd chargedMonthlyUsd note receipt nextCommand"

export const environmentWorkerQuery = `
  query CliEnvironmentWorker($input: EnvironmentWorkerInput!) {
    environmentWorker(input: $input) { ${environmentWorkerFields} }
  }
`
export interface EnvironmentWorkerData {
    environmentWorker: GqlEnvironmentWorker
}

export const setEnvironmentWorkerMutation = `
  mutation CliSetEnvironmentWorker($input: UserDidSetEnvironmentWorkerInput!) {
    userDidSetEnvironmentWorker(input: $input) { ${environmentWorkerFields} }
  }
`
export interface SetEnvironmentWorkerData {
    userDidSetEnvironmentWorker: GqlEnvironmentWorker
}

/** `environmentIosBundleId` / `userDidSetEnvironmentIosBundleId`. */
export interface GqlEnvironmentIosBundleId {
    environmentId: string
    projectId: string
    mode: "SANDBOX" | "DEVELOPMENT" | "PRODUCTION"
    /** What the deployed backend uses: the environment's own, else the assigned one (null only before the first deploy). */
    bundleId: string | null
    customBundleId: string | null
    assignedBundleId: string | null
    /** Hosted iOS builds may turn on Push Notifications and open the public TestFlight link (always for the assigned ID). */
    allowAppChanges: boolean
    note: string
    nextCommand: string | null
    /** After a change: the Apple team the ID must belong to, what a wrong ID does, production identities. */
    warnings: string[]
}

const environmentIosBundleIdFields =
    "environmentId projectId mode bundleId customBundleId assignedBundleId allowAppChanges note nextCommand warnings"

export const environmentIosBundleIdQuery = `
  query CliEnvironmentIosBundleId($input: EnvironmentIosBundleIdInput!) {
    environmentIosBundleId(input: $input) { ${environmentIosBundleIdFields} }
  }
`
export interface EnvironmentIosBundleIdData {
    environmentIosBundleId: GqlEnvironmentIosBundleId
}

export const setEnvironmentIosBundleIdMutation = `
  mutation CliSetEnvironmentIosBundleId($input: UserDidSetEnvironmentIosBundleIdInput!) {
    userDidSetEnvironmentIosBundleId(input: $input) { ${environmentIosBundleIdFields} }
  }
`
export interface SetEnvironmentIosBundleIdData {
    userDidSetEnvironmentIosBundleId: GqlEnvironmentIosBundleId
}

export const projectSecretsQuery = `
  query CliProjectSecrets($input: ProjectSecretsInput!) {
    projectSecrets(input: $input) { ${projectSecretFields} }
  }
`
export interface ProjectSecretsData {
    projectSecrets: GqlProjectSecret[]
}

export const createProjectSecretMutation = `
  mutation CliCreateProjectSecret($input: CreateProjectSecretInput!) {
    createProjectSecret(input: $input) { ${projectSecretFields} }
  }
`
export interface CreateProjectSecretData {
    createProjectSecret: GqlProjectSecret
}

export const updateProjectSecretValueMutation = `
  mutation CliUpdateProjectSecretValue($input: UpdateProjectSecretValueInput!) {
    updateProjectSecretValue(input: $input) { ${projectSecretFields} }
  }
`
export interface UpdateProjectSecretValueData {
    updateProjectSecretValue: GqlProjectSecret
}

export const setProjectSecretEnvironmentsMutation = `
  mutation CliSetProjectSecretEnvironments($input: SetProjectSecretEnvironmentsInput!) {
    setProjectSecretEnvironments(input: $input) { ${projectSecretFields} }
  }
`
export interface SetProjectSecretEnvironmentsData {
    setProjectSecretEnvironments: GqlProjectSecret
}

export const deleteProjectSecretMutation = `
  mutation CliDeleteProjectSecret($input: DeleteProjectSecretInput!) {
    deleteProjectSecret(input: $input) { ${projectSecretFields} }
  }
`
export interface DeleteProjectSecretData {
    deleteProjectSecret: GqlProjectSecret
}

// --- Runtime logs of an environment's deployed functions ---

export interface GqlEnvironmentErrorLogEntry {
    timestamp: string
    severity: string
    serviceName: string
    message: string
    traceId: string | null
}

export const environmentErrorLogsQuery = `
  query CliEnvironmentErrorLogs($input: EnvironmentErrorLogsInput!) {
    environmentErrorLogs(input: $input) {
      entries { timestamp severity serviceName message traceId }
      nextPageToken
    }
  }
`
export interface EnvironmentErrorLogsData {
    environmentErrorLogs: {
        entries: GqlEnvironmentErrorLogEntry[]
        nextPageToken: string | null
    }
}

// --- An environment's Postgres database (owner/admin SQL access) ---

export interface GqlSqlTable {
    name: string
    rowEstimate: number
    columns: Array<{ name: string; dataType: string; isNullable: boolean; isPrimaryKey: boolean }>
}

export const environmentSqlSchemaQuery = `
  query CliEnvironmentSqlSchema($input: EnvironmentSqlInput!) {
    environmentSqlSchema(input: $input) {
      name rowEstimate
      columns { name dataType isNullable isPrimaryKey }
    }
  }
`
export interface EnvironmentSqlSchemaData {
    environmentSqlSchema: GqlSqlTable[]
}

export const environmentSqlMigrationsQuery = `
  query CliEnvironmentSqlMigrations($input: EnvironmentSqlInput!) {
    environmentSqlMigrations(input: $input) { filename appliedAt }
  }
`
export interface EnvironmentSqlMigrationsData {
    environmentSqlMigrations: Array<{ filename: string; appliedAt: string }>
}

export interface GqlSqlQueryResult {
    columns: string[]
    rows: Array<{ values: Array<string | null> }>
    rowCount: number
    command: string
    truncated: boolean
}

export const runEnvironmentSqlQueryMutation = `
  mutation CliRunEnvironmentSqlQuery($input: RunEnvironmentSqlQueryInput!) {
    runEnvironmentSqlQuery(input: $input) {
      columns rows { values } rowCount command truncated
    }
  }
`
export interface RunEnvironmentSqlQueryData {
    runEnvironmentSqlQuery: GqlSqlQueryResult
}

// --- Project lifecycle and source (spaceboy projects delete / init) ---

export const deleteProjectMutation = `
  mutation CliDeleteProject($input: DeleteProjectInput!) {
    deleteProject(input: $input) { id accountId name environmentCount createdTime }
  }
`
export interface DeleteProjectData {
    deleteProject: GqlProject
}

export const createProjectSourceDownloadMutation = `
  mutation CliCreateProjectSourceDownload($input: CreateProjectSourceDownloadInput!) {
    createProjectSourceDownload(input: $input) { url ref expiresAt }
  }
`
export interface CreateProjectSourceDownloadData {
    createProjectSourceDownload: { url: string; ref: string; expiresAt: string }
}

export interface GqlMailDomainDnsRecord {
    record: string
    name: string
    type: string
    value: string
    priority: number | null
    status: string | null
    optional: boolean
}

export interface GqlMailDomainBinding {
    environmentId: string
    environmentName: string
    environmentMode: string
    projectId: string
    projectName: string
    localPartPattern: string | null
}

export interface GqlMailDomain {
    id: string
    accountId: string
    domain: string
    sendOnly: boolean
    status: "PENDING_VERIFICATION" | "PENDING_DNS" | "ACTIVE" | "ERROR"
    dnsRecords: GqlMailDomainDnsRecord[]
    bindings: GqlMailDomainBinding[]
    errorMessage: string | null
    lastCheckedAt: string | null
    createdTime: string
}

const mailDomainFields = `
  id accountId domain sendOnly status
  dnsRecords { record name type value priority status optional }
  bindings { environmentId environmentName environmentMode projectId projectName localPartPattern }
  errorMessage lastCheckedAt createdTime
`

export const mailDomainsQuery = `
  query CliMailDomains($input: MailDomainsInput!) {
    mailDomains(input: $input) {
      domains { ${mailDomainFields} }
      available
    }
  }
`
export interface MailDomainsData {
    mailDomains: { domains: GqlMailDomain[]; available: boolean }
}

export const addMailDomainMutation = `
  mutation CliAddMailDomain($input: UserDidAddMailDomainInput!) {
    userDidAddMailDomain(input: $input) { ${mailDomainFields} }
  }
`
export interface AddMailDomainData {
    userDidAddMailDomain: GqlMailDomain
}

export const checkMailDomainMutation = `
  mutation CliCheckMailDomain($input: UserDidCheckMailDomainInput!) {
    userDidCheckMailDomain(input: $input) { ${mailDomainFields} }
  }
`
export interface CheckMailDomainData {
    userDidCheckMailDomain: GqlMailDomain
}

export const removeMailDomainMutation = `
  mutation CliRemoveMailDomain($input: UserDidRemoveMailDomainInput!) {
    userDidRemoveMailDomain(input: $input) { ${mailDomainFields} }
  }
`
export interface RemoveMailDomainData {
    userDidRemoveMailDomain: GqlMailDomain
}

export const bindMailDomainMutation = `
  mutation CliBindMailDomain($input: UserDidBindMailDomainInput!) {
    userDidBindMailDomain(input: $input) { ${mailDomainFields} }
  }
`
export interface BindMailDomainData {
    userDidBindMailDomain: GqlMailDomain
}

export const unbindMailDomainMutation = `
  mutation CliUnbindMailDomain($input: UserDidUnbindMailDomainInput!) {
    userDidUnbindMailDomain(input: $input) { ${mailDomainFields} }
  }
`
export interface UnbindMailDomainData {
    userDidUnbindMailDomain: GqlMailDomain
}

export interface GqlMailStatus {
    environmentId: string
    mode: "HELD" | "REDIRECT" | "LIVE"
    configuredMode: "HELD" | "REDIRECT" | "LIVE"
    modeReason: string | null
    redirectAddress: string | null
    published: boolean
    holdReason: string | null
    holdDetail: string | null
    dailyLimit: number
    dailyUsed: number
    newRecipientsDailyLimit: number
    newRecipientsUsed: number
    monthlyIncluded: number | null
    monthlyLimit: number | null
    monthlyUsed: number | null
    inboundDailyLimit: number
    inboundUsed: number
    domains: Array<{
        domain: string
        status: string
        receiving: boolean
        localPartPattern: string | null
    }>
    suppressionCount: number
    sendingLimits?: GqlMailSendingLimits | null
}

export interface GqlMailSendingLimits {
    step: number
    maxStep: number
    /** The highest step the environment reaches automatically (staff raise it per environment). */
    ceiling: number
    cleanDays: number
    cleanDaysNeeded: number
    nextStepVolume: number | null
    nextDailyLimit: number | null
    nextNewRecipientsDailyLimit: number | null
    source: "earned" | "override" | "hold" | "unpublished" | string
    explanation: string
    howToRaise: string
    resetsAt: string
    lastChangeAt: string | null
    lastChangeNote: string | null
    overrideMode: string | null
    overrideScope: string | null
    overrideExpiresAt: string | null
}

const mailStatusFields = `
  environmentId mode configuredMode modeReason redirectAddress published holdReason holdDetail
  dailyLimit dailyUsed newRecipientsDailyLimit newRecipientsUsed monthlyIncluded monthlyLimit monthlyUsed
  inboundDailyLimit inboundUsed
  domains { domain status receiving localPartPattern }
  suppressionCount
  sendingLimits {
    step maxStep ceiling cleanDays cleanDaysNeeded nextStepVolume nextDailyLimit nextNewRecipientsDailyLimit
    source explanation howToRaise resetsAt lastChangeAt lastChangeNote overrideMode overrideScope overrideExpiresAt
  }
`

export const mailStatusQuery = `
  query CliMailStatus($input: MailStatusInput!) {
    mailStatus(input: $input) { ${mailStatusFields} }
  }
`
export interface MailStatusData {
    mailStatus: GqlMailStatus
}

export const setMailModeMutation = `
  mutation CliSetMailMode($input: UserDidSetMailModeInput!) {
    userDidSetMailMode(input: $input) { ${mailStatusFields} }
  }
`
export interface SetMailModeData {
    userDidSetMailMode: GqlMailStatus
}

export interface GqlMailMessage {
    id: string
    direction: string
    kind: string
    state: string
    reason: string | null
    detail: string | null
    mode: string | null
    credential: string
    from: string
    to: string[]
    cc: string[]
    deliveredTo: string[]
    subject: string
    thread: string | null
    replyAddress: string | null
    messageId: string | null
    sizeBytes: number
    attachmentCount: number
    spf: string | null
    dkim: string | null
    dmarc: string | null
    suspicious: boolean | null
    fromExpectedSender: boolean | null
    matchBy: string | null
    createdTime: string
    text?: string | null
    /** Development test inbox only, to the one reader who takes it. */
    testInbox?: { subject: string; html: string; text: string } | null
}

const mailMessageFields = `
  id direction kind state reason detail mode credential from to cc deliveredTo subject thread
  replyAddress messageId sizeBytes attachmentCount spf dkim dmarc suspicious fromExpectedSender
  matchBy createdTime
`

export const mailMessagesQuery = `
  query CliMailMessages($input: MailMessagesInput!) {
    mailMessages(input: $input) {
      messages { ${mailMessageFields} }
    }
  }
`
export interface MailMessagesData {
    mailMessages: { messages: GqlMailMessage[] }
}

export const mailMessageQuery = `
  query CliMailMessage($input: MailMessageInput!) {
    mailMessage(input: $input) { ${mailMessageFields} text }
  }
`
export interface MailMessageData {
    mailMessage: GqlMailMessage
}

/** Like mailMessageQuery, plus the rendered subject, HTML and text a development test inbox keeps. */
export const mailMessageWithContentQuery = `
  query CliMailMessageWithContent($input: MailMessageInput!) {
    mailMessage(input: $input) { ${mailMessageFields} text testInbox { subject html text } }
  }
`

export interface GqlMailSendResult {
    id: string
    state: string
    reason: string | null
    message: string | null
    mode: string | null
    deliveredTo: string[]
    replyAddress: string | null
    messageId: string | null
}

export const sendTestMailMutation = `
  mutation CliSendTestMail($input: UserDidSendTestMailInput!) {
    userDidSendTestMail(input: $input) {
      id state reason message mode deliveredTo replyAddress messageId
    }
  }
`
export interface SendTestMailData {
    userDidSendTestMail: GqlMailSendResult
}

export interface GqlMailSuppression {
    address: string
    reason: string
    /** Set when the entry applies to one project only; null = the whole organization. */
    projectId: string | null
    createdTime: string
}

export const mailSuppressionsQuery = `
  query CliMailSuppressions($input: MailSuppressionsInput!) {
    mailSuppressions(input: $input) { address reason projectId createdTime }
  }
`
export interface MailSuppressionsData {
    mailSuppressions: GqlMailSuppression[]
}

export const addMailSuppressionMutation = `
  mutation CliAddMailSuppression($input: UserDidAddMailSuppressionInput!) {
    userDidAddMailSuppression(input: $input) { address reason projectId createdTime }
  }
`
export interface AddMailSuppressionData {
    userDidAddMailSuppression: GqlMailSuppression
}

export const removeMailSuppressionMutation = `
  mutation CliRemoveMailSuppression($input: UserDidRemoveMailSuppressionInput!) {
    userDidRemoveMailSuppression(input: $input) { address reason projectId createdTime }
  }
`
export interface RemoveMailSuppressionData {
    userDidRemoveMailSuppression: GqlMailSuppression
}

export const rotateMailTokenMutation = `
  mutation CliRotateMailToken($input: UserDidRotateMailTokenInput!) {
    userDidRotateMailToken(input: $input) { environmentId tokenVersion }
  }
`
export interface RotateMailTokenData {
    userDidRotateMailToken: { environmentId: string; tokenVersion: number }
}

export const setTestSessionsEnabledMutation = `
  mutation CliSetTestSessionsEnabled($input: UserDidSetTestSessionsEnabledInput!) {
    userDidSetTestSessionsEnabled(input: $input) {
      environmentId enabled sourceError personas { name roles displayName }
    }
  }
`
export interface SetTestSessionsEnabledData {
    userDidSetTestSessionsEnabled: {
        environmentId: string
        enabled: boolean
        sourceError: string | null
        personas: Array<{ name: string; roles: string[]; displayName: string | null }>
    }
}

/** One project's payment state, confirmed with the payment provider (a wait ends "paid" only on PAID). */
export interface ProjectPaymentStatus {
    projectId: string
    projectName: string
    organizationId: string
    organizationName: string
    state: "PAID" | "PENDING" | "AWAITING_CHECKOUT" | "NOT_PAID" | "NOT_REQUIRED" | "UNKNOWN"
    coveredBy: string
    monthlyPriceUsd: number | null
    renewsOn: string | null
    checkoutUrl: string | null
    checkoutExpiresAt: string | null
    /** NOT_PAID: this project's last card link expired unpaid. */
    checkoutExpired?: boolean | null
    detail: string
}
export interface ProjectPaymentStatusData {
    projectPaymentStatus: ProjectPaymentStatus
}
export const projectPaymentStatusQuery = `
  query CliProjectPaymentStatus($projectId: ID!) {
    projectPaymentStatus(projectId: $projectId) {
      projectId projectName organizationId organizationName state coveredBy monthlyPriceUsd renewsOn checkoutUrl checkoutExpiresAt checkoutExpired detail
    }
  }
`

// --- Leave with your data: database and file exports, repository clone ---

export const environmentExportPlanQuery = `
  query CliEnvironmentExportPlan($input: EnvironmentExportPlanInput!) {
    environmentExportPlan(input: $input) {
      environmentId environmentName projectId projectName isProduction
      database { sizeBytes tables { name rowEstimate dataExcludedReason } }
      storage { fileCount totalBytes complete }
    }
  }
`
export interface GqlEnvironmentExportPlan {
    environmentId: string
    environmentName: string
    projectId: string
    projectName: string
    isProduction: boolean
    database: { sizeBytes: number; tables: Array<{ name: string; rowEstimate: number; dataExcludedReason: string | null }> } | null
    storage: { fileCount: number; totalBytes: number; complete: boolean } | null
}
export interface EnvironmentExportPlanData {
    environmentExportPlan: GqlEnvironmentExportPlan
}

const databaseExportFields = `
  exportId environmentId status requestedAt finishedAt sizeBytes uncompressedBytes tableCount rowCount
  failureReason excludedData { table reason } deleteAfter downloadUrl downloadUrlExpiresAt
`
export interface GqlDatabaseExport {
    exportId: string
    environmentId: string
    status: "RUNNING" | "SUCCEEDED" | "FAILED" | "EXPIRED"
    requestedAt: string
    finishedAt: string | null
    sizeBytes: number | null
    uncompressedBytes: number | null
    tableCount: number | null
    rowCount: number | null
    failureReason: string | null
    excludedData: Array<{ table: string; reason: string }>
    deleteAfter: string | null
    downloadUrl: string | null
    downloadUrlExpiresAt: string | null
}
export const startDatabaseExportMutation = `
  mutation CliStartDatabaseExport($input: StartDatabaseExportInput!) {
    startDatabaseExport(input: $input) { ${databaseExportFields} }
  }
`
export interface StartDatabaseExportData {
    startDatabaseExport: GqlDatabaseExport
}
export const databaseExportQuery = `
  query CliDatabaseExport($input: DatabaseExportInput!) {
    databaseExport(input: $input) { ${databaseExportFields} }
  }
`
export interface DatabaseExportData {
    databaseExport: GqlDatabaseExport
}

export const environmentStorageFilesQuery = `
  query CliEnvironmentStorageFiles($input: EnvironmentStorageFilesInput!) {
    environmentStorageFiles(input: $input) {
      files { key sizeBytes md5 updatedAt contentType }
      nextPageToken
    }
  }
`
export interface GqlEnvironmentStorageFile {
    key: string
    sizeBytes: number
    md5: string | null
    updatedAt: string | null
    contentType: string | null
}
export interface EnvironmentStorageFilesData {
    environmentStorageFiles: { files: GqlEnvironmentStorageFile[]; nextPageToken: string | null }
}
export const startStorageExportMutation = `
  mutation CliStartStorageExport($input: StartStorageExportInput!) {
    startStorageExport(input: $input) { exportId environmentId fileCount totalBytes linksAvailableUntil }
  }
`
export interface StartStorageExportData {
    startStorageExport: { exportId: string; environmentId: string; fileCount: number; totalBytes: number; linksAvailableUntil: string }
}
export const createStorageExportLinksMutation = `
  mutation CliCreateStorageExportLinks($input: StorageExportLinksInput!) {
    createStorageExportLinks(input: $input) { links { key url } expiresAt }
  }
`
export interface CreateStorageExportLinksData {
    createStorageExportLinks: { links: Array<{ key: string; url: string }>; expiresAt: string }
}

export const createRepositoryCloneAccessMutation = `
  mutation CliCreateRepositoryCloneAccess($input: CreateRepositoryCloneAccessInput!) {
    createRepositoryCloneAccess(input: $input) { cloneUrl token expiresAt defaultBranch fullName }
  }
`
export interface CreateRepositoryCloneAccessData {
    createRepositoryCloneAccess: { cloneUrl: string; token: string; expiresAt: string; defaultBranch: string; fullName: string }
}

export const setProjectPlatformMutation = `
  mutation CliSetProjectPlatform($input: SetProjectPlatformInput!) {
    setProjectPlatform(input: $input) { projectId platforms hasIosApp hasAndroidApp }
  }
`
export interface SetProjectPlatformData {
    setProjectPlatform: { projectId: string; platforms: string[]; hasIosApp: boolean; hasAndroidApp: boolean }
}
