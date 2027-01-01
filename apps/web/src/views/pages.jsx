import { COLUMNS as PROFILE_COLUMNS, renderProfileFields } from '@profullstack/profile';
import { keyVaultCardHtml } from '@profullstack/sealed-secrets/vault-card';
import { brand, href, Word } from '@tipoff/config';
import { raw } from 'hono/html';
import { assetUrl } from '../lib/asset-version.js';
import { coinpayConfig } from '../lib/coinpay-signin.js';
import { breadcrumbNode, eventNode, faqNode, watchListNode } from '../lib/jsonld.js';
import { marketsOf } from '../lib/markets.js';
import {
  Ad,
  EventList,
  FollowButton,
  KickoffTime,
  ListFilter,
  LocalTime,
  OddsPanel,
  oddsOf,
  setScoreOf,
  TeamRow,
} from './components.jsx';
import { RedeemCard } from './credits.jsx';
import { Layout } from './Layout.jsx';
import { LiveUpsell } from './live.jsx';
import { RadioSettings, RadioTeamSection } from './radio.jsx';
import { ChannelList } from './watch.jsx';

/**
 * A `sport` value as a reader should see it.
 *
 * These are slugs, and every site rendered them raw. That was invisible on the
 * sports brand, where "football" reads fine lowercase inside a heading, and
 * wrong the moment a category is an initialism: the news brand has a desk called
 * `us`, which rendered as "us" in an <h1> and would title-case to "Us".
 */
/**
 * The same rows, split by the subscription they are on.
 *
 * Every match already carries which line it came from, but they were rendered as
 * one flat list -- so a reader with two providers got an interleaved pile and had
 * to read the tag on each row to work out what would play from where. Grouping
 * makes the answer the shape of the question: here is what THIS provider has.
 *
 * Insertion order is the ranker's order, so the strongest match still decides
 * which provider is listed first.
 */
export const byProvider = (rows = []) => {
  const groups = new Map();
  for (const ch of rows) {
    const key = ch.playlistId ?? 'unknown';
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        label: ch.providerLabel ?? null,
        managed: ch.providerManaged,
        rows: [],
      });
    }
    groups.get(key).rows.push(ch);
  }
  return [...groups.values()];
};

