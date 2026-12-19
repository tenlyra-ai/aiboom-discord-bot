import { createPublicKey, randomBytes, verify as cryptoVerify } from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import {
  buildConfirmComponents,
  buildGenerationEmbed,
  buildPricesEmbed,
  buildViralActionRow,
  buildViralFooter,
  escapeDiscordText,
  IMAGE_MODELS,
  MCP_SETUP_URL,
  optionMap,
  VIDEO_MODELS,
} from './commands.js';
import {
  AiboomApiError,
  AiboomMcpClient,
  containsSecretPattern,
  createPricesFeed,
  DEFAULT_MCP_URL,
  DEFAULT_PRICES_URL,
  formatUsd,
  isValidPositiveCredits,
  lookupExactWebClubUsd,
  sanitizeSecret,
  validateHttpsUrl,
  validateTokenFormat,
} from './mcpClient.js';
import {
  EncryptedMemoryTokenStore,
  MemoryInteractionDeduplicator,
  MemoryPendingQuoteStore,
} from './tokenStore.js';

export const EPHEMERAL_FLAG = 64;
export const INTERACTION_TYPE = Object.freeze({
  PING: 1,
  APPLICATION_COMMAND: 2,
  MESSAGE_COMPONENT: 3,
});
export const INTERACTION_RESPONSE = Object.freeze({
  PONG: 1,
  CHANNEL_MESSAGE: 4,
  DEFERRED_CHANNEL_MESSAGE: 5,
  DEFERRED_UPDATE_MESSAGE: 6,
  UPDATE_MESSAGE: 7,
});

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const DISCORD_API_BASE = 'https://discord.com/api/v10';
const MAX_BODY_BYTES = 64 * 1024;
const PENDING_QUOTE_TTL_MS = 10 * 60_000;
const ALLOWED_IMAGE_IDS = new Set(IMAGE_MODELS.map((m) => m.value));
const ALLOWED_VIDEO_IDS = new Set(VIDEO_MODELS.map((m) => m.value));
const IMAGE_LABELS = new Map(IMAGE_MODELS.map((m) => [m.value, m.label]));
const VIDEO_META = new Map(VIDEO_MODELS.map((m) => [m.value, m]));

export function verifyDiscordSignature({
  publicKeyHex,
  signatureHex,
  timestamp,
  rawBody,
  nowSec = Math.floor(Date.now() / 1000),
  maxSkewSec = 300,
}) {
  if (!publicKeyHex || !/^[0-9a-fA-F]{64}$/.test(String(publicKeyHex))) return false;
  if (!signatureHex || !/^[0-9a-fA-F]{128}$/.test(String(signatureHex))) return false;
  if (!timestamp || !/^\d{9,12}$/.test(String(timestamp))) return false;

  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > maxSkewSec) {
    return false;
  }

  try {
    const pubDer = Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKeyHex, 'hex')]);
    const keyObj = createPublicKey({ key: pubDer, format: 'der', type: 'spki' });
    const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8');
    const message = Buffer.concat([Buffer.from(String(timestamp), 'utf8'), bodyBuf]);
    const sigBuf = Buffer.from(signatureHex, 'hex');
    return cryptoVerify(null, message, keyObj, sigBuf);
  } catch {
    return false;
  }
}

export function extractDiscordUserId(interaction) {
  return String(interaction?.member?.user?.id || interaction?.user?.id || '').trim();
}

function assertDiscordWebhookIds(applicationId, interactionToken) {
  const appId = String(applicationId ?? '').trim();
  const tok = String(interactionToken ?? '').trim();
  if (!/^\d{15,22}$/.test(appId)) throw new Error('Invalid Discord applicationId.');
  if (!tok || !/^[A-Za-z0-9._-]{10,400}$/.test(tok)) throw new Error('Invalid Discord interaction token.');
  return { appId, tok };
}

export async function editOriginalInteractionResponse({
  applicationId,
  interactionToken,
  payload,
  fetchImpl = globalThis.fetch,
}) {
  const { appId, tok } = assertDiscordWebhookIds(applicationId, interactionToken);
  const url = `${DISCORD_API_BASE}/webhooks/${appId}/${tok}/messages/@original`;
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'aiboom-discord-bot/1.0.0 (+https://aiboom.ai)',
      },
      body: JSON.stringify({
        allowed_mentions: { parse: [] },
        ...payload,
      }),
    });
  } catch {
    throw new Error('Discord webhook PATCH network failure');
  }
  if (!res.ok) throw new Error(`Discord webhook PATCH failed (HTTP ${res.status})`);
}

