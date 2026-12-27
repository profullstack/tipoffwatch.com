import { sql } from './index.js';

/**
 * Every query the app runs lives here. Route handlers and workers import from this
 * module and never write SQL themselves -- that is what makes a schema change one
 * grep instead of an archaeology dig.
 */

/**
 * A Postgres array literal.
 *
 * Bun's parameter serialiser stringifies a JS array with Array.prototype.toString,
 * so `['internal','hybrid']` reaches Postgres as `internal,hybrid` and is rejected
 * as a malformed array literal — silently breaking passkey registration, saving
 * reminder preferences, and the reminder fan-out's user lookup. Building the
 * literal here and casting at the call site is deterministic and does not depend
 * on how the driver decides to encode a parameter.
 */
export function pgArray(values) {
  const items = (values ?? []).map((v) =>
    // Unquoted NULL, not the string "null": a nullable column (a score before
    // kickoff, a clock for a sport that has none) must arrive as SQL NULL.
    v === null || v === undefined ? 'NULL' : `"${String(v).replace(/(["\\])/g, '\\$1')}"`,
  );
  return `{${items.join(',')}}`;
}

/* ---------------------------------------------------------------- accounts -- */

/**
 * Magic-link consumption creates the account if the address is new. There is no
 * separate registration path: proving you can read the mailbox IS the account.
 */
export async function findOrCreateUser(email) {
  /*
   * `xmax = 0` is how an upsert says which half it did.
   *
   * The row comes back either way, so there is nothing in it that distinguishes a
   * brand-new account from a returning one -- and an invite may only be credited
   * for an account that did not exist before. Without this the same person could
   * open a friend's link, sign in to the account they already had, and mint a
   * commission out of nothing. On an INSERT the system column xmax is zero; on the
   * UPDATE half it holds the locking transaction id.
   */
  const [row] = await sql`
    insert into users ${sql({ email })}
    on conflict (email) do update set last_seen_at = now()
    returning *, (xmax = 0) as created
  `;
  return row;
}

/* ------------------------------------------------------------- passwords -- */

/**
 * The row a password sign-in checks against.
 *
 * Returns null for an address with no account, and a row with a null hash for an
 * account that never set one. The caller must treat those two the same way from
 * the outside -- see verifyPassword, which spends the same time on both.
 */
export async function getUserForPassword(email) {
  const [row] = await sql`
    select id, email::text as email, password_hash
    from users where email = ${String(email).trim().toLowerCase()}
  `;
  return row ?? null;
}

export async function setPasswordHash({ userId, hash }) {
  await sql`
    update users set password_hash = ${hash}, password_set_at = now()
    where id = ${userId}
  `;
}

/** Removing it leaves the account reachable by link and passkey, never locked out. */
export async function clearPassword(userId) {
  await sql`
    update users set password_hash = null, password_set_at = null where id = ${userId}
  `;
}

export async function recordLoginAttempt({ email, ok, ip }) {
  await sql`
    insert into login_attempts (email, ok, ip)
    values (${String(email).trim().toLowerCase()}, ${ok}, ${ip ?? null})
  `;
}

/**
 * How many times this address has failed recently.
 *
 * Counted since the last SUCCESS, not over a flat window: signing in correctly is
 * the clearest possible evidence that the person is who they say, so it should not
 * leave them one typo away from a lockout inherited from an attacker.
 */
export async function recentFailedLogins({ email, minutes = 15 }) {
  const [row] = await sql`
    select count(*)::int as n from login_attempts
    where email = ${String(email).trim().toLowerCase()}
      and not ok
      and at > now() - (${`${minutes} minutes`})::interval
      and at > coalesce(
        (select max(at) from login_attempts
          where email = ${String(email).trim().toLowerCase()} and ok),
        'epoch'::timestamptz
      )
  `;
  return row.n;
}

/** This is a log of who tried to get into what, so it is not kept indefinitely. */
export async function pruneLoginAttempts({ days = 30 } = {}) {
  const rows = await sql`
    delete from login_attempts where at < now() - (${`${days} days`})::interval
    returning id
  `;
  return rows.length;
}

/**
 * `profile` is the validated signup form (@profullstack/profile fields), held on
 * the token because the account row does not exist until the link is spent.
 * Bound as text and cast, so the driver never has to guess how to encode jsonb.
 */
export async function insertLoginToken({
  tokenHash,
  email,
  expiresAt,
  profile = null,
  inviteCode = null,
}) {
  await sql`
    insert into login_tokens (token_hash, email, expires_at, profile, invite_code)
    values (${tokenHash}, ${email}, ${expiresAt}, ${profile ? JSON.stringify(profile) : null}::jsonb,
            ${inviteCode ?? null})
  `;
}

/**
 * The scarce invite (INV-...) a just-spent link carried, if any. Rides on the
 * token like the signup profile, so an invite opened in one browser still
 * counts when the emailed link is opened in another. Only a consumed token
 * answers.
 */
export async function loginTokenInvite(tokenHash) {
  const [row] = await sql`
    select invite_code from login_tokens
    where token_hash = ${tokenHash} and consumed_at is not null
  `;
  return row?.invite_code ?? null;
}

/**
 * The signup fields a just-spent link carried, handed out once and then cleared.
 * Only a consumed token answers, so this can never run ahead of the sign-in.
 */
export async function takeSignupProfile(tokenHash) {
  // RETURNING sees the row after the update, so the old value comes from a
  // subquery: `returning profile` here would always hand back the null.
  const [row] = await sql`
    update login_tokens t set profile = null
    from (
      select token_hash, profile from login_tokens
      where token_hash = ${tokenHash} and consumed_at is not null and profile is not null
      for update
    ) old
    where t.token_hash = old.token_hash
    returning old.profile
  `;
  if (!row) return null;
  return typeof row.profile === 'string' ? JSON.parse(row.profile) : row.profile;
}

/** Spent on first use -- the update is the guard, so a replayed link is inert. */
export async function consumeLoginToken(tokenHash) {
  const [row] = await sql`
    update login_tokens set consumed_at = now()
    where token_hash = ${tokenHash} and consumed_at is null and expires_at > now()
    returning email
  `;
  return row?.email ?? null;
}

export async function startSession({ userId, ttlDays, userAgent }) {
  const [row] = await sql`
    insert into sessions (user_id, expires_at, user_agent)
    values (${userId}, now() + ${`${ttlDays} days`}::interval, ${userAgent ?? null})
    returning id
  `;
  return row.id;
}

export async function getSessionUser(sessionId) {
  const [row] = await sql`
    select u.* from sessions s
    join users u on u.id = s.user_id
    where s.id = ${sessionId} and s.expires_at > now()
  `;
  return row ?? null;
}

export async function endSession(sessionId) {
  await sql`delete from sessions where id = ${sessionId}`;
}

/* ---------------------------------------------------------------- passkeys -- */

export async function insertPasskey({ credentialId, userId, publicKey, counter, transports }) {
  await sql`
    insert into passkeys (credential_id, user_id, public_key, counter, transports)
    values (${credentialId}, ${userId}, ${publicKey}, ${counter}, ${pgArray(transports)}::text[])
    on conflict (credential_id) do update set
      public_key = excluded.public_key,
      counter = excluded.counter,
      transports = excluded.transports
  `;
}

export async function getPasskey(credentialId) {
  const [row] = await sql`select * from passkeys where credential_id = ${credentialId}`;
  return row ?? null;
}

export async function listPasskeys(userId) {
  return sql`select credential_id, transports, created_at, last_used_at from passkeys where user_id = ${userId}`;
}

export async function touchPasskey(credentialId, counter) {
  await sql`update passkeys set counter = ${counter}, last_used_at = now() where credential_id = ${credentialId}`;
}

/* ------------------------------------------------------ profiles & people -- */

/** Handles are the profile URL, so the shape is constrained rather than trusted. */
export const HANDLE_RE = /^[a-z0-9](?:[a-z0-9_]{1,28}[a-z0-9])$/i;

/**
 * Names we refuse to hand out, because a profile at one of these would shadow a
 * real page or impersonate the site. Checked here rather than in the route so it
 * cannot be bypassed by a second caller later.
 */
const RESERVED_HANDLES = new Set([
  'about',
  'admin',
  'api',
  'calendar',
  'events',
  'feeds',
  'following',
  'health',
  'healthz',
  'help',
  'leagues',
  'login',
  'logout',
  'messages',
  'me',
  'settings',
  'signup',
  'sitemap',
  'sports',
  'staff',
  'support',
  'teams',
  'tipoffwatch',
  'u',
  'watch',
]);

export const handleAvailableShape = (h) =>
  HANDLE_RE.test(h ?? '') && !RESERVED_HANDLES.has(String(h).toLowerCase());

/**
 * Public profiles worth submitting to a search engine.
 *
 * Three filters, and the third is the one that matters. A handle and
 * profile_public are the obvious ones. But an account that has picked a name and
 * done nothing else is a thin page -- no bio, no follows, nothing to read -- and
 * submitting thousands of those is how a site teaches a crawler that most of it is
 * empty. So a profile has to have SOMETHING on it: a bio, a display name, or a
 * relationship with somebody.
 *
 * A profile turned private, or emptied, simply stops appearing here; the sitemap
 * is regenerated per request rather than stored, so removal needs no cleanup.
 */
export async function publicProfiles({ limit = 45000 } = {}) {
  return sql`
    select u.handle, u.created_at
    from users u
    where u.handle is not null
      and u.profile_public
      and (
        u.bio is not null
        or u.display_name is not null
        or exists (select 1 from user_follows f where f.follower_id = u.id or f.followee_id = u.id)
        or exists (select 1 from follows f where f.user_id = u.id)
      )
    order by u.created_at desc
    limit ${limit}
  `;
}

export async function getUserByHandle(handle) {
  const [row] = await sql`
    select id, handle, display_name, bio, profile_public, created_at
    from users where handle = ${handle}
  `;
  return row ?? null;
}

/**
 * Set or change a handle.
 *
 * The unique index is the real guard -- two people claiming the same name in the
 * same instant is a race no read-then-write can close -- so a conflict is caught
 * and reported rather than pre-checked.
 */
export async function updateProfile({ userId, handle, displayName, bio, profilePublic }) {
  try {
    const [row] = await sql`
      update users set
        handle = ${handle ?? null},
        display_name = ${displayName ?? null},
        bio = ${bio ?? null},
        profile_public = ${profilePublic}
      where id = ${userId}
      returning id, handle, display_name, bio, profile_public
    `;
    return { ok: true, user: row };
  } catch (err) {
    if (String(err?.message ?? '').includes('users_handle_key')) {
      return { ok: false, error: 'That handle is taken.' };
    }
    throw err;
  }
}

export async function followUser({ followerId, followeeId }) {
  if (followerId === followeeId) return false;
  await sql`
    insert into user_follows (follower_id, followee_id)
    values (${followerId}, ${followeeId})
    on conflict do nothing
  `;
  return true;
}

export async function unfollowUser({ followerId, followeeId }) {
  await sql`
    delete from user_follows where follower_id = ${followerId} and followee_id = ${followeeId}
  `;
}

export async function isFollowingUser({ followerId, followeeId }) {
  if (!followerId || !followeeId) return false;
  const [row] = await sql`
    select 1 as x from user_follows
    where follower_id = ${followerId} and followee_id = ${followeeId}
  `;
  return Boolean(row);
}

/** Counts for a profile header, in one round trip rather than two. */
/**
 * The three numbers on a profile, counting exactly what the lists below show.
 *
 * The number and the list disagreed once already, in both possible directions. The
 * count used to be a raw row count while the lists dropped anyone without a handle,
 * so a profile followed by somebody who had not picked one read "1 Followers" above
 * the words "Nobody yet."
 *
 * Making the count match by dropping those followers too was the wrong half to
 * change: they are real people who really did follow, and a follower count that
 * silently omits them under-reports the thing it exists to report. So nobody is
 * filtered here for want of a handle, and the lists no longer filter for it either
 * -- a follower without one is shown, just not linked, because there is no page to
 * link to.
 *
 * The block filter stays, and stays only on followers, mirroring followersOf: a
 * viewer who cannot see a follower must not be told one is there.
 *
 * Teams are counted whole rather than capped, because publicFollows caps the chips
 * and needs the real total to say how many it is not showing.
 */
export async function profileCounts(userId, { viewerId = null } = {}) {
  const [row] = await sql`
    select
      (select count(*)::int
         from user_follows f
         join users u on u.id = f.follower_id
        where f.followee_id = ${userId}
          and not exists (
            select 1 from user_blocks b
            where (b.blocker_id = u.id and b.blocked_id = ${viewerId}::uuid)
               or (b.blocker_id = ${viewerId}::uuid and b.blocked_id = u.id)
          )) as followers,
      (select count(*)::int
         from user_follows f
        where f.follower_id = ${userId}) as following,
      (select count(*)::int from follows where user_id = ${userId}) as teams
  `;
  return row;
}

/**
 * The people following someone, minus anyone either party has blocked.
 *
 * A blocked account must not be able to see itself listed on the blocker's profile
 * and must not appear on it either, so the filter runs in both directions.
 */
export async function followersOf({ userId, viewerId = null, limit = 100, offset = 0 }) {
  return sql`
    select u.id, u.handle, u.display_name, u.profile_public
    from user_follows f
    join users u on u.id = f.follower_id
    where f.followee_id = ${userId}
      and not exists (
        select 1 from user_blocks b
        where (b.blocker_id = u.id and b.blocked_id = ${viewerId}::uuid)
           or (b.blocker_id = ${viewerId}::uuid and b.blocked_id = u.id)
      )
    order by f.created_at desc, u.id
    limit ${Math.min(Math.max(Number(limit) || 100, 1), 200)}
    offset ${Math.max(Number(offset) || 0, 0)}
  `;
}

export async function followingBy({ userId, limit = 100, offset = 0 }) {
  return sql`
    select u.id, u.handle, u.display_name, u.profile_public
    from user_follows f
    join users u on u.id = f.followee_id
    where f.follower_id = ${userId}
    order by f.created_at desc, u.id
    limit ${Math.min(Math.max(Number(limit) || 100, 1), 200)}
    offset ${Math.max(Number(offset) || 0, 0)}
  `;
}

/* --------------------------------------------------------------- blocking -- */

export async function blockUser({ blockerId, blockedId }) {
  if (blockerId === blockedId) return;
  await sql`
    insert into user_blocks (blocker_id, blocked_id) values (${blockerId}, ${blockedId})
    on conflict do nothing
  `;
  // A block ends the relationship in both directions. Leaving the follow in place
  // means the blocked account keeps receiving the blocker in its feed, which is
  // exactly what the block was for.
  await sql`
    delete from user_follows
    where (follower_id = ${blockerId} and followee_id = ${blockedId})
       or (follower_id = ${blockedId} and followee_id = ${blockerId})
  `;
}

export async function unblockUser({ blockerId, blockedId }) {
  await sql`delete from user_blocks where blocker_id = ${blockerId} and blocked_id = ${blockedId}`;
}

/** Either direction: a block stops the conversation both ways, not just inbound. */
export async function blockExists({ a, b }) {
  const [row] = await sql`
    select 1 as x from user_blocks
    where (blocker_id = ${a} and blocked_id = ${b}) or (blocker_id = ${b} and blocked_id = ${a})
  `;
  return Boolean(row);
}

/* --------------------------------------------------------------- messages -- */

/**
 * How many messages this account has sent in the last hour.
 *
 * The cheapest useful spam brake: a new account cannot open a hundred
 * conversations before anyone notices. Counted per sender rather than per pair,
 * because the abuse worth stopping is breadth, not depth.
 */
export async function messagesSentSince({ senderId, minutes = 60 }) {
  const [row] = await sql`
    select count(*)::int as n from messages
    where sender_id = ${senderId} and created_at > now() - (${minutes} || ' minutes')::interval
  `;
  return row.n;
}

export async function sendMessage({ senderId, recipientId, body }) {
  const [row] = await sql`
    insert into messages (sender_id, recipient_id, body)
    values (${senderId}, ${recipientId}, ${body})
    returning id, sender_id, recipient_id, body, created_at
  `;
  return row;
}

/**
 * One conversation, oldest last.
 *
 * Both orderings of the pair, because a thread is the union of what each person
 * sent. Reading it also marks the viewer's half as read, which is done in the same
 * round trip rather than as a second call nobody remembers to make.
 */
/**
 * One conversation, optionally only as far back as a window reaches.
 *
 * `sinceDays` is null for anybody entitled to their whole history and a number of
 * days for anybody who is not. The policy of WHICH of those a reader is does not
 * live here -- it is a membership question and it is answered at the route, so
 * this stays a query with a parameter rather than a query that knows about money.
 *
 * Nothing is ever deleted to make this true. It bounds a select; the rows sit
 * where they were, and widening the window (or joining) brings them all back.
 */
export async function thread({ userId, otherId, limit = 200, sinceDays = null }) {
  const days =
    Number.isFinite(Number(sinceDays)) && Number(sinceDays) > 0 ? Number(sinceDays) : null;

  const rows = await sql`
    select id, sender_id, recipient_id, body, created_at, read_at
    from messages
    where ((sender_id = ${userId} and recipient_id = ${otherId})
        or (sender_id = ${otherId} and recipient_id = ${userId}))
      and (${days}::int is null or created_at > now() - make_interval(days => ${days}::int))
    order by created_at desc
    limit ${Math.min(Math.max(Number(limit) || 200, 1), 500)}
  `;

  /*
   * Everything is marked read, including what the window hid.
   *
   * Deliberately NOT scoped to the same window. An unread message older than the
   * window is one the reader cannot open, so scoping this would leave the badge
   * permanently showing a count they have no way to clear -- a number that follows
   * them around the site and cannot be acted on.
   */
  await sql`
    update messages set read_at = now()
    where recipient_id = ${userId} and sender_id = ${otherId} and read_at is null
  `;
  return rows.reverse();
}

/**
 * How much of this conversation the window is hiding.
 *
 * Separate from `thread` because an empty section and a withheld one must not look
 * alike: "you have no older messages" and "there are 340 more, behind the tier you
 * did not buy" are different sentences, and a page that cannot tell them apart
 * reads as data loss.
 */
export async function olderMessageCount({ userId, otherId, sinceDays }) {
  const days =
    Number.isFinite(Number(sinceDays)) && Number(sinceDays) > 0 ? Number(sinceDays) : null;
  if (days === null) return 0;
  const [row] = await sql`
    select count(*)::int as n
    from messages
    where ((sender_id = ${userId} and recipient_id = ${otherId})
        or (sender_id = ${otherId} and recipient_id = ${userId}))
      and created_at <= now() - make_interval(days => ${days}::int)
  `;
  return row?.n ?? 0;
}

/**
 * The inbox: one row per correspondent, with the latest message.
 *
 * distinct on is the right tool and the reason the order by starts with the same
 * expression it distinguishes on -- Postgres requires that, and getting it wrong
 * returns an arbitrary message per thread rather than the newest.
 */
export async function conversations({ userId, limit = 50 }) {
  return sql`
    select distinct on (other_id)
      other_id, u.handle, u.display_name, m.body, m.created_at,
      (m.recipient_id = ${userId} and m.read_at is null) as unread,
      m.sender_id = ${userId} as outgoing
    from (
      select *,
             case when sender_id = ${userId} then recipient_id else sender_id end as other_id
      from messages
      where sender_id = ${userId} or recipient_id = ${userId}
    ) m
    join users u on u.id = m.other_id
    order by other_id, m.created_at desc
    limit ${Math.min(Math.max(Number(limit) || 50, 1), 200)}
  `;
}

export async function unreadMessageCount(userId) {
  if (!userId) return 0;
  const [row] = await sql`
    select count(*)::int as n from messages where recipient_id = ${userId} and read_at is null
  `;
  return row.n;
}

/**
 * The distinct provider groups on a reader's list, largest first.
 *
 * A provider playlist is already a catalogue -- "Sports | US", "PPV", "UK
 * Documentary" -- and until group_title was stored (0023) there was nothing to
 * browse. Counts come along because these lists have a long tail of one-channel
 * groups not worth a row on a page.
 */
export async function playlistGroups(userId, { limit = 300 } = {}) {
  return sql`
    select c.group_title as name, count(*)::int as count
    from user_playlist_channels c
    join user_playlists p on p.id = c.playlist_id
    where p.user_id = ${userId} and c.group_title is not null and c.group_title <> ''
    group by c.group_title
    order by count desc, name
    limit ${limit}
  `;
}

/**
 * How many entries of each kind are on a reader's list.
 *
 * The question this answers is "does my provider actually carry films", and until
 * the kind column existed there was no way to ask it -- the URL that says so is
 * sealed. A reader whose line is seven thousand live channels and no VOD should be
 * told that plainly rather than concluding the matching is broken. The two look
 * identical from the outside and only one of them is ours.
 */
export async function playlistKindCounts(userId) {
  return sql`
    select coalesce(c.kind, 'unknown') as kind, count(*)::int as count
    from user_playlist_channels c
    join user_playlists p on p.id = c.playlist_id
    where p.user_id = ${userId}
    group by coalesce(c.kind, 'unknown')
    order by count desc
  `;
}

/**
 * One of the reader's own channels, by id.
 *
 * Scoped through the playlist join like every other read of this table, so an id
 * from anywhere else returns nothing rather than somebody else's row.
 *
 * Exists because the ranked lists on a fixture page are addressed by INDEX, and
 * an index only means something inside one ranked list. The broadcaster listings
 * are a different arrangement of the same channels -- by country, in the order a
 * provider gave them -- so they need a stable handle, and the row id is the only
 * one there is.
 */
export async function ownChannelById(userId, channelId) {
  const [row] = await sql`
    select c.id, c.title, c.group_title, c.kind, c.stream_url, c.is_live, c.checked_at,
           p.managed
    from user_playlist_channels c
    join user_playlists p on p.id = c.playlist_id
    where p.user_id = ${userId} and c.id = ${channelId}
  `;
  return row ?? null;
}