export const categoryLabel = (sport) => {
  const words = String(sport ?? '').replace(/-/g, ' ');
  return words
    .split(' ')
    .filter(Boolean)
    .map((w) => (w.length <= 2 ? w.toUpperCase() : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
};

/*
 * A sentence describing THIS page, for the meta description and the share cards.
 *
 * Fifty pages crawled, fifty copies of brand.description: an answer engine reads
 * that as fifty interchangeable pages, keeps one and drops the rest. These are
 * built from what the page already shows -- a count, a name, a league -- rather
 * than written per page, because a description that is maintained by hand is a
 * description that goes stale the first time the catalogue changes.
 *
 * Brand vocabulary throughout: the sibling site has genres and releases, not
 * leagues and fixtures.
 */

/**
 * The markets a fixture is carried in, normalised for rendering.
 *
 * The column is jsonb and reaches us either parsed or as a string depending on the
 * driver, and every row written before migration 0014 has nothing in it at all --
 * so this is the one place that decides what "no markets" looks like, rather than
 * three call sites each guessing differently.
 */
/**
 * What to sign a comment with.
 *
 * Order matters and is the whole point: a chosen display name, then the handle,
 * and only then the local part of an email address. That last one used to be the
 * ONLY option, so every public comment was signed with a fragment of the author's
 * address -- something they never chose to publish. It survives as a fallback for
 * accounts that have not picked a handle, and nothing beyond the local part is
 * ever rendered.
 */
function commenterName(c) {
  return c.display_name || (c.handle ? `@${c.handle}` : String(c.email ?? '?').split('@')[0]);
}

/**
 * Hand a stream to a player the reader already has, without a download.
 *
 * iOS Safari cannot play any of these itself, and that is not a header we are
 * missing. The provider serves `video/mp2t` -- raw MPEG-2 Transport Stream, via a
 * redirect to a token URL -- and Safari has no TS demuxer for <video>. There is no
 * .m3u8 anywhere in the 7,059 entries either, so there is no HLS to point it at.
 * Nothing short of transmuxing the stream server-side would change that.
 *
 * What CAN change is the annoyance. Handing iOS a .m3u file makes it offer to
 * download the thing or copy its URL, which is useless on a phone. The players
 * worth naming register a URL scheme instead, so a tap opens the app already on
 * the stream.
 *
 * The stream URL is in the href and has to be: an external player holds no
 * session with us and cannot fetch an authenticated endpoint. It is the reader's
 * own credential on the reader's own signed-in page, which is the same exposure
 * the .m3u download already carried.
 */
function playerLinks(url) {
  const target = encodeURIComponent(url);
  return {
    // The documented VLC-iOS form; VLC on Android registers the same handler.
    vlc: `vlc-x-callback://x-callback-url/stream?url=${target}`,
    infuse: `infuse://x-callback-url/play?url=${target}`,
    // Not an app scheme but a page: nixamp.com reads ?link= and plays it, or
    // offers to put it live on a server when the browser cannot. So unlike the
    // two above it works on a desktop, and app.js leaves it alone.
    nixamp: `https://nixamp.com/?link=${target}`,
  };
}

/**
 * The Play button, which is not an anchor and not always usable.
 *
 * Rendered as a disabled button and enabled by app.js once it has established
 * that this browser has Media Source Extensions -- which is a fact about the
 * device, and this page is served identically to every device. Enhancing upward
 * is the safe direction: a reader whose scripting is off, or whose browser cannot
 * transmux, sees a control that plainly cannot be pressed next to two that can,
 * rather than a live-looking button that does nothing.
 *
 * `data-play` carries the route rather than the stream. The provider URL is in
 * the VLC and Infuse hrefs because an external app cannot hold our session; the
 * page can, so nothing here needs the credential.
 */
const PlayButton = ({ channelId }) => (
  <button
    type="button"
    class="ghost small-btn play-btn"
    disabled
    data-play={`/my/channels/${channelId}/stream.ts`}
  >
    Play here
  </button>
);

/**
 * The address itself, for a player this page has never heard of.
 *
 * VLC and Infuse cover the two apps we can name; everything else -- mpv, ffmpeg,
 * a set-top box, VLC on a desktop, where the callback scheme means nothing and
 * app.js removes the button -- wants the URL pasted in, and until this existed
 * the only way to get it was the .m3u download and a text editor.
 *
 * It carries the same address the VLC link beside it already carries, so it adds
 * no exposure of its own, and it appears under exactly the same rule: never on a
 * managed row, where the address is our reseller credential rather than the
 * reader's own. A row with no address gets no button at all.
 *
 * `data-copy-url` is the whole contract with app.js. Without scripting there is
 * nothing to press, which is why this is a button and not a link: a control that
 * cannot work is better dead than pointing somewhere wrong.
 */
export const CopyUrlButton = ({ url, kind }) =>
  url ? (
    <button
      type="button"
      class="ghost small-btn copy-url-btn"
      data-copy-url={url}
      title={`Copy the address of this ${kind === 'live' || !kind ? 'stream' : 'file'} to paste into a player`}
    >
      Copy URL
    </button>
  ) : null;

/**
 * One channel on the reader's own line, with room for a verdict.
 *
 * `data-check` is the route that asks the provider whether this slot is actually
 * streaming; app.js walks the rows in order and clears them one at a time. The
 * URL is the check, never the stream: the credential belongs in the VLC href,
 * where an external app that holds no session with us needs it, and nowhere else.
 *
 * `data-verified` is set when the server already knows -- a yes from the last ten
 * minutes -- so reopening a page does not re-probe a line that caps connections.
 *
 * The status span ships empty. Everything it ever says is a fact the page did not
 * have when it was rendered.
 */
export const ChannelRow = ({ ch, managed = false }) => {
  /*
   * Addressed by ROW ID, not by a position in a ranked list.
   *
   * The rows used to be `?n=0` / `?series=0` -- an index into one of two lists
   * ranked for one fixture. That cannot work anywhere else, and "anywhere else"
   * turned out to matter: a participant's own page ranks the same entries against
   * the same name with no fixture to index against, and the market listings
   * arrange them by country. An id means the same thing on every page and cannot
   * drift between the check and the download.
   *
   * A row arriving without one drops the controls that need it rather than
   * rendering "/my/channels/undefined/check", which looks live and 404s.
   */
  const mine = Number.isFinite(Number(ch.id)) ? Number(ch.id) : null;

  /*
   * Managed is a fact about the ROW, not about the list it is rendered in.
   *
   * It used to be only a prop, which was correct while a reader had exactly one
   * list: the whole list was either our managed line or theirs. Now that matches
   * from every provider are ranked into one list, a managed channel can sit
   * directly above a channel from their own subscription -- and this flag is what
   * withholds VLC, Infuse and the .m3u download, every one of which hands over the
   * stream address. On our line that address IS our reseller credential, so taking
   * the list-level answer for a mixed list would publish it.
   *
   * The prop still wins when it is set, so the pages that render a single known
   * list are unaffected.
   */
  const managedRow = ch.providerManaged === true || managed;

  return (
    <li
      data-check={mine ? `/my/channels/${mine}/check` : null}
      data-verified={ch.verified ? '1' : null}
    >
      <span class="own-channel-name">
        {ch.title || 'Untitled channel'}
        {/* Which of the reader's lines this is on. Only drawn when the row knows,
            so a reader with a single provider never sees a tag repeating the one
            answer -- and a reader with three can tell at a glance which
            subscription a row will play from, and which allowance it spends. */}
        {ch.providerLabel ? (
          <span class="league-tag channel-tag provider" title="Which of your lines this is on">
            {ch.providerLabel}
          </span>
        ) : null}
        {/* What the provider files this entry under, and whether it is a channel
            or a file. Both come straight from the playlist rather than from us: a
            reader looking at ten near-identical rows needs the same words their
            own player shows them, not our guess at what they mean. */}
        {ch.group ? <span class="league-tag channel-tag">{ch.group}</span> : null}
        {ch.kind && ch.kind !== 'live' ? (
          <span class="league-tag channel-tag kind" title="A file, not a live channel">
            {ch.kind === 'series' ? 'Series' : 'On demand'}
          </span>
        ) : null}
      </span>
      <span class="own-channel-state" />
      <span class="own-channel-actions">
        {mine ? <PlayButton channelId={mine} /> : null}
        {/* A managed list is OUR line, bought with a pass. It plays here and
            nowhere else: every one of these hands over the stream address,
            which on a managed list is our reseller credential. Same shape as
            SharedChannelRow, for the same reason. */}
        {managedRow ? null : (
          <>
            <a class="cta small-btn" href={playerLinks(ch.url).vlc}>
              VLC
            </a>
            <a class="ghost small-btn" href={playerLinks(ch.url).infuse}>
              Infuse
            </a>
            <a
              class="ghost small-btn"
              href={playerLinks(ch.url).nixamp}
              target="_blank"
              rel="noopener"
              title="Open this in nixamp"
            >
              nixamp
            </a>
            {mine ? (
              <a class="ghost small-btn" href={`/my/channels/${mine}/playlist.m3u`}>
                .m3u
              </a>
            ) : null}
            {/* Last of the four, and the only one that survives on every device:
                the deep links go on a desktop, the download goes on a phone, and
                an address in the clipboard is useful on both. */}
            <CopyUrlButton url={ch.url} kind={ch.kind} />
          </>
        )}
        {/* Add this channel to the multiview grid. A plain link to a grid of one
            without JavaScript; app.js rewrites it to carry whatever tiles the
            reader already has, and remembers this one on the click. A new window,
            because a grid is watched beside the site rather than instead of it --
            and target also keeps it out of the client-side navigation. */}
        {mine ? (
          <a
            class="ghost small-btn"
            href={`/multiview?c=${mine}`}
            target="_blank"
            rel="noopener"
            data-multiview-add={mine}
            title="Watch this beside other channels"
          >
            Multiview
          </a>
        ) : null}
      </span>
    </li>
  );
};

/**
 * The full set-by-set board, for the fixture's own page.
 *
 * The scoreboard above it has room for one number per side, which for tennis is
 * sets won -- true, and not the score. This is the grid: games in every set, a dot
 * against whoever is serving, and the points in the game being played. It is the
 * whole reason tennis has its own provider rather than being read off a generic
 * scoreboard, and until this existed none of it reached the page.
 *
 * Renders nothing at all for every other sport, and for a tennis match that has not
 * started. It is an addition to the scoreboard, never a replacement, so a row with
 * no detail looks exactly as it did before.
 */
const SetBySet = ({ event }) => {
  const d = setScoreOf(event);
  if (!d) return null;

  const sets = Math.max(d.games[0].length, d.games[1].length);
  const columns = Array.from({ length: sets }, (_, i) => i);
  const sides = [
    { key: 'away', name: event.away_name ?? 'Away', games: d.games[0], point: d.points?.[0] },
    { key: 'home', name: event.home_name ?? 'Home', games: d.games[1], point: d.points?.[1] },
  ];

  return (
    <table class="setboard">
      <caption class="sr-only">Games won in each set</caption>
      <thead>
        <tr>
          <th scope="col">Player</th>
          {columns.map((i) => (
            <th key={`s${i}`} scope="col">
              {`S${i + 1}`}
            </th>
          ))}
          {d.points ? <th scope="col">{d.tiebreak ? 'TB' : 'Pts'}</th> : null}
        </tr>
      </thead>
      <tbody>
        {sides.map((s) => (
          <tr key={s.key}>
            <th scope="row">
              {s.name}
              {/* The convention every tennis scoreboard uses, and the one piece of
                  live state that is not a number. Labelled for anyone not seeing
                  the dot. */}
              {d.serving === s.key ? (
                <span class="serving" role="img" aria-label="Serving" title="Serving">
                  {' ●'}
                </span>
              ) : null}
            </th>
            {columns.map((i) => (
              <td key={`${s.key}-${i}`}>{Number.isFinite(s.games[i]) ? s.games[i] : '–'}</td>
            ))}
            {d.points ? <td class="pts">{s.point ?? '–'}</td> : null}
          </tr>
        ))}
      </tbody>
    </table>
  );
};

/* Re-exported from its new home in lib/markets.js, which app.js and the tests
   already import from here. The parser moved so the structured-data builder can
   use it without importing this view back. */
export { marketsOf };

/**
 * Which channels are showing this game, and where.
 *
 * Rendered as a plain list of every market, and upgraded into a tab strip by
 * app.js once it knows the reader's region -- so with scripting off the page is
 * longer but complete, rather than silently showing one country's channels to
 * everybody. That is the whole reason this is not a CSS-only tab widget: the
 * default tab depends on who is reading, and the page is cached in Redis and
 * served byte-identical to everyone, exactly like the kickoff time above it.
 */
const BroadcastMarkets = ({ event, marketChannels, managed = false }) => {
  const markets = marketsOf(event);
  if (markets.length === 0) return null;

  /*
   * One market used to stop here, and that is the whole reason a reader could open
   * a game listed on NBC and be shown no channel at all.
   *
   * The reasoning was right about the picker -- one country needs no tab strip --
   * but it threw the offer away along with the tabs, and one market is the shape of
   * very nearly every US fixture there is. The page rendered "NBC · Watch on TV ·
   * United States" as a stat tile and stopped, while the reader's own line sat
   * there with NBC on it and nothing on the page said so.
   *
   * So a single market renders too, but only when there is something of theirs to
   * put in it: with no list, or nothing matched, this section would say exactly
   * what the tile above it already says, and the tile is the better place for it.
   * The tile does NOT stand down in return: it stays in the fixture's facts
   * whatever this section offers, so the channels are always named up there and
   * playable down here.
   */
  const single = markets.length < 2;
  if (single && !marketChannels) return null;

  /*
   * The reader's own entries, keyed by country and then by broadcaster name.
   *
   * Built here rather than replacing `markets` outright, because the listing has
   * to render identically for a reader with no list -- and it is the SAME list,
   * in the same order, with buttons added where we can add them. A listing we
   * cannot offer keeps its name: it is still true that the game is on that
   * channel.
   */
  const own = new Map(
    (marketChannels?.markets ?? []).map((m) => [
      m.country,
      new Map(m.channels.map((ch) => [ch.name, ch.own])),
    ]),
  );

  return (
    <section
      class="markets"
      data-markets
      data-player-src={marketChannels ? assetUrl('vendor-player-ts.js') : null}
    >
      <h2>Where to watch</h2>
      <p class="muted small">
        {/* One market names itself rather than counting to one: "carried in 1
            countries" is wrong twice over and "pick yours" offers a choice that is
            not there. The country is still named, because a listing is only true
            somewhere -- ESPN's are US rights holders. */}
        {single
          ? `This game is on ${markets[0].channels.join(' · ')} in ${markets[0].country}.`
          : `This game is carried in ${markets.length} countries. Pick yours — we open on it automatically where we can tell.`}
        {marketChannels
          ? single && markets[0].channels.length === 1
            ? ' It is on your own line, and can be opened from here.'
            : ` ${marketChannels.matched} of these ${marketChannels.matched === 1 ? 'is' : 'are'} on your own line, and can be opened from here.`
          : ''}
      </p>
      <ul class="market-list">
        {markets.map((m) => (
          <li class="market" data-country={m.country}>
            <h3 class="market-name">{m.country}</h3>
            {/* A plain sentence where nothing matched, which is what this always
                was. The list only becomes rows when there is something to put on
                one -- a page of buttons that mostly do nothing is worse than the
                text it replaced. */}
            {own.get(m.country) &&
            m.channels.some((name) => own.get(m.country)?.get(name)?.length) ? (
              <ul class="own-channels market-own">
                {m.channels.map((name) => {
                  const mine = own.get(m.country)?.get(name) ?? [];
                  return mine.length === 0 ? (
                    <li class="market-unmatched">
                      <span class="own-channel-name">{name}</span>
                      <span class="meta">not on your list</span>
                    </li>
                  ) : (
                    mine.map((ch) => (
                      <li data-check={`/my/channels/${ch.id}/check`}>
                        <span class="own-channel-name">
                          {name}
                          {/* What it is actually called on their line, when that
                              differs -- "Sky Sports Main Event HD" for a listing
                              that says "Sky Sports Main Event". Without it the row
                              claims to be the listing rather than their copy. */}
                          {ch.title !== name ? (
                            <span class="league-tag channel-tag">{ch.title}</span>
                          ) : null}
                        </span>
                        <span class="own-channel-state" />
                        <span class="own-channel-actions">
                          <button
                            type="button"
                            class="ghost small-btn play-btn"
                            disabled
                            data-play={`/my/channels/${ch.id}/stream.ts`}
                          >
                            Play here
                          </button>
                          {/* These rows are the reader's OWN entries, matched to
                              a broadcaster listing -- so anything playable here
                              is playable in the grid, and leaving Multiview off
                              made the same channel behave differently depending
                              on which section of the page you found it in. */}
                          <a
                            class="ghost small-btn"
                            href={`/multiview?c=${ch.id}`}
                            target="_blank"
                            rel="noopener"
                            data-multiview-add={ch.id}
                            title="Watch this beside other channels"
                          >
                            Multiview
                          </a>
                          {/* A managed list is our line, bought with a pass. Both
                              of these hand over the stream address, which there
                              is our reseller credential -- the same rule the
                              rows above follow, which this hand-rolled copy of
                              them did not.

                              Per row, like ChannelRow: these listings are matched
                              across every provider the reader has, so the answer
                              cannot come from the section any more. */}
                          {ch.providerManaged === true || managed ? null : (
                            <>
                              <a class="cta small-btn" href={playerLinks(ch.url).vlc}>
                                VLC
                              </a>
                              <a
                                class="ghost small-btn"
                                href={`/my/channels/${ch.id}/playlist.m3u`}
                              >
                                .m3u
                              </a>
                              <CopyUrlButton url={ch.url} kind={ch.kind} />
                            </>
                          )}
                        </span>
                      </li>
                    ))
                  );
                })}
              </ul>
            ) : (
              /* Every broadcaster in this market, one per item.

                 This was a single sentence of names joined with a separator, which
                 read fine and said nothing: a run of text cannot be enumerated, so
                 the same listing that renders as rows for a reader with a matching
                 list was, for everyone else, three channels or one and no way to
                 tell which. It is a list in both branches now, and the same list
                 in both -- the rows below add buttons, they do not add names. */
              <ul class="market-channels">
                {m.channels.map((name) => (
                  <li>{name}</li>
                ))}
              </ul>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
};

export const Landing = ({ user, today }) => (
  <Layout title={null} user={user} canonical="/">
    <section class="hero">
      <h1>{brand.copy.heroTitle}</h1>
      <p>{brand.copy.heroBody}</p>
      <p class="hero-actions">
        <a class="cta" href={href.category()}>
          {user ? 'Find your teams' : "Start following — it's free"}
        </a>
        <a class="ghost" href={href.category()}>
          {brand.copy.browse}
        </a>
      </p>
      <p class="muted small">Free forever. No app to install — add it to your home screen.</p>
    </section>

    {/* The homepage carries no ad unit. */}

    <section>
      <h2>Today</h2>
      <EventList events={today} emptyText="No games scheduled today." />
    </section>
  </Layout>
);

/** Step 1 of the picker: sport. */
/**
 * "What is on right now", and "what is about to be".
 *
 * Pulled out of the category page so every drill-down can carry it. It used to
 * exist only on /sports, which had it exactly backwards: the reader who has
 * narrowed to their own team or league is the one who most wants to know whether
 * there is something on, and they were the one told least.
 *
 * Rendered even when empty, on every level. A section that appears only
 * sometimes cannot be told apart from one that is broken, and "nothing is in
 * progress" is an answer where silence is not.
 *
 * `stalled` is the third state and the reason it is a prop rather than an
 * inference from an empty list. Nothing on and nothing known look identical from
 * here, and they were identical for sixteen hours while the score feed was down.
 */
export const LiveSection = ({
  title,
  blurb,
  emptyText,
  events = [],
  total = 0,
  extraClass = '',
  stalled = 0,
  countTitle = null,
  // Defaults preserve every existing call site: the three sections that used this
  // before all want the broadcaster and none of them wants a line. The results
  // section wants the opposite of both, which is why these became props.
  showBroadcast = true,
  showOdds = false,
  moreHref = null,
  moreLabel = null,
}) => (
  <section class={`live-now ${extraClass}`.trim()}>
    <div class="live-head">
      <h2>{title}</h2>
      {total > 0 ? (
        <span class="live-count num" title={countTitle ?? `${total} in progress`}>
          {total.toLocaleString('en-US')}
        </span>
      ) : null}
    </div>
    {events.length ? (
      <p class="muted small">
        {blurb}
        {/* Said outright rather than left as a mystery: the list is capped, and a
            reader on a Saturday afternoon is looking at a fraction of what is on. */}
        {total > events.length ? ` Showing the first ${events.length}.` : ''}
      </p>
    ) : null}
    {stalled > 0 && events.length === 0 ? (
      <p class="muted small">
        Scores are not updating at the moment, so nothing here is being called live rather than
        showing you a frozen one. {stalled.toLocaleString('en-US')} fixture
        {stalled === 1 ? '' : 's'} last refreshed too long ago to trust.
      </p>
    ) : null}
    <EventList
      events={events}
      emptyText={emptyText}
      showBroadcast={showBroadcast}
      showOdds={showOdds}
    />
    {/* Only when the list is actually a sample of something larger. A "see all"
        under a complete list sends the reader to the same six rows again. */}
    {moreHref && total > events.length ? (
      <p class="more-link">
        <a href={moreHref}>{moreLabel ?? 'See more'}</a>
      </p>
    ) : null}
  </section>
);

/**
 * Everything that has finished.
 *
 * The site had no such page. Fixtures were browsable up to kickoff and, once they
 * were over, only findable by someone who already held the URL -- so the play logs
 * being collected for finished games, and now the box scores, were reachable by
 * nobody who had not been watching live.
 *
 * Optionally narrowed to one sport, on the same `?sport=` parameter search uses, so
 * a link from a sport page keeps its subject.
 */
export const ResultsPage = ({ user, events, total, sport = null, windowDays = 7 }) => (
  <Layout
    title={sport ? `${sport.replace(/-/g, ' ')} results` : brand.copy.resultsTitle}
    user={user}
    canonical={sport ? `/results?sport=${encodeURIComponent(sport)}` : '/results'}
    description={
      `Final scores from the last ${windowDays} days` +
      `${sport ? ` in ${sport.replace(/-/g, ' ')}` : ''}. Box score, scoring plays and the ` +
      `closing line on every finished game.`
    }
  >
    <h1>{brand.copy.resultsTitle}</h1>
    <p class="muted">{brand.copy.resultsBlurb}</p>

    {sport ? (
      <p class="muted">
        Narrowed to {sport.replace(/-/g, ' ')}.{' '}
        <a class="link-quiet" href="/results">
          Show every sport instead
        </a>
      </p>
    ) : null}

    {total > events.length ? (
      <p class="muted small">
        {total.toLocaleString('en-US')} finished in the last {windowDays} days. Showing the most
        recent {events.length}.
      </p>
    ) : null}

    {/* No broadcaster: a channel listing for a game that has already been played
        is the one piece of a row that has certainly stopped being useful. The line
        is kept, because on a finished game it is a fact about what was expected. */}
    <EventList events={events} emptyText={brand.copy.resultsEmpty} showOdds />
  </Layout>
);

export const SportsIndex = ({
  user,
  sports,
  leagueCounts,
  upcoming,
  live,
  liveTotal,
  stalled = 0,
  soon,
  soonTotal,
  soonHours,
}) => (
  <Layout
    title="Sports"
    user={user}
    canonical={href.category()}
    description={
      `Every ${brand.words.category} and ${brand.words.collection} we cover. Follow any ` +
      `${brand.words.participant} for a free reminder before it plays -- notification, email or calendar feed.`
    }
  >
    <h1>{brand.copy.browse}</h1>
    <p class="muted">{brand.copy.browseBlurb}</p>

    {/* Follow everything, with the size of "everything" stated before it is
        pressed rather than discovered afterwards. Following all 359 leagues means
        a reminder for every fixture in the catalogue at every offset turned on,
        which is thousands of notifications -- a button that enrols someone in
        that quietly is not a feature, it is a trap. */}
    {user && leagueCounts ? (
      <section class="follow-all card">
        <div class="card-head">
          <h2 class="card-title">
            {leagueCounts.following >= leagueCounts.total
              ? 'You follow every league'
              : 'Follow everything'}
          </h2>
          <p class="card-desc">
            {leagueCounts.following >= leagueCounts.total
              ? `All ${leagueCounts.total.toLocaleString('en-US')} ${brand.words.collections}. You will be reminded about every ${brand.words.event} in the catalogue.`
              : `All ${leagueCounts.total.toLocaleString('en-US')} ${brand.words.collections} in one go — about ${(upcoming ?? 0).toLocaleString('en-US')} ${brand.words.events} in the next fortnight, and a reminder for each one at every offset you have turned on.`}
            {leagueCounts.following > 0 && leagueCounts.following < leagueCounts.total
              ? ` You follow ${leagueCounts.following.toLocaleString('en-US')} so far.`
              : ''}
          </p>
        </div>
        <div class="card-actions">
          {leagueCounts.following < leagueCounts.total ? (
            <form method="post" action="/api/follow-all" class="inline">
              <button class="cta" type="submit">
                Follow everything!
              </button>
            </form>
          ) : null}
          {leagueCounts.following > 0 ? (
            <form method="post" action="/api/unfollow-all" class="inline">
              <button class="ghost" type="submit">
                Unfollow all {brand.words.collections}
              </button>
            </form>
          ) : null}
        </div>
      </section>
    ) : null}
    <ol class="crumbs" aria-label="Breadcrumb">
      <li aria-current="page">{Word.category}</li>
      <li>{Word.collection}</li>
      <li>{Word.participant}</li>
    </ol>
    <ListFilter target="sports-list" label={`Filter ${brand.words.categories}`} />
    <ul class="sports" id="sports-list">
      {sports.map((s) => (
        <li data-filter={`${categoryLabel(s.sport)} ${s.sport}`}>
          <a href={href.category(s.sport)}>
            <strong>{categoryLabel(s.sport)}</strong>
            <span class="muted">
              {s.leagues} {s.leagues === 1 ? brand.words.collection : brand.words.collections}
            </span>
          </a>
        </li>
      ))}
    </ul>

    {/* Underneath the categories, which is where it was asked for and also where
        it belongs: this page's job is to get somebody to a league, and this is the
        shortcut for the reader who does not want to pick one -- or to follow
        anything, which every other route into a fixture here assumes you have.

        Rendered even when nothing is on. A section that appears only sometimes is
        indistinguishable from one that is broken, and "nothing is in progress" is
        an answer where silence is not. */}
    <LiveSection
      title={brand.copy.liveTitle}
      blurb={brand.copy.liveBlurb}
      emptyText={brand.copy.liveEmpty}
      events={live ?? []}
      total={liveTotal}
      stalled={stalled}
    />

    {/* And the state either side of "on now", which had no home on this page.

        Between a fixture in progress and a whole day's schedule there was nothing,
        and "about to start" is the most actionable state there is -- still time to
        find a stream, still time to sit down. Below the live list rather than above
        it: something already under way beats something that has not started.

        Rendered even when empty, for the same reason the live block is. A section
        that appears only sometimes cannot be told apart from one that is broken. */}
    <LiveSection
      title={brand.copy.soonTitle}
      blurb={brand.copy.soonBlurb}
      emptyText={brand.copy.soonEmpty}
      events={soon ?? []}
      total={soonTotal}
      countTitle={`${soonTotal} in the next ${soonHours} hours`}
      extraClass="starting-soon"
    />
  </Layout>
);

/**
 * One page for every kind of row the site holds.
 *
 * Grouped rather than interleaved. A team, a league, a fixture with a name of its
 * own, a channel on your own line and a person are five different KINDS of answer,
 * and a single ranked list has to pretend they are comparable -- there is no
 * honest way to say whether the Premier League outranks a team called what you
 * typed. Sections say what each thing is and let the reader pick the row they
 * meant.
 *
 * Participants go first because that is what the box is mostly used for. Your own
 * channels go second when there are any: somebody with a subscription asking "do
 * you have this" is asking about their line, not about our catalogue.
 */
export const SearchPage = ({ user, term, sport, results }) => (
  <Layout
    title={term ? `${term} — search` : 'Search'}
    user={user}
    q={term}
    noindex
    description={
      term
        ? `Search results for "${term}".`
        : `Search every ${brand.words.category}, ${brand.words.collection} and ${brand.words.participant} we cover.`
    }
  >
    <h1>Search</h1>

    <form method="get" action="/search" class="searchbar">
      <label class="field">
        <span class="sr-only">Search</span>
        <input
          type="search"
          name="q"
          value={term ?? ''}
          placeholder={`A ${brand.words.participant}, a ${brand.words.collection}, a ${brand.words.event}`}
          autocomplete="off"
          autofocus
        />
      </label>
      {/* Carried through rather than dropped: somebody who arrived from a sport
          page with the filter applied is refining that search, and silently
          widening it back to everything on the first edit is worse than either
          keeping it or never offering it. */}
      {sport ? <input type="hidden" name="sport" value={sport} /> : null}
      <button class="cta" type="submit">
        Search
      </button>
    </form>

    {sport ? (
      <p class="muted">
        Narrowed to {sport.replace(/-/g, ' ')}.{' '}
        <a class="link-quiet" href={`/search?q=${encodeURIComponent(term ?? '')}`}>
          Search everything instead
        </a>
      </p>
    ) : null}

    {!term ? (
      <p class="muted">
        Everything the site holds — {brand.words.participants}, {brand.words.collections},{' '}
        {brand.words.events} with a name of their own, and the people here. If you have added a
        channel list, your own line is searched too.
      </p>
    ) : results.total === 0 ? (
      <p class="empty">Nothing matched “{term}”.</p>
    ) : (
      <>
        {results.teams.length > 0 ? (
          <section class="results-group">
            <h2>{Word.participants}</h2>
            <ul class="results">
              {results.teams.map((t) => (
                <li class="result">
                  {t.logo_url ? (
                    <img src={t.logo_url} alt="" loading="lazy" width="40" height="40" />
                  ) : (
                    <span class="result-blank" />
                  )}
                  <div class="result-main">
                    <a href={href.participant(t.slug)}>{t.display_name}</a>
                    <span class="meta">
                      {/* The competition is not decoration: ids are unique only
                          within a league and several sports have two clubs of the
                          same name, so this is what tells the rows apart. */}
                      {t.league_name ?? 'No league recorded'}
                      {t.sport ? ` · ${t.sport.replace(/-/g, ' ')}` : ''}
                    </span>
                  </div>
                  {t.next_event_id ? (
                    <a class="link-quiet" href={`/events/${t.next_event_id}`}>
                      <LocalTime at={t.next_starts_at} />
                    </a>
                  ) : null}
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {/* Only for the account that owns them, and only titles -- never a URL.
            A stream URL carries the reader's provider credentials in its path, so
            it belongs to the download and proxy routes and to nothing else. */}
        {results.channels.length > 0 ? (
          <section class="results-group">
            <h2>On your line</h2>
            <p class="muted">From the channel list on your account. Nobody else can see these.</p>
            <ul class="results">
              {results.channels.map((ch) => (
                <li class="result">
                  <span class="result-blank" />
                  <div class="result-main">
                    <span class="result-name">{ch.title}</span>
                    <span class="meta">
                      {ch.group_title ? (
                        <span class="league-tag channel-tag">{ch.group_title}</span>
                      ) : null}
                      {ch.is_live === false ? ' Did not answer when we last asked' : ''}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {results.leagues.length > 0 ? (
          <section class="results-group">
            <h2>{Word.collections}</h2>
            <ul class="results">
              {results.leagues.map((l) => (
                <li class="result">
                  {l.logo_url ? (
                    <img src={l.logo_url} alt="" loading="lazy" width="40" height="40" />
                  ) : (
                    <span class="result-blank" />
                  )}
                  <div class="result-main">
                    <a href={href.collection(l.slug)}>{l.name}</a>
                    <span class="meta">
                      {l.sport.replace(/-/g, ' ')}
                      {l.upcoming > 0 ? ` · ${l.upcoming} coming up` : ''}
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {results.events.length > 0 ? (
          <section class="results-group">
            <h2>{Word.events}</h2>
            <ul class="results">
              {results.events.map((e) => (
                <li class="result">
                  <span class="result-blank" />
                  <div class="result-main">
                    <a href={`/events/${e.id}`}>{e.name}</a>
                    <span class="meta">
                      {e.league_name}
                      {' · '}
                      <LocalTime at={e.starts_at} />
                    </span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}

        {results.people.length > 0 ? (
          <section class="results-group">
            <h2>People</h2>
            <ul class="results">
              {results.people.map((p) => (
                <li class="result">
                  <span class="result-blank" />
                  <div class="result-main">
                    <a href={`/u/${p.handle}`}>{p.display_name || `@${p.handle}`}</a>
                    {p.display_name ? <span class="meta">@{p.handle}</span> : null}
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ) : null}
      </>
    )}
  </Layout>
);

/** Step 2: league. Following a whole league is offered here too. */
export const SportPage = ({
  user,
  sport,
  leagues,
  live = [],
  liveTotal = 0,
  soon = [],
  soonTotal = 0,
  soonHours = 4,
  stalled = 0,
  watch = [],
}) => {
  const name = categoryLabel(sport);
  const liveEmpty = `Nothing in ${name} is on right now.`;
  const soonEmpty = `Nothing in ${name} starts in the next ${soonHours} hours.`;
  return (
    <Layout
      title={sport}
      user={user}
      canonical={href.category(sport)}
      description={
        `${leagues.length} ${brand.words.collections} in ${name}. Upcoming ${brand.words.events}, ` +
        `live scores, and a free reminder before each one.`
      }
    >
      <ol class="crumbs" aria-label="Breadcrumb">
        <li>
          <a href={href.category()}>{Word.collections}</a>
        </li>
        <li aria-current="page">{name}</li>
      </ol>
      <h1>{name}</h1>
      <p class="muted">
        {leagues.length} {leagues.length === 1 ? brand.words.collection : brand.words.collections}.
        Open one to follow its {brand.words.participants}.
      </p>
      {/* You cannot tune in to a story, so the honest answer to "where do I
          watch this" on a desk is the channels covering that desk. */}
      <ChannelList
        channels={watch}
        heading={`Watch ${name} now`}
        blurb="Live channels, playing here. No account, nothing to install."
      />
      <ListFilter target="leagues-list" label={`Filter ${brand.words.collections}`} />
      <ul class="leagues" id="leagues-list">
        {leagues.map((l) => (
          <li data-filter={l.name}>
            <a href={href.collection(l.slug)}>{l.name}</a>
            <FollowButton
              user={user}
              subjectType="league"
              subjectId={l.id}
              following={l.following}
              next={href.category(sport)}
              label="league"
            />
          </li>
        ))}
      </ul>

      {/* On now and about to be, for this level.

        The same pair the category page carries, and the reason it is here is that
        a reader who has narrowed to one sport, league or team is the one most
        likely to be asking "is there anything on" -- and until now they were the
        one the site answered least. */}
      <LiveSection
        title={brand.copy.liveTitle}
        blurb={brand.copy.liveBlurb}
        emptyText={liveEmpty}
        events={live ?? []}
        total={liveTotal}
        stalled={stalled}
      />
      <LiveSection
        title={brand.copy.soonTitle}
        blurb={brand.copy.soonBlurb}
        emptyText={soonEmpty}
        events={soon ?? []}
        total={soonTotal}
        countTitle={`${soonTotal} in the next ${soonHours} hours`}
        extraClass="starting-soon"
      />
    </Layout>
  );
};

/** Step 3: teams. This is the page that was missing entirely. */
export const LeaguePage = ({
  user,
  league,
  teams,
  events,
  following,
  live = [],
  liveTotal = 0,
  soon = [],
  soonTotal = 0,
  soonHours = 4,
  stalled = 0,
  results = [],
  resultsTotal = 0,
  resultsDays = 7,
}) => {
  const liveEmpty = `Nothing in ${league.name} is on right now.`;
  const soonEmpty = `Nothing in ${league.name} starts in the next ${soonHours} hours.`;
  const resultsEmpty = `Nothing in ${league.name} has finished in the last ${resultsDays} days.`;
  return (
    <Layout
      title={league.name}
      user={user}
      canonical={href.collection(league.slug)}
      description={
        `${league.name} schedule and live scores. ${teams.length} ${brand.words.participants}, ` +
        `upcoming ${brand.words.events} in your own time zone, and a free reminder before each one.`
      }
      feedUrl={`/feeds/league/${league.slug}.xml`}
      feedTitle={`${league.name} fixtures`}
    >
      <ol class="crumbs" aria-label="Breadcrumb">
        <li>
          <a href={href.category()}>{Word.collections}</a>
        </li>
        <li>
          <a href={href.category(league.sport)}>{league.sport.replace(/-/g, ' ')}</a>
        </li>
        <li aria-current="page">{league.name}</li>
      </ol>

      <div class="page-head">
        <h1>{league.name}</h1>
        <FollowButton
          user={user}
          subjectType="league"
          subjectId={league.id}
          following={following}
          next={href.collection(league.slug)}
          label="every game"
        />
      </div>
      <p class="muted small">{brand.copy.followCollectionBlurb}</p>

      <h2>
        {Word.participants} ({teams.length})
      </h2>
      {teams.length === 0 ? (
        <p class="empty">{brand.copy.emptyParticipants}</p>
      ) : (
        <>
          <ListFilter target="teams-list" label={`Filter ${brand.words.participants}`} />
          <ul class="teams" id="teams-list">
            {teams.map((t) => (
              <TeamRow team={t} user={user} next={href.collection(league.slug)} />
            ))}
          </ul>
        </>
      )}

      <h2>Upcoming fixtures</h2>
      {/* Most leagues are out of season most of the year, which is not the same as
        broken. Say which one it is, and keep the follow controls useful either way. */}
      <EventList
        events={events}
        emptyText={
          teams.length > 0
            ? 'Nothing scheduled yet — this competition is between seasons. Follow its teams now and you will be told when they play.'
            : 'No fixtures scheduled.'
        }
      />

      {/* On now and about to be, for this level.

        The same pair the category page carries, and the reason it is here is that
        a reader who has narrowed to one sport, league or team is the one most
        likely to be asking "is there anything on" -- and until now they were the
        one the site answered least. */}
      <LiveSection
        title={brand.copy.liveTitle}
        blurb={brand.copy.liveBlurb}
        emptyText={liveEmpty}
        events={live ?? []}
        total={liveTotal}
        stalled={stalled}
      />
      <LiveSection
        title={brand.copy.soonTitle}
        blurb={brand.copy.soonBlurb}
        emptyText={soonEmpty}
        events={soon ?? []}
        total={soonTotal}
        countTitle={`${soonTotal} in the next ${soonHours} hours`}
        extraClass="starting-soon"
        showOdds
      />
      {/* Last, and after the two forward-looking sections, because a league page is
        primarily about what is still to come. It is here at all because this was the
        only way into a finished fixture other than knowing its URL. */}
      <LiveSection
        title={brand.copy.resultsTitle}
        blurb={brand.copy.resultsBlurb}
        emptyText={resultsEmpty}
        events={results ?? []}
        total={resultsTotal}
        countTitle={`${resultsTotal} in the last ${resultsDays} days`}
        extraClass="results"
        showBroadcast={false}
        showOdds
        moreHref={`/results?sport=${encodeURIComponent(league.sport)}`}
        moreLabel={`All ${league.sport.replace(/-/g, ' ')} results`}
      />
    </Layout>
  );
};

export const TeamPage = ({
  user,
  team,
  events,
  following,
  ownChannels = null,
  live = [],
  liveTotal = 0,
  soon = [],
  soonTotal = 0,
  soonHours = 4,
  stalled = 0,
  results = [],
  resultsTotal = 0,
  resultsDays = 30,
  watch = [],
  // The team's own SiriusXM feed, for a connected reader on a league that has
  // them. See views/radio.jsx.
  radio = null,
}) => {
  const liveEmpty = `${team.display_name} are not playing right now.`;
  const soonEmpty = `${team.display_name} are not on in the next ${soonHours} hours.`;
  // A month rather than the week the league page uses. One team plays once or twice
  // in a week and often not at all, so a seven-day window would leave this section
  // empty for most teams most of the time -- which reads as a missing feature rather
  // than as a quiet fortnight.
  const resultsEmpty = `${team.display_name} have not played in the last ${resultsDays} days.`;
  return (
    <Layout
      title={team.display_name}
      user={user}
      canonical={href.participant(team.slug)}
      description={
        `${team.display_name} schedule, results and live scores` +
        `${team.league_name ? ` in ${team.league_name}` : ''}. Next ${brand.words.events} in your ` +
        `own time zone, with a free notification and email before each one.`
      }
      feedUrl={`/feeds/team/${team.slug}.xml`}
      feedTitle={`${team.display_name} fixtures`}
    >
      <ol class="crumbs" aria-label="Breadcrumb">
        <li>
          <a href={href.category()}>{Word.collections}</a>
        </li>
        {team.sport ? (
          <li>
            <a href={href.category(team.sport)}>{team.sport.replace(/-/g, ' ')}</a>
          </li>
        ) : null}
        {team.league_slug ? (
          <li>
            <a href={href.collection(team.league_slug)}>{team.league_name}</a>
          </li>
        ) : null}
        <li aria-current="page">{team.display_name}</li>
      </ol>

      <div class="page-head">
        <h1>
          {team.logo_url ? <img src={team.logo_url} alt="" width="36" height="36" /> : null}
          {team.display_name}
        </h1>
        <FollowButton
          user={user}
          subjectType="team"
          subjectId={team.id}
          following={following}
          next={href.participant(team.slug)}
        />
      </div>
      <p class="muted small">
        {following
          ? "You'll get a reminder an hour before each of these, and again a minute out."
          : 'Follow to get a reminder an hour before each game, and again a minute out.'}
      </p>

      <EventList events={events} emptyText="Nothing scheduled for this team yet." />

      {/* An outlet's own channel where there is one, and the rest of the desk
          where there is not. A newsroom page with no way to watch it is the gap
          this fills. */}
      <ChannelList channels={watch} heading={`Watch ${team.display_name}`} />

      {/*
      What is on the reader's own line for this team.

      This page never asked before, which is the same gap the sibling brand had
      reported against it: somebody who searched for a team they wanted to watch
      got a fixture list and nothing about their own subscription. For a team the
      useful answer is usually a competition channel -- a 24/7 club or league feed
      carries whatever that club is doing -- so this is worth showing even when
      nothing is scheduled.
    */}
      {ownChannels?.hasList && (ownChannels.matches.length || ownChannels.competition?.length) ? (
        <section class="own-line" data-player-src={assetUrl('vendor-player-ts.js')}>
          <h2>On your line</h2>
          <p class="muted small">
            Channels on your own list that name {team.display_name}
            {team.league_name ? ` or ${team.league_name}` : ''}. Each is checked against your
            provider before it is offered — a slot can be listed and still be empty.
          </p>
          <ul class="own-channels">
            {[...ownChannels.matches, ...(ownChannels.competition ?? [])].map((ch) => (
              <ChannelRow ch={ch} managed={Boolean(ownChannels?.managed)} />
            ))}
          </ul>
        </section>
      ) : null}

      {/* On now and about to be, for this team.

        Below the fixture list and the reader's own line, because both of those
        are why somebody opened a team page. This answers the narrower question
        they may not have thought to ask: is this lot playing at this moment. */}
      {radio ? <RadioTeamSection {...radio} /> : null}

      <LiveSection
        title={brand.copy.liveTitle}
        blurb={brand.copy.liveBlurb}
        emptyText={liveEmpty}
        events={live ?? []}
        total={liveTotal}
        stalled={stalled}
      />
      <LiveSection
        title={brand.copy.soonTitle}
        blurb={brand.copy.soonBlurb}
        emptyText={soonEmpty}
        events={soon ?? []}
        total={soonTotal}
        countTitle={`${soonTotal} in the next ${soonHours} hours`}
        extraClass="starting-soon"
        showOdds
      />
      {/* The page's own description has promised "schedule, results and live
        scores" since it was written, and until now delivered two of the three. */}
      <LiveSection
        title={brand.copy.resultsTitle}
        blurb={brand.copy.resultsBlurb}
        emptyText={resultsEmpty}
        events={results ?? []}
        total={resultsTotal}
        countTitle={`${resultsTotal} in the last ${resultsDays} days`}
        extraClass="results"
        showBroadcast={false}
        showOdds
      />
    </Layout>
  );
};

/**
 * "3 teams and 12 leagues", for the confirm text and for the receipt afterwards.
 *
 * Both halves need the breakdown rather than a total. The question anyone pressing
 * "Unfollow all" has is whether the teams they picked one at a time are included --
 * the button on /sports deliberately spares them, so the answer is not obvious --
 * and the question afterwards is whether those teams really went. A bare number
 * answers neither. Counts come from a follow list, or from the delete's own tally.
 */
const countPhrase = (follows, counts) => {
  const teams = counts ? counts.teams : follows.filter((f) => f.subject_type === 'team').length;
  const leagues = counts
    ? counts.leagues
    : follows.filter((f) => f.subject_type === 'league').length;
  const parts = [];
  if (teams)
    parts.push(
      `${teams.toLocaleString('en-US')} ${teams === 1 ? brand.words.participant : brand.words.participants}`,
    );
  if (leagues)
    parts.push(
      `${leagues.toLocaleString('en-US')} ${leagues === 1 ? brand.words.collection : brand.words.collections}`,
    );
  return parts.join(' and ') || 'nothing';
};

export const Following = ({ user, events, follows, cleared, calendarUrl }) => (
  <Layout title="My games" user={user}>
    <h1>{brand.copy.mine}</h1>

    {/* Rendered always and revealed by script once it knows the real state, so the
        control can report on / off / blocked rather than only offering to turn on. */}
    <section id="push-optin" hidden class="card">
      <div class="card-head">
        <h2 class="card-title">Notifications</h2>
        <p class="card-desc" id="push-state">
          {brand.copy.pushBlurb}
        </p>
      </div>
      <div class="card-actions">
        <button type="button" id="enable-push" class="cta">
          Turn on notifications
        </button>
        <a class="link-quiet" href="/push-check">
          Not working?
        </a>
      </div>
      <p id="push-msg" class="feedback" hidden />
    </section>

    {/* Calendar subscription. The URL carries a per-user token because calendar
        clients poll without cookies; rotating it invalidates every copy. */}
    {calendarUrl ? (
      <section class="card">
        <div class="card-head">
          <h2 class="card-title">Add to your calendar</h2>
          <p class="card-desc">{brand.copy.calendarBlurb}</p>
        </div>

        {/* The feed as a plain URL, first. The buttons below only reach the clients we
            can link into; everything else -- Outlook, Thunderbird, Fastmail, a phone's
            stock calendar -- subscribes by having a URL pasted into it. */}
        <div class="field">
          <label class="field-label" for="calendar-url">
            Feed URL
          </label>
          <div class="copy-row">
            <input
              id="calendar-url"
              class="input mono"
              type="text"
              readonly
              value={calendarUrl}
              spellcheck="false"
              aria-label="Calendar feed URL"
            />
            <button type="button" class="ghost" data-copy="#calendar-url">
              Copy
            </button>
          </div>
          <ul class="hints">
            <li>
              <span>Google Calendar</span> Other calendars → From URL
            </li>
            <li>
              <span>Apple Calendar</span> File → New Calendar Subscription
            </li>
            <li>
              <span>Outlook</span> Add calendar → Subscribe from web
            </li>
          </ul>
        </div>

        <div class="card-actions">
          <a
            class="ghost"
            href={`https://calendar.google.com/calendar/r?cid=${encodeURIComponent(calendarUrl.replace(/^https:/, 'webcal:'))}`}
            rel="noopener"
          >
            Open in Google Calendar
          </a>
          <a class="ghost" href={calendarUrl.replace(/^https:/, 'webcal:')}>
            Open in Apple / Outlook
          </a>
          <a class="link-quiet" href={calendarUrl}>
            Download .ics
          </a>
        </div>

        <div class="card-foot">
          <p class="muted small">{brand.copy.calendarPrivacy}</p>
          <form method="post" action="/api/calendar/rotate" class="inline">
            <button type="submit" class="ghost small-btn">
              Reset the link
            </button>
          </form>
        </div>
      </section>
    ) : null}

    {cleared ? (
      <p class="feedback ok" role="status">
        {cleared.removed === 0
          ? 'There was nothing left to unfollow.'
          : `Unfollowed ${cleared.removed.toLocaleString('en-US')} — ${countPhrase(null, cleared)}.`}
      </p>
    ) : null}

    {follows.length === 0 ? (
      <p class="empty">
        {brand.copy.emptyFollows} <a href={href.category()}>{brand.copy.browse}</a>.
      </p>
    ) : (
      <>
        <div class="follows-head">
          <h2>Following ({follows.length})</h2>
          {/* The wipe. Unlike the one on /sports -- which is the undo for "follow
              everything" and spares teams on purpose -- this clears the list it sits
              above, teams included, because that list is what is being looked at.
              data-confirm makes the browser ask first and names what goes; with
              script off the form still posts, the same trade the rest of the site
              makes, which is why the count is also on the receipt afterwards. */}
          <form method="post" action="/api/unfollow-everything" class="inline">
            <button
              type="submit"
              class="ghost small-btn"
              data-confirm={`Unfollow all ${follows.length}? That is ${countPhrase(follows)}. Your reminders and calendar stay empty until you follow something again.`}
            >
              Unfollow all
            </button>
          </form>
        </div>
        <ListFilter target="follows-list" label="Filter what you follow" />
        <ul class="chips" id="follows-list">
          {follows.map((f) => (
            <li class="chip" data-filter={f.label}>
              {f.label}
              <form method="post" action="/api/unfollow" class="inline">
                <input type="hidden" name="subject_type" value={f.subject_type} />
                <input type="hidden" name="subject_id" value={f.subject_id} />
                <input type="hidden" name="next" value="/following" />
                <button type="submit" aria-label={`Unfollow ${f.label}`}>
                  ×
                </button>
              </form>
            </li>
          ))}
        </ul>
      </>
    )}

    <h2>Coming up</h2>
    <EventList events={events} emptyText="Nothing coming up for what you follow." />
  </Layout>
);

/** Whether a play carries the running score, which only some sports attach. */
const hasScore = (p) => p.away_score != null && p.home_score != null;

/**
 * The stored box score, normalised.
 *
 * Same jsonb-or-string problem as the markets above and the odds beside them: the
 * driver hands this back parsed on one path and as a string on another, and a
 * renderer that assumes either one draws a blank on the other.
 */
const recapOf = (event) => {
  const raw = event?.recap;
  if (!raw) return null;
  if (typeof raw !== 'string') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
};

/**
 * What a finished game looked like.
 *
 * Every part of this is optional and drawn only if present, because what the
 * provider returns differs enormously by sport -- measured 2026-09-06, college
 * football gives a linescore, fourteen team stats, ten leaders and an AP recap;
 * volleyball gives a linescore and nothing else. A block that assumed any one of
 * them would be empty for most of the catalogue, and a page that renders empty
 * headings reads as broken rather than as sparse.
 *
 * The order is the order a person reads a result in: what happened (the wire
 * recap), then the shape of it (the linescore), then who did it (the leaders), then
 * the detail (the team table). The play-by-play log already on this page stays
 * below, because it is the long version of the same story.
 */
const Recap = ({ event, recap }) => {
  const ls = recap.linescores;
  const away = event.away_name ?? 'Away';
  const home = event.home_name ?? 'Home';
  const leaders = recap.leaders ?? [];
  const stats = recap.teamStats ?? [];

  // Grouped sports (baseball, rugby league) label their rows; flat ones do not. The
  // heading is only drawn where the group is a real distinction, so football does
  // not get a spurious "General" above its table.
  const groups = [...new Set(stats.map((s) => s.group).filter(Boolean))];

  return (
    <section class="recap">
      <h2>Recap</h2>

      {recap.article ? (
        <div class="recap-article">
          <h3>{recap.article.headline}</h3>
          {recap.article.summary ? <p>{recap.article.summary}</p> : null}
          {recap.article.source ? (
            <p class="muted small">
              {recap.article.source}
              {recap.article.publishedAt ? (
                <>
                  {' · '}
                  <LocalTime at={recap.article.publishedAt} />
                </>
              ) : null}
            </p>
          ) : null}
        </div>
      ) : null}

      {ls && ls.labels.length > 0 ? (
        // Wrapped, because a nine-inning linescore is wider than a phone and the
        // page itself must never scroll sideways. Scoped to the table so the rest
        // of the recap stays put while this one strip moves.
        <div class="scroll-x">
          <table class="linescore">
            <caption class="sr-only">
              Score by {ls.periodLabel ? ls.periodLabel.toLowerCase() : 'period'}
            </caption>
            <thead>
              <tr>
                <th scope="col">{ls.periodLabel ?? 'Period'}</th>
                {ls.labels.map((l) => (
                  <th scope="col" class="num">
                    {l}
                  </th>
                ))}
                <th scope="col" class="num total">
                  T
                </th>
              </tr>
            </thead>
            <tbody>
              {[
                { name: away, cells: ls.away, total: event.away_score },
                { name: home, cells: ls.home, total: event.home_score },
              ].map((row) => (
                <tr>
                  <th scope="row">{row.name}</th>
                  {ls.labels.map((_, i) => (
                    <td class="num">{row.cells[i] ?? ''}</td>
                  ))}
                  <td class="num total">{row.total ?? ''}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}

      {leaders.length > 0 ? (
        <>
          <h3>Leaders</h3>
          <ul class="leaders">
            {leaders.map((l) => (
              <li>
                <span class="leader-cat">{l.category}</span>
                <span class="leader-who">
                  {l.name}
                  {l.team ? <span class="meta"> {l.team}</span> : null}
                </span>
                {/* Already phrased by the provider per sport's convention --
                    "25/29, 286 YDS, 2 TD" -- so it is printed rather than rebuilt. */}
                <span class="leader-line num">{l.line}</span>
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {stats.length > 0 ? (
        <>
          <h3>Team stats</h3>
          <div class="scroll-x">
            <table class="teamstats">
              <thead>
                <tr>
                  <th scope="col">{groups.length > 0 ? '' : 'Stat'}</th>
                  <th scope="col" class="num">
                    {away}
                  </th>
                  <th scope="col" class="num">
                    {home}
                  </th>
                </tr>
              </thead>
              <tbody>
                {stats.map((s, i) => (
                  <>
                    {/* A subheading row rather than a repeated column: the group
                        changes every few rows and printing "Batting" fifteen times
                        down a narrow table is most of its width. */}
                    {s.group && s.group !== stats[i - 1]?.group ? (
                      <tr class="stat-group">
                        <th scope="colgroup" colspan="3">
                          {s.group}
                        </th>
                      </tr>
                    ) : null}
                    <tr>
                      <th scope="row">{s.label}</th>
                      <td class="num">{s.away ?? ''}</td>
                      <td class="num">{s.home ?? ''}</td>
                    </tr>
                  </>
                ))}
              </tbody>
            </table>
          </div>
        </>
      ) : null}

      {/* The crowd, the clock and the crew.

        Attendance only when the stat tile above has not already said it. The
        scoreboard and the summary both carry the number, so the event row usually
        has it -- and a page that prints "51,144" twice, once as a headline figure
        and once in a footnote, reads as a bug rather than as thoroughness. */}
      {recap.officials?.length || recap.duration || (recap.attendance && !event.attendance) ? (
        <p class="muted small recap-meta">
          {recap.attendance && !event.attendance
            ? `${recap.attendance.toLocaleString('en-US')} in attendance. `
            : ''}
          {recap.duration ? `Time of game ${recap.duration}. ` : ''}
          {recap.officials?.length ? `Officials: ${recap.officials.join(', ')}.` : ''}
        </p>
      ) : null}
    </section>
  );
};

/** One side of the scoreboard. */
/**
 * One side of the scoreboard.
 *
 * `role` is spelled out rather than left to the ordering. Which side is at home is
 * read from position alone in every sport -- and the position differs: North
 * America writes the visitor first ("Tigers at Pirates"), most of the world writes
 * the host first ("Arsenal vs Coventry"). Nothing on the page said which
 * convention it was using, so the answer depended on the reader's sport.
 *
 * At a neutral ground the question has no answer, so nothing is claimed.
 */
const Side = ({ name, slug, logo, score, record, showScore, role, favorite = false }) => (
  <div class="side">
    {logo ? <img src={logo} alt="" width="56" height="56" /> : <span class="team-blank big" />}
    <div class="side-name">
      {role ? <span class={`role-tag ${role}`}>{role === 'home' ? 'Home' : 'Away'}</span> : null}
      {slug ? <a href={href.participant(slug)}>{name}</a> : <span>{name}</span>}
      {record ? <span class="meta">{record}</span> : null}
      {/* Which side the book made favourite, said in words on the side it applies
          to. The line itself reads "SEA -3.5", which only identifies a team to
          someone who already knows the abbreviation -- across 354 leagues that is
          nobody. Past tense once the game is over, because it is then a fact about
          what was expected rather than a claim about what will happen. */}
      {favorite ? (
        <span class="fav-tag" title="The bookmaker's favourite">
          Favourite
        </span>
      ) : null}
    </div>
    {showScore ? <span class="side-score num">{score ?? '—'}</span> : null}
  </div>
);

/**
 * A shared entry, playable and nothing else.
 *
 * Deliberately not ChannelRow. That component offers VLC, Infuse and a .m3u
 * download, and every one of those works by handing over the stream URL — which
 * on somebody else's line is their provider username and password. This row has
 * one control, and the absence of the other three is the security property rather
 * than an omission.
 *
 * `data-check` and `data-play` are keyed by channel id rather than by an index
 * into a ranked list: there is no per-viewer ranking to index into when the list
 * is not the viewer's own.
 */
export const SharedChannelRow = ({ ch }) => (
  <li data-check={`/shared/${ch.id}/check`}>
    <span class="own-channel-name">
      {ch.title || 'Untitled channel'}
      {ch.group ? <span class="league-tag channel-tag">{ch.group}</span> : null}
      <span class="league-tag channel-tag owner" title="Whose list this is on">
        {ch.ownerLabel}
      </span>
    </span>
    <span class="own-channel-state" />
    <span class="own-channel-actions">
      <button
        type="button"
        class="ghost small-btn play-btn"
        disabled
        data-play={`/shared/${ch.id}/stream.ts`}
      >
        Play here
      </button>
    </span>
  </li>
);

/**
 * Who has opened their list, and how big it is.
 *
 * What this page does not have is the point: no titles, no groups, no addresses,
 * nothing that could be scraped into a directory of somebody else's subscription.
 * It says who is sharing and roughly how much, and everything else is answered on
 * a page for a specific thing.
 */
export const SharedLists = ({ user, owners }) => (
  <Layout title="Shared lists" user={user}>
    <h1>Shared lists</h1>
    <p class="muted">
      Lists other people have opened to everyone signed in. You can play from them on the page for
      something they carry — you never get the address, and only one person can watch a given line
      at a time, because that is what a provider subscription allows.
    </p>

    {owners.length === 0 ? (
      <p class="empty">
        Nobody has shared a list yet. You can open yours in <a href="/settings">settings</a>.
      </p>
    ) : (
      <ul class="results">
        {owners.map((o) => (
          <li class="result">
            <span class="result-blank" />
            <div class="result-main">
              {o.handle ? (
                <a href={`/u/${o.handle}`}>{o.label}</a>
              ) : (
                <span class="result-name">{o.label}</span>
              )}
              <span class="meta">
                {(o.channel_count ?? 0).toLocaleString('en-US')} channels
                {o.last_synced_at ? (
                  <>
                    {' · updated '}
                    <LocalTime at={o.last_synced_at} />
                  </>
                ) : null}
              </span>
            </div>
          </li>
        ))}
      </ul>
    )}
  </Layout>
);

export const EventPage = ({
  user,
  event,
  offers,
  entitlement,
  plays = [],
  comments = [],
  followingHome,
  followingAway,
  followingLeague,
  ownChannels = { hasList: false, channelCount: 0, matches: [] },
  // The live TV pass for sale -- plans and connection count -- or null when
  // passes are off or the reader already has a list. Null draws no card.
  liveOffer = null,
  // The broadcaster listings paired with the reader's own entries, or null when
  // they have no list or nothing in it matched. Null is what makes the section
  // render exactly as it always did.
  marketChannels = null,
  // Channels from lists other accounts have opened. Never carries a URL.
  sharedChannels = null,
  streamDead = null,
  // The SiriusXM section's props, or null: connected reader, league SiriusXM
  // carries by team. A section is drawn, not a lookup; app.js asks for the rows.
  radio = null,
}) => {
  const live = event.state === 'in';
  const done = event.state === 'post';
  const showScore = live || done;
  const recap = done ? recapOf(event) : null;
  // The favourite is marked on the side it belongs to rather than only stated in the
  // line below, because "SEA -3.5" only tells you who is favoured if you already
  // know the abbreviation -- which, across 354 leagues, is the thing a reader is
  // least likely to have.
  const odds = oddsOf(event);

  // Not every fixture is a contest between two named sides. A grand prix, a golf
  // tournament, a fight card and a tennis draw are all one event with a field, and
  // the provider gives no competitors for them at all. Rendering the two-sided
  // scoreboard anyway printed a pair of blank crests either side of the literal
  // words "Away vs Home", and left the Follow heading standing over an empty div.
  const contested = Boolean(event.home_name || event.away_name);

  // The feed arrives newest-first. Scoring plays read better oldest-first, as a
  // narrative; the latest-action list stays newest-first.
  const scoringPlays = plays
    .filter((p) => p.scoring)
    .slice(0, 12)
    .reverse();
  const recentPlays = plays.slice(0, 15);

  return (
    <Layout
      title={event.name}
      user={user}
      canonical={`/events/${event.id}`}
      description={
        `${event.name}${event.league_name ? ` — ${event.league_name}` : ''}` +
        `${event.venue ? ` at ${event.venue}` : ''}. ` +
        /* A finished game is not "starting soon", and this string is what a search
           result shows for it. Promising a reminder before a game that has already
           been played is the kind of copy that makes a page look automated -- and
           these pages are now worth landing on, which is the point of storing a
           box score at all. */
        (done
          ? `Final score${event.home_score !== null ? ` ${event.away_score}-${event.home_score}` : ''}, ` +
            `box score${recap?.article ? ', recap' : ''} and how it was called beforehand.`
          : 'Start time in your own time zone, live score, and a free reminder before it starts.')
      }
      /* The fixture, and the trail rendered just below, said in the vocabulary an
         answer engine reads. Neither adds a fact the page does not already show --
         they say which visible fact is the kickoff and which is the venue. */
      jsonld={[
        eventNode(event),
        breadcrumbNode([
          [Word.collections, href.category()],
          ...(event.sport ? [[event.sport.replace(/-/g, ' '), href.category(event.sport)]] : []),
          ...(event.league_slug ? [[event.league_name, href.collection(event.league_slug)]] : []),
          [event.short_name ?? event.name, null],
        ]),
        /* The "Where to watch" listing, when there is one. Null on a fixture with
           no broadcast markets, and filtered out rather than published empty: an
           ItemList of nothing is a claim that nobody carries this game. */
        watchListNode(event),
      ].filter(Boolean)}
    >
      <ol class="crumbs" aria-label="Breadcrumb">
        <li>
          <a href={href.category()}>{Word.collections}</a>
        </li>
        {event.sport ? (
          <li>
            <a href={href.category(event.sport)}>{event.sport.replace(/-/g, ' ')}</a>
          </li>
        ) : null}
        {event.league_slug ? (
          <li>
            <a href={href.collection(event.league_slug)}>{event.league_name}</a>
          </li>
        ) : null}
        <li aria-current="page">{event.short_name ?? event.name}</li>
      </ol>

      {/* data-event-id and data-live let the client refresh this block in place
          while a game is on, instead of showing a score that stopped moving. */}
      <section
        class={`scoreboard${contested ? '' : ' solo'}${live ? ' live' : ''}`}
        data-event-id={event.id}
        data-live={live ? 'true' : null}
      >
        {contested ? (
          <Side
            name={event.away_name ?? 'Away'}
            slug={event.away_slug}
            logo={event.away_logo}
            score={event.away_score}
            record={event.away_record}
            showScore={showScore}
            role={event.neutral_site ? null : 'away'}
            favorite={odds?.favorite === 'away'}
          />
        ) : (
          // One event, one field. The name carries it, since there is no matchup
          // to draw and no crest to draw it with.
          <div class="side-name solo-name">
            <strong>{event.name}</strong>
            {event.short_name && event.short_name !== event.name ? (
              <span class="meta">{event.short_name}</span>
            ) : null}
          </div>
        )}

        <div class="middle">
          {live ? (
            <span class="badge live" data-status>
              {event.status_detail ?? 'Live'}
            </span>
          ) : done ? (
            <span class="badge done" data-status>
              {event.status_detail ?? 'Final'}
            </span>
          ) : contested ? (
            <span class="vs">vs</span>
          ) : null}
        </div>

        {contested ? (
          <Side
            name={event.home_name ?? 'Home'}
            slug={event.home_slug}
            logo={event.home_logo}
            score={event.home_score}
            record={event.home_record}
            showScore={showScore}
            role={event.neutral_site ? null : 'home'}
            favorite={odds?.favorite === 'home'}
          />
        ) : null}
      </section>

      {/* Directly under the scoreboard it belongs to, and above the kickoff line,
          because for a match in progress this IS the score and the kickoff time is
          the least interesting thing on the page. */}
      <SetBySet event={event} />

      {/* Under the matchup rather than between the teams. The middle column is
          narrow, and stacking a time, a date and a zone into it put three lines
          of small text in the gap between two team names -- which is also why it
          read as one run-on string the moment the stylesheet did not reach it. */}
      {live || done ? null : (
        <p class="kickoff">
          <KickoffTime at={event.starts_at} timeKnown={event.time_known} />
        </p>
      )}

      <ul class="stat">
        <li>
          <strong>{event.league_name}</strong>
          <span>Competition</span>
        </li>
        {event.venue ? (
          <li>
            <strong>{event.venue}</strong>
            <span>
              {[event.venue_city, event.venue_region].filter(Boolean).join(', ') || 'Venue'}
              {event.neutral_site ? ' · neutral ground' : ''}
            </span>
          </li>
        ) : null}
        {/* The broadcaster is a fact about the fixture, so it sits with the other
            facts whenever it is known. This tile used to stand down for a fixture
            carried in more than one country, and again when "Where to watch" below
            had the reader's own copy of the channel to offer -- which read as the
            channel list having been taken out of the metadata and moved down into
            the stream list. Both are kept: the tile names the channels up here, and
            the section below is where they can be opened. With several markets the
            tile names the widest one and says how many more there are, which is
            what the picker below is for. */}
        {event.broadcast ? (
          <li>
            <strong>{event.broadcast}</strong>
            {/* Named market, because a listing is only true somewhere. ESPN's are
                US rights holders and the fallback source is usually not -- an AFL
                game reads "7 Queensland", which is right in Australia and no use
                at all to a reader in Ohio unless the page says so. */}
            <span>
              {event.broadcast_country ? `Watch on TV · ${event.broadcast_country}` : 'Watch on TV'}
              {marketsOf(event).length > 1
                ? ` · ${marketsOf(event).length - 1} more ${marketsOf(event).length === 2 ? 'country' : 'countries'}`
                : ''}
            </span>
          </li>
        ) : null}
        {event.attendance ? (
          <li>
            <strong class="num">{event.attendance.toLocaleString('en-US')}</strong>
            <span>Attendance</span>
          </li>
        ) : null}
      </ul>

      {/* Above the recap and below the fixture's own facts. For a game not yet
          played this is the closest thing the page has to a preview; for one that
          has been, it is the first line of the story the recap tells. */}
      <OddsPanel event={event} />

      {done && recap ? <Recap event={event} recap={recap} /> : null}

      {/* A seam after the fixture's facts and its story, with the watch options,
          follow and comments still below: in the page, never at the bottom
          pressed against the footer. */}
      <Ad user={user} />

      <BroadcastMarkets
        event={event}
        marketChannels={marketChannels}
        managed={Boolean(ownChannels?.managed)}
      />

      <h2>Follow</h2>
      <p class="muted small">
        {contested
          ? 'Following either side puts this game — and the rest of their season — in your reminders.'
          : `There are no two sides to follow here, so the competition is the subject: following it puts this and every other ${event.league_name ?? 'league'} fixture in your reminders.`}
      </p>
      <div class="follow-pair">
        {/* A race, a tournament or a fight card has no teams, so these render
            nothing and the heading used to stand over an empty div -- a Follow
            section that could not be followed. The league is the only subject the
            follow table knows that still applies. */}
        {contested ? null : (
          <FollowButton
            user={user}
            subjectType="league"
            subjectId={event.league_id}
            following={followingLeague}
            next={`/events/${event.id}`}
            label={event.league_name}
          />
        )}
        {event.away_team_id ? (
          <FollowButton
            user={user}
            subjectType="team"
            subjectId={event.away_team_id}
            following={followingAway}
            next={`/events/${event.id}`}
            label={event.away_name}
          />
        ) : null}
        {event.home_team_id ? (
          <FollowButton
            user={user}
            subjectType="team"
            subjectId={event.home_team_id}
            following={followingHome}
            next={`/events/${event.id}`}
            label={event.home_name}
          />
        ) : null}
      </div>

      {plays.length > 0 ? (
        <section>
          <h2>{live ? 'Live action' : 'How it went'}</h2>

          {/* Scoring plays first: for most sports the raw feed is pitch-by-pitch or
              possession-by-possession, and the recap someone actually wants is the
              handful of moments that changed the score. */}
          {scoringPlays.length > 0 ? (
            <ul class="plays scoring">
              {scoringPlays.map((p) => (
                <li>
                  {/* Not every sport attaches a running score to the play. Soccer
                      states it in the sentence and leaves the columns null, which
                      renders as a lone dash where a score should be -- so those fall
                      back to showing when it happened. */}
                  {hasScore(p) ? (
                    <span class="play-when num">
                      {p.away_score}–{p.home_score}
                    </span>
                  ) : (
                    <span class="play-when">{p.period_label ?? ''}</span>
                  )}
                  <span class="play-text">
                    {p.text}
                    {hasScore(p) ? <span class="meta"> {p.period_label}</span> : null}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}

          <h3 class="muted small">Latest</h3>
          <ul class="plays">
            {recentPlays.map((p) => (
              <li class={p.scoring ? 'scored' : null}>
                <span class="play-when">{p.period_label ?? ''}</span>
                <span class="play-text">{p.text}</span>
              </li>
            ))}
          </ul>
          {/* Not "every couple of minutes": that is the poll interval, not what any
              one fixture gets. The quota is a fixed handful of summaries per tick
              because each is ~500KB through a metered proxy, so on a busy evening a
              game's turn comes round about every ten minutes. The score above is a
              minute fresh either way, which is the part worth promising. */}
          {live ? (
            <p class="muted small">Keeps updating while the game is on. The score is live.</p>
          ) : null}
        </section>
      ) : null}

      <section id="comments" class="comments-panel">
        <div class="comments-head">
          <h2>Comments</h2>
          <span class="count num">{comments.length}</span>
        </div>

        {user ? (
          <form method="post" action={`/api/events/${event.id}/comments`} class="composer">
            <span class="avatar" aria-hidden="true">
              {String(user.email ?? '?')
                .slice(0, 1)
                .toUpperCase()}
            </span>
            <div class="composer-body">
              <label class="sr-only" for="body">
                Your comment
              </label>
              <textarea
                id="body"
                name="body"
                rows="3"
                maxlength="2000"
                placeholder={live ? "What's happening?" : 'Say something about this game'}
                required
              />
              <div class="composer-foot">
                <span class="muted small">Up to 2,000 characters.</span>
                <button class="cta small-btn" type="submit">
                  Post
                </button>
              </div>
            </div>
          </form>
        ) : (
          /* One message, not two. The old version said "sign in" and "nothing yet"
             as separate lines, which read as two different empty states. */
          <div class="composer signed-out">
            <span class="avatar" aria-hidden="true">
              +
            </span>
            <div class="composer-body">
              <p class="composer-prompt">
                {comments.length === 0 ? 'No one has said anything yet.' : 'Join the conversation.'}
              </p>
              <a
                class="cta small-btn"
                href={`/login?next=${encodeURIComponent(`/events/${event.id}`)}`}
              >
                Sign in to comment
              </a>
            </div>
          </div>
        )}

        {comments.length > 0 ? (
          <ul class="comments">
            {comments.map((c) => (
              <li>
                <span class="avatar" aria-hidden="true">
                  {commenterName(c).slice(0, 1).toUpperCase()}
                </span>
                <div class="comment-main">
                  <div class="comment-head">
                    {/* A chosen name where there is one, and a link to its owner --
                        which is how a profile is reachable from the site at all,
                        rather than only by typing the URL.

                        The email fallback is now genuinely a fallback. Signing
                        every public comment with the local part of an address was
                        publishing something nobody chose to publish; a handle
                        replaces it the moment one is set. */}
                    {c.handle && c.profile_public !== false ? (
                      <a class="comment-author" href={`/u/${c.handle}`}>
                        {commenterName(c)}
                      </a>
                    ) : (
                      <strong>{commenterName(c)}</strong>
                    )}
                    <LocalTime at={c.created_at} />
                    {user && c.user_id === user.id ? (
                      <form method="post" action={`/api/comments/${c.id}/delete`} class="inline">
                        <button type="submit" aria-label="Delete comment">
                          ×
                        </button>
                      </form>
                    ) : null}
                  </div>
                  <p class="comment-body">{c.body}</p>
                </div>
              </li>
            ))}
          </ul>
        ) : user ? (
          <p class="empty">Be the first.</p>
        ) : null}
      </section>

      {/* The reader's OWN channels, visible only to them. Safe because this page
          is not one of the Redis-cached ones -- see the note in app.js.

          Rendered whenever they have a list, INCLUDING when nothing matched. A
          section that simply vanishes on a miss is indistinguishable from a broken
          feature, which is exactly how it read: a list was added, no game ever lit
          up, and there was no way to tell "your provider does not carry this" from
          "this is not working".

          data-player-src rather than a script tag in the Layout: the bundle is a
          quarter of a megabyte of demuxer, and app.js fetches it on the first
          press of Play. Versioned here because only the server knows the hash --
          an unversioned URL is served with a sixty-second cache, so a deploy
          would take an hour to reach anyone. */}
      {ownChannels?.hasList ? (
        <section class="own-line" data-player-src={assetUrl('vendor-player-ts.js')}>
          <h2>On your line</h2>
          {/* Sent here by the .m3u route when every candidate it probed was dead.
              Naming what the provider actually said beats "something went wrong":
              "returned a web page, not a stream" tells you the slot is empty,
              "timed out" tells you it is not. */}
          {streamDead ? (
            <p class="feedback error">
              That channel is not streaming right now ({streamDead}). It has been marked and will
              stop being offered until it comes back.
            </p>
          ) : null}
          {ownChannels.locked ? (
            <p class="muted">
              Your list is sealed with your key vault, which is locked.{' '}
              <a href="/settings#key-vault">Unlock it</a> to see which of your{' '}
              {ownChannels.channelCount.toLocaleString('en-US')} channels carry this.
            </p>
          ) : ownChannels.matches.length === 0 ? (
            <p class="muted">
              None of your {ownChannels.channelCount.toLocaleString('en-US')} channels name this
              fixture
              {/* "Your provider does not have it" is flatly wrong when the section
                  above is offering the very network the game is on, out of this
                  same list. Naming a fixture and carrying a network are different
                  things, and only the first one failed here. */}
              {marketChannels
                ? `. The network it is on${
                    event.broadcast ? ` — ${event.broadcast}` : ''
                  } is on your line: see “Where to watch” above.`
                : ownChannels.competition?.length
                  ? '.'
                  : `. That usually means your provider does not have it${
                      event.broadcast ? `, which is on ${event.broadcast}` : ''
                    }${event.broadcast_country ? ` in ${event.broadcast_country}` : ''}.`}
            </p>
          ) : (
            <>
              <p class="muted small">
                {ownChannels.matches.length === 1
                  ? 'One of your channels names this game.'
                  : `${ownChannels.matches.length} of your channels name this game.`}{' '}
                Each one is checked against your provider before it is offered — a slot can be
                listed and still be empty. These are your provider's streams, not ours — we only
                pass them through to your own browser.
              </p>
              {/* Grouped, because a reader with two subscriptions was getting one
                  interleaved pile and had to read a tag on every row to tell which
                  line would play. With one provider this renders exactly as before:
                  a single group draws no heading. */}
              {byProvider(ownChannels.matches).map((g, i, all) => (
                <>
                  {all.length > 1 && g.label ? (
                    <p class="muted small provider-heading">
                      On {g.label}
                      {g.managed ? ' (your pass)' : ''} — {g.rows.length}
                      {g.rows.length === 1 ? ' channel' : ' channels'}
                    </p>
                  ) : null}
                  <ul class="own-channels">
                    {g.rows.map((ch) => (
                      <ChannelRow ch={ch} managed={Boolean(ownChannels?.managed)} />
                    ))}
                  </ul>
                </>
              ))}
            </>
          )}

          {/* Channels for the SERIES rather than this fixture. A 24/7 "F1 TV"
              carries whatever Formula 1 is on, which is the right answer for a
              race -- and a different claim from "this channel has your game", so
              it is worded as one. This is the whole reason a race matched nothing
              before: it has no two sides, so there was never anything to match. */}
          {ownChannels.competition?.length ? (
            <>
              <p class="muted small">
                {ownChannels.matches.length ? 'You also have ' : 'You have '}
                {ownChannels.competition.length}
                {ownChannels.competition.length === 1 ? ' channel' : ' channels'} for{' '}
                {event.league_name ?? 'this competition'}. One of these usually carries whatever is
                on right now.
              </p>
              <ul class="own-channels">
                {ownChannels.competition.map((ch) => (
                  <ChannelRow ch={ch} managed={Boolean(ownChannels?.managed)} />
                ))}
              </ul>
            </>
          ) : null}
        </section>
      ) : null}

      {/*
        Other people's lists, for the same fixture.

        A separate section rather than more rows in the one above, because it is a
        different claim and carries a different set of controls. What is missing
        here is the point: no VLC link, no Infuse link, no .m3u. Each of those
        works by handing over the stream URL, and on somebody else's line that URL
        is their provider username and password.

        Rendered independently of ownChannels.hasList: a reader with no list of
        their own still gets a player, which that guard would otherwise deny them.
      */}
      {sharedChannels?.channelCount > 0 ? (
        <section class="own-line shared-line" data-player-src={assetUrl('vendor-player-ts.js')}>
          <h2>Shared with you</h2>
          {sharedChannels.channels.length > 0 || sharedChannels.network?.length ? (
            <>
              <p class="muted small">
                From {sharedChannels.owners === 1 ? 'a list' : `${sharedChannels.owners} lists`}{' '}
                other people have opened to everyone signed in. These play here and nowhere else —
                you never get the address — and one person at a time, because that is what a
                provider line allows. See <a href="/shared">whose lists are open</a>.
              </p>
              {sharedChannels.channels.length > 0 ? (
                <ul class="own-channels">
                  {sharedChannels.channels.map((ch) => (
                    <SharedChannelRow ch={ch} />
                  ))}
                </ul>
              ) : null}

              {/* The network carrying it, which is a different claim from a channel
                  that names the fixture and is worded as one. A local NBC station
                  is showing this game at kickoff and something else either side of
                  it, so it is not "here is your game" the way an event slot is. */}
              {sharedChannels.network?.length ? (
                <>
                  <p class="muted small">
                    {sharedChannels.channels.length ? 'Also on ' : 'On '}
                    {[...new Set(sharedChannels.network.map((ch) => ch.name))].join(' · ')} — the
                    network carrying it
                    {event.broadcast_country ? ` in ${event.broadcast_country}` : ''}. These are its
                    local stations on a shared list, so they have this game at kickoff rather than
                    all day.
                  </p>
                  <ul class="own-channels">
                    {sharedChannels.network.map((ch) => (
                      <SharedChannelRow ch={ch} />
                    ))}
                  </ul>
                </>
              ) : null}
            </>
          ) : (
            /*
             * Rendered on a miss too, and that is the point. Showing nothing made
             * "nobody has shared a list" and "somebody has, and none of it names
             * this fixture" identical from the outside -- and the second reads as
             * the feature being broken, which is how it was reported.
             */
            <p class="muted">
              None of the {sharedChannels.channelCount.toLocaleString('en-US')} channels shared with
              you name this fixture.
            </p>
          )}
        </section>
      ) : null}

      {/* The reader's own SiriusXM, when connected and the league has team feeds.
          Radio rather than television, so it sits after both TV rails; the same
          one-stream-at-a-time rule applies across all three and app.js enforces
          it. */}
      {radio ? <RadioTeamSection {...radio} /> : null}

      <section class="stream">
        <h2>Watch</h2>
        {/* The upsell, for a reader with no list of their own: a pass puts channels
            on this page. Above the offers and the "nobody is sharing" line, because
            it is the one thing here that works for every game. */}
        {liveOffer && !ownChannels?.hasList ? (
          <LiveUpsell
            plans={liveOffer.plans}
            connections={liveOffer.connections}
            eventId={event.id}
            signedIn={Boolean(user)}
          />
        ) : null}
        {entitlement ? (
          <p class="ok">
            You have access to this game.{' '}
            {/* Not "Open the stream": that link 404'd for as long as it existed,
                and there is still nothing to open behind it. It goes to the access
                page, which is what it actually shows. */}
            <a class="cta" href={`/events/${event.id}/watch`}>
              View your access
            </a>
          </p>
        ) : offers.length === 0 ? (
          <p class="muted">
            Nobody is sharing a stream for this game yet.
            {/* Only when there is a single market to name. With the picker above
                this sentence contradicted it -- a reader in London saw the UK tab
                selected and then "It is on CBS, Paramount+ in United States"
                underneath, asserting one market as though it were the answer. */}
            {event.broadcast && marketsOf(event).length < 2 && !marketChannels
              ? ` It is on ${event.broadcast}${event.broadcast_country ? ` in ${event.broadcast_country}` : ''}.`
              : ''}
            {marketsOf(event).length > 1 || marketChannels
              ? ' See “Where to watch” above for TV listings.'
              : ''}
          </p>
        ) : (
          <ul class="offers">
            {offers.map((o) => (
              <li>
                <span>${(o.price_cents / 100).toFixed(2)}</span>
                <span class="muted">{o.remaining} left</span>
                <form method="post" action={`/api/events/${event.id}/buy`} class="inline">
                  <input type="hidden" name="offer_id" value={o.id} />
                  <button class="cta" type="submit" disabled={!user}>
                    {user ? 'Buy access' : 'Sign in to buy'}
                  </button>
                </form>
              </li>
            ))}
          </ul>
        )}
      </section>
    </Layout>
  );
};

/**
 * Behind the login and the entitlement.
 *
 * There is no player embedded here, and that is deliberate rather than unfinished:
 * the upstream slot is identified by stream_offers.provider_ref, which the schema
 * defines as opaque and never shown to a buyer. Rendering it -- or a URL built from
 * it -- would publish the seller's provider credentials to everyone who bought a
 * $1 ticket. So this page states what the reader holds and for how long, and the
 * playback surface stays a deliberate gap until there is a source that can be
 * served without handing out someone else's key.
 */
export const WatchPage = ({ user, event, entitlement }) => (
  <Layout title={`Watch ${event.short_name ?? event.name}`} user={user}>
    <ol class="crumbs" aria-label="Breadcrumb">
      <li>
        <a href={`/events/${event.id}`}>{event.short_name ?? event.name}</a>
      </li>
      <li aria-current="page">Watch</li>
    </ol>

    <h1>{event.name}</h1>
    <section class="stream">
      <p class="ok">
        Your access to this game is active until <LocalTime at={entitlement.expires_at} />.
      </p>
      <p class="muted small">
        Access is tied to this account and this fixture. It is not transferable, and it ends with
        the game rather than continuing afterwards.
      </p>
      <p class="muted">
        There is no stream to open here yet. When one is available it appears on this page — your
        access is already recorded, so nothing further is needed from you.
      </p>
      <p>
        <a class="ghost" href={`/events/${event.id}`}>
          Back to the game
        </a>
      </p>
    </section>
  </Layout>
);

/*
 * The rest of the shared profile, asked for on the signup page only. Email is
 * this form's own box above it, so the package renders the other five. A plain
 * sign-in never sees or needs them.
 */
const SIGNUP_FIELDS = PROFILE_COLUMNS.filter((f) => f !== 'email');

export const SignIn = ({
  mode,
  sent,
  next,
  passwordError,
  magicError,
  values,
  errors,
  // A scarce INV- invite this sign-up came with. Carried on the emailed link, so
  // it still counts when the link is opened in another browser.
  invite = null,
}) => (
  <Layout
    title={mode === 'signup' ? 'Create your account' : 'Sign in'}
    script={mode === 'signup' ? '/vendor-profile.js' : undefined}
  >
    <section class="auth">
      <h1>{mode === 'signup' ? 'Create your account' : 'Sign in'}</h1>
      {sent ? (
        <p class="ok">
          If that address can receive mail, a sign-in link is on its way. It works once and expires
          in 20 minutes.
        </p>
      ) : (
        <>
          <p class="muted">
            {invite ? 'You have an invite: it is saved with this sign-up. ' : ''}
            {mode === 'signup'
              ? 'Enter your email and we will send you a link. No password to choose.'
              : 'We will email you a link. No password to remember.'}
          </p>
          {magicError ? (
            <p class="feedback error" role="status">
              {magicError}
            </p>
          ) : null}
          {/* Sign in with CoinPay first: the house master account. Bound to the
              CoinPay account itself, never matched to an account by email. Left
              off an invite sign-up, which only counts through the emailed link. */}
          {coinpayConfig() && !invite ? (
            <>
              <a
                class="cta coinpay-signin"
                data-coinpay-signin
                href={`/api/v1/coinpay/oauth/start?next=${encodeURIComponent(next ?? '/following')}`}
              >
                {mode === 'signup' ? 'Sign up with CoinPay' : 'Sign in with CoinPay'}
              </a>
              <div class="or">or</div>
            </>
          ) : null}
          <form method="post" action="/api/auth/magic">
            <input type="hidden" name="next" value={next ?? '/following'} />
            {mode === 'signup' ? <input type="hidden" name="mode" value="signup" /> : null}
            {invite ? <input type="hidden" name="invite" value={invite} /> : null}
            <label>
              Email
              <input
                type="email"
                name="email"
                required
                autocomplete="email"
                placeholder="you@example.com"
                value={values?.email ?? undefined}
              />
            </label>
            {errors?.email ? (
              <p class="feedback error" role="alert">
                {errors.email}
              </p>
            ) : null}
            {mode === 'signup'
              ? raw(renderProfileFields({ fields: SIGNUP_FIELDS, values, errors }))
              : null}
            <button class="cta" type="submit">
              Email me a link
            </button>
          </form>

          <div class="or">or</div>
          <button type="button" id="passkey-signin" class="ghost">
            Use a passkey
          </button>
          <p id="passkey-signin-msg" class="feedback" hidden />

          {/* The third way in, and the one that exists for televisions.
              A plain form with no script: on the device this is for, a remote
              control is the keyboard and the browser may do very little else. It
              is last because it is the weakest of the three and should not be the
              obvious choice on a phone -- but it is shown outright rather than
              folded away, because a fold is one more thing to hit with a D-pad and
              one more reason to conclude the site has no password sign-in at all. */}
          <section class="password-signin">
            <h2>Use a password</h2>
            {passwordError ? (
              <p class="feedback error" role="status">
                {passwordError}
              </p>
            ) : null}
            <form method="post" action="/api/auth/password">
              <input type="hidden" name="next" value={next ?? '/following'} />
              <label>
                Email
                <input
                  type="email"
                  name="email"
                  required
                  autocomplete="username"
                  placeholder="you@example.com"
                />
              </label>
              <label>
                Password
                <input type="password" name="password" required autocomplete="current-password" />
              </label>
              <button class="ghost" type="submit">
                Sign in
              </button>
            </form>
            <p class="muted small">
              Only if you have set one, in Settings, from a device you were already signed in on.
              There is no password reset — use the emailed link, which always works.
            </p>
          </section>

          <p class="muted small">
            {mode === 'signup' ? (
              <>
                Already have an account? <a href="/login">Sign in</a> — same link either way.
              </>
            ) : (
              <>
                No account yet? <a href="/signup">Create one</a> — the link makes it for you.
              </>
            )}
          </p>
        </>
      )}
    </section>
  </Layout>
);

const COMMON_ZONES = [
  'America/New_York',
  'America/Chicago',
  'America/Denver',
  'America/Los_Angeles',
  'America/Sao_Paulo',
  'Europe/London',
  'Europe/Madrid',
  'Europe/Berlin',
  'Europe/Moscow',
  'Africa/Lagos',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Shanghai',
  'Asia/Tokyo',
  'Australia/Sydney',
  'UTC',
];

/**
 * What each entry kind is called on a page.
 *
 * `unknown` is a real state, not a gap: rows imported before the kind was stored
 * have none, and they repair themselves on the next refresh. Calling them "live"
 * would assert the thing that was wrong in the first place.
 */
const KIND_WORD = {
  live: 'live channels',
  vod: 'films on demand',
  series: 'episode files',
  unknown: 'not yet classified',
};

export const Channels = ({ user, playlist, groups, kinds = [] }) => (
  <Layout title="Your channels" user={user}>
    <h1>Your channels</h1>

    {!playlist ? (
      <p class="empty">
        You have not added a channel list. <a href="/settings">Add one in settings</a> and its
        groups appear here.
      </p>
    ) : (
      <>
        <p class="muted">
          {playlist.channel_count.toLocaleString('en-US')} channels in{' '}
          {groups.length.toLocaleString('en-US')} groups
          {playlist.last_synced_at ? (
            <>
              {' · updated '}
              <LocalTime at={playlist.last_synced_at} />
            </>
          ) : null}
        </p>
        {playlist.last_error ? <p class="feedback error">{playlist.last_error}</p> : null}

        {/*
          What KIND of thing is on this line.

          The question behind this is "does my provider actually carry films", and
          nothing on the site answered it -- so a reader whose list is seven
          thousand live channels and no VOD had no way to tell that from the
          matching being broken. They are very different problems and only one of
          them is ours.

          `unknown` is shown rather than hidden: it means those rows were imported
          before the kind was stored, and they repair themselves on the next
          refresh. Silently folding them into "live" is the exact mistake that
          produced this section.
        */}
        {kinds.length > 0 ? (
          <ul class="kind-counts">
            {kinds.map((k) => (
              <li class={`kind-count kind-${k.kind}`}>
                <strong>{k.count.toLocaleString('en-US')}</strong> {KIND_WORD[k.kind] ?? k.kind}
              </li>
            ))}
          </ul>
        ) : null}
        {kinds.length > 0 && !kinds.some((k) => k.kind === 'vod' || k.kind === 'series') ? (
          <p class="notice">
            Nothing on this line looks like a film or an episode file — it is all live channels. We
            can still tell you which channel is carrying something, but “Available on demand” will
            stay empty, because there is nothing on demand in it to find.
          </p>
        ) : null}

        <p class="muted small">
          These are your provider's own groupings, shown exactly as they appear in your list.
          Nothing here is shared with anyone else or streamed through TipoffWatch.
        </p>
        <ul class="group-grid">
          {groups.map((g) => (
            <li>
              <span>{g.name}</span>
              <span class="meta">{g.count.toLocaleString('en-US')} channels</span>
            </li>
          ))}
        </ul>
      </>
    )}
  </Layout>
);

/**
 * One line, and everything that can be done to it.
 *
 * This card used to exist once, for the first list on the account, and every
 * other line got a name, a channel count and a Remove button. That was a leftover
 * from one-list-per-account: the address, the edit form, Refresh and the
 * connection cap all addressed "the reader's list" because there had only ever
 * been one. The result was that a second subscription could be added and deleted
 * and nothing else -- a typo in it meant deleting the row and typing a
 * password-bearing URL out again.
 *
 * So the card is a component and the page draws one per line. Every control on it
 * names the line it acts on, and every route behind it takes that id paired with
 * the session's own user id.
 *
 * `data-line` is what the reveal script scopes itself to; without it a Show press
 * on the second card fetched and filled the first.
 */
const LineCard = ({ line, first = false, lineCeiling, livePass }) => (
  <div class="card line-card" id={`line-${line.id}`} data-line={line.id}>
    <div class="card-head">
      <h3 class="card-title">
        {line.label || 'Your list'}
        {line.managed ? (
          <span class="league-tag channel-tag" title="Included with your pass">
            Live TV pass
          </span>
        ) : null}
        {line.fromHdtilt ? (
          <span class="league-tag channel-tag" title="Mirrored from your hdtilt library">
            hdtilt
          </span>
        ) : null}
      </h3>
      <p class="card-desc">
        {(line.channel_count ?? 0).toLocaleString('en-US')} channels
        {line.last_synced_at ? (
          <>
            {' · updated '}
            <LocalTime at={line.last_synced_at} />
          </>
        ) : null}
      </p>
    </div>
    {line.last_error ? <p class="feedback error">{line.last_error}</p> : null}

    {/* Our line, bought with a pass. No address to show -- it is ours, not
        theirs -- and the pass, not the list, is what to manage. */}
    {line.managed ? (
      <p class="muted small">
        This is your <a href="/live">Live TV pass</a>
        {livePass ? (
          <>
            , good until <LocalTime at={livePass.expires_at} />
          </>
        ) : (
          ', which has ended'
        )}
        . It plays here and in Multiview, to your own session only. It sits alongside any lines of
        your own rather than replacing them, and disappears on its own when the pass ends.
      </p>
    ) : null}

    {/*
      The address.

      Masked in the served HTML: this page is rendered per request but a credential
      in a page is a credential in a scrollback, a screenshot and a back-forward
      cache. The whole thing is one press away, from a route that answers
      `no-store` -- and it is the reader's own password, so showing it back to the
      session that supplied it discloses nothing.

      The <input> is readonly rather than plain text so that it can be selected,
      copied and revealed in place without JavaScript rewriting the layout around
      it. With JS off the Show button never appears and the masked value stands.

      Several of these on one page is exactly the objection that kept the other
      lines to a name and a count. It is answered by the masking rather than by
      hiding them: an unrevealed card shows no more of the second credential than
      it did of the first, and each Show is its own deliberate request.
    */}
    {line.managed ? null : line.unreadable ? (
      <p class="feedback error">
        This address can no longer be decrypted, so it cannot be refreshed or shown. Paste it again
        below to fix it.
      </p>
    ) : line.masked ? (
      <div class="field">
        <label class="field-label" for={`playlist-url-${line.id}`}>
          Address
        </label>
        <div class="copy-row">
          <input
            id={`playlist-url-${line.id}`}
            class="input mono"
            type="text"
            readonly
            value={line.masked}
            data-playlist-url
            spellcheck="false"
            aria-label={`Address of ${line.label || 'your list'}`}
            autocomplete="off"
          />
          <button type="button" class="ghost" hidden data-playlist-reveal>
            Show
          </button>
          <button type="button" class="ghost" data-copy={`#playlist-url-${line.id}`}>
            Copy
          </button>
        </div>
        <p class="muted small">
          Masked because it carries your provider username and password. Show reveals it. Copy
          always copies the whole address, shown or not.
        </p>
      </div>
    ) : null}

    {/*
      Editing, rather than removing and starting again.

      The address field is optional, and blank means "leave it alone" -- that is
      the whole point. Renaming a list used to require pasting a URL with a
      password in it, which meant keeping a copy of that URL somewhere outside
      here, which is the opposite of what sealing it was for.

      The name is prefilled; the address is not, because a browser that offers to
      remember a field it has seen is how a provider password ends up in a password
      manager under the wrong entry. Fill it with the Show button instead, which
      asks for it deliberately.

      The hidden id is load-bearing: without it the route treats the post as a NEW
      list, so a reader correcting a typo gets a second broken line rather than the
      correction.

      Not offered for our managed line. Its address is not theirs to change, and
      the way to stop using it is to let the pass lapse or add a line of their own
      below.
    */}
    {line.managed ? null : (
      <form method="post" action="/api/playlist" data-playlist-form>
        <input type="hidden" name="playlist_id" value={line.id} />
        <label class="field">
          <span>Playlist URL</span>
          <input
            type="url"
            name="url"
            placeholder="Leave blank to keep the current address"
            autocomplete="off"
            class="input mono"
            data-playlist-input
          />
        </label>
        <label class="field">
          <span>Name (optional)</span>
          <input
            type="text"
            name="label"
            value={line.label ?? ''}
            placeholder="My subscription"
            autocomplete="off"
            class="input"
          />
        </label>
        <button class="cta" type="submit">
          Save changes
        </button>
      </form>
    )}

    {/*
      How many streams at once, for THIS line.

      The proxy used to hold every account to one open stream, which is what a
      typical line permits and is why a second Play stopped the first. A line sold
      with two or four connections was held to one too. The provider's panel is
      asked at import and refresh; this is where the reader lowers that (or
      supplies it, for a list whose provider would not say). It can never raise the
      panel's number: two streams on a line that permits one is what gets a
      subscription suspended.

      Per line rather than per account, because that is what it always was in the
      database and never was in the form: one picker wrote its number onto every
      row, so setting four on a line that permits four also set four on the line
      that permits one -- and a provider suspends the line rather than warning
      about it.
    */}
    <div class="line-connections">
      <h4 class="card-subtitle">Streams at once</h4>
      <p class="muted small">
        {line.panel_connections === null || line.panel_connections === undefined
          ? 'Your provider did not say how many connections this line permits, so it is treated as one unless you say otherwise.'
          : `Your provider reports this line permits ${line.panel_connections} connection${
              line.panel_connections === 1 ? '' : 's'
            }${
              line.panel_active !== null && line.panel_active !== undefined
                ? ` (${line.panel_active} in use when last checked)`
                : ''
            }.`}{' '}
        Right now <a href="/multiview">Multiview</a> and “Play here” can hold{' '}
        <strong>{line.allowance}</strong> open at once
        {line.panel_status && line.panel_status.toLowerCase() !== 'active'
          ? ` — and your provider says the line is ${line.panel_status}`
          : ''}
        .
      </p>
      <form method="post" action="/api/playlist/connections">
        <input type="hidden" name="playlist_id" value={line.id} />
        <label class="field">
          <span>Allow</span>
          <select name="connections" class="input">
            <option value="" selected={line.line_connections == null}>
              Whatever my provider reports
              {line.panel_connections ? ` (${line.panel_connections})` : ' (else 1)'}
            </option>
            {Array.from({ length: lineCeiling }, (_, i) => i + 1).map((n) => (
              <option value={String(n)} selected={line.line_connections === n}>
                {n === 1 ? '1 stream at a time' : `${n} streams at once`}
                {line.panel_connections && n > line.panel_connections
                  ? ' (more than your provider allows — it will be held to theirs)'
                  : ''}
              </option>
            ))}
          </select>
        </label>
        <p class="muted small">
          Only set this above one if your subscription really allows it. A provider that sees more
          connections than it sold you suspends the line, and nothing here can undo that.
        </p>
        <button class="ghost small-btn" type="submit">
          Save
        </button>
      </form>
    </div>

    <div class="card-actions">
      {/*
        Move this line to the front.

        This button arrived as "Manage", and it was the only way to reach a second
        line's address, name and sharing switch -- because the full card rendered
        for the first list alone. Every line has a card now, so that job is gone
        and the button would be a second route to what is already on this card.

        Kept, and renamed to what the position actually still decides: which
        provider is offered first when two of them carry the same game. Not shown
        on the line that is already first, where it would do nothing.
      */}
      {first ? null : (
        <form method="post" action="/api/playlist/primary" class="inline">
          <input type="hidden" name="playlist_id" value={line.id} />
          <button class="ghost small-btn" type="submit">
            Make primary
          </button>
        </form>
      )}
      {/* Both name the line they act on. The delete route refuses a post with no
          id rather than falling back to "every list this reader has", which is
          the right default for closing an account and a catastrophic one for a
          button labelled Remove. */}
      {line.managed ? null : (
        <form method="post" action="/api/playlist/refresh" class="inline">
          <input type="hidden" name="playlist_id" value={line.id} />
          <button class="ghost small-btn" type="submit">
            Refresh
          </button>
        </form>
      )}
      {/* A managed line is removed by letting the pass lapse, not from here:
          deleting the row we provisioned would leave the pass paid for and
          nothing to play it on. */}
      {line.managed ? null : (
        <form method="post" action="/api/playlist/delete" class="inline">
          <input type="hidden" name="playlist_id" value={line.id} />
          <button class="ghost small-btn danger" type="submit">
            Remove
          </button>
        </form>
      )}
    </div>
  </div>
);

export const Settings = ({
  user,
  prefs,
  passkeys,
  // Sign in with CoinPay: { connected, email, onlyWayIn, notice, error }, or null
  // when CoinPay is not configured.
  coinpay = null,
  // Connect hdtilt: { connected, lastSynced, notice, error }, or null when off.
  hdtilt = null,
  /*
   * The line the sharing card is about: the first one the reader owns.
   *
   * Passed rather than derived here because it is a decision about WHICH list,
   * and the route already makes the matching one when it scopes the write. A view
   * that picked its own row and a query that picked another is how a reader ends
   * up opening a subscription they were not looking at.
   *
   * Null when every line is our managed one, which is not shareable at all.
   */
  shareLine = null,
  /*
   * Every line this reader has, in their order, each already carrying the masked
   * address and the allowance the handler worked out for it.
   *
   * Built in the route rather than here so the unsealed URL never becomes a prop:
   * a view that receives a credential can render it by accident, and a view that
   * receives a mask cannot. Defaulted so a caller that has not been updated still
   * renders a page rather than throwing.
   */
  lines = [],
  lineCeiling = 1,
  playlistNotice,
  playlistError,
  profileError,
  profileSaved,
  // The shared @profullstack/profile row (names, company, title, LinkedIn).
  contact = null,
  contactError = null,
  contactSaved = false,
  passwordNotice,
  passwordError,
  passwordMinLength,
  member = false,
  shareCandidates = [],
  radio = null,
  // The live TV pass behind a managed list, or null. Only read when the list is
  // ours; a list of their own has no pass to report on.
  livePass = null,
  // The "Have a code?" card's result, carried back on the redirect.
  codeNotice = null,
  codeError = null,
  // Scarce invites left, for the line pointing at /invites. Null hides it.
  invitesLeft = null,
  // The reader's key vault: { app, exists, unlocked, expiresAt, legacy }.
  vault = null,
}) => (
  <Layout title="Settings" user={user} script="/vendor-profile.js">
    <h1>Settings</h1>

    {vault ? <KeyVaultCard user={user} vault={vault} /> : null}

    <section>
      <h2>Profile</h2>
      <p class="muted small">
        Choose a handle and other people can find you at{' '}
        <code>tipoffwatch.com/u/{user.handle ?? 'yourname'}</code>, follow you and send you a
        message. Until you pick one you have no public page.
      </p>

      {profileError ? <p class="feedback error">{profileError}</p> : null}
      {profileSaved ? <p class="feedback ok">Profile saved.</p> : null}

      <form method="post" action="/api/profile">
        <label class="field">
          <span>Handle</span>
          <input
            type="text"
            name="handle"
            value={user.handle ?? ''}
            placeholder="yourname"
            pattern="[A-Za-z0-9][A-Za-z0-9_]{1,28}[A-Za-z0-9]"
            autocomplete="off"
          />
          <span class="hint">3–30 letters, numbers or underscores.</span>
        </label>
        <label class="field">
          <span>Display name</span>
          <input
            type="text"
            name="display_name"
            value={user.display_name ?? ''}
            placeholder="Optional"
            autocomplete="off"
          />
        </label>
        <label class="field">
          <span>Bio</span>
          <textarea name="bio" maxlength="500" placeholder="Optional, 500 characters">
            {user.bio ?? ''}
          </textarea>
        </label>
        <label class="check">
          <input type="checkbox" name="profile_public" checked={user.profile_public !== false} />
          <span>Let other people see my profile</span>
        </label>
        <div class="form-actions">
          <button class="cta" type="submit">
            Save profile
          </button>
          {user.handle ? (
            <a class="ghost" href={`/u/${user.handle}`}>
              View profile
            </a>
          ) : null}
        </div>
      </form>

      <h3 id="contact">Contact details</h3>
      <p class="muted small">
        Private to your account and never shown on your public profile. Sent with{' '}
        <code>{user.email}</code>.
      </p>
      {contactError ? <p class="feedback error">{contactError}</p> : null}
      {contactSaved ? <p class="feedback ok">Contact details saved.</p> : null}
      <form method="post" action="/api/settings/contact">
        {raw(
          renderProfileFields({
            fields: SIGNUP_FIELDS,
            values: contact ?? {},
            importOpenProfile: true,
          }),
        )}
        <div class="form-actions">
          <button class="cta" type="submit">
            Save contact details
          </button>
        </div>
      </form>
    </section>

    {/* A reader's own channel list. Private to this account: never shown to anyone
        else, never pooled, and never offered for sale. */}
    <section>
      <h2 id="your-list">Your channel list</h2>
      <p class="muted small">
        If you subscribe to a service that gives you an M3U playlist, add it here and we will tell
        you which of your own channels is carrying a game. It stays private to your account unless
        you choose otherwise below. VLC, Infuse and .m3u hand the channel straight to the player you
        already use and never touch our servers; “Play here” passes through us, to your session
        only.
      </p>

      {playlistError ? <p class="feedback error">{playlistError}</p> : null}
      {playlistNotice ? <p class="feedback ok">{playlistNotice}</p> : null}

      {/*
        One card per line, and every control on it names its line.

        This was one card for the first list plus a bare <li> per extra one, which
        is why a second subscription could be added and removed and nothing else.
        See LineCard.
      */}
      {lines.map((line, i) => (
        <LineCard line={line} first={i === 0} lineCeiling={lineCeiling} livePass={livePass} />
      ))}

      {/*
        Adding a provider, as opposed to editing one.

        A separate form because the two are different operations and the difference
        is destructive in one direction: the form on each card carries a
        playlist_id and edits, this one carries none and creates. Folding them
        together is what made "paste a new address" silently replace a working
        subscription under the old one-list rule.

        Always drawn, and it is now the ONLY add form. It used to be hidden until a
        list existed, because the edit form doubled as the add form when there was
        nothing to edit -- and that form has moved onto the cards, where there is
        nothing to double as.
      */}
      <form method="post" action="/api/playlist" class="card" id="add-line">
        <h3 class="card-title">{lines.length ? 'Add another line' : 'Add a list'}</h3>
        <p class="card-desc">
          {lines.length
            ? 'A second subscription is matched against games alongside your first, and each one counts its own connections. We hold up to five.'
            : 'Paste the M3U address your provider gave you and we will tell you which of your own channels is carrying a game.'}
        </p>
        <label class="field">
          <span>Playlist URL</span>
          <input
            type="url"
            name="url"
            required
            placeholder="http://provider.example/get.php?username=...&amp;type=m3u_plus"
            autocomplete="off"
            spellcheck="false"
            class="input mono"
          />
        </label>
        <label class="field">
          <span>Name it</span>
          <input type="text" name="label" placeholder="My other provider" class="input" />
        </label>
        <button class="cta" type="submit">
          {lines.length ? 'Add line' : 'Add list'}
        </button>
      </form>

      {/*
        Opening the list to everybody signed in.

        Rendered only when there IS a list, and worded so the two consequences are
        read before the button is pressed rather than discovered afterwards. Both
        are real and neither is obvious:

          - a provider line permits a small number of simultaneous connections and
            suspends the account for exceeding it, so other people watching it are
            using the owner's allowance;
          - the site therefore refuses a shared entry while that line is busy,
            rather than cutting off whoever is already watching.

        What it does NOT do is hand anybody the URL, and that is why this is
        offerable at all. Shared channels play through the proxy only; VLC, Infuse
        and .m3u stay owner-only, because each of those is the credential itself.
      */}
      {shareLine ? (
        <div class="card" id="sharing">
          <div class="card-head">
            {/* Names the line. One card for one list read as "your list" when
                there was only ever one; with several it has to say which, or a
                reader opens a subscription they did not mean to. */}
            <h3 class="card-title">Who can see {shareLine.label || 'your list'}</h3>
            <p class="card-desc">
              Whoever you choose can play from it on a page for something it carries. They never get
              the address — it carries your provider username and password, so shared channels play
              through us and the VLC, Infuse and .m3u buttons stay yours alone. Your line permits a
              fixed number of connections at a time (see “Streams at once” on its card), so somebody
              else watching is using one of yours. See <a href="/shared">whose lists are open</a>.
              {lines.filter((l) => !l.managed).length > 1
                ? ' Only this line is opened; your others stay private.'
                : ''}
            </p>
          </div>
          <form method="post" action="/api/playlist/share">
            {/* Which list is opened. Without it the UPDATE behind this form fell
                back to the reader's first line -- and, before the query was
                scoped, to every line they had including a managed pass. */}
            <input type="hidden" name="playlist_id" value={shareLine.id} />
            <label class="field">
              <span>Audience</span>
              {/*
                One control with three values rather than a toggle plus a second
                toggle. The old form posted `shared=1`, which the route still
                accepts and still reads as 'everyone' -- an unreloaded page sitting
                in somebody's browser must not quietly change what it means.
              */}
              <select name="audience">
                <option value="none" selected={shareLine.share_audience === 'none'}>
                  Nobody — keep it private
                </option>
                <option value="friends" selected={shareLine.share_audience === 'friends'}>
                  Only the people I name{member ? '' : ' (premium)'}
                </option>
                <option value="everyone" selected={shareLine.share_audience === 'everyone'}>
                  Everyone signed in
                </option>
              </select>
              {member ? null : (
                <span class="hint">
                  Naming individual people is part of <a href="/premium">premium</a>. Private and
                  everyone are free, as they have always been.
                </span>
              )}
            </label>

            <label class="field">
              <span>What to call it (optional)</span>
              <input
                type="text"
                name="label"
                maxlength="80"
                value={shareLine.shared_label ?? ''}
                placeholder="Anthony's line"
                autocomplete="off"
              />
              {/* The private label defaults to the provider's hostname, which is
                  the one thing not to publish -- it names their provider to
                  everybody on the site. */}
              <span class="hint">
                Shown instead of the name above, which is usually your provider's address.
              </span>
            </label>

            <button class="cta" type="submit">
              Save
            </button>
          </form>

          {/*
            The people picker, shown only when that is the audience.

            Candidates are mutual follows, but a follow is NOT the rule -- a name
            has to be added here before it can see anything. Somebody who followed
            back out of politeness has not agreed to be handed a credential.
          */}
          {shareLine.share_audience === 'friends' ? (
            <div class="share-grants">
              <h4>Named people</h4>
              {shareCandidates.length === 0 ? (
                <p class="empty">
                  Nobody to name yet. This lists people you follow who follow you back.
                </p>
              ) : (
                <ul class="grant-list">
                  {shareCandidates.map((p) => (
                    <li>
                      <span>{p.display_name ?? (p.handle ? `@${p.handle}` : 'Someone')}</span>
                      <form method="post" action="/api/playlist/share/grant" class="inline">
                        <input type="hidden" name="playlist_id" value={shareLine.id} />
                        <input type="hidden" name="user_id" value={p.id} />
                        <input type="hidden" name="allowed" value={p.granted ? '0' : '1'} />
                        <button class={p.granted ? 'ghost small-btn' : 'small-btn'} type="submit">
                          {p.granted ? 'Remove' : 'Add'}
                        </button>
                      </form>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : null}
        </div>
      ) : lines.length ? null : (
        /*
         * Shown when there is NO list, which is the only reason this branch
         * exists. Sharing used to render only for an account that already had
         * one, so the feature was invisible to anybody who had not got that far.
         * Reported on the sibling brand as sharing being missing from settings,
         * twice, and it was the same here.
         *
         * `lines.length ? null` is the case where every line came with a pass:
         * ours is not shareable and never will be, so promising the switch once
         * they "have added a list" would be a lie told to somebody who has one.
         *
         * No form, because there is nothing to submit yet. Saying what the
         * feature is and what it needs first is the whole job.
         */
        <div class="card">
          <div class="card-head">
            <h3 class="card-title">Share your list</h3>
            <p class="card-desc">
              Once you have added a list you can open it to everyone signed in, and this is where
              that switch appears. They never get the address — it carries your provider username
              and password, so shared channels play through us and the VLC, Infuse and .m3u buttons
              stay yours alone. Your line still permits one connection at a time, so somebody else
              watching means you are not. See <a href="/shared">whose lists are open</a>.
            </p>
          </div>
        </div>
      )}

      <p class="muted small">
        The address is stored encrypted because it usually contains your username and password. Only
        you ever see it, and removing the list deletes it. Saving the same address again keeps your
        channels and their check results — nothing is re-imported unless your provider's file has
        actually changed.
      </p>
    </section>

    {/* The radio rail, when this deployment has one. Its own section with its
        own three forms; see views/radio.jsx. */}
    {radio ? <RadioSettings {...radio} /> : null}

    <section>
      <h2>Reminders</h2>
      <form method="post" action="/api/prefs">
        <fieldset>
          <legend>When to tell you</legend>
          {[60, 30, 15, 5, 1].map((m) => (
            <label class="check">
              <input
                type="checkbox"
                name="offsets"
                value={m}
                checked={prefs.offsets_minutes.includes(m)}
              />
              {m >= 60 ? `${m / 60} hour before` : `${m} minute${m === 1 ? '' : 's'} before`}
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend>How</legend>
          {['webpush', 'email'].map((c) => (
            <label class="check">
              <input
                type="checkbox"
                name="channels"
                value={c}
                checked={prefs.channels.includes(c)}
              />
              {c === 'webpush' ? 'Web notification' : 'Email'}
            </label>
          ))}
        </fieldset>
        <button class="cta" type="submit">
          Save
        </button>
      </form>
    </section>

    <section>
      <h2>Time zone</h2>
      {/* This zone drives the whole site, not just email. It used to apply to email
          only, so someone who set PST here still saw their device's zone on every
          page and reasonably concluded the app was ignoring them. */}
      <p class="muted small">
        Every time on the site, and in emailed reminders, is shown in this zone. Leave it as
        detected and it follows your device (<span data-tz-label>your device</span>).
      </p>
      <form method="post" action="/api/timezone" class="form-row">
        <label class="field">
          {/* Not "Zone for emails" any more: this drives every time on the site,
              which is the whole point of the note above it. */}
          <span>Time zone</span>
          <select name="timezone">
            {[...new Set([user.timezone ?? 'UTC', ...COMMON_ZONES])].map((z) => (
              <option value={z} selected={z === (user.timezone ?? 'UTC')}>
                {z}
              </option>
            ))}
          </select>
        </label>
        <button class="cta" type="submit">
          Save time zone
        </button>
      </form>
    </section>

    <section>
      <h2>Passkeys</h2>
      {passkeys.length === 0 ? (
        <p class="muted">No passkeys yet. Add one to sign in without waiting for email.</p>
      ) : (
        <ul class="passkeys">
          {passkeys.map((p) => (
            <li>
              <strong>{(p.transports ?? []).join(', ') || 'Passkey'}</strong>
              <span class="muted">
                added {new Date(p.created_at).toLocaleDateString()}
                {p.last_used_at
                  ? ` · last used ${new Date(p.last_used_at).toLocaleDateString()}`
                  : ' · never used'}
              </span>
            </li>
          ))}
        </ul>
      )}
      <button type="button" id="add-passkey" class="ghost">
        Add a passkey
      </button>
      <p id="add-passkey-msg" class="feedback" hidden />
    </section>

    {coinpay ? (
      <section id="coinpay">
        <h2>CoinPay</h2>
        {coinpay.notice ? <p class="feedback ok">{coinpay.notice}</p> : null}
        {coinpay.error ? (
          <p class="feedback error" role="alert">
            {coinpay.error}
          </p>
        ) : null}
        {coinpay.connected ? (
          <>
            <p class="muted">
              Connected{coinpay.email ? ` (${coinpay.email})` : ''}. You can sign in with CoinPay.
            </p>
            {coinpay.onlyWayIn ? (
              <p class="muted small">
                CoinPay is the only way into this account, so it cannot be disconnected.
              </p>
            ) : (
              <form method="post" action="/api/v1/coinpay/disconnect">
                <button class="ghost" type="submit">
                  Disconnect CoinPay
                </button>
              </form>
            )}
          </>
        ) : (
          <>
            <p class="muted">Connect your CoinPay account to sign in with it next time.</p>
            <a
              class="ghost button"
              href={'/api/v1/coinpay/oauth/start?mode=connect&next=%2Fsettings'}
            >
              Connect CoinPay
            </a>
          </>
        )}
      </section>
    ) : null}

    {hdtilt ? (
      <section id="hdtilt">
        <h2>hdtilt</h2>
        <p class="muted small">
          Keep your playlists in your <a href="https://hdtilt.com">hdtilt</a> account and we mirror
          them here, so you add a line once instead of on every site.
        </p>
        {hdtilt.notice ? <p class="feedback ok">{hdtilt.notice}</p> : null}
        {hdtilt.error ? (
          <p class="feedback error" role="alert">
            {hdtilt.error}
          </p>
        ) : null}
        {hdtilt.connected ? (
          <>
            <p class="muted">
              Connected. Your hdtilt playlists are imported and refresh automatically.
            </p>
            <div class="row">
              <form method="post" action="/api/hdtilt/sync">
                <button class="ghost" type="submit">
                  Sync now
                </button>
              </form>
              <form method="post" action="/api/hdtilt/disconnect">
                <button class="ghost" type="submit">
                  Disconnect hdtilt
                </button>
              </form>
            </div>
          </>
        ) : (
          <a class="ghost button" href="/api/hdtilt/connect?next=%2Fsettings">
            Connect hdtilt
          </a>
        )}
      </section>
    ) : null}

    {/* A password, for the television.
        Set from here and only from here: whoever can set one already has this
        session, so this can never be how an account is first taken over. It is
        described as what it is rather than sold as an upgrade -- it is the weakest
        of the three ways in, and worth having only where the other two cannot
        work. */}
    <section>
      <h2>Password</h2>
      <p class="muted small">
        For devices that cannot open an emailed link or hold a passkey — a television, mostly. The
        link and your passkeys keep working either way, so there is no password reset here: if you
        forget it, sign in with a link and set a new one.
      </p>

      {passwordNotice ? (
        <p class="feedback ok" role="status">
          {passwordNotice}
        </p>
      ) : null}
      {passwordError ? (
        <p class="feedback error" role="status">
          {passwordError}
        </p>
      ) : null}

      <p class="muted">
        {user.password_set_at
          ? `Set ${new Date(user.password_set_at).toLocaleDateString()}.`
          : 'No password set.'}
      </p>

      <form method="post" action="/api/auth/password/set">
        <label>
          {user.password_set_at ? 'New password' : 'Password'}
          <input
            type="password"
            name="password"
            required
            minlength={passwordMinLength}
            autocomplete="new-password"
          />
        </label>
        <label>
          Again
          <input type="password" name="confirm" required autocomplete="new-password" />
        </label>
        <button class="ghost" type="submit">
          {user.password_set_at ? 'Change it' : 'Set a password'}
        </button>
      </form>

      {user.password_set_at ? (
        <form method="post" action="/api/auth/password/set" class="inline">
          <input type="hidden" name="remove" value="on" />
          <button
            class="ghost small-btn"
            type="submit"
            data-confirm="Remove your password? You will still be able to sign in with an emailed link or a passkey."
          >
            Remove it
          </button>
        </form>
      ) : null}
    </section>

    <RedeemCard next="/settings#redeem" notice={codeNotice} error={codeError} />

    {invitesLeft !== null ? (
      <section id="invites">
        <h2>Invites</h2>
        <p class="muted">
          You have {invitesLeft} invite{invitesLeft === 1 ? '' : 's'} left.{' '}
          <a href="/invites">Make one</a> for somebody you would like here.
        </p>
      </section>
    ) : null}

    <section id="webhooks">
      <h2>Webhooks</h2>
      <p class="muted">
        Have your own server told, signed, when a game you follow is about to start, starts,
        finishes, or its betting line moves. <a href="/settings/webhooks">Set up webhooks</a>
      </p>
    </section>

    <section>
      <h2>Account</h2>
      <p class="muted">{user.email}</p>
      <form method="post" action="/api/auth/logout">
        <button type="submit" class="ghost">
          Sign out
        </button>
      </form>
    </section>
  </Layout>
);

/*
 * The About page's own question headings, paired with the answers under them.
 *
 * Written out rather than derived from the JSX because the answers below carry
 * links and emphasis, and an FAQ answer is plain text. The pairing is asserted by
 * a test so an edited heading cannot leave the markup answering a question the
 * page no longer asks.
 */
export const ABOUT_FAQ = [
  [
    'Is TipoffWatch really free?',
    'Following teams, the calendar and the reminders are free and stay free. The only thing ' +
      'anyone pays for is a live stream, when someone is sharing one.',
  ],
  [
    'Where does the schedule data come from?',
    "Schedules, teams and scores come from ESPN's public JSON API, and tennis from the Live " +
      'Tennis API. We are not affiliated with either. Every response is normalised and stored ' +
      'here, so the calendar keeps working when the upstream is slow or unavailable.',
  ],
  [
    'What time zone are games shown in?',
    "All times are stored in UTC and shown in your browser's own time zone. Emailed reminders " +
      'use the zone set in your settings, since an email has no browser to ask.',
  ],
  [
    'When will I be reminded about a game?',
    'An hour before kickoff, and again a minute out -- by web notification, email, or both. ' +
      'It also works as a calendar feed if you would rather not be notified at all.',
  ],
  [
    'Is there an API?',
    'Yes. The schedule is public data, so the API at /api/v1 is open and needs no key.',
  ],
];

export const About = ({ user, stats }) => (
  <Layout
    title="About"
    user={user}
    canonical="/about"
    description="What TipoffWatch is, where the schedule data comes from, how reminders work, and why it is free."
    jsonld={[faqNode(ABOUT_FAQ)]}
  >
    <h1>About TipoffWatch</h1>
    <p>
      A calendar for people who keep missing the start of games. Follow any team or competition and
      get told an hour before kickoff, and again a minute out — by web notification, email, or both.
    </p>

    <h2>What's in the directory</h2>
    <ul class="stats">
      <li>
        <strong>{stats.sports}</strong> sports
      </li>
      <li>
        <strong>{stats.leagues}</strong> leagues
      </li>
      <li>
        <strong>{stats.teams}</strong> teams
      </li>
      <li>
        <strong>{stats.upcoming_events}</strong> upcoming fixtures
      </li>
    </ul>
    <p class="muted small">
      Fixtures last refreshed {stats.last_sync ? <LocalTime at={stats.last_sync} /> : 'not yet'}.
    </p>

    <h2>Where the data comes from</h2>
    <p>
      Schedules, teams and scores come from <strong>ESPN's public JSON API</strong> (
      <code>site.api.espn.com</code> and <code>sports.core.api.espn.com</code>). We are not
      affiliated with ESPN.
    </p>
    <p class="muted">
      Every response is normalised and stored here, so the calendar keeps working when the upstream
      is slow or unavailable — it goes stale rather than blank. Fixtures refresh every few hours and
      the league catalogue daily.
    </p>

    <h2>Times</h2>
    <p class="muted">
      All times are stored in UTC and shown in your browser's own time zone (
      <span data-tz-label>your device</span>). Emailed reminders use the zone set in{' '}
      <a href="/settings">settings</a>, since an email has no browser to ask.
    </p>

    <h2>Is TipoffWatch really free?</h2>
    <p>
      Following teams, the calendar and the reminders are free and stay free. The only thing anyone
      pays for is a live stream, when someone is sharing one.
    </p>

    <h2>Open data</h2>
    <p>
      The schedule is public data, so the <a href="/api/v1">API</a> is open and needs no key. Take
      what you need.
    </p>
  </Layout>
);

export const NotFound = ({ user }) => (
  <Layout title="Not found" user={user} noindex description="This page does not exist.">
    <h1>Not found</h1>
    <p>
      <a href="/">{brand.copy.notFound}</a>
    </p>
  </Layout>
);

/**
 * Notification self-check.
 *
 * A support page, not a feature. When the toggle fails there is nothing on the
 * page that says why -- the browser's push service can refuse or simply never
 * answer, and telling those apart otherwise means DevTools. This runs the same
 * calls the toggle makes, one at a time, and prints what each one did.
 */
export const PushCheck = ({ user }) => (
  <Layout
    title="Notification check"
    user={user}
    canonical="/push-check"
    script={assetUrl('push-check.js')}
  >
    <h1>Notification check</h1>
    <p class="muted">
      If turning notifications on did nothing, run this. It tries each step the button takes and
      says which one failed, in plain words.
    </p>

    <section class="card">
      <div class="card-head">
        <h2 class="card-title">What this does</h2>
        <p class="card-desc">
          Registers the service worker, asks for permission if it has not been given, and tries to
          subscribe — the same three things the button on your games page does.
        </p>
      </div>
      <div class="card-actions">
        <button type="button" id="run-check" class="cta">
          Run the check
        </button>
      </div>
      <p id="check-verdict" class="feedback" hidden />
      <ol id="check-steps" class="check-steps" hidden />
    </section>

    <p class="muted small">
      Nothing here is stored against your account. The result is logged so it can be looked at if
      you report the problem.
    </p>
  </Layout>
);

/**
 * The key vault card. Playlist addresses carry provider logins, so they are
 * sealed with a passphrase only the reader knows (packages/auth/src/vault.js).
 * The markup is the house card (@profullstack/sealed-secrets/vault-card) and all
 * crypto runs in vendor-vault.js (its vault-ui/auto entry) in the browser.
 */
export const KeyVaultCard = ({ user, vault }) =>
  raw(
    keyVaultCardHtml({
      app: vault.app,
      scope: 'playlists',
      userId: String(user.id),
      vault,
      intro: [
        'Your playlist addresses carry your provider login, so they are sealed with a passphrase only you know. We cannot read them, and neither could anyone who broke into our servers. Playing, refreshing and checking your lists works while the vault is unlocked; a restart on our side locks it again and your lists wait until you unlock.',
      ],
      lost: 'If you lose both your passphrase and your recovery key, the stored addresses are gone for good: nobody here can open them, and you would add your lists again.',
      scriptSrc: assetUrl('vendor-vault.js'),
    }),
  );
