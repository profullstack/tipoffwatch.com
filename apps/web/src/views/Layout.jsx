import { footerHtml } from '@profullstack/footer';
import { brand, config, dataSource, href, Word } from '@tipoff/config';
import { getContext } from 'hono/context-storage';
import { raw } from 'hono/html';
import { assetUrl } from '../lib/asset-version.js';
import { serialise, siteGraph } from '../lib/jsonld.js';
import { pitFooterHtml } from '../lib/pit-footer.js';

/**
 * @profullstack/footer: the links, copyright and Profullstack webring row every
 * fleet site ends with, rendered on the server per request (it caches its
 * template for an hour) with this response's CSP nonce on its <style>.
 */
const ProfullstackFooter = async () => {
  let nonce;
  try {
    nonce = getContext().get('styleNonce');
  } catch {
    nonce = undefined;
  }
  return raw(
    await footerHtml({
      site: `https://${brand.domain}/`,
      nonce,
      links: [
        { label: 'About', href: '/about' },
        { label: 'RSS & calendars', href: '/feeds' },
        { label: 'Public API', href: '/api/v1' },
        { label: 'Contact', href: '/contact' },
        { label: 'Privacy', href: '/privacy' },
        { label: 'Terms', href: '/terms' },
      ],
    }),
  );
};

/**
 * The pit.world network footer, last in <body>, with this response's CSP nonce
 * on its <style>. Outside a request (tests) there is no nonce and it still
 * renders; when pit.world cannot be reached it renders nothing.
 */
const PitFooter = async () => {
  let nonce;
  try {
    nonce = getContext().get('styleNonce');
  } catch {
    nonce = undefined;
  }
  return raw(await pitFooterHtml(nonce));
};

// The first offer is the fallback without JavaScript. app.js picks one per page load.
const PromoBanner = ({ id, dismissKey, href, cta, hidden, children }) => (
  <div class="promo-banner" id={id} data-promo-key={dismissKey} hidden={hidden}>
    <a class="promo-banner-link" href={href} rel="noopener sponsored" target="_blank">
      <span class="promo-banner-text">{children}</span>
      <span class="promo-banner-cta">{cta}</span>
    </a>
    <button
      type="button"
      class="promo-banner-close"
      data-promo-close
      aria-label="Dismiss this offer"
    >
      ×
    </button>
  </div>
);

/**
 * The single HTML shell. Everything renders through here, including the signed-out
 * landing page -- a second shell is how site-wide tags end up missing for exactly
 * the visitors who matter most.
 */
