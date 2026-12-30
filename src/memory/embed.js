// Embeddings for memories: semantic search, dreamer dedup, prompt relevance.
//
// Principle (AGENTS.md): embeddings find candidates; deterministic relations stay
// the truth. User tags decide identity; vectors never replace them.
//
// Pure helpers are exported for tests (no model, no network). The embedder wraps
// the OpenRouter embeddings endpoint via the shared LLM client and degrades
// gracefully: any failure logs a warning and leaves the vector missing — the
// backfill script (scripts/embed-backfill.js) catches up at deploy time.

// --- Pure vector helpers ------------------------------------------------------

export function vecToBlob(vec) {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
}

export function blobToVec(buf) {
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length || !a.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (!na || !nb) return 0;
  return dot / Math.sqrt(na * nb);
}

// Near-duplicate detection over an embedded pool. rows: [{ id, vec }]. Returns
// [[idA, idB, score], ...] sorted by score desc — merge candidates for the dreamer.
export function dedupPairs(rows, { threshold = 0.95 } = {}) {
  const pairs = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const score = cosineSimilarity(rows[i].vec, rows[j].vec);
      if (score >= threshold) pairs.push([rows[i].id, rows[j].id, score]);
    }
  }
  pairs.sort((a, b) => b[2] - a[2]);
  return pairs;
}

// Merge vector hits (relevance-ordered) with keyword hits (strength-ordered) into
// one list, keyword rows appended only when they add a row not already present.
export function mergeHybridResults(vectorHits, keywordHits, limit) {
  const seen = new Set();
  const out = [];
  for (const hit of [...vectorHits, ...keywordHits]) {
    if (seen.has(hit.id)) continue;
    seen.add(hit.id);
    out.push(hit);
    if (out.length >= limit) break;
  }
  return out;
}

// --- Embedder -----------------------------------------------------------------

export function createEmbedder({ config, store, llm, log }) {
  const enabled = config.embedding.enabled !== false;
  const model = config.embedding.model;
  const dims = config.embedding.dims;

  async function embed(text) {
    if (!enabled) throw new Error('embeddings disabled');
    const [vec] = await llm.embed({ input: String(text), model, dims });
    return vec;
  }

  // Embed + persist one memory's vector. Best-effort: a failure leaves the vector
  // missing (keyword search still works; the backfill script repairs it later).
  async function syncMemory(id, content) {
    if (!enabled) return false;
    try {
      const vec = await embed(content);
      store.setVec(id, model, dims, vecToBlob(vec));
      return true;
    } catch (err) {
      log.warn({ err: err.message, memoryId: id }, 'embedding sync failed — vector missing until backfill');
      return false;
    }
  }

  // Batch sync for the dream ops / backfill. items: [{ id, content }].
  async function syncBatch(items) {
    if (!enabled || !items?.length) return { synced: 0, failed: 0 };
    let synced = 0;
    let failed = 0;
    // One API call per row keeps failure handling simple; the pool is small.
    for (const { id, content } of items) {
      if (await syncMemory(id, content)) synced++;
      else failed++;
    }
    return { synced, failed };
  }

  // Query vector for search / relevance injection. Returns null on any failure so
  // callers fall back to keyword-only behavior.
  async function queryVec(text) {
    if (!enabled) return null;
    try {
      return await embed(text);
    } catch (err) {
      log.warn({ err: err.message }, 'embedding query failed — keyword fallback');
      return null;
    }
  }

  // Near-duplicate pairs over the current vector space, excluding reference rows
  // (their length is deliberate) — the dreamer's curate dedup input.
  function dedupCandidates(threshold) {
    const rows = store.listEmbeddable().map((r) => {
      const v = store.getVec(r.id);
      return v && v.model === model && v.dims === dims ? { id: r.id, vec: v.vec } : null;
    });
    return dedupPairs(rows.filter(Boolean), { threshold: threshold ?? config.embedding.dedupThreshold });
  }

  return { enabled, model, dims, embed, syncMemory, syncBatch, queryVec, dedupCandidates };
}