/**
 * How many entries this reader has, without fetching any of them.
 *
 * Carried back to the page even when nothing matched -- "none of your 7,059
 * channels name this fixture" is an answer where silence is not -- and it used to
 * come free from having loaded the list. It does not any more, so it is its own
 * cheap count.
 */
export async function playlistChannelCount(userId) {
  const [row] = await sql`
    select count(*)::int as n
    from user_playlist_channels c
    join user_playlists p on p.id = c.playlist_id
    where p.user_id = ${userId}
  `;
  return row?.n ?? 0;
}

/**
 * The entries worth ranking against one fixture.
 *
 * The read used to be "give me every row" and the ranking happened entirely in
 * JavaScript. That was free at seven thousand entries and is not at three hundred
 * thousand: a provider that exposes its VOD catalogue ships one, and normalising
 * every title on every page view is a third of a second of CPU to find four rows.
 *
 * So the obviously-irrelevant rows are dropped in the database first. `norm_title`
 * is written at import by the same normaliser the ranker uses, and carries a
 * trigram index, so a substring test on it is the cheapest question available. The
 * survivors are ranked in JS exactly as before -- this narrows the input, it does
 * not decide anything.
 *
 * The terms come from matchTerms, so the query asks for precisely the words the
 * ranker would have matched on. A word it would match but this never asked for is
 * a channel the reader is silently not offered, which is why they share one
 * function rather than two lists that look alike.
 */
export async function playlistCandidates(userId, { terms = [], limit = 3000 } = {}) {
  const usable = (terms ?? []).filter((t) => t && t.length >= 2);
  if (!userId || usable.length === 0) return [];

  /*
   * A share of the cap for every line, not a race for it.
   *
   * `order by p.position ... limit 3000` is fair only while no single list can
   * fill the cap on its own. One of these accounts has 1,417,873 entries in one
   * subscription: promote that list to the front and it takes all three thousand
   * candidate slots, and the reader's other provider is never even fetched --
   * which looks exactly like the site ignoring it. The window gives each line its
   * own allowance, so both providers reach the ranker and the ranker decides.
   */
  const perList = Math.max(1, Math.floor(limit / 2));
  return sql`
    select id, title, group_title, kind, stream_url, norm_title, is_live, checked_at,
           playlist_id, playlist_label, playlist_managed
    from (
      select c.id, c.title, c.group_title, c.kind, c.stream_url, c.norm_title,
             c.is_live, c.checked_at,
             -- Which line this entry is on. The join was always here, so spanning
             -- several providers costs nothing extra -- but a merged list has to be
             -- able to say which subscription each row came from, and a stream start
             -- has to charge the connection to the right line.
             p.id as playlist_id, p.label as playlist_label, p.managed as playlist_managed,
             p.position as playlist_position,
             row_number() over (partition by p.id order by c.position, c.id) as rn
      from user_playlist_channels c
      join user_playlists p on p.id = c.playlist_id
      where p.user_id = ${userId}
        -- Same freshness rule as before: a "dead" verdict is respected only while it
        -- is recent, and NULL is never filtered out because unchecked is not dead.
        and (c.is_live is not false or c.checked_at < now() - interval '30 minutes')
        and c.norm_title like any(${pgArray(usable.map((t) => `%${t}%`))}::text[])
    ) ranked
    where rn <= ${perList}
    -- The reader's ordering of their providers first, then the provider's own
    -- ordering within a list. Ordering by c.position alone was unambiguous while
    -- there could only be one list and is not now: positions restart at zero per
    -- list, so entry 3 of two different providers would interleave arbitrarily and
    -- the cap below would keep whichever the planner happened to emit.
    order by playlist_position, playlist_id, rn
    limit ${limit}
  `;
}

/**
 * Record what a probe saw.
 *
 * Scoped by user as well as by channel id, so an id from anywhere else cannot
 * write a verdict into somebody else's list.
 */
export async function markChannelChecked({ userId, channelId, live, note }) {
  await sql`
    update user_playlist_channels c set
      is_live = ${live},
      checked_at = now(),
      check_note = ${String(note ?? '').slice(0, 200)}
    from user_playlists p
    where c.playlist_id = p.id
      and p.user_id = ${userId}
      and c.id = ${channelId}
  `;
}

/* ---------------------------------------------------------- own playlists -- */

/**
 * Every query here takes a user_id and uses it, without exception.
 *
 * That is the whole security model for this feature: a channel list is one
 * person's own subscription, and there must be no query that can return another
 * account's rows even by mistake. A `getPlaylistById` taking only an id is exactly
 * the shape that leaks it later, so it does not exist -- ownership is part of the
 * lookup rather than something a caller is trusted to remember.
 */

/** One list per account: adding a second replaces the first. */
export async function savePlaylist({ userId, playlistId = null, label, sourceUrl }) {
  /*
   * An INSERT, where this used to be an upsert on a UNIQUE that no longer exists.
   *
   * The old shape silently replaced whatever was there, which was the documented
   * intent in 0015 and became a bug the moment a reader could hold two
   * subscriptions: adding the second destroyed the first, with no warning and no
   * way to get the credential back.
   *
   * Appended at the end of the reader's ordering rather than the front. A new list
   * is unproven -- nothing has been matched or probed against it yet -- so it
   * should not outrank the provider they have been using.
   */
  // Updating a list the caller named, rather than adding one. Both ids in the
  // WHERE: a playlist id on its own is the shape that writes into somebody else's
  // row, which is the rule stated at the top of this block.
  if (playlistId) {
    const [row] = await sql`
      update user_playlists
         set label = ${label ?? null}, source_url = ${sourceUrl}, last_error = null
       where user_id = ${userId} and id = ${playlistId}
      returning id, user_id, label, position, managed,
                channel_count, last_synced_at, last_error, created_at
    `;
    return row ?? null;
  }

  const [row] = await sql`
    insert into user_playlists (user_id, label, source_url, position)
    values (
      ${userId}, ${label ?? null}, ${sourceUrl},
      coalesce((select max(position) + 1 from user_playlists where user_id = ${userId}), 0)
    )
    returning id, user_id, label, position, managed,
              channel_count, last_synced_at, last_error, created_at
  `;
  return row;
}

/**
 * How many lists this reader already has.
 *
 * The cap that replaces 0015's UNIQUE lives in the handler rather than the schema,
 * because "too many" is a product question and should not need a migration to
 * answer. This is what the handler asks. The concern 0015 raised is still real:
 * every list is a stored credential, and an account quietly accumulating dozens of
 * them is a liability rather than a feature.
 */
export async function playlistCount(userId) {
  const [row] = await sql`
    select count(*)::int as n from user_playlists where user_id = ${userId}
  `;
  return row?.n ?? 0;
}

/**
 * Every list this reader has, in their own order.
 *
 * Returns rows, not a row. getPlaylist below still answers "a list" for the paths
 * that genuinely only need one -- but anything rendering the reader's providers,
 * or deciding which line to charge a stream to, wants all of them.
 */
/**
 * Move one of this reader's lists to the front.
 *
 * `/settings` renders its full management card -- the address, the name, the
 * sharing switch, the player links -- for `getPlaylist`, which is
 * `order by position, id limit 1`. Every other line gets a row with a Remove
 * button and nothing else. Before this existed there was no way to change which
 * line that was, so a reader whose real subscription was added second could
 * only manage it by deleting the first one.
 *
 * Scoped by BOTH id and user_id. `where user_id = ${userId}` alone is the
 * fan-out this table has already been bitten by once: with the one-row-per-user
 * UNIQUE gone, an unscoped update writes every list the reader has.
 */
export async function makePlaylistPrimary({ userId, playlistId }) {
  const [row] = await sql`
    update user_playlists set position = coalesce(
      (select min(position) - 1 from user_playlists where user_id = ${userId}), 0
    )
    where id = ${playlistId} and user_id = ${userId}
    returning id, user_id, label, position
  `;
  return row ?? null;
}

export async function getPlaylists(userId) {
  /*
   * Whole rows, because settings now draws a full card per line.
   *
   * That includes `source_url`, which is sealed in the column and must be masked
   * before it reaches a view -- the settings handler does that and builds its own
   * shape, so no caller passes these rows to JSX. The alternative, a second query
   * per line to fetch what the first deliberately left out, is how a page ends up
   * doing six round trips to render five cards.
   */
  return sql`
    select id, user_id, label, position, managed, channel_count,
           last_synced_at, last_error, created_at, source_url, hdtilt_id,
           line_connections, panel_connections, panel_active, panel_status,
           shared, share_audience, shared_label
    from user_playlists
    where user_id = ${userId}
    order by position, id
  `;
}

/**
 * Rename a list without touching the address behind it.
 *
 * Separate from savePlaylist deliberately. Renaming through the upsert would mean
 * carrying the source URL along on every edit, and the only place that URL exists
 * unsealed is the moment the reader typed it -- so a rename would have to unseal,
 * re-seal and rewrite a credential in order to change a piece of display text.
 * This touches the one column it is about, and leaves the row's refresh state,
 * error streak and channels exactly where they were.
 */
export async function renamePlaylist({ userId, playlistId = null, label }) {
  /*
   * Both ids in the WHERE, never the playlist id alone.
   *
   * This is the rule stated at the top of this block: ownership is part of the
   * lookup rather than something the caller is trusted to have checked. With one
   * list per account `where user_id` was sufficient on its own; with several, a
   * handler has to name WHICH list, and the obvious way to write that -- `where id
   * = $1` -- is precisely the shape that lets one account rename another's row.
   *
   * A null playlistId keeps the old meaning for callers that have not been given a
   * list to act on, and is only unambiguous while the reader has one list; it
   * renames whichever comes first in their order rather than erroring, which is
   * what the single-list callers already expected.
   */
  const [row] = await sql`
    update user_playlists set label = ${label ?? null}
    where user_id = ${userId}
      and id = coalesce(
        ${playlistId}::bigint,
        (select id from user_playlists where user_id = ${userId} order by position, id limit 1)
      )
    returning id, user_id, label, position, managed,
              channel_count, last_synced_at, last_error, created_at
  `;
  return row ?? null;
}

/**
 * One named list, belonging to one reader.
 *
 * The only lookup that takes a playlist id, and it takes the user id too. That
 * pairing is the whole point: the block comment above forbids a getPlaylistById
 * precisely because an id-only lookup is the shape that returns somebody else's
 * subscription once a second caller forgets the ownership check. Here the check
 * cannot be forgotten, because it is the query.
 */
export async function getPlaylistFor({ userId, playlistId }) {
  const [row] = await sql`
    select * from user_playlists where user_id = ${userId} and id = ${playlistId}
  `;
  return row ?? null;
}

/**
 * Stamp a list with the hdtilt playlist id it was mirrored from.
 *
 * Written after an hdtilt pull imports a row, so the next sync matches that same
 * row by a stable id rather than by its label -- a rename, here or upstream, then
 * updates in place instead of leaving a duplicate. A manually-added line is never
 * stamped and stays null, which is also what tells the two apart in the UI.
 *
 * Both ids in the WHERE, like every other per-list write here: a playlist id on
 * its own is the shape that writes into somebody else's row.
 */
export async function setPlaylistHdtiltId({ userId, playlistId, hdtiltId }) {
  const [row] = await sql`
    update user_playlists set hdtilt_id = ${hdtiltId ?? null}
    where user_id = ${userId} and id = ${playlistId}
    returning id, user_id, hdtilt_id
  `;
  return row ?? null;
}

/**
 * One list.
 *
 * Kept for the paths that genuinely only want one -- the refresh worker acting on
 * a row it already selected, the stream cap. Now explicitly "the first in the
 * reader's order" rather than "the one", which is the same row for every account
 * that has a single list and a defined one for accounts that do not.
 */
export async function getPlaylist(userId) {
  const [row] = await sql`
    select * from user_playlists where user_id = ${userId} order by position, id limit 1
  `;
  return row ?? null;
}

/**
 * Remove one list, or all of them.
 *
 * Scoped by user in both cases. Passing no playlistId removes every list the
 * reader has, which is what account deletion and "forget my provider" want; a
 * playlistId removes exactly that one and only if it belongs to them.
 */
export async function deletePlaylist(userId, playlistId = null) {
  await sql`
    delete from user_playlists
    where user_id = ${userId}
      and (${playlistId}::bigint is null or id = ${playlistId})
  `;
}

/**
 * Move a list up or down the reader's ordering.
 *
 * Position decides which provider is offered first when two carry the same game,
 * so it is the one piece of this a reader may want to control. Written as a single
 * statement over their own rows: read-then-write would let two tabs interleave and
 * leave two lists sharing a position.
 */
export async function reorderPlaylists({ userId, orderedIds }) {
  if (!Array.isArray(orderedIds) || orderedIds.length === 0) return;
  await sql`
    update user_playlists p set position = v.pos
    from (
      select * from unnest(
        ${pgArray(orderedIds.map((id) => Number(id)))}::bigint[],
        ${pgArray(orderedIds.map((_, i) => i))}::int[]
      ) as t(id, pos)
    ) v
    where p.id = v.id and p.user_id = ${userId}
  `;
}

/**
 * The two numbers the stream cap is computed from, and nothing else.
 *
 * Read on every stream start, so it is its own narrow query rather than
 * getPlaylist's `select *`: the row carries the sealed source URL and there is
 * no reason for that to travel on a request that only wants a count.
 */
export async function lineOf(userId, { playlistId = null } = {}) {
  /*
   * One line's numbers, not the account's.
   *
   * This read had no id and no ordering, so with two lists it returned whichever
   * row the planner happened to hand back first -- and the stream allowance drawn
   * from it belonged to a different subscription than the one being played. The
   * coalesce keeps the single-list meaning (the first in the reader's order) while
   * letting a caller that knows which line it is asking about say so.
   */
  const [row] = await sql`
    select id, line_connections, panel_connections
    from user_playlists
    where user_id = ${userId}
      and id = coalesce(
        ${playlistId}::bigint,
        (select id from user_playlists where user_id = ${userId} order by position, id limit 1)
      )
  `;
  return row ?? null;
}

/**
 * The reader's own answer to "how many at once".
 *
 * Null clears it, meaning "whatever my provider reports". The range check lives
 * in the schema; the route has already clamped to what the picker offers.
 */
export async function setLineConnections({ userId, playlistId = null, connections }) {
  /*
   * One line's cap, not every line's.
   *
   * `where user_id` alone was an account-wide UPDATE: setting four on the line
   * that permits four also set four on the one that permits one, and returned an
   * arbitrary row as confirmation. Since a provider suspends a line for exceeding
   * what it sold, that is the one write here whose fan-out costs the reader a
   * subscription rather than a preference.
   */
  const [row] = await sql`
    update user_playlists set line_connections = ${connections ?? null}
    where user_id = ${userId}
      and id = coalesce(
        ${playlistId}::bigint,
        (select id from user_playlists where user_id = ${userId} order by position, id limit 1)
      )
    returning id, line_connections, panel_connections
  `;
  return row ?? null;
}

/**
 * What the provider's panel said about the line, written at import and refresh.
 *
 * `maxConnections` null means the panel would not say, and that is stored as
 * null rather than left alone: a line that moved from an Xtream panel to a plain
 * file must stop being held to the old panel's number.
 */
export async function recordPanelInfo({
  userId,
  maxConnections = null,
  activeConnections = null,
  status = null,
  expiresAt = null,
}) {
  await sql`
    update user_playlists set
      panel_connections = ${maxConnections},
      panel_active = ${activeConnections},
      panel_status = ${status},
      panel_expires_at = ${expiresAt},
      panel_checked_at = now()
    where user_id = ${userId}
  `;
}

/* -------------------------------------------------------------- siriusxm -- */
/**
 * The reader's own SiriusXM session. Same rule as the playlist above: every
 * query takes the user_id and uses it, and there is no lookup by anything else.
 * Both secret columns arrive already sealed -- this module never sees a bearer.
 */

export async function getSiriusXm(userId) {
  const [row] = await sql`select * from siriusxm_sessions where user_id = ${userId}`;
  return row ?? null;
}

/** One session per account: connecting again replaces the last one. */
export async function saveSiriusXm({
  userId,
  email,
  accessToken,
  sessionCookies,
  accessTokenExpiresAt,
  refreshTokenExpiresAt,
}) {
  const [row] = await sql`
    insert into siriusxm_sessions
      (user_id, email, access_token, session_cookies, access_token_expires_at, refresh_token_expires_at)
    values
      (${userId}, ${email ?? null}, ${accessToken}, ${sessionCookies ?? ''},
       ${accessTokenExpiresAt ?? null}, ${refreshTokenExpiresAt ?? null})
    on conflict (user_id) do update set
      email = excluded.email,
      access_token = excluded.access_token,
      session_cookies = excluded.session_cookies,
      access_token_expires_at = excluded.access_token_expires_at,
      refresh_token_expires_at = excluded.refresh_token_expires_at,
      updated_at = now()
    returning user_id, email, created_at, updated_at
  `;
  return row;
}

export async function deleteSiriusXm(userId) {
  await sql`delete from siriusxm_sessions where user_id = ${userId}`;
}

/** The two halves of a team's name, and its league, for matching a station to it. */
export async function teamNamesByIds(ids) {
  const wanted = (ids ?? []).map(Number).filter(Number.isFinite);
  if (wanted.length === 0) return [];
  return sql`
    select t.id, t.name, t.display_name, l.slug as league_slug
    from teams t left join leagues l on l.id = t.league_id
    where t.id = any(${pgArray(wanted)}::bigint[])
  `;
}

/* ----------------------------------------------------- sharing a playlist -- */
/**
 * Record a probe verdict on a SHARED entry.
 *
 * Deliberately not scoped by a viewer, and that is the difference from
 * markChannelChecked. Whether a slot is streaming is a fact about the owner's
 * line, not about who asked -- so a check run by any reader benefits everyone,
 * including the owner. `p.shared` is what makes the write legitimate: a row stops
 * being writable this way the moment its owner closes the list.
 */
export async function markSharedChannelChecked({ channelId, live, note }) {
  await sql`
    update user_playlist_channels c set
      is_live = ${live === null ? null : Boolean(live)},
      checked_at = now(),
      check_note = ${note ? String(note).slice(0, 200) : null}
    from user_playlists p
    where c.id = ${channelId} and p.id = c.playlist_id and p.shared
  `;
}

/**
 * Open one account's list to everybody signed in, or close it again.
 *
 * Owner-only by construction: the update is keyed on user_id, so there is no id a
 * caller could pass to open somebody else's list.
 *
 * `shared_at` is stamped on the transition rather than on every save, so a page
 * can say how long a list has been open rather than only that it is. Turning it
 * off leaves the timestamp alone -- it is a record of when this started, and a
 * flag that is currently false makes the distinction unambiguous.
 */
export const SHARE_AUDIENCES = ['none', 'friends', 'everyone'];

export async function setPlaylistSharing({ userId, playlistId = null, audience, label = null }) {
  /*
   * An unrecognised audience closes the list rather than opening it.
   *
   * This value arrives from a form, and the failure to avoid is a typo or a stale
   * client widening who can reach somebody's provider credentials. Defaulting the
   * unknown case to 'none' means the worst a bad value can do is turn sharing off.
   */
  const wanted = SHARE_AUDIENCES.includes(audience) ? audience : 'none';
  const shared = wanted !== 'none';

  const [row] = await sql`
    update user_playlists set
      -- Written together, always. The database has a constraint saying these two
      -- agree, so any path that sets one without the other fails loudly here
      -- rather than leaving a row some later query reads as open.
      shared = ${shared},
      share_audience = ${wanted},
      shared_at = case
        when ${shared} and not shared then now()
        else shared_at
      end,
      -- Null clears it, which is the difference between "no label" and "do not
      -- change the label". The caller decides by passing one or not.
      shared_label = ${label === null ? null : String(label).slice(0, 80)}
    where user_id = ${userId}
      -- Our own line is never openable, and the refusal lives HERE as well as in
      -- the route. A route check can be routed around by an old page or a hand
      -- made post; this cannot, and reselling the line we provisioned to people
      -- who did not buy a pass is the one mistake in this file that costs money.
      and not managed
      -- One list, not the account. Without this the UPDATE opened every line the
      -- reader had -- including the managed one above, which is how the guard in
      -- the route was being satisfied and defeated in the same request.
      and id = coalesce(
        ${playlistId}::bigint,
        (select id from user_playlists
          where user_id = ${userId} and not managed
          order by position, id limit 1)
      )
    returning id, shared, share_audience, shared_at, shared_label
  `;
  return row ?? null;
}

/**
 * Every channel on every list whose owner has opened it.
 *
 * The one query in this file that deliberately crosses accounts, and the only
 * one. Everything else about this table is scoped through the playlist join to
 * the account that supplied it; this reads other people's rows, so the predicate
 * that makes it legitimate -- `p.shared` -- is the first thing in the where
 * clause rather than buried in it.
 *
 * What comes back carries the OWNER's id, and that is load-bearing rather than
 * informational: the connection ceiling is a property of the owner's line, not of
 * whoever is watching, so every caller counts slots against `owner_id`. Counting
 * against the viewer would let twenty readers open twenty connections on one
 * subscription, which is how that subscription gets terminated.
 *
 * The reader's own list is excluded -- it is already the first section on the
 * page, and a channel appearing in both reads as a duplicate rather than as two
 * facts.
 */

/**
 * How many entries are on shared lists the viewer could see.
 *
 * Owed to the page for the same reason the owner's count is: without it, "nobody
 * has shared a list" and "somebody has, and none of it carries this" render
 * identically as nothing at all.
 */
