import { createHash } from 'node:crypto';
import { liveChannels, loginFromM3uUrl } from '@profullstack/stream-providers/xtream';
import { canSealFor, ensurePlaylistKey, open, openOrLocked, seal } from '@tipoff/auth';
import { config } from '@tipoff/config';
import * as q from '@tipoff/db/queries';
import {
  broadcastTerms,
  marketsWithOwnChannels,
  matchTerms,
  nameMatchRank,
  normaliseTeam,
  parseM3uStream,
  rankChannelsForFixture,
} from '@tipoff/sports';
import { lineAllowance } from './line.js';
import { lineInfo } from './panel.js';
import { readSpill, spillToDisk } from './spill.js';

export { isPlaylist, rewritePlaylist, signUrl, unsignUrl } from './hls.js';
export { lineAllowance } from './line.js';
export { maskPlaylistUrl } from './mask.js';
export { lineInfo, panelApiUrl } from './panel.js';
export { firstLiveChannel, probeStream, sniffBytes, verdictToStore } from './probe.js';
export { claimStreamSlot, openStream, streamSlotsOpen } from './proxy.js';
export { assertPublicUrl, fetchPublic, isPrivateIp } from './publicurl.js';
export { playlistSource } from './source.js';

/**
 * Importing and reading a reader's own channel list.
 *
 * The whole feature is one person's subscription, used by that person. Nothing
 * here takes an id without a user id beside it, nothing is cached across accounts,
 * and the credentials only ever travel back to the account that supplied them.
 */

/**
 * Fetch the list and store it.
 *
 * The fetch happens once at import rather than per page view: a provider list is
 * most of a megabyte, and re-pulling it on every fixture would hammer the reader's
 * own line -- which is the thing that gets a subscription cut off.
 *
 * Errors are recorded against the row rather than thrown at the reader as a stack
 * trace, because every one of them is something they can act on: a typo in the URL,
 * an expired line, a provider that is down.
 */
/**
 * Turn a raw fetch/DNS error into a line a reader can act on.
 *
 * A provider that is simply gone shows up as `getaddrinfo ENOTFOUND host` -- which
 * is what every one of the dead IPTV hosts in production reads as -- and that is
 * noise to a reader. A non-OK HTTP status is left as-is ("the provider answered
 * 884"): it is already short, and the number is the one fact worth keeping when a
 * panel answers with something non-standard.
 */
function humaniseFetchError(err) {
  const m = String(err?.message ?? err);
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(m)) {
    return "we could not find that address — the provider's domain is not responding";
  }
  if (/ECONNREFUSED/i.test(m)) return 'the provider refused the connection';
  if (/ECONNRESET|EPIPE|socket hang up|other side closed/i.test(m)) {
    return 'the connection to the provider dropped';
  }
  if (/certificate|self-signed|TLS|SSL|unable to verify/i.test(m)) {
    return "the provider's security certificate could not be verified";
  }
  return m;
}

/**
 * A status that means "your IP is not welcome" rather than "this list is wrong".
 *
 * Many IPTV panels refuse a datacenter IP outright: 403/429/451 are the standard
 * forbiddings, and some answer with a vendor-custom code above the real HTTP range
 * -- the one that prompted this is `884` from an nginx panel (`4kmedia.us`), which
 * the same line serves fine to a home connection. Those are worth retrying through
 * the fleet's residential egress. A plain 404 or 401 is the provider answering
 * honestly (wrong address, bad credential) and must NOT trigger a retry, so a typo
 * never drags a whole catalogue over a home uplink.
 */
export const looksIpBlocked = (status) =>
  status === 403 || status === 429 || status === 451 || status > 599;

/**
 * Build an M3U from the Xtream API when the panel forbids the raw get.php.
 *
 * A growing number of panels answer get.php with a forbidding or vendor-custom
 * code (4kmedia's is `884`) while still serving `player_api.php` -- the same
 * channels behind a different door, to push their own app. We walk the API
 * (live categories + streams) and hand the existing M3U parser the list it would
 * have downloaded. The per-channel play URL is the standard `…/live/u/p/<id>.ts`,
 * which the reader's player and our proxy already understand.
 *
 * Returned as a stream so it flows through spillToDisk like any other body. The
 * API's own calls are direct-first, proxy-on-block, same as the get.php fetch.
 */
