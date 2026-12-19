import dns from 'node:dns/promises';
import https from 'node:https';
import net from 'node:net';

export const DEFAULT_MCP_URL = 'https://aiboom.ai/mcp';
export const DEFAULT_PRICES_URL = 'https://aiboom.ai/prices.json';
export const AIBOOM_SITE_URL = 'https://aiboom.ai';
export const MCP_PROTOCOL_VERSION = '2025-03-26';
export const TRUSTED_AIBOOM_HOSTS = new Set(['aiboom.ai', 'getaireels.com']);
export const USER_AGENT = 'aiboom-discord-bot/1.0.0 (+https://aiboom.ai)';

const BLOCKED_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata.google.internal',
  'metadata',
  'instance-data',
]);
const BLOCKED_SUFFIXES = ['.local', '.internal', '.localhost', '.home.arpa'];

const TERMINAL_DONE = new Set(['done', 'completed', 'succeeded']);
const TERMINAL_FAILED = new Set(['failed', 'error', 'canceled', 'cancelled']);

const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Verified fallback snapshot from live https://aiboom.ai/prices.json (2026-12-15) if live fetch is temporarily unreachable. */
export const FALLBACK_PRICES_SNAPSHOT = Object.freeze({
  updatedAt: '2026-12-15T20:40:05.585Z',
  currency: 'USD',
  counts: { video: 40, photo: 29, audioTools: 3 },
  formula: { channel: 'web', clubMultiplier: 1.2, retailMultiplier: 2.2 },
  plans: [
    { id: 'club-month', tier: 'club', billingCycle: 'monthly', name: 'Wholesale Club', priceUsd: 9, monthlyUsd: 9, capUsd: 25, welcomeBonusUsd: 1 },
    { id: 'club-year', tier: 'club', billingCycle: 'annual', name: 'Wholesale Club', priceUsd: 69, monthlyUsd: 5.75, discountPct: 36, capUsd: 25, welcomeBonusUsd: 2 },
    { id: 'agency-month', tier: 'agency', billingCycle: 'monthly', name: 'Agency / Pro', priceUsd: 49, monthlyUsd: 49, capUsd: 150, welcomeBonusUsd: 1 },
  ],
  wholesale: [
    { id: 'vivix_w12', name: 'Vivix W1.2', kind: 'video', unit: '5s', seconds: 5, apiCostUsd: 0.05, clubPriceUsd: 0.0675, retailPriceUsd: 0.11 },
    { id: 'kling45', name: 'Kling 4.5 Preview', kind: 'video', unit: '5s', seconds: 5, apiCostUsd: 0.245, clubPriceUsd: 0.33075, retailPriceUsd: 0.539 },
    { id: 'happywan', name: 'HappyWan', kind: 'video', unit: '5s', seconds: 5, apiCostUsd: 0.5, clubPriceUsd: 0.675, retailPriceUsd: 1.1 },
    { id: 'magi2', name: 'MAGI-2', kind: 'video', unit: '5s', seconds: 5, apiCostUsd: 0.44, clubPriceUsd: 0.594, retailPriceUsd: 0.968 },
    { id: 'nano_banana_3', name: 'Nano Banana 3', kind: 'image', unit: '1 image', apiCostUsd: 0.063, clubPriceUsd: 0.08505, retailPriceUsd: 0.1386 },
    { id: 'nano_banana_pro', name: 'Nano Banana Pro', kind: 'image', unit: '1 image', apiCostUsd: 0.09, clubPriceUsd: 0.1215, retailPriceUsd: 0.198 },
    { id: 'seedream_55', name: 'Seedream 5.5', kind: 'image', unit: '1 image', apiCostUsd: 0.0315, clubPriceUsd: 0.042525, retailPriceUsd: 0.0693 },
    { id: 'flux31', name: 'FLUX 3.1', kind: 'image', unit: '1 image', apiCostUsd: 0.06, clubPriceUsd: 0.081, retailPriceUsd: 0.132 },
    { id: 'flux3_klein', name: 'FLUX 3 Klein', kind: 'image', unit: '1 image', apiCostUsd: 0.0125, clubPriceUsd: 0.016875, retailPriceUsd: 0.0275 },
    { id: 'suno-v6', name: 'Suno V6', kind: 'audio', unit: '2 tracks', apiCostUsd: 0.06, clubPriceUsd: 0.081, retailPriceUsd: 0.132 },
  ],
  rows: [
    { modelId: 'vivix_w12', model: 'Vivix W1.2', kind: 'video', variant: '720p · 5s', refs: 0, apiCostUsd: 0.05, clubPriceUsd: 0.0675, retailPriceUsd: 0.11 },
    { modelId: 'vivix_w12', model: 'Vivix W1.2', kind: 'video', variant: '720p · 5s · +ref', refs: '1+', apiCostUsd: 0.08, clubPriceUsd: 0.108, retailPriceUsd: 0.176 },
    { modelId: 'vivix_w12', model: 'Vivix W1.2', kind: 'video', variant: '1080p · 5s', refs: 0, apiCostUsd: 0.1, clubPriceUsd: 0.135, retailPriceUsd: 0.22 },
    { modelId: 'kling45', model: 'Kling 4.5 Preview', kind: 'video', variant: '480p · 5s', refs: 0, apiCostUsd: 0.245, clubPriceUsd: 0.33075, retailPriceUsd: 0.539 },
    { modelId: 'kling45', model: 'Kling 4.5 Preview', kind: 'video', variant: '1080p · 5s', refs: 0, apiCostUsd: 0.985, clubPriceUsd: 1.32975, retailPriceUsd: 2.167 },
    { modelId: 'happywan', model: 'HappyWan', kind: 'video', variant: '480p · 5s', refs: 0, apiCostUsd: 0.25, clubPriceUsd: 0.3375, retailPriceUsd: 0.55 },
    { modelId: 'happywan', model: 'HappyWan', kind: 'video', variant: '720p · 5s', refs: 0, apiCostUsd: 0.5, clubPriceUsd: 0.675, retailPriceUsd: 1.1 },
    { modelId: 'happywan', model: 'HappyWan', kind: 'video', variant: '1080p · 5s', refs: 0, apiCostUsd: 1.0, clubPriceUsd: 1.35, retailPriceUsd: 2.2 },
    { modelId: 'magi2', model: 'MAGI-2', kind: 'video', variant: '1080p · 5s', refs: 0, apiCostUsd: 0.44, clubPriceUsd: 0.594, retailPriceUsd: 0.968 },
    { modelId: 'nano_banana_3', model: 'Nano Banana 3', kind: 'image', variant: '2K · 1 image', refs: 0, apiCostUsd: 0.063, clubPriceUsd: 0.08505, retailPriceUsd: 0.1386 },
    { modelId: 'nano_banana_pro', model: 'Nano Banana Pro', kind: 'image', variant: '2K · 1 image', refs: 0, apiCostUsd: 0.09, clubPriceUsd: 0.1215, retailPriceUsd: 0.198 },
    { modelId: 'seedream_55', model: 'Seedream 5.5', kind: 'image', variant: '2K · 1 image', refs: 0, apiCostUsd: 0.0315, clubPriceUsd: 0.042525, retailPriceUsd: 0.0693 },
    { modelId: 'flux31', model: 'FLUX 3.1', kind: 'image', variant: '2K · 1 image', refs: 0, apiCostUsd: 0.06, clubPriceUsd: 0.081, retailPriceUsd: 0.132 },
    { modelId: 'flux3_klein', model: 'FLUX 3 Klein', kind: 'image', variant: '2K · 1 image', refs: 0, apiCostUsd: 0.0125, clubPriceUsd: 0.016875, retailPriceUsd: 0.0275 },
    { modelId: 'suno-v6', model: 'Suno V6', kind: 'audio', variant: '2 tracks', refs: 0, apiCostUsd: 0.06, clubPriceUsd: 0.081, retailPriceUsd: 0.132 },
  ],
});