export async function sharedChannelCount({ viewerId = null } = {}) {
  const [row] = await sql`
    select count(*)::int as n
    from user_playlist_channels c
    join user_playlists p on p.id = c.playlist_id
    where p.shared
      and (
        -- WHO a list is open to, and the only place that question is answered.
        -- 'everyone' is the original behaviour and still the common case; a
        -- 'friends' list is visible only to the people its owner named, and to
        -- nobody at all when the viewer is signed out, because the friends branch
        -- compares against a null uuid and yields nothing.
        p.share_audience = 'everyone'
        or (
          p.share_audience = 'friends'
          and exists (
            select 1 from playlist_share_grants g
            where g.playlist_id = p.id and g.audience_user_id = ${viewerId}::uuid
          )
        )
      )
      and (${viewerId}::uuid is null or p.user_id <> ${viewerId})
  `;
  return row?.n ?? 0;
}

/**
 * The entries on SHARED lists worth ranking against one fixture.
 *
 * The shared read used to be `order by position limit 20000` -- the first twenty
 * thousand rows of somebody's list, unfiltered, ranked in JavaScript. That was
 * survivable when a list was a channel lineup and silently wrong the moment one
 * was a VOD catalogue: on a 300,000-entry list the channel that carries a given
 * fixture is usually past row 20,000, so the owner saw it on their own page (which
 * narrows in SQL across the whole list) and everybody else saw nothing. The two
 * paths have to search the same way or they disagree about what a shared list
 * contains.
 *
 * So this is playlistCandidates for other people's lists: same trigram index on
 * norm_title, same terms from matchTerms, same freshness rule.
 */
export async function sharedPlaylistCandidates({ viewerId = null, terms = [], limit = 3000 } = {}) {
  const usable = (terms ?? []).filter((t) => t && t.length >= 2);
  if (usable.length === 0) return [];

  return sql`
    select c.id, c.title, c.group_title, c.kind, c.stream_url, c.norm_title,
           c.is_live, c.checked_at,
           p.user_id as owner_id,
           coalesce(p.shared_label, u.display_name, '@' || u.handle::text, 'someone') as owner_label
    from user_playlists p
    join users u on u.id = p.user_id
    join user_playlist_channels c on c.playlist_id = p.id
    where p.shared
      and (
        -- WHO a list is open to, and the only place that question is answered.
        -- 'everyone' is the original behaviour and still the common case; a
        -- 'friends' list is visible only to the people its owner named, and to
        -- nobody at all when the viewer is signed out, because the friends branch
        -- compares against a null uuid and yields nothing.
        p.share_audience = 'everyone'
        or (
          p.share_audience = 'friends'
          and exists (
            select 1 from playlist_share_grants g
            where g.playlist_id = p.id and g.audience_user_id = ${viewerId}::uuid
          )
        )
      )
      and (${viewerId}::uuid is null or p.user_id <> ${viewerId})
      and (c.is_live is not false or c.checked_at < now() - interval '30 minutes')
      and c.norm_title like any(${pgArray(usable.map((t) => `%${t}%`))}::text[])
    order by c.position
    limit ${limit}
  `;
}

export async function sharedPlaylistChannels({ viewerId = null, limit = 20000 } = {}) {
  return sql`
    select c.id, c.title, c.group_title, c.kind, c.stream_url, c.norm_title,
           c.is_live, c.checked_at,
           p.user_id as owner_id,
           coalesce(p.shared_label, u.display_name, '@' || u.handle::text, 'someone') as owner_label
    from user_playlists p
    join users u on u.id = p.user_id
    join user_playlist_channels c on c.playlist_id = p.id
    where p.shared
      and (
        -- WHO a list is open to, and the only place that question is answered.
        -- 'everyone' is the original behaviour and still the common case; a
        -- 'friends' list is visible only to the people its owner named, and to
        -- nobody at all when the viewer is signed out, because the friends branch
        -- compares against a null uuid and yields nothing.
        p.share_audience = 'everyone'
        or (
          p.share_audience = 'friends'
          and exists (
            select 1 from playlist_share_grants g
            where g.playlist_id = p.id and g.audience_user_id = ${viewerId}::uuid
          )
        )
      )
      and (${viewerId}::uuid is null or p.user_id <> ${viewerId})
      -- Same freshness rule as a reader's own list: a "dead" verdict is respected
      -- only while it is recent, and NULL is never filtered out because unchecked
      -- is not the same as dead.
      and (c.is_live is not false or c.checked_at < now() - interval '30 minutes')
    order by c.position
    limit ${limit}
  `;
}

/**
 * Whose lists are open, for the page that says so. Never includes a URL.
 *
 * Takes a viewer now, and must: a list shared with named friends is not part of
 * "who is sharing" for anybody else, and listing its owner here would announce the
 * existence of a line to people who cannot open it -- which is both a privacy leak
 * and a page full of rows that lead nowhere.
 */
export async function sharedPlaylistOwners({ viewerId = null } = {}) {
  return sql`
    select p.user_id as owner_id,
           u.handle::text as handle,
           coalesce(p.shared_label, u.display_name, '@' || u.handle::text, 'someone') as label,
           p.channel_count, p.shared_at, p.last_synced_at, p.share_audience
    from user_playlists p
    join users u on u.id = p.user_id
    where p.shared
      and (
        p.share_audience = 'everyone'
        or (
          p.share_audience = 'friends'
          and exists (
            select 1 from playlist_share_grants g
            where g.playlist_id = p.id and g.audience_user_id = ${viewerId}::uuid
          )
        )
      )
    order by p.channel_count desc nulls last, p.shared_at
  `;
}

/**
 * One shared channel by its own id, with the owner beside it.
 *
 * Used by the routes that play a shared entry. Keyed by the channel id alone --
 * there is no viewer to scope by, which is the whole point of the feature -- so
 * `p.shared` is what authorises the read and it is checked here rather than by
 * the caller remembering to.
 */
export async function sharedChannelById(channelId, { viewerId = null } = {}) {
  const [row] = await sql`
    select c.id, c.title, c.group_title, c.kind, c.stream_url,
           p.user_id as owner_id,
           -- The OWNER's allowance, because it is the owner's line the stream is
           -- counted against. See lineAllowance in @tipoff/playlists.
           p.line_connections, p.panel_connections,
           coalesce(p.shared_label, u.display_name, '@' || u.handle::text, 'someone') as owner_label
    from user_playlist_channels c
    join user_playlists p on p.id = c.playlist_id
    join users u on u.id = p.user_id
    where c.id = ${channelId} and p.shared
      and (
        p.share_audience = 'everyone'
        -- The owner can always reach their own row through this path, which is what
        -- the probe route uses. Without it, narrowing a list to friends would lock
        -- its owner out of checking it.
        or p.user_id = ${viewerId}::uuid
        or (
          p.share_audience = 'friends'
          and exists (
            select 1 from playlist_share_grants g
            where g.playlist_id = p.id and g.audience_user_id = ${viewerId}::uuid
          )
        )
      )
  `;
  return row ?? null;
}

/**
 * Record a failure and back off.
 *
 * Exponential on the streak, capped at an hour. A provider that is down, or a line
 * that has expired, must not be pulled for 800KB every five minutes -- that is both
 * pointless and the sort of traffic that gets the account behind it noticed.
 */
export async function markPlaylistError({ userId, playlistId = null, error }) {
  await sql`
    update user_playlists set
      last_error = ${String(error).slice(0, 300)},
      last_synced_at = now(),
      error_streak = least(error_streak + 1, 8),
      refresh_after = now() + (least(power(2, least(error_streak + 1, 6))::int, 60) || ' minutes')::interval
    -- Scoped to one list where the caller named one. A null id keeps the old
    -- meaning, which is only unambiguous for an account holding a single list.
    where user_id = ${userId}
      and id = coalesce(
        ${playlistId}::bigint,
        (select id from user_playlists where user_id = ${userId} order by position, id limit 1)
      )
  `;
}

/** A successful poll, whether or not the content had actually changed. */
export async function markPlaylistFresh({ userId, playlistId = null, contentHash, nextAt }) {
  await sql`
    update user_playlists set
      last_synced_at = now(),
      last_error = null,
      error_streak = 0,
      content_hash = ${contentHash},
      refresh_after = ${nextAt}
    where user_id = ${userId}
      and id = coalesce(
        ${playlistId}::bigint,
        (select id from user_playlists where user_id = ${userId} order by position, id limit 1)
      )
  `;
}

/**
 * Lists due for a poll.
 *
 * `refresh_after is null` covers a list added before this column existed and one
 * added a moment ago, both of which should be picked up on the next tick. Ordered
 * oldest-first so a backlog drains fairly rather than starving whoever sorts last.
 */
/**
 * When the next list becomes due, for the idle log line.
 *
 * Cheap and answers the question the logs could not: an idle poller and an
 * unregistered one both printed nothing, so "is the refresh running" was
 * unanswerable without this.
 */
export async function nextPlaylistRefreshAt() {
  return sql`
    select min(coalesce(refresh_after, now())) as next_at,
           count(*)::int as lists
    from user_playlists
  `;
}

export async function playlistsDueForRefresh({ limit = 25 } = {}) {
  return sql`
    -- The id, because the refresh acts on THIS row. Without it the worker falls
    -- back to "the reader's first list", so an account with several would have one
    -- polled repeatedly and the rest never refreshed at all.
    select id, user_id, source_url, label, content_hash
    from user_playlists
    where refresh_after is null or refresh_after <= now()
    order by refresh_after nulls first, last_synced_at nulls first
    limit ${Math.min(Math.max(Number(limit) || 25, 1), 200)}
  `;
}

/**
 * Replace a list's channels wholesale.
 *
 * Delete-then-insert rather than a diff: a provider rewrites its numbered event
 * slots constantly, so almost every row changes on every refresh and a diff would
 * be more work for the same answer. Both statements run in one transaction so a
 * failed import cannot leave the reader holding half a list.
 */
/**
 * A list that parsed to nothing at all.
 *
 * Its own type because it is the one failure the caller handles differently: it
 * is a message for the reader ("is that really an M3U?"), not a fault. Thrown from
 * inside the transaction so the delete that opened it goes back too, which is what
 * leaves the channels they already had standing.
 */
export class EmptyPlaylistError extends Error {
  constructor() {
    super('no channels found in that file');
    this.name = 'EmptyPlaylistError';
  }
}

/**
 * Replace one list's channels with whatever `fill` feeds in.
 *
 * Takes a producer rather than an array because an array is a size limit. The
 * caller used to build every row first and hand them over, which is fine for a
 * channel lineup and impossible for a 583MB VOD catalogue -- roughly 2.6 million
 * rows, more than the container's heap, and the reason imports were refused above
 * a byte ceiling at all.
 *
 * So control is inverted: `fill(append)` runs inside the transaction, `append`
 * takes a batch and returns a promise, and the producer -- an m3u parse reading
 * off disk -- is paced by how fast Postgres accepts rows. Peak memory is one
 * batch, whatever the size of the list.
 *
 * @param {{ userId: string, playlistId?: string|null, fill: (append: (rows: object[]) => Promise<void>) => Promise<void> }} args
 * @returns {Promise<number>} how many rows were stored
 */
export async function replacePlaylistChannels({ userId, playlistId = null, fill }) {
  return sql.begin(async (tx) => {
    /*
     * The list this import is about, resolved through the owner.
     *
     * This used to be "the reader's list", which was unambiguous while there could
     * only be one. With several it is a wipe of whichever row came back first --
     * so an import into a reader's SECOND provider would delete the channels of
     * their first and write its own in their place. Naming the list is not a
     * refinement here, it is the difference between an import and a corruption.
     */
    const [pl] = playlistId
      ? await tx`select id from user_playlists where user_id = ${userId} and id = ${playlistId}`
      : await tx`select id from user_playlists where user_id = ${userId} order by position, id limit 1`;
    if (!pl) return 0;

    await tx`delete from user_playlist_channels where playlist_id = ${pl.id}`;

    // Chunked because a real list is thousands of rows, and one statement per row
    // would be thousands of round trips.
    const CHUNK = 500;
    let position = 0;
    let batch = [];

    const flush = async () => {
      if (batch.length === 0) return;
      await tx`insert into user_playlist_channels ${tx(batch)}`;
      batch = [];
    };

    const append = async (rows) => {
      for (const c of rows) {
        batch.push({
          playlist_id: pl.id,
          position: position++,
          title: c.title,
          group_title: c.groupTitle ?? null,
          kind: c.kind ?? null,
          stream_url: c.streamUrl,
          norm_title: c.normTitle,
        });
        // Mid-batch rather than after the loop: a producer that hands over a
        // hundred thousand entries in one call must still insert in fives.
        if (batch.length >= CHUNK) await flush();
      }
    };

    await fill(append);
    await flush();

    // Rolls the delete back with it. A list that parses to nothing is a URL that
    // answered with a login page, and wiping a working playlist for one is worse
    // than doing nothing.
    if (position === 0) throw new EmptyPlaylistError();

    await tx`
      update user_playlists
         set channel_count = ${position}, last_synced_at = now(), last_error = null
       where id = ${pl.id}
    `;
    return position;
  });
}

/**
 * The reader's own channels, for matching against a fixture.
 *
 * Joined through user_playlists on user_id, so ownership is enforced by the
 * statement rather than by the caller remembering to check it.
 */
export async function playlistChannels(userId, { limit = 20000 } = {}) {
  return sql`
    select c.id, c.title, c.group_title, c.kind, c.stream_url, c.norm_title,
           c.is_live, c.checked_at
    from user_playlist_channels c
    join user_playlists p on p.id = c.playlist_id
    where p.user_id = ${userId}
      -- A verdict of "dead" is respected only while it is fresh. The provider
      -- rewrites its event slots around kickoff, so a slot that was empty an
      -- hour ago is exactly the one that fills when the game starts. NULL is
      -- never filtered out: unchecked is not the same as dead.
      and (c.is_live is not false or c.checked_at < now() - interval '30 minutes')
    order by c.position
    limit ${limit}
  `;
}

/* --------------------------------------------------------------- catalogue -- */

/**
 * Upsert from the catalogue endpoint.
 *
 * Note what is NOT updated: name, abbreviation and logo. The catalogue only knows a
 * league's slug, so it seeds those on insert and must never touch them again --
 * otherwise the daily catalogue sync overwrites "English Premier League" with
 * "eng.1" every night. The scoreboard is the authority for display metadata; see
 * renameLeague.
 */
export async function upsertLeague(league) {
  const [row] = await sql`
    insert into leagues ${sql(league)}
    on conflict (provider, provider_key) do update set
      sport = excluded.sport,
      active = true
    returning *
  `;
  return row;
}

/**
 * Retire every league in a sport that does not belong to the provider claiming it.
 *
 * The counterpart to a `claimsSports` declaration (see packages/sports). Tennis is
 * the case it was written for: ESPN carries it as a fortnight-shaped scoreboard and
 * livetennis carries it match by match, and if both stay active every fixture is
 * stored twice under two league rows with two unrelated sets of players.
 *
 * Deactivates rather than deletes. The rows carry finished fixtures and whatever
 * anyone already follows, and a claim is a routing decision that a config change
 * can reverse -- so this has to be something the next catalogue pass can undo, not
 * a hole in the history.
 */
export async function deactivateUnclaimedLeagues({ sport, provider }) {
  const rows = await sql`
    update leagues
       set active = false
     where sport = ${sport}
       and provider <> ${provider}
       and active
    returning id
  `;
  return rows.length;
}

/**
 * Leagues we have never resolved a region for, oldest first.
 *
 * Bounded, and the bound is the point. The region lives on a per-league endpoint
 * (see fetchLeagueRegion), so resolving all 354 in one pass would add 354
 * requests to the nightly catalogue sync through metered residential bandwidth,
 * to learn something that changes never. A few dozen a night drains the backlog
 * in under a week and then returns nothing forever.
 *
 * Ordered by when we last ASKED, not by whether we know. That distinction is
 * load-bearing and the first version got it wrong: selecting `region is null` in
 * a stable order means the leagues the provider has no country for -- which is
 * everything outside domestic soccer -- come back every run, so the same forty
 * are re-fetched forever and league 41 is never reached. The backlog looks like
 * it is draining and does not move.
 *
 * Nulls first, so a league nobody has asked about outranks one we asked about a
 * month ago, and the whole catalogue is walked exactly once before anything is
 * revisited.
 */
export async function leaguesMissingRegion({ limit = 40, recheckDays = 30 } = {}) {
  return sql`
    select id, provider, provider_key, sport
    from leagues
    where active
      and region is null
      and (region_checked_at is null
           or region_checked_at < now() - (${recheckDays} * interval '1 day'))
    order by region_checked_at nulls first, priority, id
    limit ${limit}
  `;
}

/**
 * Record the answer, including when the answer is "nothing".
 *
 * The timestamp is stamped either way. That is what lets the sweep move on --
 * see leaguesMissingRegion for what happens when it cannot.
 */
export async function setLeagueRegion(id, region) {
  await sql`
    update leagues
       set region = coalesce(${region ?? null}, region),
           region_checked_at = now()
     where id = ${id}
  `;
}

/**
 * Recompute which abbreviations identify nothing on their own.
 *
 * One statement over a few hundred rows, run after a catalogue sync. Thirteen
 * MMA promotions answer to "BFC" and two summer leagues to "NBAGS"; a chip
 * showing either is not an abbreviation, it is a coin flip, so the renderer
 * falls back to the full name and this is what tells it to.
 *
 * Superseded rows are excluded from the count on purpose. A duplicate must not
 * be the reason its own survivor gets marked ambiguous -- that is how hiding the
 * CONCACAF duplicate would otherwise have made the remaining one render its full
 * name for no reason at all.
 */
export async function recomputeAbbrAmbiguity() {
  const rows = await sql`
    with counted as (
      select abbreviation
      from leagues
      where active and superseded_by is null and abbreviation is not null
      group by abbreviation
      having count(*) > 1
    )
    update leagues l
       set abbr_ambiguous = coalesce(l.abbreviation in (select abbreviation from counted), false)
    returning l.abbr_ambiguous
  `;
  // Every league is rewritten, which is cheap at a few hundred rows and means
  // one pass restores the truth however the previous state drifted.
  return { rows: rows.length, ambiguous: rows.filter((r) => r.abbr_ambiguous).length };
}

/**
 * Every abbreviation that identifies exactly one league, and the sport it plays.
 *
 * A provider tags what a slot is: "NFL 07:", "NCAAF 04:", "MLB 03:". That tag is
 * the only thing on the line that says which sport a title belongs to, and the
 * matcher needs it -- Baltimore is a Raven and an Oriole, and Cardinals play in
 * Arizona, St. Louis and Louisville, so "Baltimore Ravens vs Arizona Cardinals"
 * otherwise reads as a perfectly good Orioles-at-Cardinals match.
 *
 * Ambiguous abbreviations are excluded, and they are excluded by the flag that
 * already exists for it: two leagues answering to "BFC" cannot tell anybody which
 * sport a title is, and a guess here costs a real channel rather than a chip.
 * Superseded and inactive rows go too, for the same reason they do there.
 */
export async function leagueSportMarkers() {
  return sql`
    select distinct upper(abbreviation) as abbreviation, sport
    from leagues
    where active
      and superseded_by is null
      and abbreviation is not null
      and length(abbreviation) >= 2
      and not abbr_ambiguous
      and sport is not null
  `;
}

/**
 * How many leagues are still named after their raw slug.
 *
 * A non-zero count means display names have never been backfilled from the
 * scoreboard, which is a reason to sync even when the fixtures themselves are
 * fresh -- otherwise the site shows "eng.1" until something else happens to
 * trigger a sweep.
 */
export async function leaguesMissingRealName() {
  const [row] = await sql`
    select count(*)::int as n from leagues
    where active and name = split_part(provider_key, '/', 2)
  `;
  return row.n;
}

export async function upsertTeams(teams) {
  if (teams.length === 0) return [];
  return sql`
    insert into teams ${sql(teams)}
    on conflict (provider, provider_key) do update set
      name = excluded.name,
      display_name = excluded.display_name,
      abbreviation = excluded.abbreviation,
      logo_url = coalesce(excluded.logo_url, teams.logo_url)
    returning id, provider_key
  `;
}

/**
 * Bulk upsert in one statement. A sync touches hundreds of rows per league and the
 * cost is round trips, not rows -- one multi-row insert beats a loop by an order of
 * magnitude, and keeps the whole league's schedule atomically consistent.
 */
