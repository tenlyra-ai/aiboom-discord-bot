import assert from 'node:assert/strict';
import { generateKeyPairSync, sign as cryptoSign } from 'node:crypto';
import { describe, it } from 'node:test';
import { inspect } from 'node:util';
import { buildGenerationEmbed, DISCORD_COMMANDS, escapeDiscordText, TRY_FREE_URL } from '../src/commands.js';
import {
  createBotServer,
  createInteractionHandler,
  EPHEMERAL_FLAG,
  INTERACTION_RESPONSE,
  INTERACTION_TYPE,
  verifyDiscordSignature,
} from '../src/index.js';
import {
  AiboomMcpClient,
  createPricesFeed,
  FALLBACK_PRICES_SNAPSHOT,
  isValidPositiveCredits,
  lookupExactWebClubUsd,
  makePinnedLookup,
  resolvePublicHost,
  sanitizeSecret,
  validateHttpsUrl,
} from '../src/mcpClient.js';
import { registerDiscordCommands } from '../src/registerCommands.js';
import {
  decryptToken,
  deriveEncryptionKey,
  EncryptedMemoryTokenStore,
  encryptToken,
  MemoryInteractionDeduplicator,
  POSTGRES_SCHEMA_SQL,
  PostgresTokenStore,
} from '../src/tokenStore.js';

function makeEd25519Pair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const rawPubHex = spki.subarray(spki.length - 32).toString('hex');
  return { rawPubHex, privateKey };
}

function signDiscordRequest(privateKey, timestamp, rawBody) {
  const msg = Buffer.concat([Buffer.from(String(timestamp), 'utf8'), Buffer.from(rawBody, 'utf8')]);
  return cryptoSign(null, msg, privateKey).toString('hex');
}