export class AiboomApiError extends Error {
  constructor(message, opts = {}) {
    super(message);
    this.name = 'AiboomApiError';
    this.code = opts.code;
    this.statusCode = opts.statusCode;
    this.retryAfterSec = opts.retryAfterSec;
    this.jobId = opts.jobId;
    this.refunded = opts.refunded;
  }
}

export function isValidPositiveCredits(val) {
  return typeof val === 'number' && Number.isFinite(val) && val > 0;
}

export function containsSecretPattern(text) {
  const s = String(text ?? '');
  return (
    /mcp_[0-9a-fA-F]{12,}/.test(s) ||
    /\bBearer\s+[A-Za-z0-9._-]{12,}/i.test(s) ||
    /\bBot\s+[A-Za-z0-9._-]{16,}/i.test(s) ||
    /discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[A-Za-z0-9._-]+/i.test(s) ||
    /\/webhooks\/\d+\/[A-Za-z0-9._-]{16,}/.test(s)
  );
}

export function sanitizeSecret(text, secrets = null) {
  let out = String(text ?? '').trim();
  const list = Array.isArray(secrets) ? secrets : secrets ? [secrets] : [];
  for (const s of list) {
    if (typeof s === 'string' && s.length >= 6) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/mcp_[0-9a-fA-F]{12,}/g, '[REDACTED_TOKEN]');
  out = out.replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]');
  out = out.replace(/Bot\s+\S+/gi, 'Bot [REDACTED]');
  out = out.replace(/\/webhooks\/\d+\/[A-Za-z0-9._-]+/g, '/webhooks/[REDACTED]');
  return out;
}