export async function upsertEvents(events) {
  if (events.length === 0) return [];
  return sql`
    insert into events ${sql(events)}
    on conflict (provider, provider_key) do update set
      starts_at = excluded.starts_at,
      -- Carried on update, not just insert: a provider that pins down a TBD
      -- kickoff must be able to turn this back on, and one that postpones a
      -- fixture to "date TBA" must be able to turn it off.
      time_known = excluded.time_known,
      precision = excluded.precision,
      state = excluded.state,
      status_detail = excluded.status_detail,
      name = excluded.name,
      short_name = excluded.short_name,
      venue = coalesce(excluded.venue, events.venue),
      home_score = excluded.home_score,
      away_score = excluded.away_score,
      -- Must be updated, not just set on insert. Rebuilding the team rows leaves
      -- existing fixtures pointing at nothing, and without this they stay that way
      -- forever: the league page falls back to the provider's own title string and
      -- looks fine, while every team reports "no fixtures scheduled" and each team
      -- page is empty. coalesce so a provider omitting a side (individual sports)
      -- cannot wipe a reference we already resolved.
      home_team_id = coalesce(excluded.home_team_id, events.home_team_id),
      away_team_id = coalesce(excluded.away_team_id, events.away_team_id),
      venue_city = coalesce(excluded.venue_city, events.venue_city),
      venue_region = coalesce(excluded.venue_region, events.venue_region),
      -- Not coalesced: a fixture moved to or from a neutral ground must be able to
      -- go back to false, and false is a real value rather than an absent one.
      neutral_site = excluded.neutral_site,
      -- ESPN wins whenever it actually has a listing: it is the more precise
      -- source for the US leagues it covers, and it is the one that fills in
      -- late as kickoff approaches. Its NULL must not wipe a value the fallback
      -- pass found, which is what the coalesce is for -- and the provenance
      -- columns have to move WITH the value or a row ends up labelled with the
      -- market of a listing it no longer holds.
      broadcast = coalesce(excluded.broadcast, events.broadcast),
      broadcast_source =
        case when excluded.broadcast is not null then 'espn' else events.broadcast_source end,
      broadcast_country =
        case when excluded.broadcast is not null then 'United States' else events.broadcast_country end,
      broadcast_markets =
        case when excluded.broadcast is not null
             then excluded.broadcast_markets else events.broadcast_markets end,
      attendance = coalesce(excluded.attendance, events.attendance),
      period = excluded.period,
      display_clock = excluded.display_clock,
      score_detail = excluded.score_detail,
      -- Coalesced, and this one is not a nicety: the provider ships a line only
      -- while a fixture is still to be played, and drops the field at kickoff. Every
      -- sync after kickoff therefore carries a null here, and an assignment would
      -- erase the line on the very pass that makes it interesting -- leaving the
      -- recap, the one page that most wants to say what the market expected, as the
      -- only page that never could. Measured 2026-09-06: 21 of 21 finished college
      -- football games and 15 of 15 finished MLB games return no odds at all.
      -- See oddsFromCompetition in packages/sports/src/espn.js.
      odds = coalesce(excluded.odds, events.odds),
      home_record = coalesce(excluded.home_record, events.home_record),
      away_record = coalesce(excluded.away_record, events.away_record),
      updated_at = now()
    returning id, provider_key
  `;
}

/**
 * Leagues with a fixture in a given window.
 *
 * The lever the whole near-window refresh turns on. Measured against production on
 * 2026-08-21: of 359 active leagues, 48 had a fixture today and 74 within 48 hours
 * -- so asking only these costs a fifth of a full sweep, and the four fifths it
 * skips are competitions that are out of season or not playing until next week.
 *
 * Distinct on the league, not the fixture: one request answers a whole league's
 * window, so a league with nine games today is still one row here.
 */
export async function leaguesWithFixturesBetween({ from, to }) {
  return sql`
    select distinct l.*
    from leagues l
    join events e on e.league_id = l.id
    where l.active and l.superseded_by is null
      and e.starts_at >= ${from}
      and e.starts_at < ${to}
    order by l.priority, l.name
  `;
}

/**
 * Fixtures the fallback pass should look at.
 *
 * Two groups, and the second is easy to forget. The obvious one is fixtures with
 * no broadcaster at all. The other is fixtures WE filled previously: a row written
 * while the shared key was truncating carries a single channel and a single
 * market, and it would keep that thin answer forever, because "missing" was read
 * as "null" and the row is not null. Buying a subscriber key changed what a good
 * answer looks like; rows already written have to be allowed to catch up.
 *
 * ESPN's listings are never in scope. broadcast_source = 'espn' is the more precise
 * answer wherever it exists and this pass must not reopen it.
 *
 * Both sides are required. A fixture with an unresolved team cannot be matched
 * against a listing titled "Home vs Away", so fetching it would only waste a
 * request; individual sports (tennis, golf, racing) fall out here for that reason.
 */
export async function listEventsMissingBroadcast({ from, to, limit = 500 }) {
  const cap = Math.min(Math.max(Number(limit) || 500, 1), 2000);
  return sql`
    select e.id, e.starts_at, l.sport,
           ht.display_name as home_name, at.display_name as away_name
    from events e
    join leagues l on l.id = e.league_id
    join teams ht on ht.id = e.home_team_id
    join teams at on at.id = e.away_team_id
    where (e.broadcast is null or e.broadcast_source = 'thesportsdb')
      and e.starts_at >= ${from}
      and e.starts_at < ${to}
    order by e.starts_at
    limit ${cap}
  `;
}

/**
 * Write listings found by the fallback pass.
 *
 * Guarded by `broadcast is null` in the statement itself, not just in the query
 * that built the work list. The pass fetches over the network between the two, and
 * a live tick landing an ESPN listing in that gap is the expected case rather than
 * a race worth ignoring -- ESPN is the better source when it has an answer, so the
 * writer that would downgrade it declines instead.
 *
 * @param {Array<{id:number, broadcast:string, country:string|null}>} rows
 */
export async function fillMissingBroadcasts(rows) {
  if (rows.length === 0) return [];
  return sql`
    update events e set
      broadcast = v.broadcast,
      broadcast_source = 'thesportsdb',
      broadcast_country = v.country,
      broadcast_markets = v.markets::jsonb,
      updated_at = now()
    from (
      select * from unnest(
        ${pgArray(rows.map((r) => r.id))}::bigint[],
        ${pgArray(rows.map((r) => r.broadcast))}::text[],
        ${pgArray(rows.map((r) => r.country ?? null))}::text[],
        -- Serialised here rather than bound as an object: these go through the
        -- same text[] unnest as everything else, and Bun's client flattens a JS
        -- array with Array.prototype.toString rather than into a Postgres literal.
        ${pgArray(rows.map((r) => JSON.stringify(r.markets ?? [])))}::text[]
      ) as t(id, broadcast, country, markets)
    ) v
    -- Null, or a previous answer from this same pass. Never ESPN's: that guard is
    -- the reason a live tick landing a US listing mid-run cannot be undone here.
    where e.id = v.id and (e.broadcast is null or e.broadcast_source = 'thesportsdb')
    returning e.id
  `;
}

export async function listLeagues({ sport = null, limit = 500 } = {}) {
  if (sport) {
    return sql`select * from leagues where active and superseded_by is null and sport = ${sport} order by priority, name limit ${limit}`;
  }
  return sql`select * from leagues where active and superseded_by is null order by priority, name limit ${limit}`;
}

export async function listSports() {
  return sql`select sport, count(*)::int as leagues from leagues where active and superseded_by is null group by sport order by sport`;
}

/**
 * Does anything publish under this sport slug?
 *
 * Deliberately the same predicate as listSports(), because that is what the feed
 * directory and the feed sitemap link. Anything narrower -- "and has a fixture
 * upcoming", say -- puts an out-of-season sport in the directory and a 404 behind
 * the link, which is exactly the bug this replaced: hockey, lacrosse and water polo
 * were all listed and all dead.
 */
export async function sportExists(sport) {
  const [row] = await sql`
    select 1 from leagues where active and superseded_by is null and sport = ${sport} limit 1
  `;
  return Boolean(row);
}

/** Trigram search over team names, for the follow picker. */
export async function searchTeams(term, limit = 25) {
  return sql`
    select t.id, t.slug, t.display_name, t.logo_url, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.sport
    from teams t left join leagues l on l.id = t.league_id
    where t.display_name ilike ${`%${term}%`}
    order by similarity(t.display_name, ${term}) desc
    limit ${limit}
  `;
}

/* ------------------------------------------------------------------ search -- */

/**
 * Collections whose name looks like what was typed.
 *
 * Matched on the name AND the abbreviation, because half of what people type is
 * the abbreviation -- "EPL", "NCAAM", "MLS" -- and a trigram over the full name
 * scores those close to zero.
 *
 * A few hundred rows, so no index and none wanted.
 */
export async function searchLeagues(term, { limit = 8, sport = null } = {}) {
  const q = String(term ?? '')
    .trim()
    .toLowerCase();
  if (q.length < 2) return [];

  return sql`
    select l.id, l.slug, l.name, l.abbreviation, l.sport, l.logo_url,
           (select count(*) from events e
             where e.league_id = l.id and e.starts_at > now())::int as upcoming
    from leagues l
    where l.active and l.superseded_by is null
      and (${sport}::text is null or l.sport = ${sport})
      and (lower(l.name) % ${q}
           or lower(l.name) like ${`%${q}%`}
           or lower(coalesce(l.abbreviation, '')) = ${q})
    order by
      -- An exact abbreviation is what somebody typing four capital letters meant,
      -- and it must not be outranked by a long name that happens to share trigrams.
      (lower(coalesce(l.abbreviation, '')) = ${q}) desc,
      similarity(lower(l.name), ${q}) desc,
      l.priority,
      l.name
    limit ${limit}
  `;
}

/**
 * Participants, with enough context to tell two of them apart.
 *
 * searchTeams above is the follow picker's query and stays as it is: it is called
 * on every keystroke and returns the least it can. This one is for the results
 * page, so it carries the collection, the sport and the next fixture -- which is
 * the difference between "Denver Broncos" and "Denver Broncos, NFL, Sunday".
 *
 * Team ids are unique only within a league, and several sports have two clubs of
 * the same name in different competitions, so the league is not decoration here.
 */
export async function searchTeamsFull(term, { limit = 20, sport = null } = {}) {
  const q = String(term ?? '').trim();
  if (q.length < 2) return [];

  return sql`
    select t.id, t.slug, t.display_name, t.abbreviation, t.logo_url,
           l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.slug as league_slug, l.sport,
           (select e.id from events e
             where (e.home_team_id = t.id or e.away_team_id = t.id) and e.starts_at > now()
             order by e.starts_at limit 1) as next_event_id,
           (select e.starts_at from events e
             where (e.home_team_id = t.id or e.away_team_id = t.id) and e.starts_at > now()
             order by e.starts_at limit 1) as next_starts_at
    from teams t
    left join leagues l on l.id = t.league_id
    where t.display_name ilike ${`%${q}%`}
      and (${sport}::text is null or l.sport = ${sport})
    order by similarity(t.display_name, ${q}) desc, length(t.display_name), t.display_name
    limit ${limit}
  `;
}

/**
 * Fixtures by their own name.
 *
 * Most fixtures are called "X at Y" and are already reachable through either
 * side, so this exists for the ones that are not: a cup final, a title fight, a
 * race meeting, anything with a name of its own.
 *
 * Ordered by distance from now in either direction, not by date. For a club with
 * a decade of history the interesting rows are the next one and the last one, and
 * a plain date sort gives you one end or the other but never both.
 */
export async function searchFixtures(term, { limit = 10, sport = null } = {}) {
  const q = String(term ?? '')
    .trim()
    .toLowerCase();
  if (q.length < 2) return [];

  return sql`
    select e.id, e.name, e.short_name, e.starts_at, e.state, e.venue,
           l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.slug as league_slug, l.sport,
           ht.display_name as home_name, at.display_name as away_name
    from events e
    join leagues l on l.id = e.league_id
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where (${sport}::text is null or l.sport = ${sport})
      and (lower(e.name) like ${`%${q}%`} or lower(coalesce(e.short_name, '')) like ${`%${q}%`})
      -- Both sides are already their own section on the results page. Without
      -- this, searching a club name returns the club and then its whole season,
      -- which pushes every other kind of answer off the screen.
      and coalesce(lower(ht.display_name), '') not like ${`%${q}%`}
      and coalesce(lower(at.display_name), '') not like ${`%${q}%`}
    order by abs(extract(epoch from (e.starts_at - now()))), e.starts_at desc
    limit ${limit}
  `;
}

/**
 * A reader's own channel list.
 *
 * The one search that is not about our catalogue at all: somebody with a
 * subscription is asking whether THEY have it, and until now the only way to find
 * out was to open a fixture we happened to hold and read the panel on its page.
 *
 * `normTerm` is pre-normalised by the caller. norm_title is written by the m3u
 * parser's normaliseTitle at import, and the needle has to go through the same
 * function or the two disagree about punctuation -- but this module cannot import
 * that package, because that package imports this one.
 *
 * Scoped through the playlist join like every other read of this table, and the
 * stream URL is deliberately not selected: it is a credential, and it belongs to
 * the download and proxy routes rather than to a search result.
 */
export async function searchOwnChannels(userId, { normTerm, limit = 12 } = {}) {
  const needle = String(normTerm ?? '').trim();
  if (!userId || needle.length < 2) return [];

  return sql`
    select c.id, c.title, c.group_title, c.is_live, c.checked_at
    from user_playlist_channels c
    join user_playlists p on p.id = c.playlist_id
    where p.user_id = ${userId}
      and c.norm_title like ${`%${needle}%`}
    -- A slot known to be dead sinks; unchecked stays put, because unchecked is not
    -- the same as dead. Then the plainest title, which is the primary rather than
    -- a regional alternate or a replay with a date baked into its name.
    order by (c.is_live is false), length(c.title), c.position
    limit ${limit}
  `;
}

/**
 * People, by handle or by the name they chose.
 *
 * Only public profiles, and only accounts that picked a handle: an account
 * without one has no page to link to, and profile_public is an explicit opt-out
 * that has to be honoured everywhere something is listed.
 *
 * A blocked account is filtered out for the viewer who blocked it -- appearing in
 * their search results is exactly the thing blocking is for.
 */
export async function searchPeople(term, { limit = 6, viewerId = null } = {}) {
  const q = String(term ?? '').trim();
  if (q.length < 2) return [];
  const like = `%${q}%`;

  return sql`
    select u.handle::text as handle, u.display_name
    from users u
    where u.handle is not null
      and u.profile_public
      and (u.handle::text ilike ${like} or u.display_name ilike ${like})
      and not exists (
        select 1 from user_blocks b
        where b.blocker_id = ${viewerId} and b.blocked_id = u.id
      )
    order by (u.handle::text ilike ${q}) desc, u.handle::text
    limit ${limit}
  `;
}

/**
 * What starts in the next few hours.
 *
 * The category page had "live now" and nothing between that and a whole day's
 * schedule, so the most useful state of all -- about to start, still time to find
 * a stream or sit down -- had no home. `state = 'pre'` and a window, ordered by
 * time rather than by league: at this range the clock is what matters, and a
 * kickoff in ten minutes in a small competition beats one in three hours in a big
 * one.
 *
 * Deliberately excludes anything already under way. That list is directly above
 * this one, and a fixture appearing in both reads as a duplicate rather than as
 * two facts.
 */
export async function startingSoon({
  hours = 4,
  limit = 30,
  viewerId = null,
  sport = null,
  leagueId = null,
  teamId = null,
} = {}) {
  return sql`
    select e.*, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.slug as league_slug, l.sport,
           exists (
             select 1 from follows vf
             where vf.user_id = ${viewerId}
               and (
                 (vf.subject_type = 'team' and vf.subject_id in (e.home_team_id, e.away_team_id))
                 or (vf.subject_type = 'league' and vf.subject_id = e.league_id)
               )
           ) as following,
           ht.display_name as home_name, ht.logo_url as home_logo,
           at.display_name as away_name, at.logo_url as away_logo
    from events e
    join leagues l on l.id = e.league_id and l.superseded_by is null
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where e.state = 'pre'
      -- A date we padded to noon UTC is not a thing that "starts in two hours".
      -- Every brand running this code stores those (a release with only a month,
      -- a launch window with only a day), and counting down to an hour nobody
      -- chose is the one mistake this column exists to prevent.
      and e.time_known
      and e.starts_at > now()
      and e.starts_at <= now() + (${hours} * interval '1 hour')
      and (${sport}::text is null or l.sport = ${sport})
      and (${leagueId}::bigint is null or e.league_id = ${leagueId})
      and (${teamId}::bigint is null or ${teamId}::bigint in (e.home_team_id, e.away_team_id))
    order by e.starts_at, l.priority
    limit ${limit}
  `;
}

/** How many start inside the window, whether or not they all fit in the list. */
export async function startingSoonCount({
  hours = 4,
  sport = null,
  leagueId = null,
  teamId = null,
} = {}) {
  const [row] = await sql`
    select count(*)::int as n
    from events e join leagues l on l.id = e.league_id and l.superseded_by is null
    where e.state = 'pre'
      and e.time_known
      and e.starts_at > now()
      and e.starts_at <= now() + (${hours} * interval '1 hour')
      and (${sport}::text is null or l.sport = ${sport})
      and (${leagueId}::bigint is null or e.league_id = ${leagueId})
      and (${teamId}::bigint is null or ${teamId}::bigint in (e.home_team_id, e.away_team_id))
  `;
  return row?.n ?? 0;
}

/* -------------------------------------------------------- paid access -- */

/**
 * Stream offers still open on this fixture.
 *
 * Lives here rather than in @tipoff/payments, and that move is the point of the
 * refactor: the payments package is copied verbatim between brands, so it must not
 * know what is being sold. Offers are a resale concept this brand has and the
 * sibling does not.
 *
 * Nothing in this codebase ever INSERTs into stream_offers -- there is no seller
 * UI and no API to list one -- so in practice this returns empty and the fixture
 * page says nobody is sharing a stream. It is read-side scaffolding, kept because
 * the buy path and the schema are already here.
 */
export async function offersForEvent(eventId) {
  return sql`
    select id, price_cents, currency, capacity, sold, (capacity - sold) as remaining
    from stream_offers
    where event_id = ${eventId} and active and sold < capacity
    order by price_cents
  `;
}

/**
 * Take one seat on an offer, inside the caller's transaction.
 *
 * The conditional UPDATE is what makes the last seat go to exactly one buyer:
 * checking capacity first and inserting afterwards lets two buyers pass the check
 * together and both get a seat that exists once. It has to run in the same
 * transaction as the grant, which is why it takes `tx`.
 */
export async function claimOfferSeat(tx, offerId) {
  const [claimed] = await tx`
    update stream_offers set sold = sold + 1
    where id = ${offerId} and active and sold < capacity
    returning id
  `;
  return Boolean(claimed);
}

/** When a fixture starts, for working out when access to it should die. */
export async function eventStartsAt(tx, eventId) {
  const [row] = await tx`select starts_at from events where id = ${eventId}`;
  return row?.starts_at ?? null;
}

/* ----------------------------------------------------------------- follows -- */

export async function addFollow({ userId, subjectType, subjectId }) {
  await sql`
    insert into follows ${sql({ user_id: userId, subject_type: subjectType, subject_id: subjectId })}
    on conflict do nothing
  `;
}

/**
 * Follow every active league in one statement.
 *
 * insert-select rather than a loop: it is 359 rows, and the cost of doing it a row
 * at a time is 359 round trips for something a single statement expresses exactly.
 * `on conflict do nothing` makes it idempotent, so a second click adds whatever
 * leagues appeared since the first and nothing else.
 *
 * Returns how many were NEW, which is what the page reports back -- "followed 359"
 * when nothing changed would be a lie to anyone pressing it twice.
 */
export async function followAllLeagues(userId) {
  const rows = await sql`
    insert into follows (user_id, subject_type, subject_id)
    select ${userId}, 'league', l.id from leagues l where l.active and l.superseded_by is null
    on conflict do nothing
    returning subject_id
  `;
  return rows.length;
}

/**
 * Clear the whole follow list -- teams as well as leagues.
 *
 * Deliberately NOT the same thing as unfollowAllLeagues. That one is the undo for
 * the follow-everything button, and it spares team follows because they were chosen
 * one at a time. This one backs the "Unfollow everything" control on My games, where
 * the list being cleared is the one in front of you: leaving the teams behind there
 * would be the surprise, not the safeguard.
 *
 * Returns the counts by kind, because "removed 40" tells someone who is about to
 * wonder whether their teams survived exactly nothing.
 */
export async function unfollowAll(userId) {
  const rows = await sql`
    delete from follows where user_id = ${userId}
    returning subject_type
  `;
  return {
    removed: rows.length,
    leagues: rows.filter((r) => r.subject_type === 'league').length,
    teams: rows.filter((r) => r.subject_type === 'team').length,
  };
}

/** The undo. Only leagues: a team follow was chosen one at a time and is left alone. */
export async function unfollowAllLeagues(userId) {
  const rows = await sql`
    delete from follows where user_id = ${userId} and subject_type = 'league'
    returning subject_id
  `;
  return rows.length;
}

/** How many leagues this person follows, and how many there are. */
export async function leagueFollowCounts(userId) {
  const [row] = await sql`
    select
      (select count(*)::int from leagues where active and superseded_by is null) as total,
      (select count(*)::int from follows
        where user_id = ${userId}::uuid and subject_type = 'league') as following
  `;
  return row;
}

/**
 * How many fixtures a "follow everything" actually signs someone up for.
 *
 * Shown before they press it, because the honest number is large: every upcoming
 * game in the catalogue, each of which sends a reminder at every offset they have
 * turned on. A button that quietly enrols someone in thousands of notifications is
 * not a feature.
 */
export async function upcomingEventCount() {
  const [row] = await sql`
    select count(*)::int as n from events
    where starts_at > now() and starts_at < now() + interval '14 days'
  `;
  return row.n;
}

export async function removeFollow({ userId, subjectType, subjectId }) {
  await sql`delete from follows where user_id = ${userId} and subject_type = ${subjectType} and subject_id = ${subjectId}`;
}

/**
 * Everything a user follows, teams and competitions together.
 *
 * `slug` is selected so a caller can link each row to the thing it names. The
 * private list on /following does not use it -- every chip there is an unfollow
 * control rather than a link -- but a public profile has nothing to offer but
 * the link.
 */
export async function listFollows(userId) {
  return sql`
    select f.subject_type, f.subject_id,
           coalesce(t.display_name, l.name) as label,
           coalesce(t.slug, l.slug) as slug,
           coalesce(t.logo_url, l.logo_url) as logo_url,
           coalesce(tl.sport, l.sport) as sport
    from follows f
    left join teams t on f.subject_type = 'team' and t.id = f.subject_id
    left join leagues tl on tl.id = t.league_id
    left join leagues l on f.subject_type = 'league' and l.id = f.subject_id
    where f.user_id = ${userId}
    order by label
  `;
}

/**
 * The same list, capped, for somebody else's profile.
 *
 * Capped rather than complete because "follow everything" is one button on
 * /sports: a page rendering every row would print 359 chips for anyone who
 * pressed it. The caller already has the true total from profileCounts and says
 * how many are not shown, so the cap never reads as the whole story.
 *
 * Teams sort first. Someone who picked a handful of clubs and then took the whole
 * catalogue would otherwise have those clubs buried alphabetically among hundreds
 * of competitions they never chose one at a time.
 */