export async function sendFollowUpMessage({
  applicationId,
  interactionToken,
  payload,
  files = null,
  fetchImpl = globalThis.fetch,
}) {
  const { appId, tok } = assertDiscordWebhookIds(applicationId, interactionToken);
  const url = `${DISCORD_API_BASE}/webhooks/${appId}/${tok}`;
  const jsonPayload = {
    allowed_mentions: { parse: [] },
    ...payload,
  };
  let headers;
  let body;
  if (Array.isArray(files) && files.length > 0) {
    const form = new FormData();
    form.append('payload_json', JSON.stringify(jsonPayload));
    files.forEach((f, idx) => {
      form.append(
        `files[${idx}]`,
        new Blob([String(f.content ?? '')], { type: f.contentType || 'text/plain; charset=utf-8' }),
        f.name || `aiboom-links-${idx + 1}.txt`,
      );
    });
    headers = { 'User-Agent': 'aiboom-discord-bot/1.0.0 (+https://aiboom.ai)' };
    body = form;
  } else {
    headers = {
      'Content-Type': 'application/json',
      'User-Agent': 'aiboom-discord-bot/1.0.0 (+https://aiboom.ai)',
    };
    body = JSON.stringify(jsonPayload);
  }

  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers,
      body,
    });
  } catch {
    throw new Error('Discord webhook follow-up POST network failure');
  }
  if (!res.ok) throw new Error(`Discord webhook follow-up POST failed (HTTP ${res.status})`);
}

function ephemeralMessage(content, extra = {}) {
  return {
    type: INTERACTION_RESPONSE.CHANNEL_MESSAGE,
    data: {
      flags: EPHEMERAL_FLAG,
      allowed_mentions: { parse: [] },
      content,
      ...extra,
    },
  };
}

function publicMessage(data) {
  return {
    type: INTERACTION_RESPONSE.CHANNEL_MESSAGE,
    data: {
      allowed_mentions: { parse: [] },
      ...data,
    },
  };
}

/**
 * Core Discord interaction router:
 * - Zero async DB/network I/O BEFORE returning initial ACK (always <5ms to honor Discord's 3s ACK rule)
 * - Fast in-memory dedup + async Postgres dedup inside deferred task
 * - Strictly ephemeral /aiboom-connect with monotonic snowflake ordering on BOTH connect and disconnect
 * - Explicit two-step quote -> user button confirm -> start -> public showcase with fallback plain-text delivery
 */
