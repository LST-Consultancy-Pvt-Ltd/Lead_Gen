/**
 * rag.js — layer 03.
 *
 * Retrieval over the parts of a lead that SQL cannot answer: the notes
 * somebody typed after a call, the requirement in their own words, the AI
 * summary, the outcome of the last activity. "Which leads mentioned budget
 * problems?" is not a filter — it is a question about prose.
 *
 * What this is not: it is not how the bot answers "how many leads" or "show
 * me this month's". Those stay on the typed tools, which are exact. Retrieval
 * is a fuzzy index, and using it for a figure would trade a right answer for
 * a plausible one. It is offered as one more tool, not as a replacement.
 *
 * Three constraints shaped the design:
 *
 *   - No schema change. The index lives in Redis, so there is no migration to
 *     run and nothing new in Postgres to back up or break.
 *   - Read-only. Indexing reads leads and activity logs. It writes nothing to
 *     either, ever.
 *   - Permission is applied after retrieval, not before. The vector search is
 *     org-wide, then the hits are passed through buildLeadScope — the same
 *     clause the web app uses — so a sales executive can never surface a note
 *     from a lead that is not theirs. Scoring happens on text; access is still
 *     decided by the database.
 *
 * Off unless RAG_ENABLED=true.
 */

const OpenAI = require('openai');
const config = require('../../config');
const logger = require('../../utils/logger');
const prisma = require('../../utils/prisma');
const guard = require('../../utils/redisGuard');
const { buildLeadScope } = require('../../middleware/rbac');

const PREFIX = 'teams:rag:';
const DIMS = 512;              // text-embedding-3-small, shortened: 4x smaller, barely less accurate
const EMBED_BATCH = 96;        // inputs per embeddings request
const MAX_TEXT = 2000;         // characters kept per lead
const INDEX_TIMEOUT_MS = 2000; // the index is megabytes, not a lookup

let client = null;
const openai = () => {
  if (!client && config.openai.apiKey) client = new OpenAI({ apiKey: config.openai.apiKey });
  return client;
};

const enabled = () => config.rag.enabled && Boolean(config.redis.url) && Boolean(config.openai.apiKey);

// ── vectors ─────────────────────────────────────────────────────────────────
//
// Stored as one base64 Float32Array rather than JSON numbers: a 512-dim vector
// is 2 KB packed and roughly 10 KB as text, and the whole index is read on
// every search.

const packVectors = (vectors) => {
  const flat = new Float32Array(vectors.length * DIMS);
  vectors.forEach((v, i) => flat.set(v, i * DIMS));
  return Buffer.from(flat.buffer).toString('base64');
};

const unpackVectors = (b64, count) => {
  const buf = Buffer.from(b64, 'base64');
  const flat = new Float32Array(buf.buffer, buf.byteOffset, count * DIMS);
  return Array.from({ length: count }, (_, i) => flat.subarray(i * DIMS, (i + 1) * DIMS));
};

/** OpenAI returns unit vectors, so a dot product is already the cosine. */
function dot(a, b) {
  let sum = 0;
  for (let i = 0; i < DIMS; i++) sum += a[i] * b[i];
  return sum;
}

async function embed(texts) {
  const ai = openai();
  if (!ai) throw new Error('no OpenAI key');

  const out = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    const res = await ai.embeddings.create({
      model: config.openai.embedModel,
      input: batch,
      dimensions: DIMS,
    });
    out.push(...res.data.map((d) => d.embedding));
  }
  return out;
}

// ── building the corpus ─────────────────────────────────────────────────────

const clean = (s) => String(s || '').replace(/\s+/g, ' ').trim();

/**
 * One document per lead: its own prose plus the prose from its recent
 * activity. Per-lead rather than per-field because permission is per lead,
 * and because a note means little without knowing whose lead it is on.
 */
function leadToDocument(lead) {
  const who = [lead.companyName, lead.contactName, lead.contactTitle].filter(Boolean).join(' — ');

  const activity = (lead.activities || [])
    .map((a) => clean([a.description, a.outcome, a.notes].filter(Boolean).join('. ')))
    .filter(Boolean)
    .slice(0, 8);

  const parts = [
    who && `Lead: ${who}`,
    lead.status && `Status: ${lead.status}`,
    lead.industry && `Industry: ${lead.industry}`,
    lead.requirementDescription && `Requirement: ${clean(lead.requirementDescription)}`,
    lead.opportunity && `Opportunity: ${clean(lead.opportunity)}`,
    lead.description && `About: ${clean(lead.description)}`,
    lead.aiSummary && `Summary: ${clean(lead.aiSummary)}`,
    lead.aiPitch && `Pitch: ${clean(lead.aiPitch)}`,
    lead.notes && `Notes: ${clean(lead.notes)}`,
    lead.disqualificationReason && `Disqualified because: ${clean(lead.disqualificationReason)}`,
    activity.length && `Activity: ${activity.join(' | ')}`,
  ].filter(Boolean);

  // Fields that are only prose. A lead with none of them has nothing to
  // retrieve, and indexing its name alone would return it for everything.
  const hasProse = Boolean(
    lead.notes || lead.description || lead.aiSummary || lead.aiPitch ||
    lead.requirementDescription || lead.opportunity || lead.disqualificationReason || activity.length,
  );
  if (!hasProse) return null;

  return {
    leadId: lead.id,
    label: who || lead.id,
    text: parts.join('\n').slice(0, MAX_TEXT),
  };
}