export const Layout = (props) => {
  /*
   * Derived once, used by the meta description, og: and twitter: alike.
   *
   * Every page but /about and /feeds fell through to brand.description, so a
   * crawl of fifty pages found fifty copies of one sentence -- which tells an
   * answer engine the pages are interchangeable, and it picks one and drops the
   * rest. Pages pass their own now; the fallback stays for the homepage, where
   * the site's description of itself is the correct description.
   */
  const description = props.description ?? brand.description;
  const ogTitle = props.title ? `${props.title} · ${brand.name}` : brand.name;

  return (
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
        <title>
          {props.title ? `${props.title} · ${brand.name}` : `${brand.name} — ${brand.tagline}`}
        </title>
        <meta name="description" content={description} />
        {/* Matches the stylesheet's ground so browser chrome and the PWA splash do
          not flash white before a dark page paints. */}
        <meta name="theme-color" content="#12161f" />
        <link rel="manifest" href="/manifest.webmanifest" />

        {/* The mark itself, as vector, for the tab. Chrome, Firefox and Edge take
          an SVG icon and draw it crisp at any density; Safari ignores it and takes
          the PNG sizes below, which `bun run icons` renders from the same file.
          Nothing links the 1024px logo.png: it is there for anyone who wants the
          mark as a bitmap, not for a 16px tab. */}
        {/* Versioned like the stylesheet: icons sit behind a week-long cache, so
          redrawing one under its own name reaches nobody who has already visited.
          A new hash is a new URL, which is the only thing a cache respects. */}
        <link rel="icon" type="image/svg+xml" sizes="any" href={assetUrl('logo.svg')} />
        <link rel="icon" type="image/png" sizes="32x32" href={assetUrl('icons/favicon-32.png')} />
        <link rel="icon" type="image/png" sizes="16x16" href={assetUrl('icons/favicon-16.png')} />
        {[180, 152, 144, 120, 76].map((s) => (
          <link
            key={s}
            rel="apple-touch-icon"
            sizes={`${s}x${s}`}
            href={assetUrl(`icons/apple-touch-icon-${s}x${s}.png`)}
          />
        ))}

        <meta name="apple-mobile-web-app-capable" content="yes" />
        <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />
        <meta name="apple-mobile-web-app-title" content={brand.name} />
        <meta name="mobile-web-app-capable" content="yes" />
        <meta name="msapplication-TileColor" content="#12161f" />
        <meta name="msapplication-config" content="/icons/browserconfig.xml" />
        <meta
          name="msapplication-TileImage"
          content={assetUrl('icons/apple-touch-icon-144x144.png')}
        />

        {/* Autodiscovery: a reader pointed at any page finds the feed without being
          told where it is. props.feedUrl narrows it to the league or team in view. */}
        <link
          rel="alternate"
          type="application/rss+xml"
          title={`${brand.name} — everything`}
          href="/feeds/all.xml"
        />
        {props.feedUrl ? (
          <link
            rel="alternate"
            type="application/rss+xml"
            title={props.feedTitle ?? 'Fixtures'}
            href={props.feedUrl}
          />
        ) : null}

        <link rel="stylesheet" href={assetUrl('styles.css')} />
        {props.canonical ? (
          <link rel="canonical" href={`${config.siteUrl}${props.canonical}`} />
        ) : null}
        {/*
        A page that should never be a search result says so, rather than relying
        on nobody linking to it. Search results and the 404 are the same page for
        everyone and carry nothing a result should point at -- and robots.txt
        cannot express "crawl this but do not index it", which is exactly what a
        search page needs.
      */}
        {props.noindex ? <meta name="robots" content="noindex, follow" /> : null}

        {/*
        Open Graph and Twitter, completed.

        og:title and og:image were here alone, so a shared link showed the site's
        name over the site's description of ITSELF no matter which page was
        shared -- and the page title was the one thing that varied. The
        description falls back the same way the meta description does, so these
        two can never disagree about what a page is.
      */}
        <meta property="og:title" content={ogTitle} />
        <meta property="og:description" content={description} />
        <meta property="og:type" content="website" />
        <meta property="og:site_name" content={brand.name} />
        {props.canonical ? (
          <meta property="og:url" content={`${config.siteUrl}${props.canonical}`} />
        ) : null}
        <meta property="og:image" content={`${config.siteUrl}/icons/icon-512x512.png`} />
        <meta name="twitter:card" content="summary" />
        <meta name="twitter:title" content={ogTitle} />
        <meta name="twitter:description" content={description} />
        <meta name="twitter:image" content={`${config.siteUrl}/icons/icon-512x512.png`} />

        {/*
        Structured data.

        The site graph goes on every page -- it is what lets an answer engine
        resolve the NAME to an entity rather than paraphrasing whatever prose it
        scraped -- and props.jsonld carries whatever the page itself is about.

        These are data blocks, not code: `type="application/ld+json"` is never
        executed, so the strict script-src in lib/security-headers.js does not
        apply to them and they need no hash. The raw write is safe because
        serialise() escapes `<` in every value -- a team name of `</script>`
        would otherwise end the element and drop the page into the document.
      */}
        {[...siteGraph(), ...(props.jsonld ?? [])].map((node) => (
          <script
            key={node['@id'] ?? node['@type']}
            type="application/ld+json"
            dangerouslySetInnerHTML={{ __html: serialise(node) }}
          />
        ))}

        {/*
        Traffic counting, when a site id is configured.

        In the head with `async`: a view should be counted even if the reader
        leaves before the document finishes, and async means it never delays
        first paint. Every page renders through this layout, which is the point --
        there is no second place to forget it.

        The id comes from configuration and has NO default. It was hardcoded
        here, and it travelled: a sibling site cloned from this repo spent its
        first day counting its own visitors against this dashboard, with a test
        pinning the value so the mistake looked deliberate.
      */}
        {config.analytics.enabled ? (
          <script
            src="https://crawlproof.com/stats.js"
            data-site={config.analytics.crawlproofSite}
            async
          />
        ) : null}
        {/* WebMCP (@profullstack/webmcp): site_info, open_page, search_site (public JSON search) and the
            search form for the AI agent in the visitor's browser. */}
        <script
          type="module"
          data-webmcp=""
          src="https://cdn.jsdelivr.net/npm/@profullstack/webmcp@0/src/embed.js"
          data-search-api="/api/v1/search?q={query}&limit={limit}"
          data-search="/search?q={query}"
          data-pages={JSON.stringify({ live: '/live', results: '/results', watch: '/watch', multiview: '/multiview', radio: '/radio', following: '/following', premium: '/premium', about: '/about' })}
        />
      </head>
      {/* Carries the zone the server has on file, so app.js can report a correction
        from any page rather than only from settings -- someone who never opens
        settings would otherwise get every reminder email stamped in UTC. */}
      {/* data-tz is the zone the visitor CHOSE, and wins over the browser's when set:
        a setting that does not change what you see is not a setting. data-known-tz
        is what the server currently has on file, so the client only reports a
        correction when it genuinely differs. */}
      <body
        data-tz={props.user?.timezone ?? null}
        data-known-tz={props.user ? (props.user.timezone ?? 'UTC') : null}
      >
        <a class="skip" href="#main">
          Skip to content
        </a>
        <PromoBanner
          id="promo-4k"
          dismissKey="promo-4kmedia-dismissed"
          href="https://ch4nnels.com/p/4kmedia"
          cta="Get it →"
        >
          Watch everything in 4K — premium IPTV from 4K Media. Use code <strong>GEORGE10</strong>
        </PromoBanner>
        <PromoBanner
          id="promo-necroiptv"
          dismissKey="promo-necroiptv-dismissed"
          href="https://ch4nnels.com/p/necroiptv"
          cta="View plans →"
          hidden
        >
          Watch live TV, sports and movies with <strong>NecroIPTV</strong>.
        </PromoBanner>
        <header class="topbar">
          {/* The mark carries the name, so the wordmark beside it was saying the
            same thing twice. alt keeps it for anyone not seeing the image.
            The vector rather than a PNG size: the stylesheet draws it at 112px,
            which on a phone is three hundred device pixels, and the 192px bitmap
            it used to load was soft there. One file, every density. */}
          <a class="brand" href="/">
            <img
              src={assetUrl('logo.svg')}
              alt={brand.name}
              width="112"
              height="112"
              class="brand-logo"
            />
          </a>

          {/*
          The search box, in the header, on every page.

          A plain GET form pointed at the page behind it. No script, no suggestion
          dropdown, no fetch on keypress: it works before app.js loads, it works
          with app.js blocked, and the browser's own history gives back the last
          thing typed for free. `type="search"` is what puts the clear button in it
          on iOS, and enterkeyhint is what makes the phone keyboard say "search".

          `props.q` puts the current query back in the box on the results page, so
          refining a search means editing what you typed rather than retyping it.
        */}
          <search class="topsearch">
            <form class="topsearch-form" method="get" action="/search" toolname="search_form" tooldescription="Search teams, games, leagues and channels and show the results page" toolautosubmit="">
              <label class="sr-only" for="topsearch-q">
                Search
              </label>
              <input
                id="topsearch-q"
                type="search"
                name="q"
                value={props.q ?? ''}
                placeholder="Search everything"
                autocomplete="off"
                enterkeyhint="search"
              />
              <button type="submit" class="ghost">
                Go
              </button>
            </form>
          </search>

          <nav>
            <a href={href.category()}>{Word.categories}</a>
            {/* Next to the catalogue rather than behind a sign-in, because a
              finished game is the one thing on this site somebody arrives looking
              for without an account: they missed it and want the score. Everything
              else in this nav is about what has not happened yet. */}
            <a href="/results">{brand.copy.resultsTitle}</a>
            {props.user ? <a href="/following">{brand.copy.mine}</a> : null}
            {/* The count rides on the user, set once in middleware, so a view stays
              a view and no render call has to remember to pass it. */}
            {props.user ? (
              <a href="/messages">
                Messages
                {props.user.unread ? (
                  <span class="unread-count">
                    {props.user.unread > 99 ? '99+' : props.user.unread}
                  </span>
                ) : null}
              </a>
            ) : null}
            {/* Your own profile, once you have a handle. Without this the page was
              reachable only by typing its URL, which is a strange way to own a
              page that other people can see. */}
            {props.user?.handle ? <a href={`/u/${props.user.handle}`}>Profile</a> : null}
            {/* Signed-in only: the page has nothing to play without a session, and
              a nav entry that leads to a sign-in wall is a wall with a sign on it. */}
            {props.user && config.radio.enabled ? <a href="/radio">Radio</a> : null}
            {/* Signed-in only, like Radio, and for the same reason: it plays the
              reader's own list and has nothing to show without one. */}
            {props.user ? <a href="/multiview">Multiview</a> : null}
            {/* Shown to everybody, member or not. A member needs it to check what
              they have earned, and somebody who is not needs to be able to find
              out what it costs -- a link that disappears once you join is a link
              nobody can use to look at their own balance. */}
            {/* Shown to everybody when passes are on sale: the price has to be
              findable before there is an account to buy it with. */}
            {config.live.enabled ? <a href="/live">Live TV</a> : null}
            <a href="/premium">{brand.copy.premiumTitle}</a>
            {props.user ? (
              <a href="/settings">Settings</a>
            ) : (
              <a class="cta" rel="nofollow" href="/login">
                Sign in
              </a>
            )}
          </nav>
        </header>

        <main id="main">{props.children}</main>

        <aside class="data-attribution muted" aria-label="Sports data attribution">
          {/* Where the rows actually came from, per brand: a credit that names the
            wrong upstream is worse than none, because a reader takes it as fact. */}
          <p>
            {brand.sources.lead}{' '}
            {brand.sources.list.map((s, i) => (
              <>
                {i > 0 ? (i === brand.sources.list.length - 1 ? ' and ' : ', ') : ''}
                <a href={s.url} rel="noopener nofollow">
                  {s.name}
                </a>
              </>
            ))}
            . {brand.sources.note}
            {brand.sources.note.includes(dataSource.name) ? null : (
              <>
                {' '}
                Data furnished by <a href={dataSource.url}>{dataSource.name}</a>.
              </>
            )}
          </p>
        </aside>
        {/* The links, copyright and webring row; the pit.world footer is last. */}
        <ProfullstackFooter />

        {/* Registers the service worker and wires the push opt-in. Everything on the
          site works without this file -- it only adds notifications. */}
        <script src={assetUrl('vendor-webauthn.js')} defer />
        <script src={assetUrl('app.js')} defer />
        {/* One page needs a script of its own; the rest must not carry it. */}
        {props.script ? <script src={props.script} defer /> : null}
        <PitFooter />
      </body>
    </html>
  );
};