async function xtreamBodyStream(login) {
  const headers = { 'user-agent': 'curl/8.5.0 (+https://tipoffwatch.com)' };
  const fetchImpl = async (u) => {
    let r = await fetch(u, { headers, signal: AbortSignal.timeout(60_000) });
    if (!r.ok && looksIpBlocked(r.status) && config.sports.proxyUrl) {
      r = await fetch(u, {
        headers,
        signal: AbortSignal.timeout(60_000),
        proxy: config.sports.proxyUrl,
      });
    }
    return r;
  };
  const channels = await liveChannels(login, { fetchImpl });
  if (!channels.length) throw new Error('that line has no live channels');
  const esc = (v) => String(v ?? '').replace(/"/g, '');
  let m3u = '#EXTM3U\n';
  for (const c of channels) {
    const attrs = [
      c.tvgId ? `tvg-id="${esc(c.tvgId)}"` : '',
      c.chno != null ? `tvg-chno="${c.chno}"` : '',
      c.logo ? `tvg-logo="${esc(c.logo)}"` : '',
      `group-title="${esc(c.group)}"`,
    ]
      .filter(Boolean)
      .join(' ');
    m3u += `#EXTINF:-1 ${attrs},${c.name}\n${c.url}\n`;
  }
  return new Response(m3u).body;
}

export async function importPlaylist({ userId, playlistId = null, url, label, knownHash = null }) {
  if (!config.playlists.enabled) throw new Error('playlists are not configured');

  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error('That does not look like a URL.');
  }
  if (!/^https?:$/.test(parsed.protocol)) {
    throw new Error('The list must be an http:// or https:// address.');
  }

  /*
   * What was stored before this attempt, so a failed one can be undone.
   *
   * The address is written before the fetch, because an error has to be recorded
   * against a row and a first-time add has no row until this runs. The cost was
   * that a typo replaced a working address with a broken one and there was no way
   * to read the old value back -- the credential was sealed, so "paste it again"
   * meant "keep a copy of it somewhere else", which is exactly what sealing it was
   * supposed to make unnecessary.
   */
  /*
   * Which row this import is about, and what it held before.
   *
   * `previous` used to be "the reader's list", because there could only be one.
   * Now it is the list being imported INTO, and only when the caller named one --
   * an add with no id is a brand new provider, which has no previous address to
   * roll back to and must not be compared against somebody's other subscription.
   */
  const previous = playlistId ? await q.getPlaylistFor({ userId, playlistId }) : null;

  const saved = await q.savePlaylist({
    userId,
    playlistId,
    label: label || parsed.hostname,
    sourceUrl: seal(url, userId),
  });
  // Every write below is against THIS row. Without it an import into a reader's
  // second provider would wipe the channels of their first: the channel and status
  // writers fall back to "their first list" when given no id.
  const targetId = saved?.id ?? playlistId ?? null;

  /**
   * Put back the address that was working, and say which one failed.
   *
   * Only when the address actually changed. A refresh, or a save of the same URL,
   * re-submits what is already stored, and rolling that back to itself would be a
   * write for nothing -- and would clear an error the reader is meant to see.
   */
  const restorePrevious = async () => {
    /*
     * An ADD that failed is KEPT, not deleted.
     *
     * Deleting it was meant to spare the reader a broken row they would have to
     * remove by hand -- but it made a far worse bug: a provider that does not
     * answer on the first try (a line that is briefly down, or one typed while the
     * host is flapping) meant the add silently did nothing at all. Reported as
     * "adding a new one doesn't save", which is exactly right. A new add has no
     * earlier working address to protect, so the row stays with its error on it,
     * the settings page shows it, and the poller retries it on a backoff.
     */
    if (!previous) return 'kept';
    // Compared unsealed: seal() carries a random nonce, so two ciphertexts of the
    // same URL never match and a ciphertext comparison would always roll back.
    const before = open(previous.source_url, userId);
    // A refresh, or a re-save of the same address, has nothing to roll back to --
    // and claiming "your previous address is still saved" when it never moved
    // would be a lie. It stays a plain failure.
    if (!before || before === url) return 'same';
    /*
     * The previous line was ALREADY failing, so there is no working credential to
     * put back. Let the reader's new address stand even if it did not answer yet:
     * snapping back to a dead provider they are trying to replace is the other
     * half of "I can't change my list". (The dead IPTV host that prompted this had
     * 1.4M channels stored but its domain no longer resolves at all.)
     */
    if (previous.last_error) return 'kept';
    // A line that WAS working, edited to an address that does not answer: put the
    // working one back untouched, so a typo never costs the reader a sealed
    // credential they cannot read back.
    await q.savePlaylist({
      userId,
      playlistId: targetId,
      label: previous.label,
      sourceUrl: previous.source_url,
    });
    return 'restored';
  };

  /*
   * Downloaded to a file, hashed on the way past, and not parsed yet.
   *
   * This has been through three shapes and the reason is always memory. It was
   * `await res.text()` plus a hash of that string plus a split into an array of
   * every line: three copies of the file, most of a gigabyte on a 300,000-entry
   * catalogue -- which on the sibling site, running this same code beside its
   * HTTP server, filled the accept queue and had the edge answering "connection
   * dial timeout" every five minutes while the deployment still reported SUCCESS.
   *
   * Then it streamed, holding no file but every entry, which is what the size
   * ceiling was really protecting: 583MB of provider catalogue is roughly 2.6
   * million entries and that array alone does not fit. Raising the ceiling would
   * have turned a refusal into an out-of-memory kill.
   *
   * So the body goes to disk. Nothing whole is resident at any point, the ceiling
   * is gone, and the unchanged poll below -- the common case, because the
   * numbered event slots are rewritten near kickoff and the other 7,000 entries
   * sit still -- now costs a hash rather than a full parse that is thrown away.
   *
   * `spilled` must be discarded on every path out of here, including the throws.
   */
  const hash = createHash('sha256');
  let bytes = 0;
  /** The file the body landed in. Not `parsed` -- that name is the URL, above. */
  let spilled = null;
  try {
    const headers = { 'user-agent': 'curl/8.5.0 (+https://tipoffwatch.com)' };
    const pull = (proxy) =>
      fetch(url, { signal: AbortSignal.timeout(60_000), headers, ...(proxy ? { proxy } : {}) });

    // Direct first: the common case, and it keeps other people's catalogues off
    // our home uplink. Only when a provider blocks our datacenter IP (see
    // looksIpBlocked -- 403/429/451 or a vendor-custom code like 884) do we retry
    // once through the residential egress, which the line accepts because it is a
    // home IP. A 404/401 is left to stand as the honest answer it is.
    let res = await pull(null);
    if (!res.ok && looksIpBlocked(res.status) && config.sports.proxyUrl) {
      res.body?.cancel().catch(() => {});
      res = await pull(config.sports.proxyUrl);
    }

    const cap = config.playlists.maxBytes;

    // What spillToDisk reads: normally the provider's body, but when the panel
    // forbids the raw M3U (a block-like status on an Xtream get.php line) we build
    // the same list from its player_api instead -- the channels behind a different
    // door. Anything that is not an Xtream line keeps the honest status.
    let body;
    const apiLogin = !res.ok && looksIpBlocked(res.status) ? loginFromM3uUrl(url) : null;
    if (apiLogin) {
      res.body?.cancel().catch(() => {});
      body = await xtreamBodyStream(apiLogin);
    } else {
      if (!res.ok) throw new Error(`the provider answered ${res.status}`);
      // Only when an operator has actually set a ceiling. Checked before reading so
      // that a wrong URL pointing at something huge costs one header round trip.
      const len = Number(res.headers.get('content-length') ?? 0);
      if (cap > 0 && len > cap) {
        throw new Error(`that list is ${Math.round(len / 1e6)}MB, which is larger than we store`);
      }
      if (!res.body) throw new Error('the provider sent no body');
      body = res.body;
    }

    spilled = await spillToDisk(body, {
      onChunk: (chunk) => {
        bytes += chunk.byteLength ?? chunk.length;
        // Throwing here abandons the download and removes the file. A provider
        // that lies in its content-length, or sends none at all, is stopped
        // mid-flight rather than after we have already taken the whole thing.
        if (cap > 0 && bytes > cap) {
          throw new Error('that list is larger than we store');
        }
        hash.update(chunk);
      },
    });
  } catch (err) {
    const message =
      err.name === 'TimeoutError' ? 'the provider did not respond' : humaniseFetchError(err);
    const outcome = await restorePrevious();
    await q.markPlaylistError({ userId, playlistId: targetId, error: message });
    if (outcome === 'restored') {
      throw new Error(
        `Could not read that list: ${message}. Your previous address is still saved.`,
      );
    }
    if (outcome === 'kept') {
      // Saved -- the fetch is what failed. Say so, or it reads as "nothing happened".
      throw new Error(
        `Saved your address, but we could not read the list yet: ${message}. We will keep checking — edit or remove it below.`,
      );
    }
    throw new Error(`Could not read that list: ${message}`);
  }

  // Hash the body before parsing it. The provider offers no conditional request --
  // no ETag, no Last-Modified, and If-Modified-Since is answered with a full 200 --
  // so the download cannot be avoided, but the 7,000-row rewrite behind it can.
  // Most polls see a byte-identical file: the numbered event slots are rewritten
  // near kickoff and the other 7,000 entries sit still.
  const contentHash = hash.digest('hex');

  try {
    if (knownHash && knownHash === contentHash) {
      await q.markPlaylistFresh({
        userId,
        playlistId: targetId,
        contentHash,
        nextAt: nextRefreshAt(bytes),
      });
      // Asked even when the list is byte-identical: the connection count is a fact
      // about the account, and a provider that upgrades a line to two connections
      // does not rewrite the playlist to say so.
      await askPanel(userId, url);
      return { channels: null, unchanged: true };
    }

    /*
     * Parsed out of the file and into Postgres in one pass, a batch at a time.
     *
     * `onEntries` hands over what each chunk produced and the parser forgets it;
     * `append` is awaited, so the parse runs at the speed of the inserts and the
     * memory this costs is one batch rather than one catalogue. That is the whole
     * reason a 583MB list is now storable: nothing here scales with its size.
     *
     * It all happens inside one transaction that begins by deleting the old rows,
     * so a failure halfway through -- a torn file, a provider that answered with a
     * login page -- leaves the reader with the channels they already had rather
     * than a partial import.
     */
    let truncated = false;
    let stored = 0;
    try {
      stored = await q.replacePlaylistChannels({
        userId,
        playlistId: targetId,
        fill: async (append) => {
          const list = await parseM3uStream(readSpill(spilled.path), {
            max: config.playlists.maxChannels,
            onEntries: (entries) => append(entries.map((c) => toChannelRow(c, userId))),
          });
          // Only reachable when an operator has set PLAYLIST_MAX_CHANNELS: the
          // parser says so directly, where a length comparison could only infer it.
          truncated = list.truncated;
        },
      });
    } catch (err) {
      /*
       * By name rather than `instanceof`.
       *
       * The class travels through a transaction callback and, in tests, through
       * a mocked module -- two module instances mean two distinct classes and an
       * `instanceof` that is false for the very error it was written to catch.
       * A wrong answer there reports "no channels found" as an unhandled fault.
       */
      if (err?.name !== 'EmptyPlaylistError') throw err;
      // Reached something, but not a playlist. Same rollback as a failed fetch: a
      // URL that answers with a login page is a typo like any other. The delete
      // that opened the transaction went back with it, so the old rows stand.
      const outcome = await restorePrevious();
      await q.markPlaylistError({
        userId,
        playlistId: targetId,
        error: 'no channels found in that file',
      });
      if (outcome === 'restored') {
        throw new Error(
          'No channels found in that file — is it an M3U playlist? Your previous address is still saved.',
        );
      }
      if (outcome === 'kept') {
        throw new Error(
          'Saved your address, but that file had no channels — is it an M3U playlist? We will keep checking; edit or remove it below.',
        );
      }
      throw new Error('No channels found in that file — is it an M3U playlist?');
    }

    await q.markPlaylistFresh({
      userId,
      playlistId: targetId,
      contentHash,
      nextAt: nextRefreshAt(bytes),
    });
    await askPanel(userId, url);
    return {
      channels: stored,
      truncated,
      unchanged: false,
      // Which row this landed in. A caller adding one list among several has to be
      // able to act on the row it just created -- marking it managed, say -- rather
      // than looking it up again and guessing which of them was the new one.
      playlistId: targetId,
    };
  } finally {
    // Every path out of here, including the throws above: a temp file nobody
    // deletes is a disk that fills up one import at a time.
    await spilled.discard();
  }
}

