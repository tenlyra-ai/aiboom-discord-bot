import { formatUsd, sanitizeSecret } from './mcpClient.js';

export const TRY_FREE_URL = 'https://aiboom.ai/?utm_source=discord&utm_medium=bot';
export const PRICING_URL = 'https://aiboom.ai/pricing?utm_source=discord&utm_medium=bot';
export const MCP_SETUP_URL = 'https://aiboom.ai/?utm_source=discord&utm_medium=bot#mcp';

const DISCORD_BUTTON_URL_MAX = 512;

/** Catalog size fallback (live https://aiboom.ai/prices.json 2026-12-19: 40 video + 29 photo + 3 audio/tools). */
export const DEFAULT_CATALOG_COUNTS = Object.freeze({ video: 40, photo: 29, audioTools: 3 });
export const DEFAULT_MODEL_TOTAL = DEFAULT_CATALOG_COUNTS.video + DEFAULT_CATALOG_COUNTS.photo + DEFAULT_CATALOG_COUNTS.audioTools;

export function resolveCatalogCounts(counts) {
  const c = counts && typeof counts === 'object' ? counts : DEFAULT_CATALOG_COUNTS;
  const total = Number(c.video || 0) + Number(c.photo || 0) + Number(c.audioTools || 0);
  return total > 0 ? { counts: c, total } : { counts: DEFAULT_CATALOG_COUNTS, total: DEFAULT_MODEL_TOTAL };
}

export const IMAGE_MODELS = Object.freeze([
  { name: 'Nano Banana 3 (2K · $0.085 Web Club)', value: 'nano_banana_3', label: 'Nano Banana 3' },
  { name: 'Nano Banana Pro (2K · $0.12 Web Club)', value: 'nano_banana_pro', label: 'Nano Banana Pro' },
  { name: 'Seedream 5.5 (2K · $0.043 Web Club)', value: 'seedream_55', label: 'Seedream 5.5' },
  { name: 'FLUX 3.1 (2K · $0.081 Web Club)', value: 'flux31', label: 'FLUX 3.1' },
  { name: 'FLUX 3 Klein (2K · $0.017 Web Club)', value: 'flux3_klein', label: 'FLUX 3 Klein' },
]);

export const VIDEO_MODELS = Object.freeze([
  {
    name: 'Vivix W1.2 (5-15s · $0.068 Web Club)',
    value: 'vivix_w12',
    label: 'Vivix W1.2',
    defaultSeconds: 5,
    minSeconds: 5,
    maxSeconds: 15,
    resolutions: ['720p', '1080p', '2k'],
    defaultResolution: '720p',
    maxPrompt: 4000,
  },
  {
    name: 'Kling 4.5 Preview (3-45s · $0.33 Web Club)',
    value: 'kling45',
    label: 'Kling 4.5 Preview',
    defaultSeconds: 5,
    minSeconds: 3,
    maxSeconds: 45,
    resolutions: ['480p', '1080p'],
    defaultResolution: '480p',
    maxPrompt: 2500,
  },
  {
    name: 'HappyWan (2-45s · $0.68 Web Club)',
    value: 'happywan',
    label: 'HappyWan',
    defaultSeconds: 5,
    minSeconds: 2,
    maxSeconds: 45,
    resolutions: ['480p', '720p', '1080p'],
    defaultResolution: '720p',
    maxPrompt: 2500,
  },
  {
    name: 'MAGI-2 (4-30s · $0.59 Web Club)',
    value: 'magi2',
    label: 'MAGI-2',
    defaultSeconds: 5,
    minSeconds: 4,
    maxSeconds: 30,
    resolutions: ['1080p'],
    defaultResolution: '1080p',
    maxPrompt: 2500,
  },
]);