export async function publicFollows(userId, { limit = 60 } = {}) {
  return sql`
    select f.subject_type, f.subject_id,
           coalesce(t.display_name, l.name) as label,
           coalesce(t.slug, l.slug) as slug,
           coalesce(t.logo_url, l.logo_url) as logo_url,
           coalesce(tl.sport, l.sport) as sport
    from follows f
    left join teams t on f.subject_type = 'team' and t.id = f.subject_id
    left join leagues tl on tl.id = t.league_id
    left join leagues l on f.subject_type = 'league' and l.id = f.subject_id
    where f.user_id = ${userId}
    order by (f.subject_type = 'team') desc, label
    limit ${limit}
  `;
}

/* ---------------------------------------------------------------- schedule -- */

/** The signed-in calendar: every upcoming game involving anything the user follows. */
export async function upcomingForUser(userId, { limit = 100 } = {}) {
  return sql`
    select distinct e.*, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.sport, true as following,
           ht.display_name as home_name, ht.logo_url as home_logo,
           at.display_name as away_name, at.logo_url as away_logo
    from events e
    join leagues l on l.id = e.league_id
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    join follows f on f.user_id = ${userId}
      and (
        (f.subject_type = 'league' and f.subject_id = e.league_id)
        or (f.subject_type = 'team' and f.subject_id in (e.home_team_id, e.away_team_id))
      )
    where e.starts_at > now() - interval '3 hours'
    order by e.starts_at
    limit ${limit}
  `;
}

/**
 * Somebody else's upcoming games, for their public profile.
 *
 * Deliberately not upcomingForUser with a flag. That query stamps every row
 * `following: true`, which EventRow draws as a star titled "You follow one of
 * these teams" -- true on the owner's own My games list, a lie on a stranger's
 * profile, where it would tell every visitor they follow whatever the profile's
 * owner follows. Here the star is the viewer's business and is left off.
 *
 * Finished games are excluded outright rather than kept for three hours the way
 * My games keeps them. That grace exists so the owner can find a match that just
 * ended; a visitor reading a profile is asking what is coming, not what was.
 */
export async function upcomingForProfile(userId, { limit = 10 } = {}) {
  return sql`
    select distinct e.*, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.sport, false as following,
           ht.display_name as home_name, ht.logo_url as home_logo,
           at.display_name as away_name, at.logo_url as away_logo
    from events e
    join leagues l on l.id = e.league_id
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    join follows f on f.user_id = ${userId}
      and (
        (f.subject_type = 'league' and f.subject_id = e.league_id)
        or (f.subject_type = 'team' and f.subject_id in (e.home_team_id, e.away_team_id))
      )
    where e.starts_at > now()
    order by e.starts_at
    limit ${limit}
  `;
}

/** The public calendar, identical for every visitor, so it is cacheable wholesale. */
export async function scheduleForDay({ day, sport = null, limit = 300, viewerId = null }) {
  if (sport) {
    return sql`
      select e.*, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.sport,
             exists (
               select 1 from follows vf
               where vf.user_id = ${viewerId}
                 and (
                   (vf.subject_type = 'team' and vf.subject_id in (e.home_team_id, e.away_team_id))
                   or (vf.subject_type = 'league' and vf.subject_id = e.league_id)
                 )
             ) as following,
             ht.display_name as home_name, ht.logo_url as home_logo,
             at.display_name as away_name, at.logo_url as away_logo
      from events e
      join leagues l on l.id = e.league_id
      left join teams ht on ht.id = e.home_team_id
      left join teams at on at.id = e.away_team_id
      where e.starts_at >= ${day}::date and e.starts_at < ${day}::date + interval '1 day'
        and l.sport = ${sport}
      order by e.starts_at limit ${limit}
    `;
  }
  return sql`
    select e.*, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.sport,
           exists (
             select 1 from follows vf
             where vf.user_id = ${viewerId}
               and (
                 (vf.subject_type = 'team' and vf.subject_id in (e.home_team_id, e.away_team_id))
                 or (vf.subject_type = 'league' and vf.subject_id = e.league_id)
               )
           ) as following,
           ht.display_name as home_name, ht.logo_url as home_logo,
           at.display_name as away_name, at.logo_url as away_logo
    from events e
    join leagues l on l.id = e.league_id
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where e.starts_at >= ${day}::date and e.starts_at < ${day}::date + interval '1 day'
    order by l.priority, e.starts_at limit ${limit}
  `;
}

/**
 * Every game in progress right now, across the whole catalogue.
 *
 * For finding something to watch rather than for keeping up with what you already
 * follow -- so it is deliberately not filtered by follows, and the ordering is by
 * league priority rather than by kick-off: a reader scanning this wants the big
 * competitions first, not whichever obscure fixture started most recently.
 *
 * `state = 'in'` only, and not the "kicked off in the last half hour" widening
 * that leaguesWithLiveGames uses. That widening exists so the tick refreshes a
 * league whose scores have not landed yet; borrowing it here would put postponed
 * fixtures -- which keep `pre` and a start time in the past -- in a list headed
 * "live now". The tick flips a real kick-off to `in` within a minute, which is
 * the same minute this page is cached for.
 *
 * The limit is a ceiling, not a page: on a Saturday afternoon there are more games
 * in progress than anybody scrolls, and the tail of that list is where the
 * catalogue's least-followed leagues live.
 */
/**
 * How old a fixture's last refresh may be before we stop calling it live.
 *
 * `state = 'in'` is not a claim that a game is on -- it only means nothing ever
 * said otherwise. A fixture the provider stops returning keeps that state
 * forever, and the same reasoning already governs which games the play poller
 * reads. The score tick stamps updated_at every 60 seconds for any league with a
 * game in progress, so a row it is still touching is genuinely live.
 *
 * Thirty minutes rather than a few, because the stamp only lands when a league is
 * being polled at all and a single failed pass must not empty the scoreboard.
 * What it does catch is the real failure: on 2026-08-24 the metered proxy hit its
 * bandwidth cap and every ESPN request 402'd for sixteen hours, so twenty-five
 * fixtures sat frozen at yesterday's minute and the site went on presenting them
 * as in progress. Showing nothing would have been true; showing "43'" all night
 * was not.
 *
 * The cost of this gate is honest: if the pipeline is down, "Live now" empties
 * out instead of lying. That is the correct answer to a question we cannot
 * currently answer.
 */
const LIVE_MAX_STALENESS = '30 minutes';

/**
 * The three drill-down levels, as one optional filter.
 *
 * `/sports` had a live list and `/sports/:sport`, a league and a team page each
 * had none -- so the further a reader narrowed towards the thing they actually
 * follow, the less the site would tell them about what was on. The scope is
 * null-guarded rather than built by string concatenation so one query plan
 * serves every level and the indexes (events_league_starts_idx, events_home_idx,
 * events_away_idx) still apply.
 *
 * A team scope matches either side of the fixture: "is my team playing" does not
 * care who is at home.
 */
export async function liveNow({
  limit = 30,
  viewerId = null,
  sport = null,
  leagueId = null,
  teamId = null,
} = {}) {
  return sql`
    select e.*, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.slug as league_slug, l.sport,
           exists (
             select 1 from follows vf
             where vf.user_id = ${viewerId}
               and (
                 (vf.subject_type = 'team' and vf.subject_id in (e.home_team_id, e.away_team_id))
                 or (vf.subject_type = 'league' and vf.subject_id = e.league_id)
               )
           ) as following,
           ht.display_name as home_name, ht.logo_url as home_logo,
           at.display_name as away_name, at.logo_url as away_logo
    from events e
    join leagues l on l.id = e.league_id and l.superseded_by is null
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where e.state = 'in'
      and e.updated_at > now() - ${LIVE_MAX_STALENESS}::interval
      and (${sport}::text is null or l.sport = ${sport})
      and (${leagueId}::bigint is null or e.league_id = ${leagueId})
      and (${teamId}::bigint is null or ${teamId}::bigint in (e.home_team_id, e.away_team_id))
    order by l.priority, e.starts_at
    limit ${limit}
  `;
}

/**
 * Write down the line, but only when it has actually moved.
 *
 * Called after each pass that may have written `events.odds` -- the fixture sweep
 * and the score tick. The tick runs every minute over the leagues with something
 * on, so the naive version of this table would take a row per fixture per minute
 * and be almost entirely duplicates: a line moves a handful of times in the days
 * before a game, not sixty times an hour.
 *
 * So the comparison is done in the database, in the same statement as the insert.
 * Doing it in JavaScript would mean reading the latest snapshot for every event in
 * the batch, comparing, then writing back -- three round trips and a race, because
 * the sweep and the tick can both be mid-pass for the same fixture.
 *
 * `is distinct from` rather than `<>` throughout: almost every one of these fields
 * is null for almost every fixture, and `null <> null` is null, which is not true,
 * so a plain inequality would treat "both unknown" as "unchanged" in some places
 * and never fire in others. The whole predicate would quietly collapse.
 *
 * A fixture with no snapshot yet always gets one -- the left join gives all-null
 * and every comparison against a real value is distinct.
 */
export async function recordOddsSnapshots(eventIds = []) {
  const ids = (eventIds ?? []).map((v) => Number(v)).filter(Number.isFinite);
  if (ids.length === 0) return 0;

  const rows = await sql`
    with candidate as (
      select e.id as event_id,
             e.state as captured_state,
             e.odds ->> 'provider' as provider,
             e.odds ->> 'details' as details,
             (e.odds ->> 'spread')::numeric(6, 2) as spread,
             (e.odds ->> 'overUnder')::numeric(6, 2) as over_under,
             e.odds ->> 'favorite' as favorite,
             (e.odds ->> 'homeMoneyline')::int as home_moneyline,
             (e.odds ->> 'awayMoneyline')::int as away_moneyline,
             (e.odds ->> 'drawMoneyline')::int as draw_moneyline
        from events e
       where e.id = any(${pgArray(ids)}::bigint[])
         and e.odds is not null
    ),
    latest as (
      -- One row per fixture: its most recent reading. distinct on is the cheapest
      -- way to ask that against the (event_id, observed_at desc) index.
      select distinct on (s.event_id)
             s.event_id, s.provider, s.details, s.spread, s.over_under,
             s.favorite, s.home_moneyline, s.away_moneyline, s.draw_moneyline
        from event_odds_snapshots s
       where s.event_id = any(${pgArray(ids)}::bigint[])
       order by s.event_id, s.observed_at desc, s.id desc
    )
    insert into event_odds_snapshots (
      event_id, provider, details, spread, over_under, favorite,
      home_moneyline, away_moneyline, draw_moneyline, captured_state
    )
    select c.event_id, c.provider, c.details, c.spread, c.over_under, c.favorite,
           c.home_moneyline, c.away_moneyline, c.draw_moneyline, c.captured_state
      from candidate c
      left join latest l on l.event_id = c.event_id
     where l.event_id is null
        or c.details        is distinct from l.details
        or c.spread         is distinct from l.spread
        or c.over_under     is distinct from l.over_under
        or c.home_moneyline is distinct from l.home_moneyline
        or c.away_moneyline is distinct from l.away_moneyline
        or c.draw_moneyline is distinct from l.draw_moneyline
    returning id
  `;
  return rows.length;
}

/**
 * One fixture's line, as it moved.
 *
 * Oldest first, because this is a story rather than a lookup: the interesting
 * thing is the shape of the drift from open to close, and reading it backwards
 * makes that work to follow.
 */
export async function oddsHistoryFor(eventId, { limit = 200 } = {}) {
  return sql`
    select observed_at, provider, details, spread, over_under, favorite,
           home_moneyline, away_moneyline, draw_moneyline, captured_state
      from event_odds_snapshots
     where event_id = ${eventId}
     order by observed_at asc
     limit ${Math.min(Math.max(Number(limit) || 200, 1), 1000)}
  `;
}

/** How much history exists, for the health line and for anyone sizing the archive. */
export async function oddsArchiveSize() {
  const [row] = await sql`
    select count(*)::int as rows,
           count(distinct event_id)::int as events,
           min(observed_at) as since
      from event_odds_snapshots
  `;
  return row ?? { rows: 0, events: 0, since: null };
}

/**
 * Games that have finished, newest first.
 *
 * The counterpart to liveNow, and the thing the site had no route to at all: a
 * fixture that ended was reachable only by already holding its URL. Every browse
 * surface -- the landing page, a league, a team, a sport -- looked forward only, so
 * the play logs and now the box scores being collected for finished games were
 * effectively unlinked.
 *
 * `state = 'post'` needs none of liveNow's staleness guard, and the difference is
 * worth being explicit about. That guard exists because `state = 'in'` decays: a
 * fixture the provider stops returning keeps saying it is in progress forever, so
 * "live" has to mean "still being written to". `post` is terminal -- nothing
 * downgrades out of it -- so an old row here is not a stale row, it is history, and
 * a cutoff would be an arbitrary claim about how long a result stays interesting.
 *
 * The horizon is on kickoff instead, and it is a floor rather than a filter: without
 * one, a league that has been dormant since 2019 sorts its last-ever fixture into
 * "recent results". `windowDays` is what makes this a results page rather than an
 * archive.
 */
export async function recentResults({
  limit = 30,
  windowDays = 7,
  viewerId = null,
  sport = null,
  leagueId = null,
  teamId = null,
} = {}) {
  return sql`
    -- Columns spelled out rather than e.*, which every other list query here uses.
    --
    -- The reason is specific to this one: the recap column is a box score, several
    -- kilobytes of jsonb, non-null for exactly the rows this query selects -- every
    -- one of them is finished. e.* would therefore read sixty box scores to render
    -- sixty list rows, none of which shows one; only the event page does. Every
    -- other list is dominated by rows where the column is null and costs nothing.
    select e.id, e.starts_at, e.state, e.status_detail, e.name, e.short_name,
           e.venue, e.venue_city, e.venue_region, e.neutral_site, e.time_known,
           e.precision, e.home_score, e.away_score, e.score_detail, e.odds,
           e.home_team_id, e.away_team_id, e.league_id, e.broadcast,
           l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.slug as league_slug, l.sport,
           exists (
             select 1 from follows vf
             where vf.user_id = ${viewerId}
               and (
                 (vf.subject_type = 'team' and vf.subject_id in (e.home_team_id, e.away_team_id))
                 or (vf.subject_type = 'league' and vf.subject_id = e.league_id)
               )
           ) as following,
           ht.display_name as home_name, ht.logo_url as home_logo, ht.slug as home_slug,
           at.display_name as away_name, at.logo_url as away_logo, at.slug as away_slug
    from events e
    join leagues l on l.id = e.league_id and l.superseded_by is null
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where e.state = 'post'
      and e.starts_at > now() - (${windowDays} * interval '1 day')
      -- Bounded at both ends. A fixture cannot have finished before it started,
      -- but the provider does mark future-dated rows as finished, most often a
      -- postponement it has closed out. With only the lower bound those sort to the
      -- very top of a newest-first list and stay there: five of them, dated up to
      -- eleven days out, sat above every real result on the live page.
      and e.starts_at <= now()
      and (${sport}::text is null or l.sport = ${sport})
      and (${leagueId}::bigint is null or e.league_id = ${leagueId})
      and (${teamId}::bigint is null or ${teamId}::bigint in (e.home_team_id, e.away_team_id))
    -- Newest first, and by kickoff rather than by when we last wrote the row:
    -- updated_at moves for every fixture on an active league's scoreboard, so
    -- ordering by it would shuffle last night's results by which league happens to
    -- have something on right now.
    order by e.starts_at desc
    limit ${limit}
  `;
}

/** How many results are in the window, whether or not they all fit in the list. */
export async function recentResultsCount({
  windowDays = 7,
  sport = null,
  leagueId = null,
  teamId = null,
} = {}) {
  const [row] = await sql`
    select count(*)::int as n
    from events e join leagues l on l.id = e.league_id and l.superseded_by is null
    where e.state = 'post'
      and e.starts_at > now() - (${windowDays} * interval '1 day')
      -- Bounded at both ends. A fixture cannot have finished before it started,
      -- but the provider does mark future-dated rows as finished, most often a
      -- postponement it has closed out. With only the lower bound those sort to the
      -- very top of a newest-first list and stay there: five of them, dated up to
      -- eleven days out, sat above every real result on the live page.
      and e.starts_at <= now()
      and (${sport}::text is null or l.sport = ${sport})
      and (${leagueId}::bigint is null or e.league_id = ${leagueId})
      and (${teamId}::bigint is null or ${teamId}::bigint in (e.home_team_id, e.away_team_id))
  `;
  return row?.n ?? 0;
}

/** How many games are in progress, whether or not they all fit in the list. */
export async function liveNowCount({ sport = null, leagueId = null, teamId = null } = {}) {
  const [row] = await sql`
    select count(*)::int as n
    from events e join leagues l on l.id = e.league_id and l.superseded_by is null
    where e.state = 'in'
      and e.updated_at > now() - ${LIVE_MAX_STALENESS}::interval
      and (${sport}::text is null or l.sport = ${sport})
      and (${leagueId}::bigint is null or e.league_id = ${leagueId})
      and (${teamId}::bigint is null or ${teamId}::bigint in (e.home_team_id, e.away_team_id))
  `;
  return row?.n ?? 0;
}

/**
 * Fixtures that still SAY they are in progress but stopped being refreshed.
 *
 * Not shown anywhere -- this is for the health endpoint and the log, because the
 * gap between this and liveNowCount is the only cheap signal that the score
 * pipeline has stopped. It is what sixteen hours of frozen scores looked like
 * from the inside: nothing threw, nothing was empty, every number was just old.
 */
export async function stalledLiveCount() {
  const [row] = await sql`
    select count(*)::int as n from events
    where state = 'in' and updated_at <= now() - ${LIVE_MAX_STALENESS}::interval
  `;
  return row?.n ?? 0;
}

export async function getEvent(eventId) {
  const [row] = await sql`
    select e.*, l.name as league_name, l.slug as league_slug, l.sport,
           l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous,
           ht.display_name as home_name, ht.logo_url as home_logo, ht.slug as home_slug,
           at.display_name as away_name, at.logo_url as away_logo, at.slug as away_slug
    from events e
    join leagues l on l.id = e.league_id
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where e.id = ${eventId}
  `;
  return row ?? null;
}

/* --------------------------------------------------------------- reminders -- */

/**
 * Events crossing a reminder threshold in this tick.
 *
 * The window is bounded on both sides. The lower bound is what stops a backlog from
 * firing "starts in 1 hour" for games that kicked off twenty minutes ago after the
 * worker has been down -- late reminders are worse than absent ones.
 */
export async function eventsDueForReminder({ offsetMinutes, lookbackSeconds, timed = true }) {
  return sql`
    select e.id, e.starts_at, e.name, e.short_name, e.league_id, e.time_known
    from events e
    where e.state = 'pre'
      -- Matched to the offset's class. Querying both with one offset would fire
      -- the 1-minute reminder for every date-only event at 11:59, against a noon
      -- anchor nobody chose.
      and e.time_known = ${timed}
      -- A month- or year-precision date is not a promise, so it never triggers a
      -- reminder. It stays browsable; it just cannot be alarmed on.
      and e.precision in ('second', 'minute', 'hour', 'day')
      and e.starts_at - (${offsetMinutes} * interval '1 minute') <= now()
      and e.starts_at - (${offsetMinutes} * interval '1 minute') > now() - (${lookbackSeconds} * interval '1 second')
    order by e.starts_at
  `;
}

/**
 * One page of the people to notify about one event, keyset-paginated by user id.
 *
 * Keyset rather than OFFSET on purpose: a popular final can have millions of
 * followers, and OFFSET re-scans everything it skips, so page N gets linearly
 * slower. The `> after` form stays flat, and it cannot repeat or drop a row when
 * a follow is added mid-fan-out.
 */
export async function followersOfEventPage({
  eventId,
  after = '00000000-0000-0000-0000-000000000000',
  limit = 500,
}) {
  return sql`
    select distinct f.user_id
    from events e
    join follows f
      on (f.subject_type = 'league' and f.subject_id = e.league_id)
      or (f.subject_type = 'team' and f.subject_id in (e.home_team_id, e.away_team_id))
    where e.id = ${eventId} and f.user_id > ${after}::uuid
    order by f.user_id
    limit ${limit}
  `;
}

/** Delivery targets for a page of users: their channels and live push endpoints. */
export async function deliveryTargets(userIds) {
  if (userIds.length === 0) return [];
  return sql`
    select u.id as user_id, u.email, u.timezone,
           coalesce(p.channels, '{webpush,email}') as channels,
           coalesce(p.offsets_minutes, '{60,1}') as offsets_minutes,
           coalesce(p.date_offsets_minutes, '{1440,0}') as date_offsets_minutes,
           coalesce(
             json_agg(json_build_object('endpoint', ps.endpoint, 'p256dh', ps.p256dh, 'auth', ps.auth))
               filter (where ps.id is not null and ps.disabled_at is null),
             '[]'
           ) as push_subscriptions
    from users u
    left join reminder_prefs p on p.user_id = u.id
    left join push_subscriptions ps on ps.user_id = u.id and ps.disabled_at is null
    where u.id = any(${pgArray(userIds)}::uuid[])
    group by u.id, p.channels, p.offsets_minutes, p.date_offsets_minutes
  `;
}

/**
 * Claim the right to send, before sending.
 *
 * The database is the arbiter: whichever worker inserts the row first owns that
 * delivery, and a concurrent or duplicated job gets an empty set back and sends
 * nothing. Claiming after the send instead would make every retry a second
 * notification to a real person's phone.
 *
 * The one exception is a delivery that already failed. Without it the claim row
 * from a failed send blocks every retry, so BullMQ's five attempts would re-claim
 * nothing and the reminder would be lost on the first transient push error --
 * retries that exist but cannot do anything. A row already marked `sent` is never
 * re-claimed, so this can resurrect a failure without ever duplicating a success.
 */