export function createInteractionHandler({
  applicationId,
  tokenStore = new EncryptedMemoryTokenStore(),
  deduplicator = new MemoryInteractionDeduplicator(),
  pendingQuoteStore = new MemoryPendingQuoteStore(),
  mcpUrl = DEFAULT_MCP_URL,
  pricesUrl = DEFAULT_PRICES_URL,
  maxConcurrentPerUser = 2,
  pollIntervalMs = 3000,
  jobTimeoutMs = 300_000,
  now = () => Date.now(),
  createMcpClient = ({ apiToken }) => new AiboomMcpClient({ apiToken, mcpUrl }),
  pricesFeed = createPricesFeed({ pricesUrl, now }),
  webhookEditor = editOriginalInteractionResponse,
  followUpSender = sendFollowUpMessage,
  logger = console,
} = {}) {
  const activeJobsByUser = new Map();
  const fastLocalDedup = new Map(); // id -> expiresAt (instant sync check before async DB dedup)
  const pendingPromises = new Set();

  /**
   * Schedule background task STRICTLY AFTER the current turn / HTTP ACK flush via setImmediate,
   * guaranteeing ZERO DB queries or network calls ever start before Discord receives our ACK!
   */
  function scheduleBackground(fn) {
    let resolveDone;
    const donePromise = new Promise((resolve) => {
      resolveDone = resolve;
    });
    pendingPromises.add(donePromise);
    setImmediate(async () => {
      try {
        await fn();
      } catch (err) {
        logger.error('[aiboom-discord-bot] background task error:', sanitizeSecret(err?.message || 'unknown_error'));
      } finally {
        pendingPromises.delete(donePromise);
        resolveDone();
      }
    });
  }

  function claimLocalFast(interactionId) {
    const id = String(interactionId ?? '').trim();
    if (!id) return true;
    const t = now();
    const exp = fastLocalDedup.get(id);
    if (exp !== undefined && exp > t) return false;
    if (fastLocalDedup.size >= 20_000) {
      for (const [k, v] of fastLocalDedup.entries()) if (v <= t) fastLocalDedup.delete(k);
    }
    if (fastLocalDedup.size >= 20_000) return false;
    fastLocalDedup.set(id, t + 10 * 60_000);
    return true;
  }

  async function claimPersistentDedup(interaction) {
    if (!interaction?.id) return true;
    return deduplicator.claim(interaction.id, now());
  }

  async function safeEditOriginal(interaction, payload) {
    const appId = interaction.application_id || applicationId;
    try {
      await webhookEditor({ applicationId: appId, interactionToken: interaction.token, payload });
      return true;
    } catch (err) {
      logger.error('[aiboom-discord-bot] webhook edit failed:', sanitizeSecret(err?.message || 'unknown_error', interaction.token));
      return false;
    }
  }

  async function safeSendFollowUp(interaction, payload, fallbackItems = null, files = null) {
    const appId = interaction.application_id || applicationId;
    try {
      await followUpSender({ applicationId: appId, interactionToken: interaction.token, payload, ...(files ? { files } : {}) });
      return 'sent';
    } catch (err) {
      logger.error('[aiboom-discord-bot] follow-up send failed:', sanitizeSecret(err?.message || 'unknown_error', interaction.token));
      if (Array.isArray(fallbackItems) && fallbackItems.length > 0) {
        let allSent = true;
        for (const item of fallbackItems) {
          const itemPayload = typeof item === 'string'
            ? { content: item, components: buildViralActionRow() }
            : { ...(item.payload || {}), components: item.payload?.components || buildViralActionRow() };
          const itemFiles = typeof item === 'object' && item?.files ? item.files : null;
          try {
            await followUpSender({
              applicationId: appId,
              interactionToken: interaction.token,
              payload: itemPayload,
              ...(itemFiles ? { files: itemFiles } : {}),
            });
          } catch (err2) {
            allSent = false;
            logger.error('[aiboom-discord-bot] fallback follow-up failed:', sanitizeSecret(err2?.message || 'unknown_error', interaction.token));
          }
        }
        return allSent ? 'fallback' : 'failed';
      }
      return 'failed';
    }
  }

  function opSeqOf(interaction) {
    const rawId = String(interaction?.id ?? '').trim();
    return /^\d{1,22}$/.test(rawId) ? BigInt(rawId) : null;
  }

  function handleConnect(interaction, userId, opts) {
    const opSeq = opSeqOf(interaction);

    if (opts.disconnect === true) {
      scheduleBackground(async () => {
        try {
          if (!(await claimPersistentDedup(interaction))) return;
          const res = await tokenStore.delete(userId, { opSeq });
          const applied = typeof res === 'object' ? res.applied : true;
          const hadToken = typeof res === 'object' ? res.hadToken : Boolean(res);
          await safeEditOriginal(interaction, {
            content: !applied
              ? 'A newer `/aiboom-connect` action already updated your account. Run `/aiboom-connect disconnect:true` again if you still wish to unlink.'
              : hadToken
                ? 'Your aiboom MCP token has been permanently deleted from this bot. You can reconnect anytime with `/aiboom-connect`.'
                : 'No aiboom MCP token was stored for your Discord account.',
          });
        } catch (err) {
          await safeEditOriginal(interaction, {
            content: `Could not update token store: ${sanitizeSecret(err?.message || 'storage_error')}`,
          });
        }
      });
      return {
        type: INTERACTION_RESPONSE.DEFERRED_CHANNEL_MESSAGE,
        data: { flags: EPHEMERAL_FLAG },
      };
    }

    const rawToken = typeof opts.token === 'string' ? opts.token.trim() : '';
    if (!rawToken) {
      scheduleBackground(async () => {
        try {
          if (!(await claimPersistentDedup(interaction))) return;
          const meta = await tokenStore.getMeta(userId);
          const statusText = meta.connected
            ? `Your Discord account is **connected** to aiboom (updated ${meta.updatedAt}). Run \`/aiboom-connect disconnect:true\` to unlink, or pass a new \`token\` to rotate.`
            : 'Your Discord account is **not connected** yet.\n\n1. Open **aiboom.ai** (45 one-time starter credits) -> **MCP tab** -> create a personal token (`Read + Generate`).\n2. Run `/aiboom-connect token:<your_token>` here or in DM.\n3. Your token is **encrypted with AES-256-GCM**, never logged, and every `/aiboom-connect` reply is strictly **ephemeral (visible only to you)**.';
          await safeEditOriginal(interaction, {
            content: statusText,
            components: buildViralActionRow({
              extraButtons: [{ type: 2, style: 5, label: 'Get Personal MCP Token', url: MCP_SETUP_URL }],
            }),
          });
        } catch (err) {
          await safeEditOriginal(interaction, {
            content: `Could not check connection status: ${sanitizeSecret(err?.message || 'storage_error')}`,
          });
        }
      });
      return {
        type: INTERACTION_RESPONSE.DEFERRED_CHANNEL_MESSAGE,
        data: { flags: EPHEMERAL_FLAG },
      };
    }

    let cleanToken;
    try {
      cleanToken = validateTokenFormat(rawToken);
    } catch (err) {
      return ephemeralMessage(sanitizeSecret(err.message, rawToken));
    }

    scheduleBackground(async () => {
      try {
        if (!(await claimPersistentDedup(interaction))) return;
        const client = createMcpClient({ apiToken: cleanToken });
        await client.catalog();
        const saved = await tokenStore.set(userId, cleanToken, { opSeq });
        await safeEditOriginal(interaction, {
          content: saved
            ? 'Connected! Your personal aiboom MCP token was verified and saved with AES-256-GCM encryption.\nTry `/aiboom-image`, `/aiboom-video`, or `/aiboom-music`. To remove your token anytime, run `/aiboom-connect disconnect:true`.'
            : 'Token verified, but a newer `/aiboom-connect` or disconnect action superseded this request. No older token was restored.',
          components: buildViralActionRow(),
        });
      } catch (err) {
        const safeErr = sanitizeSecret(err?.message || 'Token verification failed.', cleanToken);
        await safeEditOriginal(interaction, {
          content: `Could not verify your aiboom token: ${safeErr}\nNo token was saved. Make sure you copied a valid personal MCP token from aiboom.ai (MCP tab).`,
          components: buildViralActionRow({
            extraButtons: [{ type: 2, style: 5, label: 'Open aiboom MCP Tab', url: MCP_SETUP_URL }],
          }),
        });
      }
    });
    return {
      type: INTERACTION_RESPONSE.DEFERRED_CHANNEL_MESSAGE,
      data: { flags: EPHEMERAL_FLAG },
    };
  }

  function handlePrices(interaction, opts) {
    const category = ['all', 'video', 'image', 'audio'].includes(opts.category) ? opts.category : 'all';
    const warm = typeof pricesFeed.getCached === 'function' ? pricesFeed.getCached() : null;
    if (warm) {
      const { embed, components } = buildPricesEmbed(warm.data, category, { isFallback: warm.isFallback });
      return publicMessage({ embeds: [embed], components });
    }

    scheduleBackground(async () => {
      if (!(await claimPersistentDedup(interaction))) return;
      const { data, isFallback } = await pricesFeed.getPrices();
      const { embed, components } = buildPricesEmbed(data, category, { isFallback });
      await safeEditOriginal(interaction, { embeds: [embed], components });
    });
    return { type: INTERACTION_RESPONSE.DEFERRED_CHANNEL_MESSAGE };
  }

  function handleQuoteStep(interaction, userId, { kind, modelId, modelName, prompt, seconds, aspect, resolution, imageUrls = [], maxPrompt = 2500 }) {
    const cleanPrompt = String(prompt ?? '').trim();
    if (!cleanPrompt || [...cleanPrompt].length > maxPrompt) {
      return ephemeralMessage(`Prompt is required and must be at most ${maxPrompt} characters.`);
    }
    // Block accidentally pasted API/MCP tokens BEFORE storing in pendingQuotes or forwarding to any AI provider!
    if (containsSecretPattern(cleanPrompt)) {
      return ephemeralMessage(
        'Your prompt appears to contain an API or MCP token. Generation was cancelled for your safety — never paste tokens into prompts; use `/aiboom-connect` instead.',
      );
    }

    let validatedImages = [];
    if (imageUrls.length > 0) {
      try {
        validatedImages = imageUrls.map((u) => validateHttpsUrl(u));
      } catch (err) {
        return ephemeralMessage(`Invalid reference image URL: ${sanitizeSecret(err.message)}`);
      }
    }

    scheduleBackground(async () => {
      let userToken = null;
      try {
        if (!(await claimPersistentDedup(interaction))) return;
          userToken = await tokenStore.get(userId);
          if (!userToken) {
            await safeEditOriginal(interaction, {
              content:
                'Connect your personal aiboom account first so generations use your own balance (45 one-time starter credits after verified sign-in).\nRun `/aiboom-connect` — replies are private and visible only to you.',
              components: buildViralActionRow({
                extraButtons: [{ type: 2, style: 5, label: 'Get MCP Token', url: MCP_SETUP_URL }],
              }),
            });
            return;
          }

          const currentActive = activeJobsByUser.get(userId) || 0;
          if (currentActive >= maxConcurrentPerUser) {
            await safeEditOriginal(interaction, {
              content: `You already have ${currentActive} active generation(s) running. Wait for one to finish before requesting a new quote.`,
            });
            return;
          }

          const client = createMcpClient({ apiToken: userToken });
          const [quoted, priceRes] = await Promise.all([
            client.quote({ modelId, seconds, aspect, resolution, refCount: validatedImages.length }),
            pricesFeed.getPrices(),
          ]);

          if (!quoted.quoteToken || !isValidPositiveCredits(quoted.credits)) {
            throw new AiboomApiError('aiboom MCP quote returned an invalid credit amount or missing quoteToken.', {
              code: 'bad_response',
            });
          }

          const pendingId = randomBytes(12).toString('hex');
          const effectiveSeconds = quoted.seconds ?? seconds;
          const effectiveRes = quoted.resolution ?? resolution;
          const effectiveAspect = quoted.aspect ?? aspect;
          const webClubUsd = priceRes.isFallback
            ? null
            : lookupExactWebClubUsd(priceRes.data, {
                modelId,
                seconds: effectiveSeconds,
                resolution: effectiveRes,
                refCount: validatedImages.length,
              });
          const counts = priceRes.data?.counts || { video: 29, photo: 27, audioTools: 3 };
          const modelCount = Number(counts.video || 0) + Number(counts.photo || 0) + Number(counts.audioTools || 0) || 72;

          await pendingQuoteStore.save(pendingId, {
            pendingId,
            userId,
            kind,
            modelId,
            modelName: quoted.name || modelName,
            prompt: cleanPrompt,
            seconds: effectiveSeconds,
            resolution: effectiveRes,
            aspect: effectiveAspect,
            imageUrls: validatedImages,
            quoteToken: quoted.quoteToken,
            credits: quoted.credits,
            webClubUsd,
            modelCount,
            expiresAt: now() + Math.min(PENDING_QUOTE_TTL_MS, Number(quoted.expiresInSec || 600) * 1000),
          });

          const specLine = [effectiveSeconds ? `${effectiveSeconds}s` : null, effectiveRes, effectiveAspect]
            .filter(Boolean)
            .join(' · ');
          const clubRef = webClubUsd !== null ? ` *(Web Club ref: ${formatUsd(webClubUsd)})*` : '';
          await safeEditOriginal(interaction, {
            content:
              `**Confirm aiboom Generation (No credits spent yet)**\n` +
              `• **Model:** ${escapeDiscordText(quoted.name || modelName, 80)}${specLine ? ` (${specLine})` : ''}\n` +
              `• **Exact MCP Quote:** **${quoted.credits} credits**${clubRef}\n` +
              `• **Prompt:** ${escapeDiscordText(cleanPrompt, 180)}\n\n` +
              `Click **Confirm & Generate** within 10 minutes to spend **${quoted.credits} credits** and post the result to this channel.`,
            components: buildConfirmComponents(pendingId, quoted.credits),
          });
        } catch (err) {
          const safeErr = sanitizeSecret(err?.message || 'Quote failed.', userToken);
          await safeEditOriginal(interaction, {
            content: `Could not prepare quote: ${safeErr}`,
            components: buildViralActionRow(),
          });
        }
    });

    return {
      type: INTERACTION_RESPONSE.DEFERRED_CHANNEL_MESSAGE,
      data: { flags: EPHEMERAL_FLAG },
    };
  }

  /**
   * Step 2: Immediately ACK button interaction (<5ms) via DEFERRED_UPDATE_MESSAGE (type 6),
   * then run atomic DB dedup + atomic quote consumption + generation after ACK flush via setImmediate.
   */
  function handleComponent(interaction, userId) {
    const customId = String(interaction?.data?.custom_id || '');
    const m = /^aiboom_(confirm|cancel):([0-9a-f]{24})$/.exec(customId);
    if (!m) {
      return ephemeralMessage('Unknown or expired action button.');
    }
    const [, action, pendingId] = m;

    scheduleBackground(async () => {
      let incremented = false;
      let userToken = null;
      try {
        if (!(await claimPersistentDedup(interaction))) return;
          const consumed = await pendingQuoteStore.consume(pendingId, userId, now());
          if (consumed.status === 'forbidden') {
            await safeSendFollowUp(interaction, {
              flags: EPHEMERAL_FLAG,
              content: 'Only the user who requested this quote can confirm or cancel it.',
            });
            return;
          }
          if (consumed.status !== 'ok') {
            await safeEditOriginal(interaction, {
              content: 'This quote has expired or was already used. Run the slash command again for a fresh quote.',
              components: [],
            });
            return;
          }

          const pending = consumed.entry;
          if (action === 'cancel') {
            await safeEditOriginal(interaction, {
              content: 'Cancelled. Zero credits were spent.',
              components: [],
            });
            return;
          }

          const currentActive = activeJobsByUser.get(userId) || 0;
          if (currentActive >= maxConcurrentPerUser) {
            await safeEditOriginal(interaction, {
              content: `You already have ${currentActive} active generation(s) running. Wait for one to finish and request a new quote.`,
              components: [],
            });
            return;
          }

          activeJobsByUser.set(userId, currentActive + 1);
          incremented = true;

          await safeEditOriginal(interaction, {
            content: `Confirmed **${pending.credits} credits** for **${escapeDiscordText(pending.modelName, 80)}**. Rendering now — the finished result will post in this channel shortly.`,
            components: [],
          });

          userToken = await tokenStore.get(userId);
          if (!userToken) {
            await safeSendFollowUp(interaction, {
              flags: EPHEMERAL_FLAG,
              content: 'Your aiboom token was disconnected before generation started. Zero credits were spent.',
            });
            return;
          }

          const client = createMcpClient({ apiToken: userToken });
          const genOut = await client.executeConfirmedQuote({
            quoteToken: pending.quoteToken,
            prompt: pending.prompt,
            imageUrls: pending.imageUrls,
            pollIntervalMs,
            timeoutMs: jobTimeoutMs,
          });

          const creditsSpent = genOut.start?.creditsSpent ?? pending.credits;
          const built = buildGenerationEmbed({
            kind: pending.kind,
            modelName: pending.modelName,
            modelId: pending.modelId,
            prompt: pending.prompt,
            mediaUrls: genOut.result?.mediaUrls || [],
            webClubUsd: pending.webClubUsd,
            creditsSpent,
            jobId: genOut.jobId,
            seconds: pending.seconds,
            resolution: pending.resolution,
            aspect: pending.aspect,
            modelCount: pending.modelCount,
          });

          const footerLine = buildViralFooter({ creditsSpent, webClubUsd: pending.webClubUsd, modelCount: pending.modelCount });
          const fallbackItems = (genOut.result?.mediaUrls || []).map((u, i) => {
            const textMsg = `${pending.modelName} Ready (${creditsSpent} cr MCP) — Asset ${i + 1}:\n${u}\n${footerLine}`;
            if (textMsg.length <= 2000) {
              return { payload: { content: textMsg } };
            }
            return {
              payload: {
                content: `${pending.modelName} Ready (${creditsSpent} cr MCP) — Asset ${i + 1} signed URL attached below.\n${footerLine}`.slice(0, 2000),
              },
              files: [{ name: `aiboom-asset-${i + 1}.txt`, content: `${u}\n`, contentType: 'text/plain; charset=utf-8' }],
            };
          });

          const sentMode = await safeSendFollowUp(
            interaction,
            {
              content: built.content,
              embeds: [built.embed],
              components: built.components,
            },
            fallbackItems,
          );
          // Deliver every overflow long signed URL intact (text <= 2000 chars or aiboom-links.txt attachment; skip if fallbackItems already sent them)
          let deliveryFailed = sentMode === 'failed';
          if (sentMode === 'sent') {
            for (const overflowMsg of built.overflowMessages || []) {
              const mode = await safeSendFollowUp(interaction, { content: overflowMsg });
              if (mode === 'failed') deliveryFailed = true;
            }
            if ((built.overflowAttachments || []).length > 0) {
              const linkFileBody = built.overflowAttachments.map((a) => `${a.label}\n${a.url}`).join('\n\n') + '\n';
              const attMode = await safeSendFollowUp(
                interaction,
                { content: `Full signed media link(s) for job \`${genOut.jobId}\` (attached intact — exceeds Discord 2,000-char text limit):` },
                null,
                [{ name: 'aiboom-links.txt', content: linkFileBody, contentType: 'text/plain; charset=utf-8' }],
              );
              if (attMode === 'failed') deliveryFailed = true;
            }
          }
          if (deliveryFailed) {
            await safeSendFollowUp(interaction, {
              flags: EPHEMERAL_FLAG,
              content: `Your generation succeeded (${creditsSpent} cr MCP · job \`${genOut.jobId}\`), but Discord rejected delivering one or more signed download links. View your finished output anytime in your aiboom.ai history.`,
              components: buildViralActionRow(),
            });
          }
        } catch (err) {
          const safeErr = sanitizeSecret(err?.message || 'Generation failed.', userToken);
          const hint =
            err instanceof AiboomApiError && err.statusCode === 401
              ? ' Run `/aiboom-connect` to update your personal MCP token.'
              : '';
          await safeSendFollowUp(interaction, {
            flags: EPHEMERAL_FLAG,
            content: `Generation failed: ${safeErr}${hint}`,
            components: buildViralActionRow(),
          });
        } finally {
          if (incremented) {
            const nowCount = (activeJobsByUser.get(userId) || 1) - 1;
            if (nowCount <= 0) activeJobsByUser.delete(userId);
            else activeJobsByUser.set(userId, nowCount);
          }
        }
    });

    return { type: INTERACTION_RESPONSE.DEFERRED_UPDATE_MESSAGE };
  }

  async function handleInteraction(interaction) {
    if (!interaction || typeof interaction !== 'object') {
      return ephemeralMessage('Invalid interaction payload.');
    }
    if (interaction.type === INTERACTION_TYPE.PING) {
      return { type: INTERACTION_RESPONSE.PONG };
    }

    // Fast synchronous local dedup (<0.1ms); async Postgres dedup runs inside deferred task so 3s ACK is NEVER blocked!
    if (interaction.id && !claimLocalFast(interaction.id)) {
      return ephemeralMessage('Duplicate interaction ignored.');
    }

    const userId = extractDiscordUserId(interaction);

    if (interaction.type === INTERACTION_TYPE.MESSAGE_COMPONENT) {
      if (!userId || !/^\d{15,22}$/.test(userId)) {
        return ephemeralMessage('Could not determine your Discord user ID.');
      }
      return handleComponent(interaction, userId);
    }

    if (interaction.type !== INTERACTION_TYPE.APPLICATION_COMMAND) {
      return ephemeralMessage('Unsupported Discord interaction type.');
    }

    const commandName = String(interaction.data?.name || '').trim();
    const opts = optionMap(interaction);

    if (commandName === 'aiboom-prices') {
      return handlePrices(interaction, opts);
    }

    if (!userId || !/^\d{15,22}$/.test(userId)) {
      return ephemeralMessage('Could not determine your Discord user ID.');
    }

    if (commandName === 'aiboom-connect') {
      return handleConnect(interaction, userId, opts);
    }

    if (commandName === 'aiboom-image') {
      const modelId = ALLOWED_IMAGE_IDS.has(opts.model) ? opts.model : 'nano_banana_3';
      const aspect = ['1:1', '9:16', '16:9', '3:4', '4:5'].includes(opts.aspect) ? opts.aspect : '1:1';
      return handleQuoteStep(interaction, userId, {
        kind: 'image',
        modelId,
        modelName: IMAGE_LABELS.get(modelId) || modelId,
        prompt: opts.prompt,
        aspect,
      });
    }

    if (commandName === 'aiboom-video') {
      const modelId = ALLOWED_VIDEO_IDS.has(opts.model) ? opts.model : 'vivix_w12';
      const meta = VIDEO_META.get(modelId);
      const seconds = Number.isInteger(opts.seconds) ? opts.seconds : meta.defaultSeconds;
      if (seconds < meta.minSeconds || seconds > meta.maxSeconds) {
        return ephemeralMessage(
          `${meta.label} supports durations between ${meta.minSeconds}s and ${meta.maxSeconds}s (received ${seconds}s).`,
        );
      }
      const resolution = opts.resolution ? String(opts.resolution) : meta.defaultResolution;
      if (!meta.resolutions.includes(resolution)) {
        return ephemeralMessage(
          `${meta.label} supports resolutions: ${meta.resolutions.join(', ')} (received ${resolution}).`,
        );
      }
      const aspect = ['16:9', '9:16', '1:1', '4:3', '3:4'].includes(opts.aspect) ? opts.aspect : '16:9';
      const imageUrls = typeof opts.image_url === 'string' && opts.image_url.trim() ? [opts.image_url.trim()] : [];

      return handleQuoteStep(interaction, userId, {
        kind: 'video',
        modelId,
        modelName: meta.label,
        prompt: opts.prompt,
        seconds,
        aspect,
        resolution,
        imageUrls,
        maxPrompt: meta.maxPrompt,
      });
    }

    if (commandName === 'aiboom-music') {
      return handleQuoteStep(interaction, userId, {
        kind: 'audio',
        modelId: 'suno-v6',
        modelName: 'Suno V6',
        prompt: opts.prompt,
      });
    }

    return ephemeralMessage(`Unknown command: ${commandName}`);
  }

  return {
    handleInteraction,
    async drainBackgroundJobs() {
      await Promise.allSettled([...pendingPromises]);
    },
  };
}