export function isPrivateIpv4(host) {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return false;
  const parts = match.slice(1).map((n) => Number(n));
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

export function isPrivateIpv6(rawHost) {
  const host = String(rawHost || '').replace(/^\[|\]$/g, '').toLowerCase();
  if (!host.includes(':')) return false;
  const clean = host.split('%')[0];
  if (clean === '::' || clean === '::1') return true;
  const v4Dotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(clean);
  if (v4Dotted) return isPrivateIpv4(v4Dotted[1]);
  const v4Hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(clean);
  if (v4Hex) {
    const hi = parseInt(v4Hex[1], 16);
    const lo = parseInt(v4Hex[2], 16);
    const dotted = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
    return isPrivateIpv4(dotted);
  }
  if (/^(fc|fd)[0-9a-f]{2}:/.test(clean)) return true;
  if (/^fe[89ab][0-9a-f]:/.test(clean)) return true;
  if (/^ff[0-9a-f]{2}:/.test(clean)) return true;
  if (/^64:ff9b:/.test(clean)) return true;
  return false;
}

export function isPublicIp(ip) {
  const clean = String(ip || '').replace(/^\[|\]$/g, '').split('%')[0];
  const ver = net.isIP(clean);
  if (ver === 4) return !isPrivateIpv4(clean);
  if (ver === 6) return !isPrivateIpv6(clean);
  return false;
}

export function validateHttpsUrl(rawUrl, { allowedHosts = null } = {}) {
  if (typeof rawUrl !== 'string') {
    throw new AiboomApiError('URL must be a string.', { code: 'invalid_url' });
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) {
    throw new AiboomApiError('Invalid URL: contains whitespace or control characters.', { code: 'invalid_url' });
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new AiboomApiError('Invalid URL format.', { code: 'invalid_url' });
  }
  if (parsed.protocol !== 'https:') {
    throw new AiboomApiError(`Only https:// URLs are allowed (received ${parsed.protocol}).`, { code: 'insecure_url' });
  }
  if (parsed.username || parsed.password) {
    throw new AiboomApiError('URLs with embedded credentials are not allowed.', { code: 'insecure_url' });
  }
  if (parsed.port && parsed.port !== '443') {
    throw new AiboomApiError(`Non-standard HTTPS port is not allowed: ${parsed.port}`, { code: 'insecure_url' });
  }
  const host = parsed.hostname.replace(/\.$/, '').toLowerCase();
  if (!host) {
    throw new AiboomApiError('URL is missing a hostname.', { code: 'invalid_url' });
  }
  if (allowedHosts && !allowedHosts.has(host)) {
    throw new AiboomApiError(`Untrusted host '${host}'.`, { code: 'untrusted_host' });
  }
  if (
    BLOCKED_HOSTS.has(host) ||
    BLOCKED_SUFFIXES.some((sfx) => host.endsWith(sfx)) ||
    isPrivateIpv4(host) ||
    isPrivateIpv6(host)
  ) {
    throw new AiboomApiError(`Blocked internal or non-public URL host: ${host}`, { code: 'blocked_host' });
  }
  return trimmed;
}

/**
 * Resolve host DNS and require EVERY returned A/AAAA record to be publicly routable.
 */
export async function resolvePublicHost(rawUrl, { allowedHosts = null, resolver = null } = {}) {
  const safeUrl = validateHttpsUrl(rawUrl, { allowedHosts });
  const parsed = new URL(safeUrl);
  const host = parsed.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase();

  if (net.isIP(host)) {
    if (!isPublicIp(host)) {
      throw new AiboomApiError('Blocked non-public IP address.', { code: 'blocked_host' });
    }
    return { url: safeUrl, parsed, hostname: host, address: host, family: net.isIP(host), addresses: [{ address: host, family: net.isIP(host) }] };
  }

  let records;
  try {
    records = resolver ? await resolver(host) : await dns.lookup(host, { all: true, verbatim: true });
  } catch {
    throw new AiboomApiError(`Could not resolve host '${host}'.`, { code: 'dns_error' });
  }

  const normalized = (Array.isArray(records) ? records : [records])
    .map((r) => (typeof r === 'string' ? { address: r, family: net.isIP(r) } : { address: r?.address, family: r?.family || net.isIP(r?.address || '') }))
    .filter((r) => r && typeof r.address === 'string' && r.family);

  if (!normalized.length) {
    throw new AiboomApiError(`Host '${host}' resolved to no IP addresses.`, { code: 'dns_error' });
  }

  for (const rec of normalized) {
    if (!isPublicIp(rec.address)) {
      throw new AiboomApiError(`Blocked host '${host}' resolving to a non-public IP.`, { code: 'blocked_host' });
    }
  }

  return {
    url: safeUrl,
    parsed,
    hostname: host,
    address: normalized[0].address,
    family: normalized[0].family,
    addresses: normalized,
  };
}

/**
 * Node 20+ compliant lookup helper for https.request / net.connect.
 * Supports both legacy callback `(err, address, family)` and `{ all: true }` `(err, [{ address, family }])`.
 */
export function makePinnedLookup(resolved) {
  return (_hostname, opts, cb) => {
    const callback = typeof opts === 'function' ? opts : cb;
    const options = typeof opts === 'object' && opts !== null ? opts : {};
    if (options.all) {
      const list = Array.isArray(resolved.addresses) && resolved.addresses.length > 0
        ? resolved.addresses
        : [{ address: resolved.address, family: resolved.family }];
      callback(null, list);
      return;
    }
    callback(null, resolved.address, resolved.family);
  };
}

export function getHeaderCaseInsensitive(headers, name) {
  if (!headers) return undefined;
  const target = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    const val = headers.get(name) ?? headers.get(target);
    return val === null ? undefined : val;
  }
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === target) {
      return Array.isArray(v) ? v[0] : v;
    }
  }
  return undefined;
}