/**
 * One parsed entry, as it is stored.
 *
 * At module scope because it runs a few million times on a full catalogue and
 * there is no reason to rebuild the closure for every batch.
 */
function toChannelRow(c, ownerId) {
  return {
    title: c.title,
    // The provider's own group-title, verbatim. Not mapped onto our leagues: every
    // provider names these differently and a wrong mapping is worse than the raw
    // string, which at least matches what the reader sees in their own player.
    groupTitle: c.group ?? null,
    // Worked out once here rather than per read, because the URL it is derived
    // from is sealed at rest -- recomputing it on a page would mean decrypting
    // several thousand rows to look at their paths.
    kind: c.kind ?? null,
    // Sealed individually: each one is the same credential with a channel id on
    // the end, so a leak of any single row is a leak of the line.
    streamUrl: seal(c.url, ownerId),
    normTitle: normaliseTeam(c.title),
  };
}

/**
 * Ask the provider how many streams this line permits, and remember the answer.
 *
 * After the list is stored, never instead of it: a panel that is slow or missing
 * must not turn a working import into a failure. Null is written as readily as a
 * number -- a list that stops being an Xtream panel stops being held to the old
 * panel's word.
 */
async function askPanel(userId, url) {
  let info = null;
  try {
    info = await lineInfo(url);
  } catch {
    // lineInfo answers null for everything it anticipates; this is the rest.
  }
  // try/catch rather than .catch(): a database module that has been swapped for
  // a fake in a test may not carry this query at all, and a synchronous
  // TypeError there must not be what fails an import.
  try {
    await q.recordPanelInfo({
      userId,
      maxConnections: info?.maxConnections ?? null,
      activeConnections: info?.activeConnections ?? null,
      status: info?.status ?? null,
      expiresAt: info?.expiresAt ?? null,
    });
  } catch {
    // The list is stored; the count is a nicety.
  }
}

