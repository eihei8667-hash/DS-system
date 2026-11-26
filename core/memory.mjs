const MAX_SEARCH_TEXT = 12_000;
const MAX_FEATURES = 48;
const DAY = 86_400_000;

function addFeature(weights, token, weight) {
  weights.set(token, (weights.get(token) ?? 0) + weight);
}

function bucketFor(token) {
  let hash = 2_166_136_261;
  for (const character of token) {
    hash = Math.imul(hash ^ character.codePointAt(0), 16_777_619);
  }
  return hash & 4095;
}

export function indexText(text) {
  const normalized = text.slice(0, MAX_SEARCH_TEXT).normalize('NFKC').toLowerCase();
  const keywords = [];
  const weights = new Map();
  const atoms = normalized.match(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu) ?? [];
  for (const atom of atoms) {
    // A non-Han run may contain Han where scripts meet without whitespace.
    for (const run of atom.match(/[\p{Script=Han}]+|[^\p{Script=Han}]+/gu) ?? []) {
      const characters = Array.from(run);
      if (/^\p{Script=Han}/u.test(run)) {
        for (let i = 0; i < characters.length; i += 1) {
          const single = characters[i];
          keywords.push(single);
          addFeature(weights, single, 0.25);
          if (i + 1 < characters.length) {
            const pair = single + characters[i + 1];
            keywords.push(pair);
            addFeature(weights, pair, 2);
          }
          if (i + 2 < characters.length) {
            addFeature(weights, single + characters[i + 1] + characters[i + 2], 1);
          }
        }
      } else {
        const word = characters.slice(0, 64).join('');
        keywords.push(word);
        addFeature(weights, word, 2);
        for (let i = 0; i + 2 < Math.min(characters.length, 64); i += 1) {
          addFeature(weights, characters.slice(i, i + 3).join(''), 0.5);
        }
      }
    }
  }

  const buckets = new Map();
  const frequent = [...weights].sort((a, b) => b[1] - a[1]).slice(0, MAX_FEATURES);
  for (const [token, weight] of frequent) addFeature(buckets, bucketFor(token), Math.log1p(weight));
  const norm = Math.hypot(...buckets.values());
  const features = [...buckets].map(([bucket, weight]) => [bucket, weight / norm]);
  return { keywords, features };
}

export class Memory {
  constructor(store, { recentLimit = 8, relatedLimit = 5, searchLimit = 180, factLimit = 10, now = Date.now } = {}) {
    this.store = store;
    this.recentLimit = recentLimit;
    this.relatedLimit = relatedLimit;
    this.searchLimit = searchLimit;
    this.factLimit = factLimit;
    this.now = now;
  }

  recall(event, { beforeId } = {}) {
    if (!promptable(event)) return { recent: [], related: [], facts: [] };
    const recent = this.store.recentEpisodes(event, beforeId, this.recentLimit);
    const facts = this.store.getFacts(event, this.factLimit);
    if (this.relatedLimit === 0) return { recent, related: [], facts };
    const { keywords, features } = indexText(event.text);
    const terms = [...new Set(keywords)].slice(0, MAX_FEATURES);
    const keywordQuery = terms.map(term => '"' + term + '"').join(' OR ');
    const keywordMatches = this.store.findKeyword(event, keywordQuery, beforeId, this.searchLimit);
    const vectorMatches = this.store.findVector(event, features, beforeId, this.searchLimit);
    const recentIds = new Set(recent.map(episode => episode.episodeId));
    const scores = new Map();
    keywordMatches.forEach((id, index) => {
      if (!recentIds.has(id)) scores.set(id, 1 / (8 + index));
    });
    vectorMatches.forEach((id, index) => {
      if (!recentIds.has(id)) scores.set(id, (scores.get(id) ?? 0) + 0.75 / (8 + index));
    });
    const now = this.now();
    const relatedIds = this.store.getEpisodeRankDetails(event, [...scores.keys()])
      .map(episode => {
        const ageDays = Math.max(0, now - Date.parse(episode.occurredAt)) / DAY;
        const recency = 0.35 + 0.65 / (1 + ageDays / 45);
        const uses = 1 + Math.min(0.35, 0.08 * Math.log1p(episode.recallCount));
        const speaker = episode.sameActor ? 1.2 : 1;
        return { episode, score: scores.get(episode.episodeId) * recency * uses * speaker };
      })
      .sort((a, b) => b.score - a.score || b.episode.episodeId - a.episode.episodeId)
      .slice(0, this.relatedLimit)
      .map(({ episode }) => episode.episodeId);
    const loaded = new Map(this.store.getEpisodes(event, relatedIds).map(episode => [episode.episodeId, episode]));
    const related = relatedIds.flatMap(id => loaded.has(id) ? [loaded.get(id)] : []);
    return { recent, related, facts, quoted: this.store.quotedEpisode(event) };
  }

  recordUse(episodes) {
    this.store.touchRecall(episodes.map(episode => episode.episodeId));
  }
}
import { promptable } from './sensitivity.mjs';