/** Reads leads and their activity. Writes nothing. */
async function collect(organizationId) {
  const leads = await prisma.lead.findMany({
    where: { organizationId },
    orderBy: { updatedAt: 'desc' },
    take: config.rag.maxDocs,
    select: {
      id: true, companyName: true, contactName: true, contactTitle: true,
      status: true, industry: true, description: true, aiSummary: true, aiPitch: true,
      notes: true, opportunity: true, requirementDescription: true, disqualificationReason: true,
      activities: {
        orderBy: { createdAt: 'desc' },
        take: 8,
        select: { description: true, outcome: true, notes: true },
      },
    },
  });

  return leads.map(leadToDocument).filter(Boolean);
}

// ── the index ───────────────────────────────────────────────────────────────

const indexKey = (organizationId) => `${PREFIX}${organizationId}`;

// Parsing a few megabytes of base64 on every question would undo the point of
// caching it, so the unpacked index is held per process for a short while.
const LOCAL = new Map();
const LOCAL_TTL_MS = 5 * 60 * 1000;

async function readIndex(organizationId) {
  const local = LOCAL.get(organizationId);
  if (local && Date.now() - local.at < LOCAL_TTL_MS) return local.index;

  const raw = await guard.run('rag.read', (r) => r.get(indexKey(organizationId)), { timeoutMs: INDEX_TIMEOUT_MS });
  if (!raw) return null;

  try {
    const stored = JSON.parse(raw);
    const index = { ...stored, vectors: unpackVectors(stored.vectors, stored.docs.length) };
    LOCAL.set(organizationId, { index, at: Date.now() });
    return index;
  } catch (err) {
    logger.warn('RAG index unreadable, will rebuild', { organizationId, err: err.message });
    return null;
  }
}

/**
 * build(organizationId) → { docs, built }
 * Embeds every lead with prose on it and stores the result. Safe to call
 * again: it replaces the index outright rather than merging.
 */
async function build(organizationId) {
  if (!enabled()) return { docs: 0, built: false, reason: 'rag disabled' };

  const started = Date.now();
  const docs = await collect(organizationId);
  if (!docs.length) {
    logger.info('RAG: nothing to index', { organizationId });
    return { docs: 0, built: false, reason: 'no lead has any notes yet' };
  }

  const vectors = await embed(docs.map((d) => d.text));
  const payload = {
    builtAt: new Date().toISOString(),
    model: config.openai.embedModel,
    dims: DIMS,
    docs: docs.map(({ leadId, label, text }) => ({ leadId, label, text })),
    vectors: packVectors(vectors),
  };

  await guard.run('rag.write',
    (r) => r.set(indexKey(organizationId), JSON.stringify(payload), 'EX', config.rag.indexTtl),
    { timeoutMs: INDEX_TIMEOUT_MS });

  LOCAL.delete(organizationId);
  logger.info('RAG index built', { organizationId, docs: docs.length, ms: Date.now() - started });
  return { docs: docs.length, built: true };
}

/** Builds on first use, and again once the stored copy has expired. */
async function ensureIndex(organizationId) {
  const existing = await readIndex(organizationId);
  if (existing) return existing;
  await build(organizationId);
  return readIndex(organizationId);
}

// ── search ──────────────────────────────────────────────────────────────────

/**
 * search(user, query, { topK }) → { matches, note }
 *
 * Retrieval is org-wide and then filtered by what this user may see. Doing it
 * in that order costs a database round trip; doing it the other way round
 * would mean trusting the index to hold a permission decision, and the index
 * is a cache.
 */
async function search(user, query, { topK = config.rag.topK } = {}) {
  if (!enabled()) return { matches: [], note: 'Note search is not enabled.' };

  const index = await ensureIndex(user.organizationId);
  if (!index || !index.docs.length) {
    return { matches: [], note: 'There is nothing indexed yet — no lead has notes on it.' };
  }

  const [queryVector] = await embed([query]);

  const ranked = index.docs
    .map((doc, i) => ({ ...doc, score: dot(queryVector, index.vectors[i]) }))
    .filter((d) => d.score >= config.rag.minScore)
    .sort((a, b) => b.score - a.score)
    .slice(0, topK * 3);          // over-fetch: permission will remove some

  if (!ranked.length) return { matches: [], note: 'Nothing on record reads like that.' };

  // The permission boundary. Same clause as the web app, applied by Postgres.
  const visible = await prisma.lead.findMany({
    where: { AND: [buildLeadScope(user), { id: { in: ranked.map((d) => d.leadId) } }] },
    select: { id: true, companyName: true, contactName: true, status: true },
  });
  const allowed = new Map(visible.map((l) => [l.id, l]));

  const matches = ranked
    .filter((d) => allowed.has(d.leadId))
    .slice(0, topK)
    .map((d) => ({
      leadId: d.leadId,
      companyName: allowed.get(d.leadId).companyName,
      contactName: allowed.get(d.leadId).contactName,
      status: allowed.get(d.leadId).status,
      score: Number(d.score.toFixed(3)),
      excerpt: d.text.slice(0, 500),
    }));

  const hidden = ranked.length - ranked.filter((d) => allowed.has(d.leadId)).length;
  logger.info('RAG search', { userId: user.id, query, considered: ranked.length, returned: matches.length, hidden });

  return {
    matches,
    note: matches.length
      ? 'These came from what is written on the leads, not from a filter — quote the wording, and say the figures are not counts.'
      : 'Nothing you have access to reads like that.',
  };
}

const describe = () => (enabled() ? `on (${config.openai.embedModel}, ${DIMS}d)` : 'off');

module.exports = { search, build, ensureIndex, describe, leadToDocument, enabled, DIMS, packVectors, unpackVectors };