export function parseMcpResponseBody(rawBody, headers, expectedId = null) {
  const selectMessage = (items) => {
    const objs = items.filter((m) => m && typeof m === 'object' && !Array.isArray(m));
    if (objs.length === 0) return null;
    if (expectedId !== null && expectedId !== undefined) {
      const exact = objs.find((m) => m.id === expectedId);
      if (exact) return exact;
      return { __idMismatch: true };
    }
    const errMsg = objs.find((m) => m.error !== undefined && m.error !== null);
    if (errMsg) return errMsg;
    return objs[objs.length - 1];
  };

  if (Array.isArray(rawBody)) {
    return selectMessage(rawBody);
  }
  if (rawBody !== null && typeof rawBody === 'object') {
    if (expectedId !== null && expectedId !== undefined && rawBody.id !== expectedId) {
      return { __idMismatch: true };
    }
    return rawBody;
  }

  const text = typeof rawBody === 'string' ? rawBody : '';
  const contentType = String(getHeaderCaseInsensitive(headers, 'content-type') || '').toLowerCase();
  if (contentType.includes('text/event-stream') || /^\s*(event:|data:)/m.test(text)) {
    const messages = [];
    const blocks = text.replace(/\r\n/g, '\n').split(/\n\n+/);
    for (const block of blocks) {
      const dataLines = [];
      for (const line of block.split('\n')) {
        if (line.startsWith('data:')) {
          dataLines.push(line.slice(5).replace(/^ /, ''));
        }
      }
      if (dataLines.length === 0) continue;
      const joined = dataLines.join('\n').trim();
      if (!joined || joined === '[DONE]') continue;
      try {
        const parsed = JSON.parse(joined);
        if (Array.isArray(parsed)) {
          for (const item of parsed) {
            if (item && typeof item === 'object' && !Array.isArray(item)) messages.push(item);
          }
        } else if (parsed && typeof parsed === 'object') {
          messages.push(parsed);
        }
      } catch {
        // Ignore non-JSON SSE control frames
      }
    }
    if (messages.length > 0) {
      return selectMessage(messages);
    }
  }
  try {
    const parsed = JSON.parse(text);
    if (Array.isArray(parsed)) return selectMessage(parsed);
    if (parsed && typeof parsed === 'object') {
      if (expectedId !== null && expectedId !== undefined && parsed.id !== expectedId) {
        return { __idMismatch: true };
      }
    }
    return parsed;
  } catch {
    return text;
  }
}

/**
 * Pinned-DNS HTTPS executor: validates host & DNS records, then pins TCP connect
 * to the resolved public IP while preserving TLS SNI & cert checks on the original hostname.
 */
export async function pinnedHttpsExecutor(req, { allowedHosts = null, resolver = null } = {}) {
  const resolved = await resolvePublicHost(req.url, { allowedHosts, resolver });
  const payload = req.body !== undefined ? JSON.stringify(req.body) : null;
  const headers = { ...(req.headers || {}) };
  if (payload !== null && !headers['Content-Length'] && !headers['content-length']) {
    headers['Content-Length'] = Buffer.byteLength(payload, 'utf8');
  }

  return new Promise((resolve, reject) => {
    let settled = false;
    const doneResolve = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const doneReject = (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const request = https.request(
      {
        hostname: resolved.hostname,
        port: 443,
        path: `${resolved.parsed.pathname}${resolved.parsed.search}`,
        method: req.method || 'GET',
        headers,
        servername: resolved.hostname,
        lookup: makePinnedLookup(resolved),
        timeout: req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS,
      },
      (res) => {
        res.on('error', (err) => {
          doneReject(new AiboomApiError(err?.message || 'Response stream error.', { code: 'network_error' }));
        });
        res.on('aborted', () => {
          doneReject(new AiboomApiError('Response stream aborted before completion.', { code: 'network_error' }));
        });
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          doneReject(new AiboomApiError(`Unexpected redirect (HTTP ${res.statusCode}).`, { code: 'redirect_blocked', statusCode: res.statusCode }));
          return;
        }
        const chunks = [];
        let total = 0;
        res.on('data', (chunk) => {
          total += chunk.length;
          if (total > MAX_RESPONSE_BYTES) {
            request.destroy();
            doneReject(new AiboomApiError('Response exceeded maximum allowed size.', { code: 'response_too_large' }));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          const contentType = String(res.headers?.['content-type'] || '').toLowerCase();
          let body = text;
          if (!contentType.includes('text/event-stream')) {
            try {
              body = JSON.parse(text);
            } catch {
              // Keep raw text for SSE or diagnostics
            }
          }
          doneResolve({ statusCode: res.statusCode || 0, headers: res.headers || {}, body });
        });
      },
    );

    request.on('timeout', () => {
      request.destroy();
      doneReject(new AiboomApiError('Request to aiboom timed out.', { code: 'timeout' }));
    });
    request.on('error', (err) => {
      doneReject(new AiboomApiError(err.message || 'Network error.', { code: 'network_error' }));
    });
    if (payload !== null) request.write(payload);
    request.end();
  });
}

export function unwrapMcpResult(result, token = null) {
  if (!result || typeof result !== 'object' || Array.isArray(result)) {
    throw new AiboomApiError('Unexpected MCP response shape.', { code: 'bad_response' });
  }
  if (result.isError === true) {
    const firstText = Array.isArray(result.content) && typeof result.content[0]?.text === 'string'
      ? result.content[0].text
      : 'Tool call returned an error.';
    throw new AiboomApiError(sanitizeSecret(firstText, token), { code: 'tool_error' });
  }
  if (result.structuredContent && typeof result.structuredContent === 'object' && !Array.isArray(result.structuredContent)) {
    return result.structuredContent;
  }
  if (Array.isArray(result.content) && result.content.length > 0) {
    const first = result.content[0];
    if (first && first.type === 'text' && typeof first.text === 'string') {
      try {
        const parsed = JSON.parse(first.text);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed;
        }
      } catch {
        // Fall through
      }
    }
  }
  return result;
}