/**
 * How many streams THIS account's line may carry at once, for the proxy.
 *
 * One narrow read per stream start. The ceiling comes from config and the rest
 * from the row; see line.js for how they combine. An account with no list at all
 * gets one, which is what the proxy enforced for everyone before this existed.
 *
 * Takes the line it is about. Without one it answers for the reader's first,
 * which is the same row for an account with a single list and a defined one for
 * an account with several -- where the old id-less read returned whichever came
 * back first and could report the wrong subscription's cap.
 *
 * @param {string} userId
 * @param {{playlistId?: number|null}} [opts]
 */
export async function lineAllowanceFor(userId, { playlistId = null } = {}) {
  const row = await q.lineOf(userId, { playlistId }).catch(() => null);
  return lineAllowance(row, config.playlists.proxy.maxPerUser);
}

/**
 * When this list may next be polled.
 *
 * Jittered by up to a quarter of the interval so that a hundred accounts added on
 * the same afternoon do not all fetch on the same tick forever after -- which is
 * the shape of traffic a provider notices.
 */
/**
 * When to poll this list again, scaled by how big it is.
 *
 * The provider supports no conditional request, so every poll downloads the whole
 * file whether or not a byte changed. Five minutes is right for a channel lineup
 * and ruinous for a full VOD catalogue: a 38MB list on a five-minute cycle pulls
 * 11GB a day off the reader's own subscription from a datacenter IP, which is how
 * a line gets flagged.
 *
 * So the interval is the configured minimum or size/rate, whichever is longer. An
 * ordinary list is unaffected; a large one is polled proportionally less often.
 * The jitter stops every list on a deploy waking up in the same second.
 */
function nextRefreshAt(bytes = 0) {
  const floorMs = config.playlists.refreshMinutes * 60_000;
  const scaledMs = (bytes / config.playlists.refreshBytesPerMinute) * 60_000;
  const base = Math.max(floorMs, scaledMs);
  return new Date(Date.now() + base + Math.floor(Math.random() * base * 0.25));
}

