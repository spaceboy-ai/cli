/**
 * GraphQL operations for the mobile credential commands
 * (`integrations apple|apple-push|firebase-push`). Kept apart from
 * operations.ts so the mobile commands add to the CLI without touching the
 * shared operations file. The selections never include secret material: the
 * API does not expose it, and these documents do not ask for it.
 */

export interface GqlCredentialConnection {
    id: string
    provider: string
    label: string
    status: "PENDING" | "CONNECTED" | "ERROR" | "REVOKED"
    detail: string | null
    failureReason: string | null
    verifiedAt: string | null
    createdTime: string
}

export interface GqlCredentialBinding {
    id: string
    provider: string
    projectId: string | null
    posture: "DEV" | "PROD" | null
    connectionId: string
}

const connectionFields = "id provider label status detail failureReason verifiedAt createdTime"

export const credentialConnectionsQuery = `
  query CliCredentialConnections($input: IntegrationConnectionsInput!, $bindingsInput: IntegrationBindingsInput!) {
    integrationConnections(input: $input) { ${connectionFields} }
    integrationBindings(input: $bindingsInput) { id provider projectId posture connectionId }
  }
`
export interface CredentialConnectionsData {
    integrationConnections: GqlCredentialConnection[]
    integrationBindings: GqlCredentialBinding[]
}

export const createAppleConnectionMutation = `
  mutation CliCreateAppleConnection($input: CreateAppleIntegrationConnectionInput!) {
    createAppleIntegrationConnection(input: $input) { ${connectionFields} }
  }
`
export interface CreateAppleConnectionData {
    createAppleIntegrationConnection: GqlCredentialConnection
}

export const importAppleSigningIdentityMutation = `
  mutation CliImportAppleSigningIdentity($input: ImportAppleSigningIdentityInput!) {
    importAppleSigningIdentity(input: $input) { ${connectionFields} }
  }
`
export interface ImportAppleSigningIdentityData {
    importAppleSigningIdentity: GqlCredentialConnection
}

export const createApplePushConnectionMutation = `
  mutation CliCreateApplePushConnection($input: CreateApplePushIntegrationConnectionInput!) {
    createApplePushIntegrationConnection(input: $input) { ${connectionFields} }
  }
`
export interface CreateApplePushConnectionData {
    createApplePushIntegrationConnection: GqlCredentialConnection
}

export const createFirebasePushConnectionMutation = `
  mutation CliCreateFirebasePushConnection($input: CreateFirebasePushIntegrationConnectionInput!) {
    createFirebasePushIntegrationConnection(input: $input) { ${connectionFields} }
  }
`
export interface CreateFirebasePushConnectionData {
    createFirebasePushIntegrationConnection: GqlCredentialConnection
}

export const createGoogleSigninConnectionMutation = `
  mutation CliCreateGoogleSigninConnection($input: CreateGoogleSigninIntegrationConnectionInput!) {
    createGoogleSigninIntegrationConnection(input: $input) { ${connectionFields} }
  }
`
export interface CreateGoogleSigninConnectionData {
    createGoogleSigninIntegrationConnection: GqlCredentialConnection
}

export const createAppleSigninConnectionMutation = `
  mutation CliCreateAppleSigninConnection($input: CreateAppleSigninIntegrationConnectionInput!) {
    createAppleSigninIntegrationConnection(input: $input) { ${connectionFields} }
  }
`
export interface CreateAppleSigninConnectionData {
    createAppleSigninIntegrationConnection: GqlCredentialConnection
}

export const createOAuthSigninConnectionMutation = `
  mutation CliCreateOAuthSigninConnection($input: CreateOAuthSigninIntegrationConnectionInput!) {
    createOAuthSigninIntegrationConnection(input: $input) { ${connectionFields} }
  }
`
export interface CreateOAuthSigninConnectionData {
    createOAuthSigninIntegrationConnection: GqlCredentialConnection
}

export const verifyConnectionMutation = `
  mutation CliVerifyConnection($input: VerifyIntegrationConnectionInput!) {
    verifyIntegrationConnection(input: $input) { ${connectionFields} }
  }
`
export interface VerifyConnectionData {
    verifyIntegrationConnection: GqlCredentialConnection
}

export const deleteConnectionMutation = `
  mutation CliDeleteConnection($input: DeleteIntegrationConnectionInput!) {
    deleteIntegrationConnection(input: $input) { ${connectionFields} }
  }
`
export interface DeleteConnectionData {
    deleteIntegrationConnection: GqlCredentialConnection
}

export const setBindingMutation = `
  mutation CliSetBinding($input: SetIntegrationBindingInput!) {
    setIntegrationBinding(input: $input) { id provider projectId posture connectionId }
  }
`
export interface SetBindingData {
    setIntegrationBinding: GqlCredentialBinding | null
}