export function extractMediaUrls(statusPayload) {
  const rawUrls = [];
  for (const key of ['urls', 'resultUrls']) {
    const val = statusPayload[key];
    if (Array.isArray(val) && val.length > 0) {
      for (const item of val) {
        if (typeof item === 'string' && item.trim()) rawUrls.push(item.trim());
      }
      if (rawUrls.length > 0) break;
    }
  }
  if (rawUrls.length === 0 && Array.isArray(statusPayload.tracks)) {
    for (const track of statusPayload.tracks) {
      if (track && typeof track === 'object') {
        const audioUrl =
          (typeof track.audioUrl === 'string' && track.audioUrl.trim()) ||
          (typeof track.streamAudioUrl === 'string' && track.streamAudioUrl.trim()) ||
          '';
        if (audioUrl) rawUrls.push(audioUrl);
      }
    }
  }
  if (rawUrls.length === 0) {
    for (const single of ['signedUrl', 'resultUrl', 'url']) {
      const val = statusPayload[single];
      if (typeof val === 'string' && val.trim()) {
        rawUrls.push(val.trim());
        break;
      }
    }
  }
  return rawUrls.map((u) => validateHttpsUrl(u));
}

export function validateTokenFormat(rawToken) {
  const clean = String(rawToken ?? '').trim();
  if (!clean) {
    throw new AiboomApiError(
      `Missing aiboom MCP token. Create one at ${AIBOOM_SITE_URL} (MCP tab).`,
      { code: 'missing_token', statusCode: 401 },
    );
  }
  if (clean.length < 16 || clean.length > 256 || /[\u0000-\u001f\u007f\s]/.test(clean)) {
    throw new AiboomApiError(
      `Invalid aiboom MCP token format. Copy a fresh personal token from ${AIBOOM_SITE_URL} (MCP tab).`,
      { code: 'invalid_token_format', statusCode: 401 },
    );
  }
  return clean;
}

export class AiboomMcpClient {
  #token;
  #timeoutMs;
  #httpExecutor;
  #sleep;
  #now;
  #rpcId = 0;
  #initialized = false;
  #sessionId = null;
  #skipInitialize;

  constructor({
    apiToken,
    mcpUrl = DEFAULT_MCP_URL,
    requestTimeoutMs = DEFAULT_REQUEST_TIMEOUT_MS,
    httpExecutor = null,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
    now = () => Date.now(),
    skipInitialize = false,
  }) {
    this.#token = validateTokenFormat(apiToken);
    this.mcpUrl = validateHttpsUrl(mcpUrl, { allowedHosts: TRUSTED_AIBOOM_HOSTS });
    this.#timeoutMs = requestTimeoutMs;
    this.#httpExecutor =
      httpExecutor || ((req) => pinnedHttpsExecutor(req, { allowedHosts: TRUSTED_AIBOOM_HOSTS }));
    this.#sleep = sleep;
    this.#now = now;
    this.#skipInitialize = Boolean(skipInitialize);
  }

  #raiseApiError(statusCode, headers, body) {
    let rawMsg = `aiboom MCP error (HTTP ${statusCode})`;
    let code;

