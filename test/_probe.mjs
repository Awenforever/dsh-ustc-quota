import { discoverProvidersFromRows, normalizeConfig, poolKeysToRows } from '../quota.js'
const settings = normalizeConfig({})
const row = { entry: { options: { name: '@deepseek-ai/dsh-llm-pi-ai', config: {} } },
  override: { providers: { 'ustc-wmw': { displayName: 'wmw', baseURL: 'https://api.llm.ustc.edu.cn/', apiKeyEnv: 'USTC_API_KEY' } } } }
console.log('profile only: ' + JSON.stringify(discoverProvidersFromRows([row], settings).providers.map((p) => p.provider)))
const poolRows = poolKeysToRows([{ id: 'wmw', label: 'wmw', credential: 'USTC_API_KEY' }], settings.baseURLs[0])
console.log('pool rows: ' + JSON.stringify(poolRows))
console.log('both: ' + JSON.stringify(discoverProvidersFromRows([row, ...poolRows], settings).providers.map((p) => p.provider)))
console.log('baseURLs: ' + JSON.stringify(settings.baseURLs))