import { assetsScope, corporationOrdersScope, corporationWalletScope, scope, skillsScope, time, UserError, walletScope } from './config.js';
import { backgroundRequests } from './esi.js';
import { recordTask } from './operations.js';

export class TradeTracking {
  constructor(wallet, market, store, portfolio, profiles = {}) {
    Object.assign(this, { wallet, market, store, portfolio, profiles });
  }

  start(delay = 5 * time.minute) {
    setTimeout(async () => {
      try {
        await backgroundRequests(() => this.capture());
      } catch (error) {
        if (!(error instanceof UserError)) console.error(`Trading history sync failed (${error.name}).`);
      } finally {
        this.start(65 * time.minute);
      }
    }, delay).unref();
  }

  async capture() {
    const status = { started_at: new Date().toISOString(), completed_wallets: 0, failed_wallets: 0, state: 'running' };
    const save = () => {
      status.last_progress_at = new Date().toISOString();
      this.store.set('trade-tracking:status', status, Date.now() + time.day);
    };
    save();
    for (const saved of this.wallet.sso.characters()) {
      const wallets = [];
      if ([corporationWalletScope, corporationOrdersScope].every((required) => saved.scopes.includes(required))) {
        const divisions = new Set(Object.values(this.profiles).filter(({ character_ids }) => character_ids.includes(saved.id))
          .flatMap(({ corporation_wallet_divisions }) => corporation_wallet_divisions));
        if (this.wallet.defaultDivision) divisions.add(this.wallet.defaultDivision);
        for (const wallet_division of divisions) wallets.push({ wallet: 'corporation', wallet_division });
      }
      if (saved.scopes.includes(walletScope)) wallets.push({ wallet: 'personal' });
      for (const { wallet, wallet_division } of wallets) {
        try {
          const account = await this.wallet.account({ character_id: saved.id, wallet, wallet_division });
          const key = `private:tracking:${this.wallet.owner(account)}:${saved.id}`;
          const claimed = this.store.transaction(() => {
            const now = Date.now();
            if ((this.store.get(key) || 0) > now) return false;
            this.store.set(key, now + time.hour, now + time.hour);
            return true;
          });
          if (!claimed) continue;
          await this.wallet.syncTransactions(account);
          await this.wallet.syncJournal(account);
          if (wallet === 'corporation' || !this.wallet.defaultDivision) {
            const active = await this.market.characterOrders(account, false);
            await this.market.characterOrders(account, true);
            if (this.market.intelligence) {
              const regions = new Map();
              for (const order of active.data) {
                if (!regions.has(order.region_id)) regions.set(order.region_id, new Set());
                regions.get(order.region_id).add(order.type_id);
              }
              for (const [region, types] of regions) {
                this.store.prioritizeMarketHistory(region, [...types], 4);
                this.market.intelligence.start(region, [...types].map((type_id) => ({ type_id })), this.market.bulkCached(region)?.snapshot_id ?? null);
              }
            }
          }
          if (this.portfolio && [assetsScope, skillsScope, scope].every((required) => saved.scopes.includes(required))) {
            const input = { character_id: saved.id, wallet, wallet_division: account.wallet_division };
            const observations = await Promise.allSettled([this.portfolio.summarize({ ...input, history_pages: 1, limit: 4 }),
              this.portfolio.reviewOrders({ ...input, limit: 4, include_profitability: false })]);
            const holdings = observations[0].value?.inventory?.positions ?? [];
            if (this.market.regional?.scheduledRegions?.includes(10000002)) {
              this.store.prioritizeMarketHistory(10000002, holdings.map(({ type_id }) => type_id), 4);
            }
            if (observations.some((result) => result.status === 'rejected')) status.observation_failures = (status.observation_failures ?? 0) + 1;
          }
          status.completed_wallets++;
        } catch (error) {
          status.failed_wallets++;
          if (!(error instanceof UserError)) console.error(`Character trading history sync failed (${error.name}).`);
        } finally {
          save();
        }
      }
    }
    status.state = 'complete';
    status.completed_at = new Date().toISOString();
    save();
    recordTask(this.store, 'trading', Date.parse(status.started_at), {
      outcome: status.failed_wallets || status.observation_failures ? 'failure' : 'success',
      ...(status.failed_wallets || status.observation_failures ? { error_code: 'TRADING_SYNC_PARTIAL' } : {}),
      completed_wallets: status.completed_wallets, failed_wallets: status.failed_wallets, observation_failures: status.observation_failures ?? 0,
    });
  }
}