    if (body && typeof body === 'object') {
      if (body.error && typeof body.error === 'object') {
        if (typeof body.error.message === 'string' && body.error.message) rawMsg = body.error.message;
        if (body.error.data && typeof body.error.data.code === 'string') code = body.error.data.code;
        else if (body.error.code !== undefined) code = String(body.error.code);
      } else if (typeof body.error === 'string' && body.error) {
        rawMsg = body.error;
        if (typeof body.code === 'string') code = body.code;
      } else if (typeof body.code === 'string') {
        code = body.code;
      }
    } else if (typeof body === 'string' && body.trim()) {
      rawMsg = body.trim().slice(0, 300);
    }

    const safeMsg = sanitizeSecret(rawMsg, this.#token);
    if (statusCode === 401 || code === 'unauthorized') {
      throw new AiboomApiError(
        `Authentication failed (${safeMsg}). Reconnect with a valid personal token via /aiboom-connect.`,
        { code: code ?? 'unauthorized', statusCode: 401 },
      );
    }
    if (statusCode === 402 || code === 'insufficient_credits') {
      throw new AiboomApiError(
        `Insufficient aiboom credits (${safeMsg}). Top up at ${AIBOOM_SITE_URL}.`,
        { code: code ?? 'insufficient_credits', statusCode: 402 },
      );
    }
    if (statusCode === 403 || code === '-32004') {
      throw new AiboomApiError(
        `Token lacks generate scope (${safeMsg}). Create a Read + Generate token at ${AIBOOM_SITE_URL} (MCP tab).`,
        { code: code ?? 'forbidden', statusCode: 403 },
      );
    }
    if (statusCode === 429 || code === 'rate_limit') {
      const raHeader = headers?.['retry-after'] ?? headers?.['Retry-After'];
      const raStr = Array.isArray(raHeader) ? raHeader[0] : raHeader;
      const retryAfterSec = raStr && /^\d+$/.test(String(raStr).trim()) ? Number(String(raStr).trim()) : undefined;
      throw new AiboomApiError(`Rate limit reached (${safeMsg}). Please retry in a couple of minutes.`, {
        code: code ?? 'rate_limit',
        statusCode: 429,
        retryAfterSec,
      });
    }
    const errStatus = statusCode >= 400 && statusCode <= 599 ? statusCode : 502;
    throw new AiboomApiError(`${safeMsg}`, { code, statusCode: errStatus });
  }

