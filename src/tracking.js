import { corporationOrdersScope, corporationWalletScope, time, UserError, walletScope } from './config.js';
import { backgroundRequests } from './esi.js';

export class TradeTracking {
  constructor(wallet, market, store) {
    Object.assign(this, { wallet, market, store });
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
    for (const saved of this.wallet.sso.characters()) {
      const wallets = [];
      if (this.wallet.defaultDivision && [corporationWalletScope, corporationOrdersScope].every((required) => saved.scopes.includes(required))) {
        wallets.push('corporation');
      }
      if (saved.scopes.includes(walletScope)) wallets.push('personal');
      for (const wallet of wallets) {
        try {
          const account = await this.wallet.account({ character_id: saved.id, wallet });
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
            await this.market.characterOrders(account, false);
            await this.market.characterOrders(account, true);
          }
        } catch (error) {
          if (!(error instanceof UserError)) console.error(`Character trading history sync failed (${error.name}).`);
        }
      }
    }
  }
}