export const DISCORD_COMMANDS = Object.freeze([
  {
    name: 'aiboom-image',
    description: 'Quote and generate a 2K image (5 curated models from aiboom 72-model catalog)',
    dm_permission: true,
    options: [
      {
        type: 3,
        name: 'prompt',
        description: 'Describe the image you want to create (up to 2500 characters)',
        required: true,
        max_length: 2500,
      },
      {
        type: 3,
        name: 'model',
        description: 'Image model (default: Nano Banana 3)',
        required: false,
        choices: IMAGE_MODELS.map(({ name, value }) => ({ name, value })),
      },
      {
        type: 3,
        name: 'aspect',
        description: 'Aspect ratio (default: 1:1)',
        required: false,
        choices: [
          { name: '1:1 (Square)', value: '1:1' },
          { name: '9:16 (Vertical Reels / TikTok)', value: '9:16' },
          { name: '16:9 (Widescreen)', value: '16:9' },
          { name: '3:4 (Portrait)', value: '3:4' },
          { name: '4:5 (Instagram Feed)', value: '4:5' },
        ],
      },
    ],
  },
  {
    name: 'aiboom-video',
    description: 'Quote and generate AI video with Vivix W1.2, Kling 4.5, HappyWan, or MAGI-2',
    dm_permission: true,
    options: [
      {
        type: 3,
        name: 'prompt',
        description: 'Describe the video scene, camera movement, and lighting',
        required: true,
        max_length: 2500,
      },
      {
        type: 3,
        name: 'model',
        description: 'Video model (default: Vivix W1.2)',
        required: false,
        choices: VIDEO_MODELS.map(({ name, value }) => ({ name, value })),
      },
      {
        type: 4,
        name: 'seconds',
        description: 'Duration in seconds (Vivix 5-15, MAGI-2 4-30, Kling 4.5 3-45, HappyWan 2-45)',
        required: false,
        min_value: 2,
        max_value: 45,
      },
      {
        type: 3,
        name: 'aspect',
        description: 'Aspect ratio (default: 16:9)',
        required: false,
        choices: [
          { name: '16:9 (Widescreen)', value: '16:9' },
          { name: '9:16 (Vertical Reels / Shorts)', value: '9:16' },
          { name: '1:1 (Square)', value: '1:1' },
          { name: '4:3', value: '4:3' },
          { name: '3:4', value: '3:4' },
        ],
      },
      {
        type: 3,
        name: 'resolution',
        description: 'Video resolution (must be supported by selected model)',
        required: false,
        choices: [
          { name: '480p (Kling 4.5 / HappyWan)', value: '480p' },
          { name: '720p (Vivix / HappyWan)', value: '720p' },
          { name: '1080p (Vivix / Kling 4.5 / HappyWan / MAGI-2)', value: '1080p' },
          { name: '2k (Vivix W1.2)', value: '2k' },
        ],
      },
      {
        type: 3,
        name: 'image_url',
        description: 'Optional public https:// reference image URL (validated by aiboom backend)',
        required: false,
        max_length: 1000,
      },
    ],
  },
  {
    name: 'aiboom-music',
    description: 'Quote and generate 2 full AI tracks with Suno V6',
    dm_permission: true,
    options: [
      {
        type: 3,
        name: 'prompt',
        description: 'Music genre, mood, instruments, or lyrics (up to 2500 characters)',
        required: true,
        max_length: 2500,
      },
    ],
  },
  {
    name: 'aiboom-prices',
    description: 'Show aiboom Web Wholesale Club prices (72 AI models, 60-80% cheaper than Higgsfield & Runway)',
    dm_permission: true,
    options: [
      {
        type: 3,
        name: 'category',
        description: 'Filter price table',
        required: false,
        choices: [
          { name: 'All Highlights (Video + Image + Audio)', value: 'all' },
          { name: `Video Models (${DEFAULT_CATALOG_COUNTS.video} live)`, value: 'video' },
          { name: `Image Models (${DEFAULT_CATALOG_COUNTS.photo} live)`, value: 'image' },
          { name: 'Audio & Tools (Suno V6 + Seed Audio 1.5)', value: 'audio' },
        ],
      },
    ],
  },
  {
    name: 'aiboom-connect',
    description: 'Privately link or unlink your personal aiboom MCP token (ephemeral — only visible to you)',
    dm_permission: true,
    options: [
      {
        type: 3,
        name: 'token',
        description: 'Your personal aiboom MCP Bearer token from aiboom.ai (hidden from other users)',
        required: false,
        max_length: 256,
      },
      {
        type: 5,
        name: 'disconnect',
        description: 'Set true to immediately delete your stored token from this bot',
        required: false,
      },
    ],
  },
]);