export async function claimDeliveries(rows) {
  if (rows.length === 0) return [];
  return sql`
    insert into reminder_deliveries ${sql(rows)}
    on conflict (event_id, user_id, offset_minutes, channel) do update
      set status = 'sent', sent_at = now()
      where reminder_deliveries.status = 'failed'
    returning event_id, user_id, offset_minutes, channel
  `;
}

export async function markDeliveryFailed({ eventId, userId, offsetMinutes, channel }) {
  await sql`
    update reminder_deliveries set status = 'failed'
    where event_id = ${eventId} and user_id = ${userId}
      and offset_minutes = ${offsetMinutes} and channel = ${channel}
  `;
}

/* ------------------------------------------------------------- push subs --- */

export async function savePushSubscription({ userId, endpoint, p256dh, auth }) {
  await sql`
    insert into push_subscriptions ${sql({ user_id: userId, endpoint, p256dh, auth })}
    on conflict (endpoint) do update set
      user_id = excluded.user_id, p256dh = excluded.p256dh,
      auth = excluded.auth, disabled_at = null
  `;
}

/** Called on a 404/410 from the push service: the browser threw the subscription away. */
export async function disablePushSubscription(endpoint) {
  await sql`update push_subscriptions set disabled_at = now() where endpoint = ${endpoint}`;
}

export async function getPrefs(userId) {
  const [row] = await sql`select * from reminder_prefs where user_id = ${userId}`;
  return row ?? null;
}

export async function savePrefs({ userId, offsetsMinutes, dateOffsetsMinutes, channels }) {
  /*
   * dateOffsetsMinutes is optional so an existing caller keeps working.
   *
   * Passing undefined must leave the stored list alone rather than blanking it --
   * `coalesce(excluded, existing)` rather than a plain assignment -- or a reader
   * who saves their kickoff preferences silently loses their release ones.
   */
  const dates = dateOffsetsMinutes === undefined ? null : pgArray(dateOffsetsMinutes);
  await sql`
    insert into reminder_prefs (user_id, offsets_minutes, date_offsets_minutes, channels)
    values (
      ${userId},
      ${pgArray(offsetsMinutes)}::int[],
      coalesce(${dates}::int[], '{1440,0}'),
      ${pgArray(channels)}::text[]
    )
    on conflict (user_id) do update set
      offsets_minutes = excluded.offsets_minutes,
      date_offsets_minutes =
        coalesce(${dates}::int[], reminder_prefs.date_offsets_minutes),
      channels = excluded.channels,
      updated_at = now()
  `;
}

/**
 * Every reminder offset any user has actually chosen, unioned with the defaults.
 *
 * The scanner must look for exactly these thresholds. Scanning only the defaults
 * would silently never fire a custom offset; scanning a fixed wide range would burn
 * a query per minute-value nobody uses.
 */
/**
 * Which offsets any reader has asked for, per reminder class.
 *
 * `timed` picks the column. An event with a real kickoff uses offsets_minutes
 * (60, 1); one that only has a date uses date_offsets_minutes (1440, 0). Zero is
 * meaningful for a date ("on the day") and meaningless for a time, which is why
 * the filter differs between them.
 */
export async function distinctReminderOffsets(defaults, { timed = true } = {}) {
  const rows = timed
    ? await sql`select distinct unnest(offsets_minutes) as m from reminder_prefs`
    : await sql`select distinct unnest(date_offsets_minutes) as m from reminder_prefs`;
  return [...new Set([...defaults, ...rows.map((r) => r.m)])]
    .filter((m) => (timed ? m > 0 : m >= 0))
    .sort((a, b) => b - a);
}

/** Replace a catalogue slug with the provider's real display name once we see it. */
export async function renameLeague({ id, name, abbreviation, logoUrl }) {
  await sql`
    update leagues set
      name = ${name},
      abbreviation = coalesce(${abbreviation ?? null}, abbreviation),
      logo_url = coalesce(${logoUrl ?? null}, logo_url)
    where id = ${id}
  `;
}

export async function getLeagueBySlug(slug) {
  const [row] =
    await sql`select * from leagues where slug = ${slug} and active and superseded_by is null`;
  return row ?? null;
}

/**
 * A league's own upcoming fixtures.
 *
 * Not "today's schedule filtered to this league" -- that was the first cut, and it
 * told anyone visiting a league with no game today that it had no fixtures at all.
 */
export async function upcomingForLeague(leagueId, { limit = 200, viewerId = null } = {}) {
  return sql`
    select e.*, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.sport,
           exists (
             select 1 from follows vf
             where vf.user_id = ${viewerId}
               and (
                 (vf.subject_type = 'team' and vf.subject_id in (e.home_team_id, e.away_team_id))
                 or (vf.subject_type = 'league' and vf.subject_id = e.league_id)
               )
           ) as following,
           ht.display_name as home_name, ht.logo_url as home_logo,
           at.display_name as away_name, at.logo_url as away_logo
    from events e
    join leagues l on l.id = e.league_id
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where e.league_id = ${leagueId} and e.starts_at > now() - interval '3 hours'
    order by e.starts_at
    limit ${limit}
  `;
}

/** Counts for the public API index and the about page. */
export async function catalogueStats() {
  const [row] = await sql`
    select
      (select count(*)::int from leagues where active and superseded_by is null) as leagues,
      (select count(distinct sport)::int from leagues where active and superseded_by is null) as sports,
      (select count(*)::int from teams)                               as teams,
      (select count(*)::int from events where starts_at > now())      as upcoming_events,
      (select max(updated_at) from events)                            as last_sync
  `;
  return row;
}

/** Public API event feed. Bounded and ordered so it cannot be used to scrape the lot. */
export async function publicEvents({ leagueSlug = null, sport = null, from = null, limit = 100 }) {
  const cap = Math.min(Math.max(Number(limit) || 100, 1), 200);
  return sql`
    select e.id, e.starts_at, e.state, e.status_detail, e.name, e.short_name, e.venue,
           e.venue_city, e.venue_region, e.neutral_site,
           e.home_score, e.away_score,
           -- The line, but deliberately not the box score. This response carries up
           -- to 200 fixtures and a recap is several kilobytes each, so including it
           -- would turn a small JSON feed into a multi-megabyte one for the sake of
           -- a field almost no caller of a SCHEDULE endpoint is asking for. It is on
           -- the event page, which is one fixture at a time.
           e.odds,
           l.slug as league, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.sport,
           ht.display_name as home, at.display_name as away
    from events e
    join leagues l on l.id = e.league_id
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where e.starts_at > coalesce(${from}::timestamptz, now() - interval '3 hours')
      and (${leagueSlug}::text is null or l.slug = ${leagueSlug})
      and (${sport}::text is null or l.sport = ${sport})
    order by e.starts_at
    limit ${cap}
  `;
}

/** Months that actually contain fixtures, for the sitemap index. */
export async function eventMonths() {
  return sql`
    select to_char(starts_at, 'YYYY-MM') as month, count(*)::int as n, max(updated_at) as lastmod
    from events
    group by 1 order by 1
  `;
}

/** One month of events for a sitemap chunk. Ordered by (starts_at, id): ordering by
 *  the timestamp alone leaves rows stamped in the same bulk write in an undefined
 *  order, and paginating an undefined order can repeat a row in one chunk while
 *  dropping it from another. */
export async function eventsForMonth(month, { limit = 45000, offset = 0 } = {}) {
  return sql`
    select id, updated_at from events
    where to_char(starts_at, 'YYYY-MM') = ${month}
    order by starts_at, id
    limit ${limit} offset ${offset}
  `;
}

/* ------------------------------------------------------- browse + follow -- */

/**
 * Teams in a league, with whether this user already follows each.
 *
 * The follow state is joined rather than fetched separately so the picker can render
 * the right button in one pass; a second round trip per team is what makes a
 * 500-team league page crawl.
 */
export async function teamsForLeague(leagueId, userId = null) {
  return sql`
    select t.id, t.slug, t.display_name, t.logo_url,
           (f.user_id is not null) as following,
           (select count(*)::int from events e
             where (e.home_team_id = t.id or e.away_team_id = t.id)
               and e.starts_at > now()) as upcoming
    from team_leagues tl
    join teams t on t.id = tl.team_id
    left join follows f
      on f.subject_type = 'team' and f.subject_id = t.id and f.user_id = ${userId}::uuid
    where tl.league_id = ${leagueId}
    order by t.display_name
  `;
}

export async function getTeamBySlug(slug) {
  const [row] = await sql`
    select t.*, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.slug as league_slug, l.sport
    from teams t left join leagues l on l.id = t.league_id
    where t.slug = ${slug}
  `;
  return row ?? null;
}

export async function isFollowing({ userId, subjectType, subjectId }) {
  if (!userId) return false;
  const [row] = await sql`
    select 1 from follows
    where user_id = ${userId} and subject_type = ${subjectType} and subject_id = ${subjectId}
  `;
  return Boolean(row);
}

/** A single team's upcoming fixtures, home or away. */
export async function upcomingForTeam(teamId, { limit = 60, viewerId = null } = {}) {
  return sql`
    select e.*, l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.sport,
           exists (
             select 1 from follows vf
             where vf.user_id = ${viewerId}
               and (
                 (vf.subject_type = 'team' and vf.subject_id in (e.home_team_id, e.away_team_id))
                 or (vf.subject_type = 'league' and vf.subject_id = e.league_id)
               )
           ) as following,
           ht.display_name as home_name, at.display_name as away_name
    from events e
    join leagues l on l.id = e.league_id
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where (e.home_team_id = ${teamId} or e.away_team_id = ${teamId})
      and e.starts_at > now() - interval '3 hours'
    order by e.starts_at
    limit ${limit}
  `;
}

/** Remember the viewer's timezone, which is what email reminders are stamped in. */
export async function setUserTimezone(userId, timezone) {
  await sql`update users set timezone = ${timezone} where id = ${userId}`;
}

/** Leagues in a sport, with whether this user follows each. */
export async function leaguesForSport(sport, userId = null) {
  return sql`
    select l.*, (f.user_id is not null) as following
    from leagues l
    left join follows f
      on f.subject_type = 'league' and f.subject_id = l.id and f.user_id = ${userId}::uuid
    where l.active and l.superseded_by is null and l.sport = ${sport}
    order by l.priority, l.name
  `;
}

/** Stamp a league as roster-checked, whether or not it had one. */
/**
 * When this category last COMPLETED a pass.
 *
 * rosters_synced_at, not events.updated_at -- every sync touches updated_at, so
 * that column always looks a minute old and nothing is ever judged overdue. Only a
 * finished pass writes this one, which is the whole reason it exists.
 */
export async function lastSyncedAtForCategory(category) {
  const [row] = await sql`
    select max(rosters_synced_at) as at from leagues where sport = ${category} and active
  `;
  return row?.at ?? null;
}

/**
 * When this adapter last completed a pass, whoever else writes the same desks.
 *
 * The reason this exists next to the one above: that one asks by `sport`, which
 * says nothing about who wrote the row, and `ingest` stamps the clock on every
 * collection it touched. So the moment two adapters file under one section, the
 * one that runs first stamps it and the second reads a fresh clock and skips --
 * forever, logging only that it is fresh. Asking by provider is the question the
 * caller actually means: has THIS adapter run recently enough.
 *
 * For an adapter that owns its sections outright the two are the same answer,
 * which is why the difference stayed invisible until a second provider shared a
 * category with one already there.
 */
export async function lastSyncedAtForProvider(provider) {
  const [row] = await sql`
    select max(rosters_synced_at) as at from leagues where provider = ${provider} and active
  `;
  return row?.at ?? null;
}

export async function markRostersSynced(leagueId) {
  await sql`update leagues set rosters_synced_at = now() where id = ${leagueId}`;
}

/** How many active leagues have never had their roster fetched. */
export async function leaguesMissingRosters() {
  const [row] = await sql`
    select count(*)::int as n from leagues where active and rosters_synced_at is null
  `;
  return row.n;
}

/**
 * Record which competitions a team plays in.
 *
 * Separate from the teams upsert because it is many-to-many: a club appears in its
 * league, its cup and often a continental competition, and each sweep should add
 * its own edge rather than overwrite the others.
 */
export async function linkTeamsToLeague(teamIds, leagueId) {
  if (teamIds.length === 0) return;
  await sql`
    insert into team_leagues (team_id, league_id)
    select unnest(${pgArray(teamIds)}::bigint[]), ${leagueId}
    on conflict do nothing
  `;
}

/**
 * Leagues with a game in progress, or one that just kicked off.
 *
 * Drives the live tick. Deliberately narrow: on a normal evening this is a handful
 * of leagues out of 354, so refreshing scores every minute costs a handful of
 * requests rather than a full sweep.
 */
export async function leaguesWithLiveGames() {
  return sql`
    select distinct l.*
    from leagues l
    join events e on e.league_id = l.id
    where l.active
      and (
        e.state = 'in'
        -- A game that has just started but whose state we have not refreshed yet;
        -- without this the first minutes of every match show no score at all.
        or (e.state = 'pre' and e.starts_at between now() - interval '30 minutes' and now() + interval '5 minutes')
      )
  `;
}

/**
 * Write only what changes during a game.
 *
 * Deliberately not the full event upsert: a live tick must never touch kickoff
 * time, teams or venue, so a provider hiccup mid-match cannot rewrite the fixture
 * itself. Rows that do not already exist are ignored rather than inserted.
 */
export async function updateEventScores(rows) {
  if (rows.length === 0) return [];

  // Column-wise arrays through unnest, not a row-wise VALUES list.
  //
  // `from (values ${sql(rows)})` looks natural and fails at runtime with "Cannot
  // use array of objects for UPDATE" -- Bun's helper builds VALUES for INSERT, not
  // for an UPDATE ... FROM. The live tick caught that, counted it as a failure and
  // printed nothing, so every score froze for two hours and it read like an
  // upstream block.
  return sql`
    update events e set
      state = v.state,
      status_detail = v.status_detail,
      home_score = v.home_score,
      away_score = v.away_score,
      period = v.period,
      display_clock = v.display_clock,
      -- Not coalesced: null is a real answer here. A match that has ended sheds its
      -- points and its server (see scoreDetail in the livetennis adapter), and
      -- keeping the previous tick's value would leave a finished match showing a
      -- server on a court nobody is standing on.
      score_detail = v.score_detail::jsonb,
      attendance = coalesce(v.attendance, e.attendance),
      -- Same rule as the sweep. This tick is where a US listing usually appears:
      -- ESPN assigns most of them close to kickoff, so the live pass is the one
      -- that upgrades a fallback listing to the real broadcaster.
      broadcast = coalesce(v.broadcast, e.broadcast),
      broadcast_source = case when v.broadcast is not null then 'espn' else e.broadcast_source end,
      broadcast_country = case when v.broadcast is not null then 'United States' else e.broadcast_country end,
      broadcast_markets =
        case when v.broadcast is not null then v.markets::jsonb else e.broadcast_markets end,
      -- Coalesced for the same reason as in upsertEvents, and this is the pass that
      -- matters most for it. The tick runs every minute over exactly the leagues
      -- with something on, so it is the last thing to see a fixture while the book
      -- is still pricing it -- and the FIRST thing to see it after kickoff, carrying
      -- the null that an assignment here would use to wipe the line seconds after it
      -- became worth keeping.
      odds = coalesce(v.odds::jsonb, e.odds),
      updated_at = now()
    from (
      select * from unnest(
        ${pgArray(rows.map((r) => r.provider))}::text[],
        ${pgArray(rows.map((r) => r.provider_key))}::text[],
        ${pgArray(rows.map((r) => r.state))}::text[],
        ${pgArray(rows.map((r) => r.status_detail ?? null))}::text[],
        ${pgArray(rows.map((r) => r.home_score ?? null))}::int[],
        ${pgArray(rows.map((r) => r.away_score ?? null))}::int[],
        ${pgArray(rows.map((r) => r.period ?? null))}::int[],
        ${pgArray(rows.map((r) => r.display_clock ?? null))}::text[],
        ${pgArray(rows.map((r) => (r.score_detail ? JSON.stringify(r.score_detail) : null)))}::text[],
        ${pgArray(rows.map((r) => r.attendance ?? null))}::int[],
        ${pgArray(rows.map((r) => r.broadcast ?? null))}::text[],
        ${pgArray(rows.map((r) => (r.broadcast ? JSON.stringify(r.markets ?? []) : null)))}::text[],
        ${pgArray(rows.map((r) => (r.odds ? JSON.stringify(r.odds) : null)))}::text[]
      ) as t(provider, provider_key, state, status_detail, home_score, away_score,
             period, display_clock, score_detail, attendance, broadcast, markets, odds)
    ) v
    where e.provider = v.provider and e.provider_key = v.provider_key
    returning e.id
  `;
}

/** Forget a push subscription entirely: the browser has revoked it or the user
 *  turned notifications off, and a disabled row would still look like a device. */
export async function deletePushSubscription({ userId, endpoint }) {
  await sql`delete from push_subscriptions where user_id = ${userId} and endpoint = ${endpoint}`;
}

/* ------------------------------------------------------------- feeds/ics -- */

/** Resolve a calendar subscription URL back to its owner. */
export async function userByCalendarToken(token) {
  const [row] = await sql`select * from users where calendar_token = ${token}::uuid`;
  return row ?? null;
}

/** Issue a new token, invalidating every calendar URL already handed out. */
export async function rotateCalendarToken(userId) {
  const [row] = await sql`
    update users set calendar_token = gen_random_uuid() where id = ${userId}
    returning calendar_token
  `;
  return row?.calendar_token ?? null;
}

/**
 * Public feed of upcoming fixtures, optionally scoped.
 *
 * Ordered by start time and bounded: a feed is a window on what is next, not a
 * dump of the catalogue. Includes team names and the league so an item reads
 * standalone in a reader that shows nothing else.
 */
export async function feedEvents({
  sport = null,
  leagueSlug = null,
  teamSlug = null,
  limit = 100,
}) {
  const cap = Math.min(Math.max(Number(limit) || 100, 1), 200);
  return sql`
    select e.id, e.starts_at, e.name, e.short_name, e.venue, e.state,
           e.venue_city, e.venue_region, e.neutral_site,
           e.home_score, e.away_score, e.status_detail, e.broadcast, e.broadcast_country,
           e.updated_at,
           l.name as league_name, l.abbreviation as league_abbr, l.region as league_region,
           l.abbr_ambiguous as league_abbr_ambiguous, l.slug as league_slug, l.sport,
           ht.display_name as home_name, at.display_name as away_name
    from events e
    join leagues l on l.id = e.league_id
    left join teams ht on ht.id = e.home_team_id
    left join teams at on at.id = e.away_team_id
    where e.starts_at > now() - interval '3 hours'
      and (${sport}::text is null or l.sport = ${sport})
      and (${leagueSlug}::text is null or l.slug = ${leagueSlug})
      and (${teamSlug}::text is null or ht.slug = ${teamSlug} or at.slug = ${teamSlug})
    order by e.starts_at
    limit ${cap}
  `;
}

/** Leagues with something upcoming, for the feed directory. */
export async function leaguesWithUpcoming(limit = 400) {
  return sql`
    select l.slug, l.name, l.sport, count(e.id)::int as upcoming
    from leagues l
    join events e on e.league_id = l.id and e.starts_at > now()
    where l.active and l.superseded_by is null
    group by l.slug, l.name, l.sport
    order by count(e.id) desc, l.name
    limit ${limit}
  `;
}

/* --------------------------------------------------------------- plays --- */

/**
 * Events whose play log is due a refresh.
 *
 * A summary response is ~500KB, so this is deliberately narrow and spaced: games
 * actually in progress, oldest-refreshed first, and capped. Re-reading every live
 * game every minute would cost more bandwidth than the rest of the app combined --
 * and all of it metered, since these go through the proxy.
 *
 * Plus one last read after the whistle. Scoping this to `in` alone lost the end of
 * every game: the poll runs every two minutes, the final score and the flip to
 * `post` arrive on the one-minute score tick, and the event stops matching before
 * the last drive is ever fetched -- so the recap on a finished game ended somewhere
 * short of the finish. `plays_final` is what closes one out, and we set it
 * ourselves: inferring it from `updated_at` moving looked equivalent and was not,
 * because the score tick writes that column for every fixture on a league's
 * scoreboard -- finished ones included -- for as long as that league has any game
 * in progress. Games that had ended hours earlier kept re-qualifying every minute,
 * so the queue churned instead of draining and each pass spent another 500KB per
 * fixture. `catchupHours` bounds how far back that closing read reaches, which is a
 * cost limit rather than a rule -- see config.sports.playsCatchupHours for widening
 * it to backfill history.
 *
 * `state = 'in'` on its own is not a claim that a game is on right now, only that
 * nothing ever said otherwise. A fixture the provider stops returning keeps that
 * state forever, and those accumulate -- so the poller spent its whole quota
 * re-reading finished games while the fixtures someone was actually watching sat
 * behind the cap and never got a first read at all. `updated_at` is the honest
 * signal: the score tick stamps it every minute for the leagues that have a game
 * on, so a row it is still touching is genuinely live, and one it has stopped
 * touching drops out on its own without anyone having to decide what counts as
 * "too long" for a sport whose fixtures can legitimately run for days.
 *
 * `plays_supported` keeps competitions that can never have a log out of the queue
 * entirely. Ten of the sixteen sports in the catalogue either return a boxscore and
 * nothing else, or have no summary for the kind of id we store -- and their fixtures
 * were taking slots every cycle to come back empty, ahead of leagues that do have a
 * log. See 0012_plays_supported.sql for how that was measured.
 *
 * Each row also carries how many matched in total. The caller only ever sees the
 * capped slice, so a queue it can never drain looks exactly like a queue it just
 * drained -- which is how live fixtures went a whole game without a play log while
 * the worker logged "0 failed" every two minutes. A window function is evaluated
 * before the limit, so this is the true total and costs no second round trip.
 *
 * One state at a time, because the two are not interchangeable and must not queue
 * behind each other. A live game needs reading again and again while it is on; a
 * finished one needs reading exactly once more. Drawn from one pool the finished
 * ones win on age alone -- 252 of them took every slot for an hour while the
 * fixtures actually being played got nothing -- so the caller asks for each
 * separately and gives the live ones the bulk of the quota.
 */