  async #rpc(method, params, { includeProtocolHeader = true, isNotification = false } = {}) {
    if (!isNotification) this.#rpcId += 1;
    const reqId = isNotification ? null : this.#rpcId;
    const headers = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      Authorization: `Bearer ${this.#token}`,
      'User-Agent': USER_AGENT,
    };
    if (includeProtocolHeader) {
      headers['MCP-Protocol-Version'] = MCP_PROTOCOL_VERSION;
    }
    const sentSessionId = this.#sessionId;
    if (sentSessionId) {
      headers['Mcp-Session-Id'] = sentSessionId;
    }

    const body = isNotification
      ? { jsonrpc: '2.0', method, ...(params ? { params } : {}) }
      : { jsonrpc: '2.0', id: reqId, method, params };

    let resp;
    try {
      resp = await this.#httpExecutor({
        method: 'POST',
        url: this.mcpUrl,
        headers,
        body,
        timeoutMs: this.#timeoutMs,
      });
    } catch (err) {
      if (err instanceof AiboomApiError) throw err;
      throw new AiboomApiError(
        `Network error calling aiboom MCP: ${sanitizeSecret(err?.message || String(err), this.#token)}`,
        { code: 'network_error' },
      );
    }

    if (resp.statusCode === 404 && sentSessionId) {
      this.#sessionId = null;
      this.#initialized = false;
      throw new AiboomApiError('MCP session expired (HTTP 404).', { code: 'session_expired', statusCode: 404 });
    }

    const returnedSession = getHeaderCaseInsensitive(resp.headers, 'mcp-session-id');
    if (typeof returnedSession === 'string' && returnedSession.trim()) {
      this.#sessionId = returnedSession.trim();
    }

    if (isNotification && (resp.statusCode === 202 || resp.statusCode === 204)) {
      return null;
    }

    const parsedBody = parseMcpResponseBody(resp.body, resp.headers, reqId);

    if (resp.statusCode < 200 || resp.statusCode >= 300) {
      this.#raiseApiError(resp.statusCode, resp.headers, parsedBody);
    }
    if (isNotification) {
      if (parsedBody && typeof parsedBody === 'object' && parsedBody.error !== undefined && parsedBody.error !== null) {
        this.#raiseApiError(resp.statusCode, resp.headers, parsedBody);
      }
      return null;
    }
    if (!parsedBody || typeof parsedBody !== 'object' || parsedBody.__idMismatch) {
      throw new AiboomApiError('Invalid or mismatched JSON-RPC response id from aiboom MCP.', { code: 'bad_response', statusCode: 502 });
    }
    if (parsedBody.error !== undefined && parsedBody.error !== null) {
      this.#raiseApiError(resp.statusCode, resp.headers, parsedBody);
    }
    return parsedBody.result;
  }

  async initialize() {
    if (this.#initialized || this.#skipInitialize) return;
    try {
      await this.#rpc(
        'initialize',
        {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'aiboom-discord-bot', version: '1.0.0' },
        },
        { includeProtocolHeader: false },
      );
      await this.#rpc('notifications/initialized', undefined, { includeProtocolHeader: true, isNotification: true });
      this.#initialized = true;
    } catch (err) {
      this.#initialized = false;
      this.#sessionId = null;
      throw err;
    }
  }

  async callTool(name, args = {}) {
    try {
      await this.initialize();
      const rawResult = await this.#rpc('tools/call', { name, arguments: args });
      return unwrapMcpResult(rawResult, this.#token);
    } catch (err) {
      if (err instanceof AiboomApiError && err.code === 'session_expired' && !this.#skipInitialize) {
        await this.initialize();
        const rawResult = await this.#rpc('tools/call', { name, arguments: args });
        return unwrapMcpResult(rawResult, this.#token);
      }
      throw err;
    }
  }

  async catalog() {
    return this.callTool('catalog', {});
  }

  async quote({ modelId, seconds, aspect, resolution, refCount } = {}) {
    const cleanModel = String(modelId ?? '').trim();
    if (!cleanModel) {
      throw new AiboomApiError('modelId is required for quote.', { code: 'bad_input' });
    }
    const args = { modelId: cleanModel };
    if (seconds !== undefined && seconds !== null && Number.isFinite(Number(seconds)) && Number(seconds) > 0) {
      args.seconds = Math.trunc(Number(seconds));
    }
    if (aspect && String(aspect).trim()) args.aspect = String(aspect).trim();
    if (resolution && String(resolution).trim()) args.resolution = String(resolution).trim();
    if (refCount !== undefined && refCount !== null && Number.isFinite(Number(refCount)) && Number(refCount) >= 0) {
      args.refCount = Math.trunc(Number(refCount));
    }
    return this.callTool('quote', args);
  }

  async start({ quoteToken, prompt, imageUrls = [], audioUrls = [] } = {}) {
    const cleanQuote = String(quoteToken ?? '').trim();
    const cleanPrompt = String(prompt ?? '').trim();
    if (!cleanQuote) {
      throw new AiboomApiError('quoteToken is required before start (user must confirm quote first).', { code: 'missing_quote_token' });
    }
    if (!cleanPrompt) {
      throw new AiboomApiError('prompt must not be empty.', { code: 'empty_prompt' });
    }
    const args = { quoteToken: cleanQuote, prompt: cleanPrompt };
    if (Array.isArray(imageUrls) && imageUrls.length > 0) {
      args.imageUrls = imageUrls.map((u) => validateHttpsUrl(u));
    }
    if (Array.isArray(audioUrls) && audioUrls.length > 0) {
      args.audioUrls = audioUrls.map((u) => validateHttpsUrl(u));
    }
    return this.callTool('start', args);
  }

  async status(jobId) {
    const cleanId = String(jobId ?? '').trim();
    if (!cleanId) {
      throw new AiboomApiError('jobId is required.', { code: 'missing_job_id' });
    }
    return this.callTool('status', { jobId: cleanId });
  }

  async waitForJob(jobId, { pollIntervalMs = 3000, timeoutMs = 300_000 } = {}) {
    const interval = Math.max(500, pollIntervalMs);
    const deadline = this.#now() + Math.max(5000, timeoutMs);
    let transientErrors = 0;

    while (true) {
      let payload;
      try {
        payload = await this.status(jobId);
        transientErrors = 0;
      } catch (err) {
        if (err instanceof AiboomApiError && err.statusCode === 429) {
          const remaining = deadline - this.#now();
          if (remaining <= 0) {
            throw new AiboomApiError(`Timed out while rate-limited waiting for job ${jobId}.`, { code: 'timeout', jobId });
          }
          await this.#sleep(Math.min((err.retryAfterSec ?? 10) * 1000, remaining));
          continue;
        }
        if (err instanceof AiboomApiError && err.statusCode >= 400 && err.statusCode < 500) {
          throw err;
        }
        transientErrors += 1;
        const remaining = deadline - this.#now();
        if (transientErrors > 3 || remaining <= 0) throw err;
        await this.#sleep(Math.min(interval * transientErrors, remaining));
        continue;
      }

      const state = String(payload.status || '').trim().toLowerCase();
      if (TERMINAL_DONE.has(state)) {
        const mediaUrls = extractMediaUrls(payload);
        if (mediaUrls.length === 0) {
          throw new AiboomApiError(`Job ${jobId} completed without a downloadable media URL.`, {
            code: 'missing_media',
            jobId,
          });
        }
        return { ...payload, mediaUrls, primaryUrl: mediaUrls[0] };
      }
      if (TERMINAL_FAILED.has(state)) {
        const refunded = Boolean(payload.refunded);
        const errText = sanitizeSecret(String(payload.error || payload.errorCode || 'Generation failed'), this.#token);
        const refundNote = refunded ? ' Credits were automatically refunded.' : '';
        throw new AiboomApiError(`Job ${jobId} failed: ${errText}.${refundNote}`, {
          code: String(payload.errorCode || 'job_failed'),
          jobId,
          refunded,
        });
      }

      const remaining = deadline - this.#now();
      if (remaining <= 0) {
        throw new AiboomApiError(`Job ${jobId} timed out after ${Math.round(timeoutMs / 1000)}s.`, { code: 'timeout', jobId });
      }
      await this.#sleep(Math.min(interval, remaining));
    }
  }

  /**
   * Run an already-confirmed quoteToken: start -> waitForJob.
   * Never calls quote() implicitly — user confirmation of quote.credits is mandatory.
   */
  async executeConfirmedQuote({
    quoteToken,
    prompt,
    imageUrls = [],
    audioUrls = [],
    pollIntervalMs = 3000,
    timeoutMs = 300_000,
  }) {
    const started = await this.start({ quoteToken, prompt, imageUrls, audioUrls });
    const jobId = started.jobId || started.taskId;
    if (!jobId) {
      throw new AiboomApiError('MCP start did not return a jobId.', { code: 'bad_response' });
    }
    const finished = await this.waitForJob(jobId, { pollIntervalMs, timeoutMs });
    return { start: started, result: finished, jobId };
  }

  toJSON() {
    return { mcpUrl: this.mcpUrl };
  }

  [Symbol.for('nodejs.util.inspect.custom')]() {
    return `[AiboomMcpClient mcpUrl=${this.mcpUrl}]`;
  }
}

/**
 * Fetch and cache live prices from https://aiboom.ai/prices.json.
 * Explicitly returns `{ data, isFallback }` so callers never label cached fallback data as live.
 */
export function createPricesFeed({
  pricesUrl = DEFAULT_PRICES_URL,
  cacheTtlMs = 5 * 60_000,
  httpExecutor = null,
  now = () => Date.now(),
} = {}) {
  const safeUrl = validateHttpsUrl(pricesUrl, { allowedHosts: TRUSTED_AIBOOM_HOSTS });
  const exec = httpExecutor || ((req) => pinnedHttpsExecutor(req, { allowedHosts: TRUSTED_AIBOOM_HOSTS }));
  let cached = null;
  let expiresAt = 0;

  return {
    getCached() {
      if (cached && now() < expiresAt) return { data: cached, isFallback: false };
      return null;
    },
    async getPrices({ forceRefresh = false } = {}) {
      if (!forceRefresh && cached && now() < expiresAt) {
        return { data: cached, isFallback: false };
      }
      try {
        const resp = await exec({
          method: 'GET',
          url: safeUrl,
          headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
          timeoutMs: 10_000,
        });
        if (resp.statusCode >= 200 && resp.statusCode < 300 && resp.body && typeof resp.body === 'object' && Array.isArray(resp.body.wholesale)) {
          cached = resp.body;
          expiresAt = now() + cacheTtlMs;
          return { data: cached, isFallback: false };
        }
      } catch {
        // Fall through to cached or fallback snapshot
      }
      if (cached) return { data: cached, isFallback: true };
      return { data: FALLBACK_PRICES_SNAPSHOT, isFallback: true };
    },
  };
}

/**
 * Look up EXACT Web Wholesale Club USD reference price for a model + variant.
 * Returns null if no exact variant match exists (never substitutes another resolution/duration).
 */
export function lookupExactWebClubUsd(pricesData, { modelId, seconds = null, resolution = null, refCount = 0 } = {}) {
  const rows = Array.isArray(pricesData?.rows) ? pricesData.rows : [];
  const hasRef = Number(refCount) > 0;
  const modelRows = rows.filter((r) => r.modelId === modelId);
  if (!modelRows.length) return null;

  const resLower = resolution ? String(resolution).toLowerCase() : null;
  const secStr = seconds ? `${Math.trunc(Number(seconds))}s` : null;

  const hasRefSurchargeRows = modelRows.some((r) => r.refs !== 0 && r.refs !== '0' && r.refs !== undefined && r.refs !== null);
  const wantRefRow = hasRef && hasRefSurchargeRows;

  const exact = modelRows.find((r) => {
    const variant = String(r.variant || '').toLowerCase();
    const rowHasRef = r.refs !== 0 && r.refs !== '0' && r.refs !== undefined && r.refs !== null;
    if (wantRefRow !== rowHasRef) return false;
    if (resLower && !variant.includes(resLower)) return false;
    if (secStr && !new RegExp(`\\b${secStr}\\b`).test(variant)) return false;
    return true;
  });

  return exact && Number.isFinite(Number(exact.clubPriceUsd)) ? Number(exact.clubPriceUsd) : null;
}

export function formatUsd(amount) {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return null;
  const n = Number(amount);
  if (n < 0.01) return `$${n.toFixed(4)}`;
  if (n < 0.1 && Math.round(n * 1000) % 10 !== 0) return `$${n.toFixed(3)}`;
  return `$${n.toFixed(2)}`;
}