function readLimitedBody(req, limitBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > limitBytes) {
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export function createBotServer({
  publicKeyHex,
  interactionHandler,
  nowSec = () => Math.floor(Date.now() / 1000),
} = {}) {
  if (!publicKeyHex || !/^[0-9a-fA-F]{64}$/.test(String(publicKeyHex))) {
    throw new Error('DISCORD_PUBLIC_KEY must be a 64-character hex Ed25519 public key.');
  }

  return http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && urlPath === '/health') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify({ ok: true, service: 'aiboom-discord-bot' }));
      return;
    }

    if (req.method !== 'POST' || urlPath !== '/interactions') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Not found' }));
      return;
    }

    let rawBody;
    try {
      rawBody = await readLimitedBody(req, MAX_BODY_BYTES);
    } catch (err) {
      const code = err?.statusCode === 413 ? 413 : 400;
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: code === 413 ? 'Payload too large' : 'Bad request' }));
      return;
    }

    const signatureHex = req.headers['x-signature-ed25519'];
    const timestamp = req.headers['x-signature-timestamp'];
    const valid = verifyDiscordSignature({
      publicKeyHex,
      signatureHex,
      timestamp,
      rawBody,
      nowSec: nowSec(),
    });
    if (!valid) {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid request signature' }));
      return;
    }

    let interaction;
    try {
      interaction = JSON.parse(rawBody.toString('utf8'));
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Invalid JSON body' }));
      return;
    }

    try {
      const responsePayload = await interactionHandler.handleInteraction(interaction);
      res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
      res.end(JSON.stringify(responsePayload));
    } catch {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Internal error' }));
    }
  });
}

