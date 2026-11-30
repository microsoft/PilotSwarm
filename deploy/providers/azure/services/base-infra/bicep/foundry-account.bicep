// ==============================================================================
// PilotSwarm BaseInfra — the Azure AI Foundry account (Cognitive Services).
//
// main.bicep deploys this file only when the stamp owns the account
// (`foundryAccountExisting = false`, the default). With
// `foundryAccountExisting = true` this file is skipped: the account must
// already exist, and the stamp does not create or update it.
//
// What lives inside the account (model deployments, the Key Vault key secret,
// the data-plane role) is in foundry.bicep. That file reads the account as an
// existing resource in both cases.
//
// Per-region: a single Foundry account lives in this RG with a custom
// subdomain matching the resource name.
// ==============================================================================

@description('Azure region. Foundry resources are zonal-ish (data-plane lands in this region).')
param location string

@description('Foundry account name. Globally unique within Cognitive Services. Drives the customSubdomainName so the data-plane URL is `https://<name>.openai.azure.com` / `https://<name>.cognitiveservices.azure.com`.')
param accountName string

@description('SKU name. S0 is the only generally-available SKU for AIServices accounts; F0 is preview/free-tier and not supported for paid model deployments.')
@allowed([
  'S0'
])
param sku string = 'S0'

@description('Data-plane auth mode. `entra` disables local auth on the account. `key` keeps the legacy account-key path.')
@allowed([
  'key'
  'entra'
])
param authMode string = 'key'

resource account 'Microsoft.CognitiveServices/accounts@2024-10-01' = {
  name: accountName
  location: location
  kind: 'AIServices'
  sku: {
    name: sku
  }
  identity: {
    type: 'SystemAssigned'
  }
  properties: {
    customSubDomainName: accountName
    publicNetworkAccess: 'Enabled'
    networkAcls: {
      defaultAction: 'Allow'
    }
    disableLocalAuth: authMode == 'entra'
  }
}

output accountName string = account.name