/** Re-read the stored URL. Same import path, so the same limits apply. */
export async function refreshPlaylist(userId, { playlistId = null, knownHash = null } = {}) {
  const row = playlistId
    ? await q.getPlaylistFor({ userId, playlistId })
    : await q.getPlaylist(userId);
  if (!row) throw new Error('You have not added a list.');
  const url = open(row.source_url, userId);
  if (!url) throw new Error('That stored list could not be read. Please add it again.');
  /*
   * The id goes through, and it is load-bearing rather than tidy.
   *
   * importPlaylist adds a list when it is given no id. A refresh that omitted it
   * would therefore INSERT a fresh row every time it ran -- so the five-minute
   * poller would have quietly manufactured a duplicate list per cycle, each one
   * re-fetching the same provider, until the account hit the cap.
   */
  return importPlaylist({ userId, playlistId: row.id, url, label: row.label, knownHash });
}

/**
 * Poll every list that is due.
 *
 * Sequential rather than concurrent, deliberately. These are other people's
 * subscriptions and the file is ~800KB each; pulling a dozen at once from one
 * datacenter IP is exactly the traffic pattern that gets a line cut off. One at a
 * time is slower and invisible, which is the correct trade for a background job.
 */
export async function refreshDuePlaylists({ log = console.log, limit = 25 } = {}) {
  const due = await q.playlistsDueForRefresh({ limit });
  if (due.length === 0) {
    /*
     * Say so out loud, rather than returning in silence.
     *
     * This tick logged nothing at all when there was nothing due, which made a
     * poller that was idle indistinguishable from a poller that was never
     * registered -- and that is exactly the question asked of it: "is the
     * five-minute refresh actually running?" could not be answered from the logs,
     * because the healthy state and the broken state both printed nothing.
     *
     * The next due time comes with it, so one line answers both "is it alive" and
     * "why has it not fetched".
     */
    const [next] = await q.nextPlaylistRefreshAt();
    log(
      `[playlists] nothing due${next?.next_at ? `, next at ${new Date(next.next_at).toISOString()}` : ' (no lists stored)'}`,
    );
    return { checked: 0, changed: 0, failed: 0 };
  }

  let changed = 0;
  let failed = 0;
  let locked = 0;
  for (const row of due) {
    // The address is sealed with the reader's own vault. A locked reader's list
    // waits for them to unlock; it is not an error and is not backed off.
    if (!(await ensurePlaylistKey(row.user_id))) {
      locked++;
      await q.postponePlaylistRefresh({ userId: row.user_id, playlistId: row.id }).catch(() => {});
      continue;
    }
    try {
      // By id: a reader can have several lists due at once, and refreshing "their
      // list" would poll the first one repeatedly and never touch the others.
      const r = await refreshPlaylist(row.user_id, {
        playlistId: row.id ?? null,
        knownHash: row.content_hash,
      });
      if (!r.unchanged) changed++;
    } catch {
      // markPlaylistError has already recorded it and set the back-off; a provider
      // being down must not stop the other lists being polled.
      failed++;
    }
  }

  log(`[playlists] ${due.length} due, ${changed} changed, ${failed} failed, ${locked} locked`);
  return { checked: due.length, changed, failed, locked };
}

/**
 * The provider tags that mean "some other sport", cached for the process.
 *
 * Read from the leagues table rather than written down here: which abbreviation
 * belongs to which sport is data, it changes as leagues are added, and a copy of
 * it in code goes stale without anybody noticing. A few hundred rows of two short
 * columns, so the cache is about not doing it per page view rather than about
 * size.
 *
 * Empty on any failure, and empty is the safe direction: the guard is a veto, so
 * losing it returns the matcher to the behaviour it had before, rather than
 * refusing everything.
 */
let markerCache = { at: 0, rows: null };
const MARKER_TTL_MS = 10 * 60_000;

async function foreignMarkersFor(sport) {
  // No sport on the fixture means nothing can be judged foreign to it. Returning
  // every marker here would be the veto refusing the whole list.
  if (!sport) return [];

  if (!markerCache.rows || Date.now() - markerCache.at > MARKER_TTL_MS) {
    try {
      markerCache = { at: Date.now(), rows: await q.leagueSportMarkers() };
    } catch {
      markerCache = { at: Date.now(), rows: [] };
    }
  }
  return (markerCache.rows ?? []).filter((r) => r.sport !== sport).map((r) => r.abbreviation);
}

/**
 * Which of this reader's channels is carrying this fixture.
 *
 * Titles are matched with both team names required, so a channel that merely
 * mentions one club is rejected. Returns unsealed URLs, so the caller must already
 * have established that the requester owns them.
 */
/**
 * How long a "yes, this is streaming" verdict is worth trusting.
 *
 * Ten minutes, which is short. A provider slot that works at kick-off can be an
 * error page by half time -- that is the normal behaviour of these lines, not an
 * edge case -- so a stale yes is exactly the thing being fixed here. Long enough
 * that opening the page twice does not probe twice.
 */
const VERDICT_TTL_MS = 10 * 60 * 1000;

const freshEnough = (at) => Boolean(at) && Date.now() - new Date(at).getTime() < VERDICT_TTL_MS;