describe('aiboom-discord-bot security, lookup & token ordering', () => {
  it('makePinnedLookup honors BOTH Node 20+ { all: true } array contract and legacy scalar contract', async () => {
    const resolved = await resolvePublicHost('https://aiboom.ai/mcp', {
      resolver: async () => [{ address: '93.184.216.34', family: 4 }],
    });
    const lookup = makePinnedLookup(resolved);

    const allResult = await new Promise((resolve, reject) =>
      lookup('aiboom.ai', { all: true }, (err, list) => (err ? reject(err) : resolve(list))),
    );
    assert.deepEqual(allResult, [{ address: '93.184.216.34', family: 4 }]);

    const scalarResult = await new Promise((resolve, reject) =>
      lookup('aiboom.ai', {}, (err, addr, fam) => (err ? reject(err) : resolve({ addr, fam }))),
    );
    assert.deepEqual(scalarResult, { addr: '93.184.216.34', fam: 4 });
  });

  it('verifies valid Ed25519 signatures and rejects tampered or replayed payloads', () => {
    const { rawPubHex, privateKey } = makeEd25519Pair();
    const now = 1765830000;
    const body = JSON.stringify({ type: 1 });
    const sig = signDiscordRequest(privateKey, now, body);

    assert.equal(
      verifyDiscordSignature({ publicKeyHex: rawPubHex, signatureHex: sig, timestamp: String(now), rawBody: Buffer.from(body), nowSec: now + 5 }),
      true,
    );
    assert.equal(
      verifyDiscordSignature({ publicKeyHex: rawPubHex, signatureHex: sig, timestamp: String(now), rawBody: Buffer.from('{"type":2}'), nowSec: now + 5 }),
      false,
    );
    assert.equal(
      verifyDiscordSignature({ publicKeyHex: rawPubHex, signatureHex: sig, timestamp: String(now - 301), rawBody: Buffer.from(body), nowSec: now }),
      false,
    );
  });

  it('enforces bidirectional monotonic opSeq (blocks stale connect after disconnect AND stale disconnect after connect)', async () => {
    const key = deriveEncryptionKey('super-secret-bot-key-32-chars-minimum');
    const secretToken = 'mcp_0123456789abcdef0123456789abcdef';
    const sealed = encryptToken(secretToken, key, '123456789012345678');

    assert.equal(decryptToken(sealed, key, '123456789012345678'), secretToken);
    assert.throws(() => decryptToken(sealed, key, '999999999999999999'));

    const store = new EncryptedMemoryTokenStore({ encryptionKey: 'super-secret-bot-key-32-chars-minimum' });
    // Case A: stale connect (100) after newer disconnect (200) -> blocked
    await store.set('123456789012345678', secretToken, { opSeq: 50n });
    await store.delete('123456789012345678', { opSeq: 200n });
    assert.equal(await store.set('123456789012345678', 'mcp_stale000000000000000000000000', { opSeq: 100n }), false);
    assert.equal(await store.get('123456789012345678'), null);

    // Case B: stale disconnect (250) after newer connect (300) -> MUST NOT wipe token!
    assert.equal(await store.set('123456789012345678', secretToken, { opSeq: 300n }), true);
    const staleDel = await store.delete('123456789012345678', { opSeq: 250n });
    assert.equal(staleDel.applied, false);
    assert.equal(await store.get('123456789012345678'), secretToken);

    assert.equal(JSON.stringify(store).includes(secretToken), false);
    assert.equal(inspect(store).includes(secretToken), false);
  });

  it('supports PostgresTokenStore bidirectional monotonic opSeq and schema upgrade DDL', async () => {
    const db = new Map();
    const pgStore = new PostgresTokenStore({
      encryptionKey: 'pg-test-encryption-key-2026',
      async query(sql, params) {
        if (sql.startsWith('CREATE TABLE')) return { rows: [], rowCount: 0 };
        if (sql.includes('VALUES ($1, $2, $3, $4, $5::bigint')) {
          const [uid, ct, iv, tag, seq] = params;
          const prev = db.get(uid);
          if (prev && BigInt(prev.last_op_seq) >= BigInt(seq)) return { rows: [], rowCount: 0 };
          db.set(uid, { token_ciphertext: ct, iv, auth_tag: tag, last_op_seq: seq, updated_at: new Date().toISOString() });
          return { rows: [], rowCount: 1 };
        }
        if (sql.includes('VALUES ($1, NULL, NULL, NULL, $2::bigint')) {
          const [uid, seq] = params;
          const prev = db.get(uid);
          if (prev && BigInt(prev.last_op_seq) >= BigInt(seq)) return { rows: [], rowCount: 0 };
          db.set(uid, { token_ciphertext: null, iv: null, auth_tag: null, last_op_seq: seq, updated_at: new Date().toISOString() });
          return { rows: [], rowCount: 1 };
        }
        if (sql.startsWith('SELECT 1 FROM')) {
          const row = db.get(params[0]);
          return { rows: row && row.token_ciphertext ? [{}] : [], rowCount: row && row.token_ciphertext ? 1 : 0 };
        }
        if (sql.startsWith('SELECT token_ciphertext')) {
          const row = db.get(params[0]);
          return { rows: row && row.token_ciphertext ? [row] : [], rowCount: row && row.token_ciphertext ? 1 : 0 };
        }
        return { rows: [], rowCount: 0 };
      },
    });
    assert.match(POSTGRES_SCHEMA_SQL, /ADD COLUMN IF NOT EXISTS last_op_seq/);
    assert.match(POSTGRES_SCHEMA_SQL, /discord_pending_quotes/);
    await pgStore.init();
    const tok = 'mcp_abcdef0123456789abcdef0123456789';
    assert.equal(await pgStore.set('123456789012345678', tok, { opSeq: 20n }), true);
    // Stale delete (10) MUST NOT wipe newer connect (20)
    assert.equal((await pgStore.delete('123456789012345678', { opSeq: 10n })).applied, false);
    assert.equal(await pgStore.get('123456789012345678'), tok);
  });

  it('validates positive credits strictly, fails closed on full dedup, propagates notifications/initialized failure, and blocks SSRF', async () => {
    assert.equal(isValidPositiveCredits(null), false);
    assert.equal(isValidPositiveCredits(''), false);
    assert.equal(isValidPositiveCredits(0), false);
    assert.equal(isValidPositiveCredits(-5), false);
    assert.equal(isValidPositiveCredits('25'), false);
    assert.equal(isValidPositiveCredits(25), true);

    // Full dedup table with unexpired entries fails closed rather than evicting valid IDs
    const dedup = new MemoryInteractionDeduplicator({ ttlMs: 60_000, maxEntries: 2 });
    assert.equal(await dedup.claim('id_1', 1000), true);
    assert.equal(await dedup.claim('id_2', 1000), true);
    assert.equal(await dedup.claim('id_3', 1000), false);
    assert.equal(await dedup.claim('id_1', 1000), false);

    // notifications/initialized HTTP 500 AND HTTP 200 JSON-RPC error MUST both fail handshake
    const rawTok = 'mcp_deadbeef0123456789abcdef01234567';
    const brokenInitClient = new AiboomMcpClient({
      apiToken: rawTok,
      httpExecutor: async (req) => {
        if (req.body.method === 'initialize') {
          return { statusCode: 200, headers: {}, body: { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } } };
        }
        return { statusCode: 500, headers: {}, body: { error: 'handshake failed' } };
      },
    });
    await assert.rejects(() => brokenInitClient.catalog(), /handshake failed/i);

    const jsonRpcErrInitClient = new AiboomMcpClient({
      apiToken: rawTok,
      httpExecutor: async (req) => {
        if (req.body.method === 'initialize') {
          return { statusCode: 200, headers: {}, body: { jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26' } } };
        }
        return { statusCode: 200, headers: {}, body: { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'notification rejected' } } };
      },
    });
    await assert.rejects(() => jsonRpcErrInitClient.catalog(), /notification rejected/i);

    for (const url of [
      'http://aiboom.ai/image.png',
      'https://127.0.0.1/secret.png',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::ffff:127.0.0.1]/mapped.png',
      'https://service.internal/img.png',
    ]) {
      assert.throws(() => validateHttpsUrl(url));
    }

    const escaped = escapeDiscordText(`Make video with key ${rawTok} please`);
    assert.equal(escaped.includes('deadbeef'), false);
    assert.match(escaped, /REDACTED\\_TOKEN/);
    assert.equal(sanitizeSecret('https://discord.com/api/v10/webhooks/12345/secret_interaction_tok').includes('secret_interaction_tok'), false);
  });
});

