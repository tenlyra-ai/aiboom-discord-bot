# Official aiboom Discord Bot (`/aiboom-*`)

Generate AI video, 2K images, and Suno V6 music directly in Discord using **10 curated flagship models** from aiboom's **59-model** catalog ([aiboom.ai](https://aiboom.ai/?utm_source=discord&utm_medium=bot)).

Every generation requires **explicit two-step quote confirmation** (ephemeral MCP credit quote -> user clicks **Confirm & Generate**), then posts the finished showcase publicly with a viral footer:
> `Made on aiboom.ai · 25 cr MCP · Web Club $0.068 · 59 AI models (Wholesale Club)`
> + interactive **[Try Free (45 Credits)]** button.

## Slash Commands

| Command | Curated Discord Choices | Billing & Reference |
|---|---|---|
| `/aiboom-image` | `Nano Banana 3`, `Nano Banana Pro`, `Seedream 5.5`, `FLUX 3.1`, `FLUX 3 Klein` | Exact MCP quote in credits confirmed before spend (Web Club ref `$0.017`–`$0.12`) |
| `/aiboom-video` | `Vivix W1.2` (5–15s), `Kling 4.5 Preview` (3–45s), `HappyWan` (2–45s), `MAGI-2` (4–30s) | Exact MCP quote in credits confirmed before spend (Web Club ref `$0.068`–`$1.35`) |
| `/aiboom-music` | `Suno V6` (2 tracks) | Exact MCP quote in credits confirmed before spend (Web Club ref `$0.081`) |
| `/aiboom-prices` | Live `aiboom.ai/prices.json` Web Wholesale Club (`$9/mo`) vs Higgsfield Starter (`$19/mo`) / Plus (`$59/mo`) | Free · no token required |
| `/aiboom-connect` | **Strictly Ephemeral (private)** personal MCP token link, status & unlink | Free · visible only to you |

> **Billing note:** MCP tool calls (`source: 'mcp'`) charge your aiboom credit balance (`quote.credits` -> `creditsSpent`). Web Wholesale Club USD prices from `aiboom.ai/prices.json` are shown purely as web reference rates.

## Security & Privacy Architecture

1. **Two-Step Explicit Spend Confirmation:** `/aiboom-image`, `/aiboom-video`, and `/aiboom-music` first return an **ephemeral** server quote showing `quote.credits`. Credits are only spent when the invoking user clicks **Confirm & Generate** using that exact one-time `quoteToken`.
2. **Atomic Interaction Deduplication:** Every signed `interaction.id` is atomically claimed before processing (in-memory or PostgreSQL `discord_processed_interactions`), preventing duplicate spend inside Discord's 5-minute signature window.
3. **Race-Safe Ephemeral Token Linking (`/aiboom-connect`):** Every `/aiboom-connect` reply uses `flags: 64` (EPHEMERAL) and stores tokens with **AES-256-GCM** (random 96-bit IV + `discord_user_id` AAD) plus monotonic Discord snowflake `last_op_seq` tombstones so a slow connect verification can never resurrect a disconnected token.
4. **Full MCP Protocol Lifecycle & Error Checks:** Performs `initialize` + `notifications/initialized`, checks `result.isError`, and fails explicitly if a `done` job returns no media URLs.
5. **Pinned-DNS HTTPS (Node 20+ `{ all: true }` compliant):** Restricts Bearer tokens strictly to `aiboom.ai` / `getaireels.com`, validates every resolved DNS A/AAAA record as public, blocks redirects, and validates reference image URLs syntactically before handing them to aiboom's backend pinned-DNS fetcher.
6. **Zero Secret Leaks:** Redacts raw tokens, `mcp_*`, `Bearer`, `Bot`, and webhook tokens from prompts, embeds, errors, and logs.

## Quick Setup (Node 20+)

```bash
export DISCORD_APPLICATION_ID="<your-app-id>"
export DISCORD_BOT_TOKEN="<your-bot-token>"
npm run register

export DISCORD_PUBLIC_KEY="<64-hex-public-key>"
export TOKEN_ENCRYPTION_KEY="<at-least-16-random-chars>"
# For PostgreSQL persistence, build Docker with --build-arg INSTALL_PG=true and set DATABASE_URL
npm start
```

## Tests

```bash
npm test
```

## Support
- Website: [https://aiboom.ai](https://aiboom.ai/?utm_source=discord&utm_medium=bot)
- Support: `support@aiboom.ai`