/** How many rows one subscription may contribute to a single answer. */
const PER_LINE = 10;

/**
 * Keep the ranked order, but stop any one line from filling the whole answer.
 *
 * A reducer rather than a sort, because the input is already in the order the
 * ranker chose and re-sorting by provider would throw that away: the best match
 * has to stay the first row of its line.
 */
export function perLine(limit) {
  const seen = new Map();
  return (out, row) => {
    const key = row.playlistId ?? 'unknown';
    const n = seen.get(key) ?? 0;
    if (n >= limit) return out;
    seen.set(key, n + 1);
    out.push(row);
    return out;
  };
}

export async function ownChannelsFor({ userId, fixture }) {
  const none = { hasList: false, channelCount: 0, matches: [], competition: [] };
  if (!config.playlists.enabled || !userId) return none;

  /*
   * Narrowed in the database, ranked in JavaScript.
   *
   * This used to load the whole list. That was free at seven thousand entries and
   * is not at three hundred thousand -- a provider that exposes its VOD catalogue
   * ships one -- so the rows that could not possibly match are dropped by an index
   * before they are ever sent. The ranker below is unchanged and still decides
   * everything; this only decides what it is shown.
   *
   * The count is fetched separately because it is still owed to the page even when
   * nothing matched: "none of your 7,059 channels name this" is an answer, and it
   * used to come free from having loaded them all.
   */
  const [channelCount, rows] = await Promise.all([
    q.playlistChannelCount(userId),
    q.playlistCandidates(userId, { terms: matchTerms(fixture) }),
  ]);
  if (channelCount === 0) return none;
  // Locked vault: the entries are sealed with the reader's key, which this
  // process does not hold. The page says so and offers the unlock.
  if (!canSealFor(userId))
    return { hasList: true, channelCount, locked: true, matches: [], competition: [] };
  if (rows.length === 0) return { hasList: true, channelCount, matches: [], competition: [] };

  const ranked = rankChannelsForFixture(
    rows.map((r) => ({ id: r.id, title: r.title, url: r.stream_url })),
    fixture,
  );
  const matches = [...ranked.certain, ...ranked.likely];

  // The count comes back even when nothing matched, and that is the point. Showing
  // nothing at all is indistinguishable from the feature being broken -- which is
  // exactly how it read when a list was added and no game ever lit up. "None of
  // your 7,059 channels look like they have this" is an answer; silence is not.
  // The id travels so a verdict from a probe can be written back to the row it
  // came from. rankChannelsForFixture only preserves the fields it is handed, so
  // it has to be carried in as well as out.
  const byId = new Map(rows.map((r) => [r.id, r]));
  const unseal = (list) =>
    list
      .map((m) => {
        const row = byId.get(m.id);
        return {
          id: row?.id ?? null,
          title: m.title,
          // The provider's own shelf for this entry, so a row can say what it is
          // rather than being a bare name among several thousand. Never mapped
          // onto our own leagues -- see 0023.
          group: row?.group_title ?? null,
          kind: row?.kind ?? null,
          // WHICH of the reader's lines this is on. The matches from every provider
          // are ranked together into one list, so without this a reader with two
          // subscriptions cannot tell which one a row will play from -- and cannot
          // tell why one row works while the one under it says the line is busy,
          // since each provider has its own connection allowance.
          playlistId: row?.playlist_id ?? null,
          providerLabel: row?.playlist_label ?? null,
          providerManaged: row?.playlist_managed === true,
          // openOrLocked: a channel still on the old key mid-migration is skipped.
          url: openOrLocked(m.url, userId).value,
          // What we last learned about this slot, so the page does not re-probe
          // something confirmed a moment ago. A verdict older than this is worth
          // nothing: these slots come and go during the day, which is the entire
          // reason the list needs checking rather than trusting.
          verified: row?.is_live === true && freshEnough(row.checked_at),
        };
      })
      .filter((m) => m.url)
      // Per LINE, not ten across all of them.
      //
      // The matches from every provider are ranked into one list, so a flat cap
      // let one subscription take every slot and the other vanish -- which reads
      // exactly like the site only using one of them. Measured on an account
      // with a 7,059-entry list and a 1,417,873-entry one: the big list can fill
      // ten rows on its own. Ranking still decides the order within a line; this
      // only guarantees each line gets to speak.
      .reduce(perLine(PER_LINE), []);

  return {
    hasList: true,
    channelCount,
    matches: unseal(matches),
    // Channels for the SERIES rather than this fixture -- a 24/7 "F1 TV" carries
    // whatever Formula 1 is on. Shown separately so the page never claims more
    // than it knows.
    competition: unseal(ranked.competition),
  };
}

/**
 * The same question, asked from a fixture page.
 */
export async function ownChannelsForEvent({ userId, event }) {
  return ownChannelsFor({
    userId,
    fixture: {
      home: event.home_name,
      away: event.away_name,
      // Carried so a race, a fight card or a tournament -- which have no two sides
      // and so could never match on teams -- have something to match on.
      eventName: event.name,
      leagueName: event.league_name,
      leagueAbbr: event.league_abbr,
      // What sport this is, so a title naming a DIFFERENT one cannot be offered as
      // a channel for this competition: "Major League Soccer" and "Major League
      // Baseball" are separated by exactly one word, and this is that word.
      sport: event.sport,
      // What the provider's own tag would have to say for this NOT to be our game.
      foreignMarkers: await foreignMarkersFor(event.sport),
      // What the reader can actually understand. English by default, because
      // that is who these brands are written for; a provider tag in another
      // language is dropped rather than offered. Untagged entries -- most of a
      // list -- are never filtered, only the ones the provider labelled.
      languages: config.playlists.languages,
    },
  });
}