async function startFromEnv() {
  const port = Number(process.env.PORT || 8080);
  const publicKeyHex = String(process.env.DISCORD_PUBLIC_KEY || '').trim();
  const applicationId = String(process.env.DISCORD_APPLICATION_ID || '').trim();
  const encKey = process.env.TOKEN_ENCRYPTION_KEY;

  if (!publicKeyHex) throw new Error('DISCORD_PUBLIC_KEY environment variable is required.');
  if (!encKey && process.env.NODE_ENV === 'production') {
    throw new Error('TOKEN_ENCRYPTION_KEY (min 16 chars) is required in production.');
  }

  let tokenStore;
  let deduplicator;
  let pendingQuoteStore;
  if (process.env.DATABASE_URL) {
    const {
      PostgresTokenStore,
      PostgresInteractionDeduplicator,
      PostgresPendingQuoteStore,
    } = await import('./tokenStore.js');
    const pgMod = await import('pg');
    const Pool = pgMod.default?.Pool || pgMod.Pool;
    const pool = new Pool({ connectionString: process.env.DATABASE_URL });
    pool.on('error', (err) => {
      console.error('[aiboom-discord-bot] Idle PostgreSQL pool error:', sanitizeSecret(err?.message || String(err)));
    });
    const q = (sql, params) => pool.query(sql, params);
    tokenStore = new PostgresTokenStore({ query: q, encryptionKey: encKey });
    await tokenStore.init();
    deduplicator = new PostgresInteractionDeduplicator({ query: q });
    pendingQuoteStore = new PostgresPendingQuoteStore({ query: q });
  } else {
    tokenStore = new EncryptedMemoryTokenStore({ encryptionKey: encKey || undefined });
    deduplicator = new MemoryInteractionDeduplicator();
    pendingQuoteStore = new MemoryPendingQuoteStore();
  }

  const handler = createInteractionHandler({
    applicationId,
    tokenStore,
    deduplicator,
    pendingQuoteStore,
    mcpUrl: process.env.AIBOOM_MCP_URL || DEFAULT_MCP_URL,
  });

  const server = createBotServer({ publicKeyHex, interactionHandler: handler });
  server.listen(port, () => {
    console.log(`[aiboom-discord-bot] Interactions endpoint listening on port ${port} (POST /interactions, GET /health)`);
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  startFromEnv().catch((err) => {
    console.error('[aiboom-discord-bot] startup error:', sanitizeSecret(err?.message || String(err)));
    process.exitCode = 1;
  });
}