export async function eventsNeedingPlays({
  staleSeconds = 120,
  limit = 10,
  state = 'in',
  catchupHours = 12,
} = {}) {
  return sql`
    select e.id, e.state, e.provider_key, l.provider_key as league_key, l.provider,
           (count(*) over ())::int as total_due
    from events e
    join leagues l on l.id = e.league_id
    where e.state = ${state}
      and l.plays_supported
      and (
        (e.state = 'in'
          and e.updated_at > now() - interval '10 minutes'
          and (e.plays_synced_at is null
               or e.plays_synced_at < now() - (${staleSeconds} * interval '1 second')))
        or
        (e.state = 'post'
          and e.starts_at > now() - (${catchupHours} * interval '1 hour')
          and not e.plays_final)
      )
    -- Each queue wants the opposite end. Among live games the fairest next read is
    -- the one waiting longest, so they take turns. Among finished ones age is the
    -- wrong tiebreak entirely: the game that just went final is the one somebody is
    -- refreshing for the recap, and ordering by last-read put it behind a backlog
    -- of yesterday's fixtures -- roughly five hours behind, at two reads a tick.
    -- The case is null for every row in the live queue, so that falls straight
    -- through to the second key.
    order by (case when e.state = 'post' then e.starts_at end) desc nulls last,
             e.plays_synced_at asc nulls first
    limit ${limit}
  `;
}

/** Close out a finished game's log, so its one catch-up read is not repeated. */
export async function markPlaysFinal(eventId) {
  await sql`update events set plays_final = true, plays_synced_at = now() where id = ${eventId}`;
}

/**
 * Finished games owed a box score.
 *
 * Deliberately a separate queue from eventsNeedingPlays rather than a widening of
 * it, for the reason 0012 gives: `plays_supported` and `boxscore_supported` exclude
 * different leagues, and six sports -- volleyball, water polo, field hockey, rugby,
 * rugby league and lacrosse -- have a box score and no play log at all. Folded into
 * one predicate, those six would either keep being read for a play log they can
 * never have, or keep being denied the only thing they do have.
 *
 * The read itself is shared, though, and that is the point: syncPlays fetches one
 * summary and takes both out of it. This queue decides which fixtures are worth a
 * read that the play queue would not already be making, which on a normal day is
 * just those six sports.
 *
 * `recap_synced_at` closes a row out, not `recap is not null` -- a fixture whose
 * summary genuinely carries no box score would otherwise sit at the front of this
 * queue forever, which is exactly the churn 0011 was written to stop.
 *
 * Newest-first for the same reason the finished play queue is: the game that just
 * ended is the one somebody has open.
 */
export async function eventsNeedingRecap({ limit = 4, catchupHours = 12 } = {}) {
  return sql`
    select e.id, e.state, e.provider_key, l.provider_key as league_key, l.provider,
           (count(*) over ())::int as total_due
    from events e
    join leagues l on l.id = e.league_id
    where e.state = 'post'
      and l.boxscore_supported
      and e.recap_synced_at is null
      and e.starts_at > now() - (${catchupHours} * interval '1 hour')
    order by e.starts_at desc
    limit ${limit}
  `;
}

/**
 * Store a finished game's box score, and close it out either way.
 *
 * One statement for both, because they must not come apart: a write that saved the
 * recap without stamping would re-read the fixture forever, and a stamp without the
 * recap would lose it forever.
 */
export async function saveRecap(eventId, recap) {
  await sql`
    update events
       set recap = ${recap ? JSON.stringify(recap) : null}::jsonb,
           recap_synced_at = now(),
           -- The closing line, for a game that finished before any of this existed.
           --
           -- Odds are captured from the scoreboard before kickoff, so going forward
           -- every fixture has them by the time it is worth reading about. Nothing
           -- reaches back for the ones already played -- the field is gone from the
           -- scoreboard by then -- but pickcenter still carries it inside the same
           -- summary this recap came out of, so the backfill pass can fill it in
           -- while it is there. See recapFromSummary.
           --
           -- coalesce keeps the EXISTING value where there is one: that reading was
           -- taken by the live tick within a minute of kickoff, which is closer to a
           -- true closing line than a book quoting a settled market afterwards.
           odds = coalesce(events.odds, ${recap?.odds ? JSON.stringify(recap.odds) : null}::jsonb)
     where id = ${eventId}
  `;
}

export async function markPlaysSynced(eventId) {
  await sql`update events set plays_synced_at = now() where id = ${eventId}`;
}

/** Append only what is new; a re-read of the same game is a no-op. */
export async function insertPlays(rows) {
  if (rows.length === 0) return [];
  return sql`
    insert into event_plays ${sql(rows)}
    on conflict (event_id, provider_play_id) do nothing
    returning id
  `;
}

export async function playsForEvent(eventId, { limit = 60 } = {}) {
  return sql`
    select * from event_plays
    where event_id = ${eventId}
    order by sequence desc nulls last, id desc
    limit ${limit}
  `;
}

/* ------------------------------------------------------------ comments --- */

export async function commentsForEvent(eventId, { limit = 200 } = {}) {
  return sql`
    -- handle/display_name so a comment can be signed with a chosen name and link
    -- to its author. email stays only as the fallback for accounts that have not
    -- picked a handle, and the view never prints more than its local part.
    select c.id, c.body, c.created_at, u.email, u.id as user_id,
           u.handle, u.display_name, u.profile_public
    from event_comments c
    join users u on u.id = c.user_id
    where c.event_id = ${eventId} and c.deleted_at is null
    order by c.created_at desc
    limit ${limit}
  `;
}

/** How many this person has posted in the last minute, for rate limiting. */
export async function recentCommentCount(userId, seconds = 60) {
  const [row] = await sql`
    select count(*)::int as n from event_comments
    where user_id = ${userId} and created_at > now() - (${seconds} * interval '1 second')
  `;
  return row.n;
}

export async function insertComment({ eventId, userId, body }) {
  const [row] = await sql`
    insert into event_comments ${sql({ event_id: eventId, user_id: userId, body })}
    returning id, body, created_at
  `;
  return row;
}

/** Soft delete, and only your own: the row stays for moderation history. */
export async function deleteComment({ commentId, userId }) {
  const [row] = await sql`
    update event_comments set deleted_at = now()
    where id = ${commentId} and user_id = ${userId} and deleted_at is null
    returning id
  `;
  return Boolean(row);
}

/* ------------------------------------------------------------- membership -- */

/**
 * The term this account currently holds, if any.
 *
 * `memberships` has one row per term paid for, so "are they a member" is a
 * question about the furthest-out expiry rather than about a flag -- which is why
 * there is no `users.is_premium` to fall out of step with what was actually paid
 * for. Renewals stack, so ordering by expires_at and taking the first is both the
 * current term and the answer.
 */
export async function activeMembership(userId) {
  if (!userId) return null;
  const [row] = await sql`
    select id, user_id, payment_id, status, started_at, expires_at, price_cents, currency
    from memberships
    where user_id = ${userId} and status = 'active' and expires_at > now()
    order by expires_at desc
    limit 1
  `;
  return row ?? null;
}

/** Every term ever bought, newest first. For the account page's receipts. */
export async function membershipTerms(userId, { limit = 20 } = {}) {
  if (!userId) return [];
  return sql`
    select id, status, started_at, expires_at, price_cents, currency, created_at
    from memberships
    where user_id = ${userId}
    order by expires_at desc
    limit ${Math.min(Math.max(Number(limit) || 20, 1), 100)}
  `;
}

/* ---------------------------------------------------------------- invites -- */

/**
 * This account's invite code, minting one only if it has none.
 *
 * `coalesce` rather than an overwrite: a code that is already in circulation is on
 * links people have sent, and replacing it would break every one of them and
 * silently stop crediting the sender.
 */
export async function ensureInviteCode({ userId, code }) {
  const [row] = await sql`
    update users set invite_code = coalesce(invite_code, ${code})
    where id = ${userId}
    returning invite_code
  `;
  return row?.invite_code ?? null;
}

export async function getUserByInviteCode(code) {
  if (!code) return null;
  const [row] = await sql`
    select id, handle::text as handle, display_name from users where invite_code = ${code}
  `;
  return row ?? null;
}

/**
 * Write down who brought whom.
 *
 * `do nothing` on conflict, because the primary key is the INVITED account: being
 * invited a second time by somebody else is not a thing that happens, and the
 * first link they used is the one that counts. Returns whether a row was actually
 * written, which is what the caller reports as "credited".
 */
export async function recordInviteClaim({ inviterId, invitedUserId }) {
  if (!inviterId || !invitedUserId || inviterId === invitedUserId) return false;
  const [row] = await sql`
    insert into invite_claims ${sql({ inviter_id: inviterId, invited_user_id: invitedUserId })}
    on conflict (invited_user_id) do nothing
    returning invited_user_id
  `;
  return Boolean(row);
}

export async function invitesSentSince(inviterId, { hours = 24 } = {}) {
  const [row] = await sql`
    select count(*)::int as n from invite_sends
    where inviter_id = ${inviterId}
      and sent_at > now() - make_interval(hours => ${Math.trunc(hours)}::int)
  `;
  return row?.n ?? 0;
}

/**
 * Has anybody invited this address lately?
 *
 * Not scoped to one inviter, deliberately: being sent the same pitch by three
 * different people is exactly what makes this feel like spam to the one party who
 * never opted into anything.
 */
export async function invitedRecently({ email, days = 30 }) {
  const [row] = await sql`
    select 1 as hit from invite_sends
    where email = ${email}
      and sent_at > now() - make_interval(days => ${Math.trunc(days)}::int)
    limit 1
  `;
  return Boolean(row);
}

export async function recordInviteSend({ inviterId, email }) {
  await sql`insert into invite_sends ${sql({ inviter_id: inviterId, email })}`;
}

/**
 * Who this person has brought in, and whether any of them has ever paid.
 *
 * The paid flag is the honest number to show beside an earnings figure: an invite
 * that was accepted is not an invite that earned anything, and a page reporting
 * only the first reads as a promise.
 */
export async function invitedAccounts(inviterId, { limit = 50 } = {}) {
  if (!inviterId) return [];
  return sql`
    select ic.invited_user_id, ic.claimed_at,
           u.handle::text as handle, u.display_name,
           exists (select 1 from referral_commissions rc
                   where rc.buyer_id = ic.invited_user_id and rc.referrer_id = ${inviterId})
             as has_earned
    from invite_claims ic
    join users u on u.id = ic.invited_user_id
    where ic.inviter_id = ${inviterId}
    order by ic.claimed_at desc
    limit ${Math.min(Math.max(Number(limit) || 50, 1), 200)}
  `;
}

/* ------------------------------------------------------------ commissions -- */

/**
 * What this account has earned, split by whether it has been settled.
 *
 * Grouped by currency rather than summed across it. Adding a USD commission to a
 * EUR one produces a number that is wrong in a way nobody notices until somebody
 * is paid it, and this ledger has a currency column precisely so that cannot
 * happen here.
 */
export async function commissionSummary(referrerId) {
  if (!referrerId) return [];
  return sql`
    select currency,
           count(*)::int as n,
           coalesce(sum(amount_cents) filter (where status = 'accrued'), 0)::int as accrued_cents,
           coalesce(sum(amount_cents) filter (where status = 'paid'), 0)::int as paid_cents
    from referral_commissions
    where referrer_id = ${referrerId}
    group by currency
    order by currency
  `;
}

/** The individual earnings, newest first. Never names what the buyer bought. */
export async function commissionLedger(referrerId, { limit = 50 } = {}) {
  if (!referrerId) return [];
  return sql`
    select rc.id, rc.amount_cents, rc.currency, rc.rate_bps, rc.status,
           rc.created_at, rc.paid_at,
           u.handle::text as buyer_handle, u.display_name as buyer_name
    from referral_commissions rc
    join users u on u.id = rc.buyer_id
    where rc.referrer_id = ${referrerId}
    order by rc.created_at desc
    limit ${Math.min(Math.max(Number(limit) || 50, 1), 200)}
  `;
}

/**
 * Where to send this account's commission.
 *
 * Address and chain move together or not at all -- the database has a constraint
 * saying so, because an address without a chain is not a payee: a BTC address is
 * not somewhere an ETH payout can land. Clearing one clears both.
 */
export async function setPayoutInstruction({ userId, address, chain }) {
  const address_ = String(address ?? '').trim() || null;
  const chain_ =
    String(chain ?? '')
      .trim()
      .toUpperCase() || null;
  const usable = address_ && chain_;
  const [row] = await sql`
    update users set
      payout_address = ${usable ? address_.slice(0, 120) : null},
      payout_chain = ${usable ? chain_.slice(0, 16) : null}
    where id = ${userId}
    returning payout_address, payout_chain
  `;
  return row ?? null;
}

/* ------------------------------------------------- who a list is open to -- */

/**
 * The people this owner could name on their list, and which are already named.
 *
 * Candidates are mutual follows: somebody this account follows who follows it
 * back. That is a suggestion, not the rule -- the rule is the grant row. Returning
 * everybody eligible rather than only the current grants is what gives the owner a
 * way to add the next person; a picker showing only who is already on the list
 * cannot grow.
 */
export async function shareCandidates(userId) {
  if (!userId) return [];
  return sql`
    select u.id, u.handle::text as handle, u.display_name,
           exists (
             select 1 from playlist_share_grants g
             join user_playlists p on p.id = g.playlist_id
             where p.user_id = ${userId} and g.audience_user_id = u.id
           ) as granted
    from user_follows mine
    join user_follows theirs
      on theirs.follower_id = mine.followee_id and theirs.followee_id = ${userId}
    join users u on u.id = mine.followee_id
    where mine.follower_id = ${userId}
    order by coalesce(u.display_name, u.handle::text)
    limit 200
  `;
}

/**
 * Add or remove one named person from this owner's list.
 *
 * Keyed through the owner's own playlist row, so there is no playlist id a caller
 * could pass to hand out somebody else's line. A grant for an account that does
 * not exist cannot be written -- the foreign key says so -- which keeps a mistyped
 * id from silently becoming a row that matches nothing.
 */
export async function setPlaylistShareGrant({
  userId,
  playlistId = null,
  audienceUserId,
  allowed,
}) {
  if (!userId || !audienceUserId || userId === audienceUserId) return false;
  /*
   * Naming somebody on ONE line.
   *
   * The insert selected every row the reader had, so naming a friend on the list
   * they asked about also named them on every other list -- and the managed one,
   * which must never be granted to anybody. `returning` then handed back a single
   * row, so the fan-out was invisible to the caller and to the tests.
   *
   * Both statements carry the same scoping, because a grant that can be created
   * on one row and revoked from all of them (or the reverse) is worse than either
   * behaviour on its own.
   */
  if (allowed) {
    const [row] = await sql`
      insert into playlist_share_grants (playlist_id, audience_user_id)
      select p.id, ${audienceUserId}::uuid from user_playlists p
      where p.user_id = ${userId}
        and not p.managed
        and p.id = coalesce(
          ${playlistId}::bigint,
          (select id from user_playlists
            where user_id = ${userId} and not managed
            order by position, id limit 1)
        )
      on conflict do nothing
      returning audience_user_id
    `;
    return Boolean(row);
  }
  await sql`
    delete from playlist_share_grants g
    using user_playlists p
    where g.playlist_id = p.id and p.user_id = ${userId}
      and p.id = coalesce(
        ${playlistId}::bigint,
        (select id from user_playlists
          where user_id = ${userId} and not managed
          order by position, id limit 1)
      )
      and g.audience_user_id = ${audienceUserId}::uuid
  `;
  return true;
}

/* --------------------------------------------------- sharing a SiriusXM line -- */

/**
 * Open one account's SiriusXM line to others, or close it again.
 *
 * The radio twin of setPlaylistSharing, with the same shape and the same rules:
 * keyed on the owner's own user_id so there is no id to tamper with, an
 * unrecognised audience closes rather than opens, and shared_at is stamped on the
 * transition only. Returns null when the account has no line to share.
 */
export async function setSiriusXmSharing({ userId, audience, label = null }) {
  const wanted = SHARE_AUDIENCES.includes(audience) ? audience : 'none';
  const shared = wanted !== 'none';
  const [row] = await sql`
    update siriusxm_sessions set
      shared = ${shared},
      share_audience = ${wanted},
      shared_at = case
        when ${shared} and not shared then now()
        else shared_at
      end,
      shared_label = ${label === null ? null : String(label).slice(0, 80)},
      updated_at = now()
    where user_id = ${userId}
    returning shared, share_audience, shared_at, shared_label
  `;
  return row ?? null;
}

/**
 * The people this owner could name on their line, and which are already named.
 * Mutual follows, as for a playlist; the grant row is the rule.
 */
export async function siriusXmShareCandidates(userId) {
  if (!userId) return [];
  return sql`
    select u.id, u.handle::text as handle, u.display_name,
           exists (
             select 1 from siriusxm_share_grants g
             where g.owner_user_id = ${userId} and g.audience_user_id = u.id
           ) as granted
    from user_follows mine
    join user_follows theirs
      on theirs.follower_id = mine.followee_id and theirs.followee_id = ${userId}
    join users u on u.id = mine.followee_id
    where mine.follower_id = ${userId}
    order by coalesce(u.display_name, u.handle::text)
    limit 200
  `;
}

/**
 * Add or remove one named person from this owner's line.
 *
 * The insert selects through the owner's own session row, so a grant cannot be
 * written for an account that has no line, and the foreign keys refuse an
 * audience that does not exist.
 */
export async function setSiriusXmShareGrant({ userId, audienceUserId, allowed }) {
  if (!userId || !audienceUserId || userId === audienceUserId) return false;
  if (allowed) {
    const [row] = await sql`
      insert into siriusxm_share_grants (owner_user_id, audience_user_id)
      select s.user_id, ${audienceUserId}::uuid from siriusxm_sessions s where s.user_id = ${userId}
      on conflict do nothing
      returning audience_user_id
    `;
    return Boolean(row);
  }
  await sql`
    delete from siriusxm_share_grants
    where owner_user_id = ${userId} and audience_user_id = ${audienceUserId}::uuid
  `;
  return true;
}

/**
 * Whose lines this viewer may listen through. Never a token, never an email:
 * the label, the handle, and when it opened.
 *
 * The one radio query that crosses accounts on purpose, so `s.shared` leads the
 * where clause. The viewer's own line is excluded -- it is their own Radio page.
 */
export async function sharedSiriusXmOwners({ viewerId = null } = {}) {
  return sql`
    select s.user_id as owner_id,
           u.handle::text as handle,
           coalesce(s.shared_label, u.display_name, '@' || u.handle::text, 'someone') as label,
           s.shared_at, s.share_audience
    from siriusxm_sessions s
    join users u on u.id = s.user_id
    where s.shared
      and (
        s.share_audience = 'everyone'
        or (
          s.share_audience = 'friends'
          and exists (
            select 1 from siriusxm_share_grants g
            where g.owner_user_id = s.user_id and g.audience_user_id = ${viewerId}::uuid
          )
        )
      )
      and (${viewerId}::uuid is null or s.user_id <> ${viewerId})
    order by s.shared_at
  `;
}

/**
 * One shared line by its owner, if this viewer may use it. This is what
 * authorises every play through somebody else's SiriusXM: the row comes back
 * only while the owner's line is open to this viewer, and the owner always
 * reaches their own.
 */
export async function sharedSiriusXmOwner(ownerId, { viewerId = null } = {}) {
  if (!ownerId || !/^[0-9a-f-]{36}$/i.test(String(ownerId))) return null;
  const [row] = await sql`
    select s.user_id as owner_id,
           u.handle::text as handle,
           coalesce(s.shared_label, u.display_name, '@' || u.handle::text, 'someone') as label,
           s.share_audience
    from siriusxm_sessions s
    join users u on u.id = s.user_id
    where s.user_id = ${ownerId}::uuid
      and (
        s.user_id = ${viewerId}::uuid
        or (
          s.shared
          and (
            s.share_audience = 'everyone'
            or (
              s.share_audience = 'friends'
              and exists (
                select 1 from siriusxm_share_grants g
                where g.owner_user_id = s.user_id and g.audience_user_id = ${viewerId}::uuid
              )
            )
          )
        )
      )
  `;
  return row ?? null;
}

/*
 * The crawler paywall's own books.
 *
 * The gateway has been answering 402 and selling day passes without writing any
 * of it down, so neither the revenue nor the customer was knowable after the
 * response was sent. These two record it.
 */

/**
 * One sale. `ref` is the payment reference and is unique, so a settlement
 * delivered twice books once rather than doubling the day's takings.
 */
export async function recordCrawlSale({
  payer = null,
  ref = null,
  days = 1,
  priceCents = 0,
  totalCents = 0,
  currency = 'USD',
  userAgent = null,
  expiresAt = null,
}) {
  const [row] = await sql`
    insert into crawl_sales (payer, ref, days, price_cents, total_cents, currency, user_agent, expires_at)
    values (${payer}, ${ref}, ${days}, ${priceCents}, ${totalCents}, ${currency}, ${userAgent},
            ${expiresAt ? new Date(expiresAt) : null})
    on conflict (ref) do nothing
    returning id`;
  return row ?? null;
}