/**
 * And from a participant's own page, which never asked it.
 *
 * The sibling brand had the same gap and it was reported there first: a page a
 * reader reaches by searching for something to watch listed upcoming fixtures and
 * never once consulted their own list. Here the useful answer is usually the
 * competition tier -- a 24/7 club or league channel carries whatever that club is
 * doing -- so a team with no fixture today still has something to offer.
 *
 * One side, not two: `eventName` is the branch of the ranker built for a thing
 * with no opponent, which is exactly what a team page is.
 */
export async function ownChannelsForTeam({ userId, team }) {
  return ownChannelsFor({
    userId,
    fixture: {
      home: null,
      away: null,
      eventName: team.display_name ?? team.name,
      leagueName: team.league_name,
      leagueAbbr: team.league_abbr,
      // Same guard as the fixture pages: the competition tier is most of what a
      // team page shows, so it is exactly where another sport's channels would be
      // most visible.
      sport: team.sport,
      foreignMarkers: await foreignMarkersFor(team.sport),
      languages: config.playlists.languages,
    },
  });
}

/**
 * Which of the SHARED lists is carrying this event.
 *
 * The same matching as ownChannelsForEvent, over other people's rows, and it
 * exists only because the owner of a line asked for one. Everything about this
 * table was built to make it impossible -- see migration 0024 for what the owner
 * is actually agreeing to -- so the differences from the private path are all
 * deliberate:
 *
 *   - The stream URL is NOT unsealed here. A shared entry is playable through the
 *     proxy and nowhere else, because every other route hands the reader the URL
 *     itself, and that URL carries the owner's provider username and password. A
 *     shared list that also handed out credentials would last exactly as long as
 *     it took one person to paste one.
 *   - Each row carries its owner, because the connection ceiling belongs to the
 *     owner's line rather than to whoever is watching.
 *   - Rows are keyed by channel id, so the routes can look one up without a
 *     viewer to scope by.
 *
 * @param {{viewerId: string|null, event: object}} args
 */
/**
 * Who a provider says is carrying this fixture, as a flat list of names.
 *
 * The view has its own parser for the same column, because it renders the markets
 * as a picker and needs the countries; this wants only the names, and wants them
 * without importing the view. `broadcast_markets` arrives as jsonb or as the
 * string of it depending on the path, and the flat `broadcast` column is the
 * fallback for a row written before the markets existed.
 *
 * @param {object} event
 */
export function broadcastersFor(event) {
  const raw = event?.broadcast_markets;
  let parsed = raw;
  if (typeof raw === 'string') {
    try {
      parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
  }
  if (Array.isArray(parsed)) {
    const names = parsed.flatMap((m) => (Array.isArray(m?.channels) ? m.channels : []));
    if (names.length) return [...new Set(names.filter(Boolean))];
  }
  return [
    ...new Set(
      String(event?.broadcast ?? '')
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean),
    ),
  ];
}

/** How many stations of one network to offer. The same cap the owner's own page uses. */
const SHARED_PER_NETWORK = 3;