/**
 * Scrub accidental secrets FIRST, then escape Discord markdown/mentions.
 */
export function escapeDiscordText(text, maxLen = 300) {
  const redacted = sanitizeSecret(String(text ?? ''));
  const clean = redacted
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ')
    .replace(/@(everyone|here)/gi, '@\u200b$1')
    .replace(/([\\`*_~|[\]()])/g, '\\$1')
    .trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, maxLen - 1)}…`;
}

export function buildViralActionRow({ extraButtons = [] } = {}) {
  const safeExtras = extraButtons.filter(
    (b) => b && (b.style !== 5 || (typeof b.url === 'string' && b.url.length <= DISCORD_BUTTON_URL_MAX)),
  );
  const components = [
    {
      type: 2,
      style: 5,
      label: 'Try Free (45 Credits)',
      url: TRY_FREE_URL,
    },
    ...safeExtras.slice(0, 4),
  ];
  return [{ type: 1, components }];
}

export function buildConfirmComponents(pendingId, credits) {
  return [
    {
      type: 1,
      components: [
        {
          type: 2,
          style: 3, // SUCCESS
          label: `Confirm & Generate (${credits} credits)`,
          custom_id: `aiboom_confirm:${pendingId}`,
        },
        {
          type: 2,
          style: 4, // DANGER
          label: 'Cancel',
          custom_id: `aiboom_cancel:${pendingId}`,
        },
      ],
    },
  ];
}

export function buildViralFooter({ creditsSpent, webClubUsd = null, modelCount = DEFAULT_MODEL_TOTAL }) {
  const creditPart = Number.isFinite(Number(creditsSpent)) ? `${creditsSpent} cr MCP` : 'MCP';
  const clubText = formatUsd(webClubUsd);
  const costPart = clubText ? `${creditPart} · Web Club ${clubText}` : creditPart;
  return `Made on aiboom.ai · ${costPart} · ${modelCount} AI models (Wholesale Club)`;
}

export function buildGenerationEmbed({
  kind,
  modelName,
  modelId,
  prompt,
  mediaUrls = [],
  webClubUsd = null,
  creditsSpent,
  jobId,
  seconds,
  resolution,
  aspect,
  modelCount = DEFAULT_MODEL_TOTAL,
}) {
  const safePrompt = escapeDiscordText(prompt, 240);
  const titleMap = {
    image: `Image Ready · ${modelName || modelId}`,
    video: `Video Ready · ${modelName || modelId}`,
    audio: `Music Ready · ${modelName || 'Suno V6'}`,
  };
  const colorMap = {
    image: 0x2563eb,
    video: 0x111827,
    audio: 0x059669,
  };

  const clampField = (v) => String(v ?? '').slice(0, 1024);
  const fields = [];
  if (seconds || resolution || aspect) {
    const specParts = [seconds ? `${seconds}s` : null, resolution || null, aspect || null].filter(Boolean);
    fields.push({ name: 'Specs', value: clampField(specParts.join(' · ')), inline: true });
  }
  if (Number.isFinite(Number(creditsSpent))) {
    fields.push({ name: 'MCP Charge', value: clampField(`${creditsSpent} credits`), inline: true });
  }
  const clubText = formatUsd(webClubUsd);
  if (clubText) {
    fields.push({ name: 'Web Club Ref', value: clampField(`${clubText} (aiboom.ai)`), inline: true });
  }

  const primaryUrl = mediaUrls[0] || null;
  const overflowMessages = [];
  const overflowAttachments = [];
  const fitFieldLink = (label, url) => {
    const md = `[${label}](${url})`;
    if (md.length <= 1000) return md;
    const plain = `${label}: ${url}`;
    if (plain.length <= 2000) {
      overflowMessages.push(plain);
      return 'Full signed link delivered intact in follow-up message below.';
    }
    overflowAttachments.push({ label, url });
    return 'Full signed link attached as aiboom-links.txt below (exceeds Discord 2,000-char text limit).';
  };

  if (kind === 'video' && mediaUrls.length > 0) {
    mediaUrls.forEach((u, idx) => {
      const name = mediaUrls.length === 1 ? 'Watch / Download MP4' : `Video ${idx + 1} (MP4)`;
      const label = mediaUrls.length === 1 ? 'Open Generated Video' : `Open Generated Video ${idx + 1}`;
      fields.push({ name, value: fitFieldLink(label, u), inline: false });
    });
  } else if (kind === 'audio' && mediaUrls.length > 0) {
    mediaUrls.forEach((u, idx) => {
      fields.push({ name: `Track ${idx + 1} (MP3)`, value: fitFieldLink(`Play / Download Track ${idx + 1}`, u), inline: false });
    });
  } else if (kind === 'image' && mediaUrls.length > 0) {
    mediaUrls.forEach((u, idx) => {
      const name = mediaUrls.length === 1 ? 'Full Resolution' : `Image ${idx + 1}`;
      const label = mediaUrls.length === 1 ? 'Open 2K Image' : `Open 2K Image ${idx + 1}`;
      fields.push({ name, value: fitFieldLink(label, u), inline: false });
    });
  }

  const embed = {
    title: titleMap[kind] || `Generation Ready · ${modelName || modelId}`,
    description: `**Prompt:** ${safePrompt}`,
    color: colorMap[kind] || 0x111827,
    fields,
    footer: {
      text: buildViralFooter({ creditsSpent, webClubUsd, modelCount }),
    },
    timestamp: new Date().toISOString(),
  };

  if (kind === 'image' && primaryUrl) {
    embed.image = { url: primaryUrl };
  }
  if (jobId) {
    embed.url = TRY_FREE_URL;
  }

  const extraButtons = [];
  if (primaryUrl && primaryUrl.length <= DISCORD_BUTTON_URL_MAX) {
    extraButtons.push({
      type: 2,
      style: 5,
      label: kind === 'video' ? 'Download Video' : kind === 'audio' ? 'Play Track 1' : 'Open Full Image',
      url: primaryUrl,
    });
  }

  return {
    content: '',
    overflowMessages,
    overflowAttachments,
    embed,
    components: buildViralActionRow({ extraButtons }),
  };
}

export function buildPricesEmbed(pricesData, category = 'all', { isFallback = false } = {}) {
  const { counts, total: totalModels } = resolveCatalogCounts(pricesData?.counts);
  const wholesale = Array.isArray(pricesData?.wholesale) ? pricesData.wholesale : [];
  const byId = new Map(wholesale.map((w) => [w.id, w]));

  const lineOf = (id, fallbackLabel, fallbackClub, fallbackRetail) => {
    const m = byId.get(id);
    const label = m ? `${m.name} (${m.unit})` : fallbackLabel;
    const club = m ? formatUsd(m.clubPriceUsd) : fallbackClub;
    const retail = m ? formatUsd(m.retailPriceUsd) : fallbackRetail;
    return `• **${label}** — **${club}** Club · ${retail} PAYG`;
  };

  const fields = [
    {
      name: 'Web Wholesale Club vs Higgsfield Plans',
      value: [
        `**aiboom Wholesale Club:** **$9/mo** ($5.75/mo annual) · **60–80% cheaper than Higgsfield & Runway** · all **${totalModels} models** · 45 free signup credits`,
        '**Higgsfield:** Starter starts at **$19/mo** (limited tier); **Plus is $59/mo**',
        '*Note: Discord MCP commands bill in aiboom credits and show exact quote credits before confirmation.*',
      ].join('\n'),
      inline: false,
    },
  ];

  if (category === 'all' || category === 'video') {
    fields.push({
      name: `Video Models (${counts.video || DEFAULT_CATALOG_COUNTS.video} on aiboom.ai · 4 in Discord)`,
      value: [
        lineOf('vivix_w12', 'Vivix W1.2 (5s 720p)', '$0.068', '$0.11'),
        lineOf('kling45', 'Kling 4.5 Preview (5s 480p)', '$0.33', '$0.54'),
        lineOf('happywan', 'HappyWan (5s 720p)', '$0.68', '$1.10'),
        lineOf('magi2', 'MAGI-2 (5s 1080p)', '$0.59', '$0.97'),
        lineOf('veo31_lite', 'Veo 3.1 Lite (8s 720p)', '$0.20', '$0.33'),
      ].join('\n'),
      inline: false,
    });
  }

  if (category === 'all' || category === 'image') {
    fields.push({
      name: `Image Models (${counts.photo || DEFAULT_CATALOG_COUNTS.photo} on aiboom.ai · 5 in Discord)`,
      value: [
        lineOf('nano_banana_3', 'Nano Banana 3 (2K)', '$0.085', '$0.14'),
        lineOf('nano_banana_pro', 'Nano Banana Pro (2K)', '$0.12', '$0.20'),
        lineOf('seedream_55', 'Seedream 5.5 (2K)', '$0.043', '$0.069'),
        lineOf('flux31', 'FLUX 3.1 (2K)', '$0.081', '$0.13'),
        lineOf('flux3_klein', 'FLUX 3 Klein (2K)', '$0.017', '$0.028'),
      ].join('\n'),
      inline: false,
    });
  }

  if (category === 'all' || category === 'audio') {
    fields.push({
      name: `Audio & Upscale (${counts.audioTools || 3} on aiboom.ai · Suno V6 in Discord)`,
      value: [
        lineOf('suno-v6', 'Suno V6 (2 tracks)', '$0.081', '$0.13'),
        lineOf('seed_audio_15', 'Seed Audio 1.5 (10s dub)', '$0.135', '$0.22'),
        lineOf('image_upscale', '4K Photo Upscale', '$0.014', '$0.022'),
      ].join('\n'),
      inline: false,
    });
  }

  const sourceLabel = isFallback
    ? 'Cached snapshot (aiboom.ai/prices.json temporarily unreachable)'
    : 'Live data from aiboom.ai/prices.json';

  const embed = {
    title: `aiboom Web Wholesale Pricing · ${totalModels} AI Models`,
    description: 'Wholesale Club on web is **60–80% cheaper than Higgsfield & Runway** with zero expiring credits. Connect privately via `/aiboom-connect`.',
    color: 0x111827,
    fields: fields.map((f) => ({ ...f, value: String(f.value ?? '').slice(0, 1024) })),
    footer: {
      text: `${sourceLabel} · ${totalModels} AI models (Wholesale Club)`,
    },
    timestamp: pricesData?.updatedAt || new Date().toISOString(),
  };

  return {
    embed,
    components: buildViralActionRow({
      extraButtons: [
        {
          type: 2,
          style: 5,
          label: 'Live Price Calculator',
          url: PRICING_URL,
        },
      ],
    }),
  };
}

export function optionMap(interaction) {
  const opts = interaction?.data?.options;
  const out = Object.create(null);
  if (!Array.isArray(opts)) return out;
  for (const item of opts) {
    if (item && typeof item.name === 'string') {
      out[item.name] = item.value;
    }
  }
  return out;
}