describe('aiboom-discord-bot slash commands, two-step confirmation & embed limits', () => {
  it('defines all 5 official slash commands cleanly', () => {
    assert.deepEqual(
      DISCORD_COMMANDS.map((c) => c.name),
      ['aiboom-image', 'aiboom-video', 'aiboom-music', 'aiboom-prices', 'aiboom-connect'],
    );
  });

  it('rejects prompts containing secret tokens BEFORE quote/start and handles tokenStore.get() errors without unhandled rejections', async () => {
    const edits = [];
    const failingStore = {
      async get() {
        throw new Error('DB connection dropped');
      },
    };
    const handler = createInteractionHandler({
      applicationId: '111111111111111111',
      tokenStore: failingStore,
      webhookEditor: async ({ payload }) => edits.push(payload),
    });

    // Prompt containing secret token OR Discord webhook URL rejected immediately ephemerally
    const secretPromptRes = await handler.handleInteraction({
      id: '2501',
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      application_id: '111111111111111111',
      token: 'tok_secret_prompt',
      user: { id: '222222222222222222' },
      data: { name: 'aiboom-image', options: [{ name: 'prompt', value: 'draw mcp_0123456789abcdef0123456789abcdef' }] },
    });
    assert.equal(secretPromptRes.data.flags, EPHEMERAL_FLAG);
    assert.match(secretPromptRes.data.content, /appears to contain an API or MCP token/i);

    const webhookPromptRes = await handler.handleInteraction({
      id: '25015',
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      application_id: '111111111111111111',
      token: 'tok_webhook_prompt',
      user: { id: '222222222222222222' },
      data: {
        name: 'aiboom-image',
        options: [{ name: 'prompt', value: 'post to https://discord.com/api/webhooks/123456789012345678/AbCdEfGhIjKlMnOpQrStUvWxYz0123456789' }],
      },
    });
    assert.equal(webhookPromptRes.data.flags, EPHEMERAL_FLAG);
    assert.match(webhookPromptRes.data.content, /appears to contain an API or MCP token/i);

    // Zero DB queries start BEFORE handleInteraction() returns ACK (scheduled via setImmediate)
    let dbQueriesBeforeAck = 0;
    const orderingHandler = createInteractionHandler({
      applicationId: '111111111111111111',
      deduplicator: {
        async claim() {
          dbQueriesBeforeAck += 1;
          return true;
        },
      },
      tokenStore: failingStore,
      webhookEditor: async ({ payload }) => edits.push(payload),
    });
    const dbErrAck = await orderingHandler.handleInteraction({
      id: '2502',
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      application_id: '111111111111111111',
      token: 'tok_db_err',
      user: { id: '222222222222222222' },
      data: { name: 'aiboom-image', options: [{ name: 'prompt', value: 'sunset clouds' }] },
    });
    assert.equal(dbErrAck.type, INTERACTION_RESPONSE.DEFERRED_CHANNEL_MESSAGE);
    assert.equal(dbQueriesBeforeAck, 0, 'Zero DB queries may execute before returning Discord ACK');
    await orderingHandler.drainBackgroundJobs();
    assert.equal(dbQueriesBeforeAck, 1);
    assert.equal(edits.length, 1);
    assert.match(edits[0].content, /Could not prepare quote/i);
  });

  it('requires explicit button confirmation of valid positive quoteToken, rejects null credits, deduplicates replay, and posts public viral showcase', async () => {
    const store = new EncryptedMemoryTokenStore({ encryptionKey: 'video-test-secret-key-2026' });
    const userId = '444444444444444444';
    await store.set(userId, 'mcp_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

    const mcpCalls = [];
    const edits = [];
    const followUps = [];
    let pollCount = 0;

    const handler = createInteractionHandler({
      applicationId: '111111111111111111',
      tokenStore: store,
      pollIntervalMs: 10,
      pricesFeed: createPricesFeed({
        httpExecutor: async () => ({ statusCode: 200, headers: {}, body: FALLBACK_PRICES_SNAPSHOT }),
      }),
      createMcpClient: ({ apiToken }) =>
        new AiboomMcpClient({
          apiToken,
          sleep: async () => {},
          httpExecutor: async (req) => {
            if (req.body.method === 'initialize') {
              return { statusCode: 200, headers: {}, body: { jsonrpc: '2.0', id: req.body.id, result: { protocolVersion: '2025-03-26' } } };
            }
            if (req.body.method === 'notifications/initialized') {
              return { statusCode: 202, headers: {}, body: '' };
            }
            const { name, arguments: args } = req.body.params;
            mcpCalls.push({ name, args });
            if (name === 'quote') {
              return {
                statusCode: 200,
                headers: {},
                body: {
                  jsonrpc: '2.0',
                  id: req.body.id,
                  result: {
                    quoteToken: 'qt_signed_123',
                    modelId: args.modelId,
                    name: 'Vivix W1.2',
                    seconds: args.seconds,
                    resolution: args.resolution,
                    aspect: args.aspect,
                    refCount: args.refCount,
                    credits: 25,
                    expiresInSec: 600,
                  },
                },
              };
            }
            if (name === 'start') {
              return {
                statusCode: 200,
                headers: {},
                body: { jsonrpc: '2.0', id: req.body.id, result: { jobId: 'job_vivix_42', status: 'queued', creditsSpent: 25 } },
              };
            }
            if (name === 'status') {
              pollCount += 1;
              return {
                statusCode: 200,
                headers: {},
                body: {
                  jsonrpc: '2.0',
                  id: req.body.id,
                  result:
                    pollCount === 1
                      ? { jobId: 'job_vivix_42', status: 'running' }
                      : { jobId: 'job_vivix_42', status: 'done', resultUrl: 'https://media.getaireels.com/v/job_vivix_42.mp4' },
                },
              };
            }
            throw new Error(`Unexpected tool: ${name}`);
          },
        }),
      webhookEditor: async ({ payload }) => edits.push(payload),
      followUpSender: async ({ payload }) => followUps.push(payload),
    });

    const slashInteraction = {
      id: '3002',
      type: INTERACTION_TYPE.APPLICATION_COMMAND,
      application_id: '111111111111111111',
      token: 'tok_vid_quote',
      user: { id: userId },
      data: {
        name: 'aiboom-video',
        options: [
          { name: 'prompt', value: 'golden hour alpine lake' },
          { name: 'model', value: 'vivix_w12' },
          { name: 'seconds', value: 5 },
          { name: 'resolution', value: '720p' },
        ],
      },
    };
    const quoteAck = await handler.handleInteraction(slashInteraction);
    assert.equal(quoteAck.type, INTERACTION_RESPONSE.DEFERRED_CHANNEL_MESSAGE);
    assert.equal(quoteAck.data.flags, EPHEMERAL_FLAG);

    // Duplicate replay ignored immediately
    const dupAck = await handler.handleInteraction(slashInteraction);
    assert.match(dupAck.data.content, /Duplicate interaction/i);

    await handler.drainBackgroundJobs();
    assert.deepEqual(mcpCalls.map((c) => c.name), ['quote']);
    const confirmCustomId = edits[0].components[0].components[0].custom_id;

    // Other user CANNOT confirm someone else's quote!
    const hijackAck = await handler.handleInteraction({
      id: '3003',
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      application_id: '111111111111111111',
      token: 'tok_hijack',
      user: { id: '999999999999999999' },
      data: { custom_id: confirmCustomId },
    });
    assert.equal(hijackAck.type, INTERACTION_RESPONSE.DEFERRED_UPDATE_MESSAGE);
    await handler.drainBackgroundJobs();
    assert.equal(mcpCalls.length, 1);
    assert.equal(followUps[0].flags, EPHEMERAL_FLAG);

    // Invoking user confirms -> start -> status -> public viral showcase
    const confirmAck = await handler.handleInteraction({
      id: '3004',
      type: INTERACTION_TYPE.MESSAGE_COMPONENT,
      application_id: '111111111111111111',
      token: 'tok_confirm_ok',
      user: { id: userId },
      data: { custom_id: confirmCustomId },
    });
    assert.equal(confirmAck.type, INTERACTION_RESPONSE.DEFERRED_UPDATE_MESSAGE);
    await handler.drainBackgroundJobs();

    assert.deepEqual(mcpCalls.map((c) => c.name), ['quote', 'start', 'status', 'status']);
    const pub = followUps[1];
    assert.equal(pub.flags, undefined);
    assert.equal(pub.embeds[0].footer.text, 'Made on aiboom.ai · 25 cr MCP · Web Club $0.068 · 72 AI models (Wholesale Club)');
    assert.equal(pub.components[0].components[0].url, TRY_FREE_URL);
  });

  it('keeps embed fields <= 1024 chars, delivers <=2000 overflow as text, and attaches >2000-char signed URLs intact as aiboom-links.txt', async () => {
    const long1 = `https://media.getaireels.com/a/t1.mp3?sig=${'a'.repeat(1060)}`;
    const long2 = `https://media.getaireels.com/a/t2.mp3?sig=${'b'.repeat(1060)}`;
    const built = buildGenerationEmbed({
      kind: 'audio',
      modelName: 'Suno V6',
      modelId: 'suno-v6',
      prompt: 'synthwave',
      mediaUrls: [long1, long2],
      creditsSpent: 20,
    });
    for (const f of built.embed.fields) {
      assert.ok(f.value.length <= 1024, `Embed field exceeded 1024 chars: ${f.value.length}`);
    }
    assert.equal(built.overflowMessages.length, 2);
    assert.equal(built.overflowMessages[0].includes(long1), true);
    assert.equal(built.overflowMessages[1].includes(long2), true);
    assert.ok(built.overflowMessages.every((m) => m.length <= 2000));
    assert.equal(built.components[0].components.length, 1);
    assert.equal(lookupExactWebClubUsd(FALLBACK_PRICES_SNAPSHOT, { modelId: 'vivix_w12', seconds: 5, resolution: '720p', refCount: 1 }), 0.108);

    // Multi-asset video: 2nd 1,990-char signed URL MUST NOT be dropped — routed intact into overflowAttachments!
    const veryLong = `https://media.getaireels.com/v/vid2.mp4?sig=${'z'.repeat(1946)}`;
    assert.equal(veryLong.length, 1990);
    const builtMulti = buildGenerationEmbed({
      kind: 'video',
      modelName: 'Vivix W1.2',
      modelId: 'vivix_w12',
      prompt: 'sunset',
      mediaUrls: ['https://media.getaireels.com/v/vid1.mp4', veryLong],
      creditsSpent: 25,
    });
    assert.equal(builtMulti.overflowMessages.length, 0);
    assert.equal(builtMulti.overflowAttachments.length, 1);
    assert.equal(builtMulti.overflowAttachments[0].url, veryLong);

    // MCP Streamable HTTP: SSE batch id matching, foreign-id rejection, and 404 session-expiry re-init
    const seenSessionHeaders = [];
    let initCount = 0;
    let expireOnce = true;
    const sseClient = new AiboomMcpClient({
      apiToken: 'mcp_11112222333344445555666677778888',
      httpExecutor: async (req) => {
        seenSessionHeaders.push(req.headers['Mcp-Session-Id'] || null);
        if (req.body.method === 'initialize') {
          initCount += 1;
          return {
            statusCode: 200,
            headers: { 'mcp-session-id': `sess_discord_${initCount}`, 'content-type': 'application/json' },
            body: { jsonrpc: '2.0', id: req.body.id, result: { protocolVersion: '2025-03-26' } },
          };
        }
        if (req.body.method === 'notifications/initialized') {
          return { statusCode: 202, headers: {}, body: '' };
        }
        if (expireOnce) {
          expireOnce = false;
          return { statusCode: 404, headers: {}, body: { error: 'session expired' } };
        }
        return {
          statusCode: 200,
          headers: { 'content-type': 'text/event-stream' },
          body: `event: message\ndata: [{"jsonrpc":"2.0","id":99999,"result":{"wrong":true}},{"jsonrpc":"2.0","id":${req.body.id},"result":{"structuredContent":{"models":[{"id":"vivix_w12"}]}}}]\n\n`,
        };
      },
    });
    const cat = await sseClient.catalog();
    assert.equal(cat.models[0].id, 'vivix_w12');
    assert.equal(initCount, 2);
    assert.deepEqual(seenSessionHeaders, [null, 'sess_discord_1', 'sess_discord_1', null, 'sess_discord_2', 'sess_discord_2']);

    // Foreign JSON-RPC id MUST be rejected!
    const foreignIdClient = new AiboomMcpClient({
      apiToken: 'mcp_11112222333344445555666677778888',
      skipInitialize: true,
      httpExecutor: async () => ({
        statusCode: 200,
        headers: { 'content-type': 'application/json' },
        body: { jsonrpc: '2.0', id: 777, result: { structuredContent: { models: [] } } },
      }),
    });
    await assert.rejects(() => foreignIdClient.catalog(), /mismatched JSON-RPC response id/i);
  });

  it('HTTP server rejects unsigned interactions with 401 and answers signed PING with PONG', async () => {
    const { rawPubHex, privateKey } = makeEd25519Pair();
    const now = 1765830100;
    const handler = createInteractionHandler({ applicationId: '111111111111111111' });
    const server = createBotServer({ publicKeyHex: rawPubHex, interactionHandler: handler, nowSec: () => now });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();

    try {
      const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
      assert.equal(healthRes.status, 200);

      const unauthRes = await fetch(`http://127.0.0.1:${port}/interactions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 1 }),
      });
      assert.equal(unauthRes.status, 401);

      const pingBody = JSON.stringify({ type: INTERACTION_TYPE.PING });
      const sig = signDiscordRequest(privateKey, now, pingBody);
      const pingRes = await fetch(`http://127.0.0.1:${port}/interactions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Signature-Ed25519': sig,
          'X-Signature-Timestamp': String(now),
        },
        body: pingBody,
      });
      assert.equal(pingRes.status, 200);
      assert.deepEqual(await pingRes.json(), { type: INTERACTION_RESPONSE.PONG });
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it('registers commands via Discord REST API v10 cleanly', async () => {
    const res = await registerDiscordCommands({
      applicationId: '111111111111111111',
      botToken: 'test_discord_bot_token_value',
      fetchImpl: async (url, init) => {
        assert.equal(url, 'https://discord.com/api/v10/applications/111111111111111111/commands');
        assert.equal(init.method, 'PUT');
        const body = JSON.parse(init.body);
        assert.equal(body.length, 5);
        return { ok: true, status: 200, text: async () => JSON.stringify(body) };
      },
    });
    assert.equal(res.count, 5);
  });
});

// Regression (Codex review PR #1): catalog counts must never fall back to the stale 59-model catalog.
import test2 from 'node:test';
import assert2 from 'node:assert/strict';
import * as cmds from '../src/commands.js';

test2('catalog counts default to live 72-model catalog when counts are missing or empty', () => {
  assert2.deepEqual(cmds.resolveCatalogCounts(undefined), { counts: cmds.DEFAULT_CATALOG_COUNTS, total: 72 });
  assert2.equal(cmds.resolveCatalogCounts({}).total, 72);
  assert2.equal(cmds.resolveCatalogCounts({ video: 0, photo: 0, audioTools: 0 }).total, 72);
  assert2.equal(cmds.resolveCatalogCounts({ video: 41, photo: 30, audioTools: 3 }).total, 74);
});

test2('/aiboom-prices menu, embed and slash descriptions show current counts and no stale 59/27 or off-retail claim', () => {
  const prices = cmds.DISCORD_COMMANDS.find((c) => c.name === 'aiboom-prices');
  const labels = prices.options[0].choices.map((c) => c.name).join(' | ');
  assert2.match(labels, /Video Models \(40 live\)/);
  assert2.match(labels, /Image Models \(29 live\)/);
  for (const c of cmds.DISCORD_COMMANDS) assert2.ok(c.description.length <= 100, `${c.name} description > 100 chars`);
  const embedJson = JSON.stringify(cmds.buildPricesEmbed({}, 'all'));
  assert2.match(embedJson, /72 models/);
  assert2.match(embedJson, /40 on aiboom\.ai/);
  assert2.match(embedJson, /29 on aiboom\.ai/);
  assert2.doesNotMatch(embedJson, /59 models|off retail/);
});
