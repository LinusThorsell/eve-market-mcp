# EVE Market MCP

A read-only MCP server for EVE Online’s Tranquility market. It reads order books, trade history, skills, inventory, and personal or corporation trading wallets. It keeps wallet records and order observations on disk so a new chat can reconstruct your trading portfolio.

## EVE application permissions

In [My Applications](https://developers.eveonline.com/applications), choose **Authentication & API Access**, register `http://127.0.0.1:8765/callback` as the callback URL, and enable these permissions. The standard login requests them together. [CCP registration guide](https://docs.esi.evetech.net/docs/sso/creating_sso_application.html) · [EVE SSO and PKCE](https://developers.eveonline.com/docs/services/sso/)

- `esi-markets.read_character_orders.v1`
- `esi-skills.read_skills.v1`
- `esi-assets.read_assets.v1`
- `esi-wallet.read_character_wallet.v1`
- `esi-characters.read_standings.v1`
- `esi-skills.read_skillqueue.v1`
- `esi-search.search_structures.v1` for the authenticated ESI search endpoint used to find partial or approximate public names

## Run with Docker

Build the image on your Docker host from this directory. The image includes OpenAI’s Secure MCP Tunnel client for Linux `amd64` and `arm64`. [OpenAI’s tunnel container image](https://github.com/openai/tunnel-client/pkgs/container/tunnel-client)

```sh
docker build --build-arg EVE_MCP_REVISION="$(git describe --always --dirty --abbrev=12)" -t eve-market-mcp .
```

For a new deployment, create the runtime configuration file with owner-only permissions.

```sh
install -m 600 .env.docker.example .env.docker
```

Fill in `.env.docker` with your contact email and the Client ID from the [EVE application setup](#eve-application-permissions). To use public market tools only, leave `EVE_CLIENT_ID` empty.

Set `CONTROL_PLANE_TUNNEL_ID` to your tunnel ID and `CONTROL_PLANE_API_KEY` to a runtime key with tunnel access. Associate the tunnel with the personal ChatGPT workspace where you’ll use it. Keep the environment file on the host. [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels) · [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels)

```sh
docker run -d --init --name eve-market-mcp --restart unless-stopped \
  --env-file .env.docker \
  --mount type=volume,source=eve-market-state,target=/var/lib/eve-market \
  eve-market-mcp
```

Run the one-time character login from the Docker host. Open the printed EVE SSO link in your workstation browser and authorize your character. After the browser redirects to `127.0.0.1`, copy the complete URL from its address bar into the login prompt. The loopback page may show a connection error. The container uses the returned authorization code and keeps the character tokens in the named volume.

```sh
docker exec -it eve-market-mcp eve-market login
```

The container uses an outbound tunnel. Check it with `docker inspect -f '{{.State.Health.Status}}' eve-market-mcp` or `docker logs eve-market-mcp`. Once healthy, add a custom MCP server in ChatGPT Plugins and choose **Tunnel** with the same tunnel ID. Keep the plugin private to your user because callers could read the saved characters’ financial records. [ChatGPT connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt)

Reuse `eve-market-state` when replacing the container to retain character authorizations, trade history, the ESI cache, and rate-limit cooldowns. If you reuse a tunnel ID from a workstation or a previous container, stop that client before starting this one. `docker exec eve-market-mcp eve-market logout` clears all local authorizations and retained private records. [Docker named volumes](https://docs.docker.com/engine/storage/volumes/) · [Tunnel stdio deployment limits](https://github.com/openai/tunnel-client/blob/v0.0.23/docs/configuration.md#stdio-deployment-limits)

The tunnel container also starts a background worker for regional snapshots, historical market coverage and trade observations. The default tracked region is The Forge (`10000002`). Set `EVE_MARKET_REGIONS` to a comma-separated list of region IDs or `off` to disable scheduled market maintenance. On a local stdio installation, run `npm run worker` as a persistent process alongside the MCP client using the same state directory.

### Update an existing Docker deployment

Run this from your project checkout on the Docker host after updating the source.

```sh
./docker/update.sh
```

The updater builds from the local working tree and verifies the image before stopping the existing `eve-market-mcp` container. It reads `.env.docker` and reuses the current state bind mount or Docker volume, logging options, and restart policy. It keeps the old container stopped as a backup and restores it if the replacement fails its health check. The script uses Bash and `flock` on the Docker host.

### Use Valkey for the market cache

The worker and MCP clients can share a memory-only Valkey instance for public order pages and the ESI request queue. Completed regional snapshots, historical market data, wallet records, credentials, and ESI backoffs stay in SQLite. Set the same `EVE_VALKEY_URL` for all processes sharing the state directory. Every process uses the SQLite cache and scheduler when the URL is unset.

On Docker, put the MCP and Valkey containers on a dedicated network. This example budgets 256 MiB for cache data and allows Valkey to evict order pages while retaining the scheduler. The container has no published host port.

```sh
docker network create eve-market-net
docker run -d --name eve-market-valkey --restart unless-stopped \
  --network eve-market-net --memory 384m --memory-swap 384m --tmpfs /data \
  valkey/valkey:9.2.2 valkey-server --save "" --appendonly no \
  --maxmemory 256mb --maxmemory-policy volatile-lru
```

Set `EVE_VALKEY_URL=valkey://eve-market-valkey:6379` in `.env.docker`, then run `./docker/update.sh --network eve-market-net`. Later updates reuse the container's primary network. For local stdio, set `EVE_VALKEY_URL` in `.env` and use a reachable Valkey endpoint.

`eve_health` reports the active backend and whether the queue is reachable. If Valkey is down, reads that need new ESI requests return a retryable error and resume when it returns. Scans can still use the last complete regional snapshot within its retention window.

## Set up without Docker

Install Node.js 24 or newer on Linux or macOS, then run these commands from this directory.

```sh
npm ci
cp .env.example .env
```

1. Set `EVE_ESI_CONTACT` in `.env` to an email CCP can use to contact you about the app. You can already use the public market tools after this step.
2. Set up your [EVE application permissions](#eve-application-permissions) and copy your Client ID to `EVE_CLIENT_ID` in `.env`.
3. Run `npm run login`, open the printed EVE SSO URL in a browser on the same machine, and choose your trading character. If you change `EVE_CALLBACK_PORT`, update the registered callback URL to match.

The server stores the EVE authorization and market cache in a database owned by your OS user. `.env` is loaded from this project directory, even when the MCP client starts the server from another directory. Leave `EVE_STATE_DIR` at its default or use the same path for each client on this host so that they share cache expiry, cooldowns, and token rotation. `npm run logout` clears the local authorization and private snapshots. To revoke the grant at CCP, use [Authorized Applications](https://developers.eveonline.com/authorized-apps).

## Connect to Codex

From the project directory, register the stdio command and then start a new Codex session.

```sh
codex mcp add eve-market -- "$(command -v node)" "$PWD/src/index.js"
```

The Node entry point reserves stdout for MCP messages. [Codex MCP documentation](https://developers.openai.com/codex/mcp/)

## Connect to ChatGPT

Use a Secure MCP Tunnel in a personal workspace where you control who can invoke this plugin. The calling ChatGPT session can read trading data for the locally authorized characters and configured wallet division.

1. Create a tunnel in [Platform tunnel settings](https://platform.openai.com/settings/organization/tunnels) and associate it with the ChatGPT workspace you’ll use. Install `tunnel-client` and set `CONTROL_PLANE_API_KEY` locally, following the [Secure MCP Tunnel guide](https://developers.openai.com/api/docs/guides/secure-mcp-tunnels).
2. From this project, configure the local stdio profile and keep it running. Replace the sample tunnel ID with yours.

   ```sh
   tunnel-client init \
     --sample sample_mcp_stdio_local \
     --profile eve-market \
     --tunnel-id tunnel_0123456789abcdef0123456789abcdef \
     --mcp-command "\"$(command -v node)\" \"$PWD/src/index.js\""
   tunnel-client doctor --profile eve-market --explain
   tunnel-client run --profile eve-market
   ```

3. In ChatGPT Plugins, select **Add custom MCP server**, choose **Tunnel**, and select the tunnel. Keep the plugin private to your user. Availability depends on your ChatGPT workspace permissions. [ChatGPT connection guide](https://developers.openai.com/plugins/deploy/connect-chatgpt)

## Tools

| Tool | Result |
| --- | --- |
| `eve_resolve_name` | Exact-name resolution individually or in batches, with authenticated partial and approximate matching |
| `eve_market_book` | Public bids and asks for up to 8 item types and 6 locations in one region, including verified ranged buy orders |
| `eve_market_history` | Regional daily trades, rolling volume, median daily price, price trend, and volatility |
| `eve_character_orders` | Active or historical orders with item names, remaining quantities, and order IDs |
| `eve_review_order` | Your order versus visible competitors, a valid competitive tick, and an estimated relisting fee |
| `eve_review_orders` | Paged review with shared books and fees, optional profitability and regional history, and per-order lookup errors |
| `eve_character_skills` | Active and trained levels, order-slot usage, sales tax, broker rates at neutral standings, and relist discount |
| `eve_character_assets` | Personal inventory and authorized corporation Market Deliveries by type and location, with reference prices and estimated acquisition cost where available |
| `eve_value_inventory_item` | After-tax proceeds across eligible visible bids, with quantity coverage and an alternative listing estimate |
| `eve_wallet_balance` | Available ISK in the personal wallet or selected corporation division |
| `eve_wallet_transactions` | Retained market purchases and sales with transaction IDs, item names, and ESI cursor backfill |
| `eve_wallet_journal` | Retained fees, tax, escrow, transfers, and other wallet entries |
| `eve_trading_portfolio` | Cash, active orders and escrow, inventory valuation, period profit, and observed order changes |
| `eve_trading_positions` | Paged item positions across stock, deliveries, and active orders with a selected station’s quotes |
| `eve_trading_performance` | Retained gross and net results by UTC day, week, or month, with known-capital efficiency |
| `eve_scan_market` | Station-trading candidates from one region’s cached order book, ranked with fees, regional history, budget, and current exposure |
| `eve_trading_brief` | Compact trading session overview with cash, escrow, slots, executions, risk, order economics, and available opportunities |
| `eve_trading_events` | Chronological wallet executions and retained order, inventory and quote observations with a resume cursor |
| `eve_allocate_trading_budget` | Hypothetical plan that shares cash, sell-fee reserves and visible slots across ranked opportunities |
| `eve_market_scan_status` | Local progress and freshness for the last complete regional snapshot |
| `eve_health` | Local server, cache, database, queue, rate-limit and request timing diagnostics |
| `eve_trade_profitability` | Fee-adjusted profit, ROI, break-even price, and maximum profitable purchase tick |
| `eve_list_characters` | Saved characters, authorized scopes, server build, and the selected character’s in-game corporation roles and ESI freshness when authorized |
| `eve_character_standings` | Raw standings, including NPC broker fee inputs for a selected station where known |
| `eve_compare_markets` | Quotes and quantities for the same item across hubs |
| `eve_item_info` | Item attributes, volume, inventory category, and market group from CCP’s Static Data API |
| `eve_route` | Ordered ESI route with jump count and static system names and security status |
| `eve_system_activity` | Reported jumps, ship kills, NPC kills, and pod kills for a solar system |
| `eve_skill_queue` | Training queue for one character or all eligible saved characters |

Try asking “Show Tritanium bids and asks at Jita 4-4, compare with the last 14 completed days of regional volume, and tell me what fees and liquidity could do to the trade.” To review your orders, ask “Show my active sell orders, then check whether my largest remaining order has visible competitors with better prices.” Regional figures aggregate locations. A station filter considers where orders were placed. Buy range, minimum quantities, taxes, and fees can change what you can fill profitably.

## Upgrade an existing EVE login

Add the missing [EVE application permissions](#eve-application-permissions) and run the standard login for each character you use for trading. `eve_list_characters` shows your saved characters and scopes. Private tools accept `character_id` and use the saved default when it is omitted. Standard login selects the newly authorized trader as the default.

To add an alt for skills and training only, run `docker exec -it eve-market-mcp eve-market login --skills-only` for each alt, or `npm run login -- --skills-only` for local stdio. This login requests only the skills and skill queue scopes and keeps your saved default character. Use `eve_list_characters` to find the alt’s ID and pass it to `eve_character_skills` or `eve_skill_queue`. Set `all_characters: true` on `eve_skill_queue` to see queues across all eligible characters.

For Docker, rebuild with `docker build -t eve-market-mcp .` and recreate the container using the same `.env.docker` file and `eve-market-state` volume. Then run:

```sh
docker exec -it eve-market-mcp eve-market login
```

For a local installation, run:

```sh
npm run login
```

In ChatGPT, refresh the plugin’s tools after deploying the new version so it discovers the additions.

Try asking “Rank my packaged items at Jita 4-4 by reference value, then compare selling one of the top items to local buy orders versus listing it.” Reference values use ESI averages. The sale estimate checks current visible orders for the chosen item and location, excludes the character’s own visible orders, and accounts for bid quantities and minimum volumes. It prices packaged units directly in the hangar. Assembled items, blueprint copies, and contents of containers still appear in the inventory counts.

Sales tax uses active Accounting. The NPC broker rate uses active Broker Relations and available raw faction and corporation standings. You can provide standings explicitly or supply the all-in broker rate shown in the market window. Use that all-in rate for Upwell listings. Advanced Broker Relations gives the relist discount. [CCP’s broker fee and sales tax rules](https://support.eveonline.com/hc/en-us/articles/203218962-Broker-Fee-and-Sales-Tax) · [Advanced Broker Relations](https://everef.net/types/16597)

## Portfolio and scanning

Ask “How is our EVE trading doing today? Show available ISK, committed capital, orders that changed, and the best and worst matched sales.” The portfolio defaults to a rolling 24-hour reporting period. Give a timestamp for a specific session or day.

- The running server refreshes retained wallet records and active and historical orders roughly hourly, with shared capture slots across local clients. In corporation mode it also archives personal wallet records for basis reconciliation. Lazy reads sync the relevant record. Set `EVE_TRADE_TRACKING=false` to use tool-driven sync alone.
- Wallet rows are deduplicated by exact ESI IDs within each personal wallet or corporation division. `eve_wallet_transactions` returns `next_from_id` when an older page may be available. The archive only contains rows ESI returned, so history from before deployment and long gaps between syncs may be incomplete.
- FIFO uses retained market purchases by item type and includes fees with an explicit transaction link within the funding wallet. The portfolio reports unmatched quantities and includes unlinked charges in the wallet’s period fee totals. An order’s terminal state comes from ESI’s historical orders. Observation time records when the server saw the change, since ESI order history has no terminal timestamp.
- The collector shares one regional job at a time and adapts between two and four page requests in flight. All ESI request starts still share the 300 ms minimum interval. Interactive requests have priority and background history yields while a regional refresh runs. Admission uses a learned duration plus `EVE_SNAPSHOT_MARGIN_SECONDS` (20 seconds by default). `eve_market_scan_status` reports the next eligible start, measured page timing and consistency errors. The last complete snapshot persists across restarts and can serve scans marked `stale_snapshot` for up to 24 hours after expiry. [CCP’s market order rate limit](https://developers.eveonline.com/blog/market-orders-rate-limit-rolls-out-on-february-24-2026) · [ESI pagination](https://developers.eveonline.com/docs/services/esi/pagination/x-pages/)
- Scanner quantities and profits are estimates for hypothetical two-sided trades. `eve_allocate_trading_budget` checks a bounded shortlist against item-specific order books within their ESI cache lifetimes. It recalculates quantity, fees and scenarios and explains why an unverified or invalidated item was omitted. Neither regional history nor visible order depth determines when a station order will fill. [CCP’s market order matching rules](https://support.eveonline.com/hc/en-us/articles/203218932-Buy-and-Sell-Orders)

## Trade with a corporation wallet

For a character who withdraws purchased items into their own hangar and places orders using the corporation wallet, set `EVE_CORPORATION_WALLET_DIVISION` to your actual division number from `1` to `7` in `.env.docker` or `.env`. The tools then use that division by default. To use the personal wallet for an individual call, pass `wallet: "personal"`. [CCP corporation wallets](https://support.eveonline.com/hc/en-us/articles/203209582-Corporation-Wallet-and-Corporation-Taxes)

Add the corporation wallet, order, role and asset scopes in the EVE developer portal.

- `esi-wallet.read_corporation_wallets.v1`
- `esi-markets.read_corporation_orders.v1`
- `esi-characters.read_corporation_roles.v1`
- `esi-assets.read_corporation_assets.v1`

The character needs a role that can read the wallet division, typically Accountant or Junior Accountant, and a role that can read corporation orders, typically Accountant or Trader. Corporation asset access requires Director. After rebuilding and recreating the Docker container with its existing state, run `docker exec -it eve-market-mcp eve-market login` again to grant the new asset scope. Login requests the corporation scopes when a default division is configured. To enable corporation calls without a default division, pass `--corporation` to login and supply `wallet_division` on each corporation wallet call. [ESI wallet API](https://hiherto-elements.github.io/es-next-modules/esi/file/esi/Wallet.js.html) · [ESI corporation assets](https://developers.eveonline.com/api-explorer#/operations/GetCorporationsCorporationIdAssets)

For a corporation balance `403`, call `eve_list_characters`. It reads the default character’s ESI role data when the character has authorized that scope. Pass `character_id` to look up another saved character. Pass `include_corporation_roles: true` to request roles and get an explicit diagnostic if the scope is missing, or `false` for a local-only list. The accepted alias is `include_roles`. Responses include the server version and the Git revision when supplied at build time, plus separate ESI freshness for role data and corporation affiliation. A failed lookup attaches the error to the selected character. [ESI character roles](https://developers.eveonline.com/api-explorer#/operations/GetCharactersCharacterIdRoles)

The wallet and order tools use ESI’s dedicated character affiliation endpoint to select the corporation. Compare its ID and freshness in `characters[].corporation_affiliation` with the corporation you expect. The server stops before querying a private wallet or corporation order endpoint if ESI reports an NPC corporation or omits the character’s affiliation. Affiliation data uses the shared ESI cache and its expiry rules. [ESI character affiliation](https://developers.eveonline.com/api-explorer#/operations/PostCharactersAffiliation) · [CCP’s NPC corporation ID range](https://developers.eveonline.com/docs/guides/id-ranges/)

To compare what Docker is serving with what ChatGPT sees, run the MCP handshake, discovery and character lookup directly against the running container from the Docker host. This starts the same stdio command the tunnel uses and shares the existing ESI cache.

```sh
docker exec -i -e EVE_TRADE_TRACKING=false eve-market-mcp eve-market stdio <<'RPC'
{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"eve-diagnostics","version":"1"}}}
{"jsonrpc":"2.0","method":"notifications/initialized"}
{"jsonrpc":"2.0","id":2,"method":"tools/list"}
{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"eve_list_characters","arguments":{"include_corporation_roles":true}}}
RPC
```

Compare `serverInfo.version`, the tool description and input schema, and the role lookup’s `server` and `corporation_roles` fields with the results from ChatGPT. If Docker reports the old version, check which image the container was created from. If Docker reports the new build and ChatGPT still shows the old description, verify that the ChatGPT connection uses this container’s tunnel and refresh discovery.

If the character already holds Director, test `GET /corporations/{corporation_id}/wallets/` in CCP’s API Explorer with the same character and the `esi-wallet.read_corporation_wallets.v1` scope. The balance endpoint authorizes the list of divisions before the server selects one. The server shows CCP’s specific refusal reason when available and caches a refusal for 15 minutes. [CCP’s corporation roles](https://support.eveonline.com/hc/en-us/articles/203217712-Roles-Listing) · [ESI API Explorer](https://developers.eveonline.com/api-explorer#/operations/GetCorporationsCorporationIdWallets)

The corporation portfolio includes personal hangar stock and packaged stock in corporation-wide Market Deliveries when the asset scope is granted. ESI provides no wallet division for delivery items. Delivery coverage and freshness are reported separately. Corporation cost basis defaults to the selected division’s FIFO records. A uniquely matching prior personal purchase can appear as a possible attribution with the confirmed cost still unknown. Set `include_personal_cost_basis: true` to use the previous shared FIFO estimate for an operation that trades the same physical stock across both wallets. Portfolio profit and fees still cover the selected division. The division’s transaction feed has no field for the member who issued the underlying order. `eve_character_assets` can optionally report other authorized corporation inventory separately with `include_corporation_inventory: true`. [CCP corporation market deliveries](https://support.eveonline.com/hc/en-us/articles/203280351-Corporation-Orders-and-Market-Deliveries) · [ESI corporation transaction fields](https://docs.rs/eve-esi-client/latest/eve_esi_client/types/struct.CorporationsCorporationIdWalletsDivisionTransactionsGetItem.html)

The portfolio reserves remaining FIFO lots for visible sell listings in listing order before valuing unlisted inventory. It shows gross matched profit, allocated acquisition and sale fees, observed sales taxes, and relist fees separately. Explicit journal associations take precedence. Inferred matches require a unique nearby tax or listing event. Ambiguous charges remain unallocated. Net realized profit is present when the matched sales have sufficient fee and basis evidence. The provisional net after allocated fees and the confidence fields describe incomplete cases. Wallet reconciliation compares balance and journal snapshots and reports their separate event and fetch times.

Bulk order review pages through order IDs before sorting each page by price competitiveness. Follow `next_offset` when filtering or when the upstream work exceeds the time allotted to a batch. For percentage arguments ending in `_percent`, enter `2` for 2%. For ratios such as `min_net_roi`, enter `0.12` for 12%.

## Trading intelligence

Start with `eve_trading_brief` for a daily summary. Use the order IDs with `eve_review_order` for individual economics, `eve_scan_market` for ranked candidates, and `eve_allocate_trading_budget` to fit several ideas into one cash and slot budget. Both recommendation tools support `detail: "summary"`. Prices and amounts use ISK, fee percentage arguments use percentage points, and ROI uses fractions. The existing `min_net_roi` filter uses acquisition capital. Returned ROI fields distinguish initial acquisition capital, total capital for that sale scenario, and the allocator’s actual reserve including the highest projected listing fee.

The scanner ranks by the historical base case, using the lower of the regional median execution price and a competitive local sell price. It also reports pessimistic, optimistic and visible-depth liquidation scenarios. A listing plan reserves acquisition cost, the buy broker fee and the highest projected future sell broker fee. `holding_period_days` and `max_volume_participation` control conservative sizing against observed regional activity. Validation can size down further using visible eligible depth. The continuous index gives priority to held and actively traded products, reserves capacity for long-tail products and reports coverage of the specific scan universe. Use `next_cursor` with the same wallet to page the original ranking for 15 minutes.

The scanner’s `watchlist` shows otherwise eligible products whose proposed ask is more than 40% above the regional historical median, whose ask-based scenario is profitable, and which fail the base-case profitability or historical price-deviation filter. It shows the regional evidence, profit scenarios and the reason for exclusion. Use `watchlist_limit` to request up to 25 entries (default five), or pass `next_watchlist_cursor` as `watchlist_cursor` to page the original anomalies for 15 minutes using the same wallet. Budget allocation uses the ranked `items` list.

Named profiles are optional. Set `EVE_TRADING_ACCOUNTS` to a JSON object in your environment file to use `trading_account` with `eve_trading_brief` or `eve_trading_performance`. Find available profile names and scope through `eve_list_characters`. The performance tool returns the profile’s combined transaction ledger and fee coverage. Update the character ID and corporation divisions to match your setup.

```dotenv
EVE_TRADING_ACCOUNTS={"jita-trading":{"character_ids":[123456789],"include_personal_wallet":true,"corporation_wallet_divisions":[5],"reference_station":"Jita","shared_fifo":true,"funding_type_ids":[44992]}}
```

By default each wallet has its own FIFO pool. Set `shared_fifo` when the selected wallets trade the same physical stock and accept estimated cross-wallet attribution. `funding_type_ids` and `excluded_type_ids` exclude those items from scoped trading results while keeping the executions visible. Optional `journal_classifications` maps specific ESI journal reference types to user-defined classifications. Wallet movements without enough information remain unclassified. The brief identifies the reference wallet for single-wallet inventory, order and budget views.

After updating the Docker deployment, open the MCP connection in ChatGPT Plugins, select **Refresh**, then start a new conversation and check `eve_health`. [ChatGPT metadata refresh](https://developers.openai.com/plugins/deploy/connect-chatgpt#refresh-metadata)

For unattended checks, call `eve_health` with `{"soak_hours":12}` after a 12-hour window. Its report uses persisted task outcomes, request measurements and worker samples. Ordinary health calls show the heartbeat, worker state, task totals, queue and database size. The report also distinguishes a healthy wait for ESI’s next cache boundary from missing heartbeats or stale leases. Reading health and soak reports uses local data.

See the [v0.7.1 release report](docs/v0.7.1-release.md) for stabilization changes, deployment and soak checks.

## ESI safeguards

- Every ESI request sends the versioned app name, your contact email, and a pinned compatibility date. Individual books reuse an indexed fresh regional snapshot when available. Otherwise, individual books and history fetch one item in one region. Inventory ranking uses ESI’s cached public reference prices. [ESI best practices](https://developers.eveonline.com/docs/services/esi/best-practices/) · [Market order rate limit](https://developers.eveonline.com/blog/market-orders-rate-limit-rolls-out-on-february-24-2026)
- Item and NPC station records use CCP’s Static Data API. A shared, conditional release check verifies cached records from unchanged tables, and lookups for changed tables use release-specific URLs. The bundled tunnel sends the legacy MCP initialized notification after a successful handshake when the caller omits it. [CCP Static Data API](https://developers.eveonline.com/docs/services/static-data/) · [Tunnel initialization configuration](https://github.com/openai/tunnel-client/blob/v0.0.23/docs/configuration.md#server--mcp)
- The persistent cache honors `Expires` and revalidates with `If-None-Match` when eligible. Each result includes timestamps. Multi-page reads check `Last-Modified`, page counts, and duplicate IDs before returning a snapshot. [ESI cache guidance](https://developers.eveonline.com/docs/services/esi/best-practices/)
- Fresh ESI and static-data cache reads skip the network queue. The shared ESI queue reserves two of its six request slots for foreground work and coalesces identical requests. The server pauses on low budgets, `420`, `429`, and upstream failures, honoring `Retry-After` and CCP’s error reset. If ESI indicates an access ban, the app pauses upstream requests and directs you to CCP support. [ESI rate limiting](https://developers.eveonline.com/docs/services/esi/rate-limiting/) · [ESI access](https://developers.eveonline.com/docs/services/esi/overview/)
- Tool failures include a machine-readable error code, retry details when available, and a trace ID. `eve_health` reports local handler, cache, queue, database and upstream timings. Compare these with the caller’s elapsed time to assess the MCP tunnel and client overhead.

Run `npm test` for offline tests of the MCP tools, cache, limits, and SSO token handling. Set `EVE_TEST_VALKEY_URL` to an empty, dedicated Valkey instance to include the Valkey integration test.

The state mount also holds `public-cache.sqlite`. Completed regional snapshots, wallet history, credentials, and ESI cooldowns use full SQLite durability in `state.sqlite`. SQLite versions with the WAL-reset fix use WAL on the local state mount. Other versions use a full-durability rollback journal. Keep the whole state directory when moving between containers on the same host. [SQLite WAL](https://sqlite.org/wal.html)

To reproduce the offline performance benchmarks, run the commands below. The regional fixture uses 1,000 orders per page and a simulated 600 ms upstream delay. Pass `427` for the larger fixture, or substitute a checkout of an earlier revision for `.` after installing its dependencies.

```sh
node benchmarks/performance.mjs . regional 24
node benchmarks/performance.mjs . composite
```
