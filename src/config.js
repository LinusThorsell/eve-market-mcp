import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const name = 'eve-market-mcp';
export const version = '0.7.1';
export const scope = 'esi-markets.read_character_orders.v1';
export const skillsScope = 'esi-skills.read_skills.v1';
export const assetsScope = 'esi-assets.read_assets.v1';
export const walletScope = 'esi-wallet.read_character_wallet.v1';
export const standingsScope = 'esi-characters.read_standings.v1';
export const queueScope = 'esi-skills.read_skillqueue.v1';
export const searchScope = 'esi-search.search_structures.v1';
export const characterScopes = [scope, skillsScope, assetsScope, walletScope, standingsScope, queueScope, searchScope];
export const corporationWalletScope = 'esi-wallet.read_corporation_wallets.v1';
export const corporationOrdersScope = 'esi-markets.read_corporation_orders.v1';
export const corporationRolesScope = 'esi-characters.read_corporation_roles.v1';
export const corporationAssetsScope = 'esi-assets.read_corporation_assets.v1';
export const corporationScopes = [corporationWalletScope, corporationOrdersScope, corporationRolesScope, corporationAssetsScope];
export const compatibilityDate = '2026-12-20';
export const time = { second: 1_000, minute: 60_000, hour: 3_600_000, day: 86_400_000 };

export class UserError extends Error {
  constructor(message, { code = 'INVALID_ARGUMENT', retryAt, retryable = Boolean(retryAt), context } = {}) {
    super(message);
    this.code = code;
    this.retryAt = retryAt;
    this.retryable = retryable;
    this.context = context;
  }
}

export function config() {
  const envFile = fileURLToPath(new URL('../.env', import.meta.url));
  if (existsSync(envFile)) process.loadEnvFile(envFile);

  const contact = process.env.EVE_ESI_CONTACT?.trim();
  if (!contact || contact === 'you@example.com' || !/^[\w.+%-]+@[\w.-]+\.[a-z]{2,}$/i.test(contact)) {
    throw new UserError('Set EVE_ESI_CONTACT to a contact email in .env. CCP receives it in the ESI User-Agent.');
  }
  const clientId = process.env.EVE_CLIENT_ID?.trim() || null;
  const port = Number(process.env.EVE_CALLBACK_PORT || '8765');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new UserError('EVE_CALLBACK_PORT must be an integer from 1024 to 65535.');
  }
  const division = process.env.EVE_CORPORATION_WALLET_DIVISION?.trim();
  if (division && !/^[1-7]$/.test(division)) throw new UserError('EVE_CORPORATION_WALLET_DIVISION must be a wallet division from 1 to 7.');
  const directory = process.env.EVE_STATE_DIR || join(process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), name);
  if (!isAbsolute(directory)) throw new UserError('EVE_STATE_DIR must be an absolute path.');
  const regionSetting = process.env.EVE_MARKET_REGIONS?.trim() || '10000002';
  const marketRegions = regionSetting === 'off' ? [] : [...new Set(regionSetting.split(',').map((value) => Number(value.trim())))];
  if (marketRegions.some((id) => !Number.isInteger(id) || id < 10_000_000 || id > 19_999_999)) {
    throw new UserError('EVE_MARKET_REGIONS must contain comma-separated region IDs or off.');
  }
  const margin = Number(process.env.EVE_SNAPSHOT_MARGIN_SECONDS ?? 20);
  if (!Number.isFinite(margin) || margin < 0 || margin > 120) throw new UserError('EVE_SNAPSHOT_MARGIN_SECONDS must be between 0 and 120.');
  const valkeyUrl = process.env.EVE_VALKEY_URL?.trim();
  if (valkeyUrl) {
    const url = URL.parse(valkeyUrl);
    if (!url?.hostname || !['valkey:', 'valkeys:', 'redis:', 'rediss:'].includes(url.protocol)) {
      throw new UserError('Set EVE_VALKEY_URL to a Valkey connection URL such as valkey://127.0.0.1:6379.');
    }
  }

  return {
    clientId,
    port,
    directory,
    trackTrades: process.env.EVE_TRADE_TRACKING !== 'false',
    marketRegions,
    snapshotMargin: margin * time.second,
    valkeyUrl,
    corporationDivision: division ? Number(division) : undefined,
    userAgent: `${name}/${version} (${contact})`,
  };
}