export async function sharedChannelsForEvent({ viewerId, event }) {
  const none = { channels: [], network: [], owners: 0 };
  if (!config.playlists.enabled || !viewerId) return none;

  const fixture = {
    home: event.home_name,
    away: event.away_name,
    // Carried so a race, a fight card or a tournament -- which have no two sides
    // and so could never match on teams -- have something to match on.
    eventName: event.name,
    leagueName: event.league_name,
    leagueAbbr: event.league_abbr,
    // See the note in ownChannelsForEvent: the sport is what keeps one league's
    // channels out of another league's tier when their names rhyme.
    sport: event.sport,
    foreignMarkers: await foreignMarkersFor(event.sport),
  };

  /*
   * Narrowed across the WHOLE shared set, the same way the owner's own page is.
   *
   * This used to take the first 20,000 rows by position and rank those. On a
   * 300,000-entry VOD catalogue the channel carrying a given fixture is usually
   * past that, so the owner saw it and everybody they shared with saw nothing --
   * which reads exactly like sharing being broken. The count comes back separately
   * so an empty result can say which kind of empty it is.
   */
  /*
   * The broadcaster is asked for by name as well, which is the whole point of the
   * network tier below: a national game reaches a list as "IL | Chicago | NBC
   * (WMAQ)" and nothing about that title says San José State. Its own words have to
   * be in the query or the row is never fetched to be matched.
   */
  const broadcasters = broadcastersFor(event);
  const terms = [
    ...new Set([...matchTerms(fixture), ...broadcasters.flatMap((name) => broadcastTerms(name))]),
  ];

  const [channelCount, rows] = await Promise.all([
    q.sharedChannelCount({ viewerId }),
    q.sharedPlaylistCandidates({ viewerId, terms }),
  ]);
  if (channelCount === 0) return none;
  if (rows.length === 0) return { channels: [], network: [], owners: 0, channelCount };

  const ranked = rankChannelsForFixture(
    rows.map((r) => ({ id: r.id, title: r.title, url: r.stream_url })),
    fixture,
  );

  const byId = new Map(rows.map((r) => [r.id, r]));
  // The confident ones, then the likely ones, then the competition channels --
  // the same order the reader's own section uses, so the two read the same way.
  const flat = [...ranked.certain, ...ranked.likely, ...ranked.competition];
  const claimed = new Set(flat.map((m) => m.id));

  /*
   * The network carrying it, which nothing above could ever have found.
   *
   * Everything else here matches a channel against the FIXTURE -- its teams, its
   * league, its own name -- and a national broadcast has none of those in its
   * title. This asks the other question instead: is this row the broadcaster the
   * listing named? The owner's own page has answered it since the market picker
   * learned to, and a shared list was the one place still matching on the matchup
   * alone, so a game on NBC came back empty for everybody but the list's owner.
   *
   * Capped per network rather than overall, because one network is hundreds of
   * local stations -- offering all 212 NBC affiliates is not an answer.
   */
  const network = broadcasters.flatMap((name) =>
    rows
      .map((r) => ({ r, rank: claimed.has(r.id) ? 0 : nameMatchRank(r.title, name) }))
      .filter((x) => x.rank > 0)
      /*
       * The surest reading first, then the plainest title.
       *
       * The cap is per network and small, so the order decides what a reader
       * actually sees. Asking only whether a row matched put a channel that leans
       * on its provider's shelf label -- "USA| MLB NETWORK" for a game on USA --
       * level with the one that says the name itself, and the shortest title then
       * settled it. Same ordering the reader's own section uses; see nameMatchRank.
       */
      .sort((a, b) => b.rank - a.rank || a.r.title.length - b.r.title.length)
      .map((x) => x.r)
      .slice(0, SHARED_PER_NETWORK)
      .map((r) => ({
        id: r.id,
        title: r.title,
        group: r.group_title ?? null,
        ownerId: r.owner_id,
        ownerLabel: r.owner_label,
        // Which listing this row answers, so the page can say "NBC" rather than
        // leaving the reader to infer it from a call sign.
        name,
      })),
  );

  const channels = flat
    .map((m) => {
      const row = byId.get(m.id);
      if (!row) return null;
      return {
        id: row.id,
        title: row.title,
        group: row.group_title ?? null,
        ownerId: row.owner_id,
        ownerLabel: row.owner_label,
        // No `url`. Deliberately, and the absence is the security property: a
        // caller that wants to play this has to go through the proxy route, which
        // looks the row up again and never renders the URL into a page.
      };
    })
    .filter(Boolean)
    .slice(0, 10);

  return {
    channels,
    network,
    owners: new Set([...channels, ...network].map((c) => c.ownerId)).size,
    channelCount,
  };
}

/**
 * The broadcaster listings, with the reader's own channels attached.
 *
 * ESPN and TheSportsDB say who carries a fixture in each country, and that was
 * rendered as text and nothing else -- so a reader whose own list contained the
 * exact channel being named still had to go and find it. This pairs the two.
 *
 * A listing with no match keeps its place and its text: it is still true that the
 * game is on that channel, we simply cannot offer it. Filtering those out would
 * turn a complete listing into a partial one and hide the fact that a market
 * exists at all.
 *
 * URLs are unsealed here, so the caller must already have established that the
 * requester owns them -- the same contract as ownChannelsForEvent.
 *
 * @param {{userId: string|null, markets: Array<{country: string, channels: string[]}>}} args
 */
export async function marketChannelsForEvent({ userId, markets }) {
  if (!config.playlists.enabled || !userId || !markets?.length) return null;

  /*
   * Narrowed by the broadcaster names themselves.
   *
   * Same reason as ownChannelsFor: this used to load every row to find the handful
   * named in a listing, which a 300,000-entry catalogue makes untenable. The terms
   * here are the broadcasters ESPN and TheSportsDB named, so the query asks for
   * exactly what marketsWithOwnChannels is about to look for.
   */
  const terms = [
    ...new Set(markets.flatMap((m) => (m.channels ?? []).flatMap((name) => broadcastTerms(name)))),
  ];
  const rows = await q.playlistCandidates(userId, { terms });
  if (rows.length === 0) return null;

  const paired = marketsWithOwnChannels(
    markets,
    rows.map((r) => ({ id: r.id, title: r.title, url: r.stream_url })),
  );

  // Unsealed on the way out, and only for rows that actually matched -- there is
  // no reason to decrypt several thousand URLs to render a handful of buttons.
  const out = paired.map((m) => ({
    country: m.country,
    channels: m.channels.map((ch) => ({
      name: ch.name,
      own: ch.own
        .map((c) => ({ id: c.id, title: c.title, url: openOrLocked(c.url, userId).value }))
        .filter((c) => c.url),
    })),
  }));

  const matched = out.reduce(
    (n, m) => n + m.channels.reduce((k, ch) => k + (ch.own.length ? 1 : 0), 0),
    0,
  );
  // Nothing matched anywhere: the caller renders the plain listing it always did.
  return matched === 0 ? null : { markets: out, matched };
}