/**
 * One refused request, counted per agent per day.
 *
 * There are thousands of these a day and none of them is interesting on its
 * own, so the row is a counter rather than an event. Cheap enough to call on
 * every 402 and small enough to keep forever.
 */
export async function recordCrawlDemand(agent, at = new Date()) {
  if (!agent) return;
  await sql`
    insert into crawl_demand (agent, day, hits)
    values (${agent}, ${new Date(at).toISOString().slice(0, 10)}, 1)
    on conflict (agent, day) do update set hits = crawl_demand.hits + 1`;
}

/* --------------------------------------------------------------- live passes -- */

/**
 * The live TV pass this reader holds right now, or null.
 *
 * Read on every stream start for a managed list and on the page that sells the
 * pass, so it is the narrowest query that answers the question.
 */
export async function activeLivePass(userId) {
  if (!userId) return null;
  const [row] = await sql`
    select id, user_id, payment_id, plan, status, started_at, expires_at, price_cents, currency
    from live_passes
    where user_id = ${userId} and status = 'active' and expires_at > now()
    order by expires_at desc
    limit 1
  `;
  return row ?? null;
}

/** Every term ever bought, newest first. For the pass page's receipts. */
export async function livePassHistory(userId, { limit = 12 } = {}) {
  if (!userId) return [];
  return sql`
    select id, plan, started_at, expires_at, price_cents, currency
    from live_passes
    where user_id = ${userId}
    order by started_at desc
    limit ${Math.min(Math.max(Number(limit) || 12, 1), 100)}
  `;
}

/** The line the provider issued this reader, credentials sealed. */
export async function providerLine(userId) {
  if (!userId) return null;
  const [row] = await sql`select * from provider_lines where user_id = ${userId}`;
  return row ?? null;
}

export async function saveProviderLine({
  userId,
  lineId,
  lineUser,
  lineSecret,
  sourceUrl,
  expiresAt = null,
  maxConnections = null,
}) {
  const [row] = await sql`
    insert into provider_lines (user_id, line_id, line_user, line_secret, source_url, expires_at, max_connections)
    values (${userId}, ${lineId}, ${lineUser}, ${lineSecret}, ${sourceUrl}, ${expiresAt}, ${maxConnections})
    on conflict (user_id) do update set
      line_id = excluded.line_id,
      line_user = excluded.line_user,
      line_secret = excluded.line_secret,
      source_url = excluded.source_url,
      expires_at = excluded.expires_at,
      max_connections = excluded.max_connections,
      updated_at = now()
    returning *
  `;
  return row;
}

/** What the provider said about the line after an extension. Nulls leave a column alone. */
export async function touchProviderLine({ userId, expiresAt = null, maxConnections = null }) {
  const [row] = await sql`
    update provider_lines set
      expires_at = coalesce(${expiresAt}, expires_at),
      max_connections = coalesce(${maxConnections}, max_connections),
      updated_at = now()
    where user_id = ${userId}
    returning *
  `;
  return row ?? null;
}

/**
 * Mark one list as ours, or as theirs again.
 *
 * The stash is gone, and its absence is the point. While a reader could hold only
 * one list, granting a pass had to park their own address in stashed_source_url,
 * take the row, and hand it back on lapse -- three columns that had to move
 * together, with an unmanaged row carrying a stash being a state the lapse tick
 * could trip over. Now our line is simply another row beside theirs: granting adds
 * one, lapsing deletes one, and nothing of theirs is ever held hostage in the
 * meantime. See 0035, which hands back anything the stash still held.
 */
export async function setPlaylistManaged({ userId, playlistId = null, managed }) {
  await sql`
    update user_playlists set managed = ${Boolean(managed)}
    where user_id = ${userId}
      and id = coalesce(
        ${playlistId}::bigint,
        (select id from user_playlists where user_id = ${userId} order by position, id limit 1)
      )
  `;
}

/**
 * The reader's managed list, if they have one.
 *
 * What ensureLine asks before provisioning. Under the old one-row model the same
 * question was "is their list managed"; now it is "do they already have ours
 * among theirs", and the answer has to be the row so a second grant can extend it
 * rather than add a duplicate line beside the first.
 */
export async function managedPlaylistFor(userId) {
  const [row] = await sql`
    select * from user_playlists
    where user_id = ${userId} and managed
    order by position, id limit 1
  `;
  return row ?? null;
}

/**
 * Whether ANY of this reader's lists is our line.
 *
 * "Is the reader's list managed" stopped being a question with one answer. The
 * callers all ask it to decide whether a pass is in play -- whether to hide the
 * address card, whether a stream start needs an active pass -- and for that,
 * having one managed line among several is the same as having one.
 *
 * Per-row decisions must NOT use this. What a given channel may hand over depends
 * on the list that channel is on, which travels with the row itself.
 */
export async function playlistIsManaged(userId) {
  if (!userId) return false;
  const [row] = await sql`
    select exists (
      select 1 from user_playlists where user_id = ${userId} and managed
    ) as any_managed
  `;
  return Boolean(row?.any_managed);
}

/**
 * Managed lists whose holder's pass ran out more than `graceHours` ago.
 *
 * Returns the LIST, not just its owner. The tick used to hand back a parked
 * address; now it deletes one row and leaves every other list the reader has
 * exactly where it is, so it needs to know which row.
 */
export async function managedPlaylistsLapsed({ graceHours = 24, limit = 100 } = {}) {
  const hours = Math.max(0, Number(graceHours) || 0);
  return sql`
    select p.id as playlist_id, p.user_id, p.label
    from user_playlists p
    where p.managed = true
      and not exists (
        select 1 from live_passes l
        where l.user_id = p.user_id and l.status = 'active'
          and l.expires_at + make_interval(hours => ${hours}::int) > now()
      )
    order by p.user_id
    limit ${Math.min(Math.max(Number(limit) || 100, 1), 500)}
  `;
}

/* ------------------------------------------------------------------ mirror -- */

/*
 * The nichedb-sports provider mirrors nichedb's `sports` collection into the same
 * three tables the ESPN and Live Tennis adapters write. These are the handful of
 * statements it needs that the direct adapters never did: a place to keep its
 * cursor, a league upsert that trusts the incoming display metadata (the mirror IS
 * the authority, where the ESPN catalogue only ever knew a slug), and a read of the
 * lines already stored so a snapshot is only written when a number moved.
 */

/**
 * The cursor document as an object, whatever the driver handed back. Bun's
 * postgres driver returns jsonb as text in production while PGlite parses it,
 * and a string spread into `{ ...cursor }` is one key per character: the mirror
 * then had no `since` and no spend on every tick and walked the whole
 * collection a minute, forty-one requests at a time. A row that was written
 * that way (keys "0", "1", ... and none of its own) is treated as never synced.
 */
export function cursorValue(raw) {
  let value = raw;
  if (typeof value === 'string') {
    try {
      value = JSON.parse(value);
    } catch {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  if ('0' in value && !('since' in value) && !('spend' in value) && !('pending' in value))
    return null;
  return value;
}

export async function getSyncCursor(name) {
  const [row] = await sql`select cursor from sync_cursors where name = ${name}`;
  return cursorValue(row?.cursor);
}

export async function setSyncCursor(name, cursor) {
  await sql`
    insert into sync_cursors (name, cursor, updated_at)
    values (${name}, ${JSON.stringify(cursor ?? {})}::jsonb, now())
    on conflict (name) do update set cursor = excluded.cursor, updated_at = now()
  `;
}

/** Every league, active or not: the mirror resolves a fixture's league by slug. */
export async function leagueIndex() {
  return sql`select id, provider, provider_key, slug, sport, active, superseded_by from leagues`;
}

/**
 * Retire every TheSportsDB league that another provider already carries.
 *
 * A slug clash is caught as the fixture arrives (basketball-nba is both
 * providers' slug); this catches the rest, which is most of them, because the
 * two name the same competition differently -- ESPN's "LALIGA" is TheSportsDB's
 * "Spanish La Liga". Two tests, either one enough:
 *
 *   - the name: the same sport and the same name or abbreviation once case,
 *     spaces and punctuation are gone;
 *   - the games: at least three of its fixtures in the last fortnight and the
 *     next, and at least half of them, have an ESPN fixture in the same sport
 *     within twenty minutes whose two sides read alike (trigram similarity, so
 *     "Man City" finds "Manchester City", either way round). Saturday at 3pm has
 *     dozens of games kicking off together, so the time alone proves nothing;
 *     both team names have to agree too.
 *
 * The league it points at is the ESPN one most of the matched games were in.
 * Idempotent and only ever sets the column, so a decision is never undone by a
 * later pass that happens to match less. A constant so the migration tests can
 * run the same text against PGlite.
 */
export const SUPERSEDE_SPORTSDB_SQL = `
    with sdb as (
      select id, sport, regexp_replace(lower(name), '[^a-z0-9]+', '', 'g') as norm
        from leagues
       where provider = 'thesportsdb' and superseded_by is null
    ),
    by_name as (
      select distinct on (s.id) s.id, k.id as keep
        from sdb s
        join leagues k
          on k.provider <> 'thesportsdb' and k.sport = s.sport
         and k.active and k.superseded_by is null
         and (regexp_replace(lower(k.name), '[^a-z0-9]+', '', 'g') = s.norm
              or regexp_replace(lower(coalesce(k.abbreviation, '')), '[^a-z0-9]+', '', 'g') = s.norm)
       order by s.id, k.priority, k.id
    ),
    mine as (
      select e.id, e.league_id, e.starts_at, l.sport, h.display_name as home, a.display_name as away
        from events e
        join sdb l on l.id = e.league_id
        join teams h on h.id = e.home_team_id
        join teams a on a.id = e.away_team_id
       where e.starts_at between now() - interval '14 days' and now() + interval '14 days'
    ),
    matched as (
      select distinct on (m.id) m.id, m.league_id, o.league_id as keep
        from mine m
        join events o
          on o.provider <> 'thesportsdb'
         and o.starts_at between m.starts_at - interval '20 minutes' and m.starts_at + interval '20 minutes'
        join leagues ol on ol.id = o.league_id and ol.sport = m.sport and ol.superseded_by is null
        join teams oh on oh.id = o.home_team_id
        join teams oa on oa.id = o.away_team_id
       where (similarity(m.home, oh.display_name) >= 0.3 and similarity(m.away, oa.display_name) >= 0.3)
          or (similarity(m.home, oa.display_name) >= 0.3 and similarity(m.away, oh.display_name) >= 0.3)
       order by m.id, similarity(m.home, oh.display_name) + similarity(m.away, oa.display_name) desc
    ),
    by_games as (
      select distinct on (t.league_id) t.league_id as id, t.keep
        from (
          select league_id, keep, count(*) as n
            from matched
           group by league_id, keep
        ) t
        join (select league_id, count(*) as total from mine group by league_id) c
          on c.league_id = t.league_id
       where t.n >= 3 and t.n * 2 >= c.total
       order by t.league_id, t.n desc
    ),
    pick as (
      select id, keep from by_name
      union all
      select g.id, g.keep from by_games g where not exists (select 1 from by_name n where n.id = g.id)
    )
    update leagues l
       set superseded_by = p.keep
      from pick p
     where l.id = p.id and l.superseded_by is null and p.keep <> l.id
    returning l.id
`;

/** @returns {Promise<number>} TheSportsDB leagues retired by this call */
export async function supersedeSportsdbLeagues() {
  const rows = await sql.unsafe(SUPERSEDE_SPORTSDB_SQL);
  return rows.length;
}

/**
 * A league as the mirror describes it.
 *
 * Unlike upsertLeague, this DOES update the name, abbreviation, logo, region and
 * the two capability flags: nichedb already resolved them against ESPN's detail
 * endpoint, so the row arriving here is better than whatever the catalogue seeded.
 * The slug is left alone on conflict -- it is unique and it is a URL people hold.
 * region_checked_at is stamped so the ESPN region backfill never re-asks.
 */
export async function upsertMirroredLeague(league) {
  const [row] = await sql`
    insert into leagues ${sql(league)}
    on conflict (provider, provider_key) do update set
      sport = excluded.sport,
      name = excluded.name,
      abbreviation = coalesce(excluded.abbreviation, leagues.abbreviation),
      logo_url = coalesce(excluded.logo_url, leagues.logo_url),
      priority = excluded.priority,
      region = coalesce(excluded.region, leagues.region),
      region_checked_at = now(),
      abbr_ambiguous = excluded.abbr_ambiguous,
      plays_supported = excluded.plays_supported,
      boxscore_supported = excluded.boxscore_supported,
      rosters_synced_at = coalesce(excluded.rosters_synced_at, leagues.rosters_synced_at),
      active = true
    returning *
  `;
  return row;
}

/** Point a duplicate competition at the row that survives it, by provider key. */
export async function linkSupersededLeague({ id, provider, providerKey }) {
  await sql`
    update leagues dup
       set superseded_by = keep.id
      from leagues keep
     where dup.id = ${id}
       and keep.provider = ${provider}
       and keep.provider_key = ${providerKey}
       and keep.id <> dup.id
  `;
}

/**
 * The events behind a page of `plays` items, by provider key.
 *
 * What the mirror needs to land a play log: the row id, and whether the fixture
 * has already been closed out. `recap_synced_at` is what makes a re-read of a
 * final item (the since-overlap re-reads the last two minutes on purpose) a
 * no-op rather than a second write of the same box score.
 */
export async function eventsByProviderKeys(refs) {
  if (refs.length === 0) return [];
  return sql`
    select e.id, e.provider, e.provider_key, e.state, e.plays_final, e.recap_synced_at
      from events e
      join unnest(
        ${pgArray(refs.map((r) => r.provider))}::text[],
        ${pgArray(refs.map((r) => r.provider_key))}::text[]
      ) as v(provider, provider_key)
        on v.provider = e.provider and v.provider_key = e.provider_key
  `;
}

/** The line each fixture currently holds, for the ones we are about to write. */
export async function oddsByEventKeys(refs) {
  if (refs.length === 0) return [];
  return sql`
    select e.id, e.provider, e.provider_key, e.odds
      from events e
      join unnest(
        ${pgArray(refs.map((r) => r.provider))}::text[],
        ${pgArray(refs.map((r) => r.provider_key))}::text[]
      ) as v(provider, provider_key)
        on v.provider = e.provider and v.provider_key = e.provider_key
  `;
}

/* ------------------------------------------------------------ key vault -- */

/** A locked reader's list: look again in a quarter of an hour, no error recorded. */
export async function postponePlaylistRefresh({ userId, playlistId, minutes = 15 }) {
  await sql`
    update user_playlists set refresh_after = now() + (${Number(minutes)} || ' minutes')::interval
    where user_id = ${userId} and id = ${playlistId}
  `;
}

/** The reader's sealed vault record, or null. */
export async function userVaultSeal(userId) {
  const [row] = await sql`select seal from user_vaults where user_id = ${userId}`;
  if (!row) return null;
  return typeof row.seal === 'string' ? JSON.parse(row.seal) : row.seal;
}

/** Every reader with a key vault (packages/auth/src/vault.js keeps the set in memory). */
export async function vaultOwnerIds() {
  const rows = await sql`select user_id from user_vaults`;
  return rows.map((r) => String(r.user_id));
}

export async function createUserVault({ userId, seal }) {
  const rows = await sql`
    insert into user_vaults (user_id, seal) values (${userId}, ${JSON.stringify(seal)}::jsonb)
    on conflict (user_id) do nothing
    returning user_id
  `;
  return rows.length > 0;
}

export async function replaceUserVault({ userId, seal }) {
  await sql`update user_vaults set seal = ${JSON.stringify(seal)}::jsonb, updated_at = now() where user_id = ${userId}`;
}

/** Everything of this reader's still sealed under the old server key (v1). */
export async function legacySealedFor(userId) {
  const playlists = await sql`
    select id, source_url from user_playlists where user_id = ${userId} and source_url like 'v1.%'
  `;
  const lines = await sql`
    select user_id, line_user, line_secret, source_url from provider_lines
    where user_id = ${userId}
      and (line_user like 'v1.%' or line_secret like 'v1.%' or source_url like 'v1.%')
  `;
  return { playlists, lines };
}

export async function resealPlaylistSource({ userId, playlistId, before, after }) {
  await sql`
    update user_playlists set source_url = ${after}
    where user_id = ${userId} and id = ${playlistId} and source_url = ${before}
  `;
}

export async function resealProviderLine({ userId, lineUser, lineSecret, sourceUrl }) {
  await sql`
    update provider_lines set line_user = ${lineUser}, line_secret = ${lineSecret}, source_url = ${sourceUrl}
    where user_id = ${userId}
  `;
}

/** One batch of this reader's channel rows still on v1, oldest id first. */
export async function legacyChannelBatch({ userId, afterId = 0, limit = 2000 }) {
  return sql`
    select c.id, c.stream_url
    from user_playlist_channels c
    join user_playlists p on p.id = c.playlist_id
    where p.user_id = ${userId} and c.id > ${afterId} and c.stream_url like 'v1.%'
    order by c.id
    limit ${limit}
  `;
}

export async function resealChannels(rows) {
  if (rows.length === 0) return;
  await sql`
    update user_playlist_channels c set stream_url = v.url
    from (select unnest(${pgArray(rows.map((r) => r.id))}::bigint[]) as id,
                 unnest(${pgArray(rows.map((r) => r.url))}::text[]) as url) v
    where c.id = v.id
  `;
}

/** For the cutoff decision: how much is still under the old key. Counts only. */
export async function legacySealedCounts() {
  const [row] = await sql`
    select
      (select count(*)::int from user_playlists where source_url like 'v1.%') as playlists,
      (select count(*)::int from provider_lines
         where line_user like 'v1.%' or line_secret like 'v1.%' or source_url like 'v1.%') as lines,
      (select count(*)::int from user_playlist_channels where stream_url like 'v1.%') as channels,
      (select count(distinct user_id)::int from user_playlists where source_url like 'v1.%') as readers
  `;
  return row;
}

/** This reader's SiriusXM session, if it is still on the old key. */
export async function legacyRadioFor(userId) {
  const [row] = await sql`
    select user_id, access_token, session_cookies from siriusxm_sessions
    where user_id = ${userId} and (access_token like 'v1.%' or session_cookies like 'v1.%')
  `;
  return row ?? null;
}

export async function resealRadio({ userId, accessToken, sessionCookies }) {
  await sql`
    update siriusxm_sessions set access_token = ${accessToken}, session_cookies = ${sessionCookies}
    where user_id = ${userId}
  `;
}

/* ------------------------------------------------------ Sign in with CoinPay -- */
/*
 * Rows bind a user to a CoinPay `sub` (migration 0043). Nothing here looks a user
 * up by email: CoinPay never verifies addresses.
 */

const COINPAY_COLS = sql`user_id, coinpay_sub, coinpay_email, created_via`;

export async function coinpayIdentityBySub(sub) {
  const [row] =
    await sql`select ${COINPAY_COLS} from coinpay_identities where coinpay_sub = ${sub}`;
  return row ?? null;
}

export async function coinpayIdentityByUser(userId) {
  const [row] = await sql`select ${COINPAY_COLS} from coinpay_identities where user_id = ${userId}`;
  return row ?? null;
}

/** Insert; 'conflict' when the sub or the user is already bound. */
export async function linkCoinpayIdentity(row) {
  const inserted = await sql`
    insert into coinpay_identities ${sql({
      user_id: row.user_id,
      coinpay_sub: row.coinpay_sub,
      coinpay_email: row.coinpay_email ?? null,
      coinpay_name: row.coinpay_name ?? null,
      created_via: row.created_via,
      last_login_at: new Date(),
    })}
    on conflict do nothing
    returning user_id
  `;
  return inserted.length ? 'ok' : 'conflict';
}

export async function unlinkCoinpayIdentity(userId) {
  await sql`delete from coinpay_identities where user_id = ${userId}`;
}

export async function touchCoinpayIdentity(sub) {
  await sql`update coinpay_identities set last_login_at = now() where coinpay_sub = ${sub}`;
}

/** A new account for a first CoinPay login, under a placeholder address nobody reads. */
export async function createUserWithEmail(email) {
  const [row] = await sql`insert into users ${sql({ email })} returning id`;
  return row.id;
}

/* ------------------------------------------------------------- hdtilt link -- */

/** The reader's connected hdtilt account (sealed tokens), or null. */
export async function getHdtiltAccount(userId) {
  const [row] = await sql`
    select user_id, access_token, refresh_token, expires_at, library_version,
           connected_at, last_synced_at
    from hdtilt_accounts where user_id = ${userId}
  `;
  return row ?? null;
}

/** Upsert the link and its tokens (sealed by the caller). */
export async function saveHdtiltAccount({ userId, accessToken, refreshToken, expiresAt }) {
  const [row] = await sql`
    insert into hdtilt_accounts ${sql({
      user_id: userId,
      access_token: accessToken,
      refresh_token: refreshToken ?? null,
      expires_at: expiresAt ?? null,
    })}
    on conflict (user_id) do update set
      access_token = excluded.access_token,
      refresh_token = excluded.refresh_token,
      expires_at = excluded.expires_at,
      connected_at = now()
    returning user_id
  `;
  return row ?? null;
}

/** Replace just the tokens after a refresh. */
export async function updateHdtiltTokens({ userId, accessToken, refreshToken, expiresAt }) {
  await sql`
    update hdtilt_accounts set
      access_token = ${accessToken},
      refresh_token = ${refreshToken ?? null},
      expires_at = ${expiresAt ?? null}
    where user_id = ${userId}
  `;
}

export async function markHdtiltSynced({ userId, libraryVersion }) {
  await sql`
    update hdtilt_accounts set last_synced_at = now(), library_version = ${libraryVersion ?? null}
    where user_id = ${userId}
  `;
}

export async function deleteHdtiltAccount(userId) {
  await sql`delete from hdtilt_accounts where user_id = ${userId}`;
}

export async function deleteUser(userId) {
  await sql`delete from users where id = ${userId}`;
}
