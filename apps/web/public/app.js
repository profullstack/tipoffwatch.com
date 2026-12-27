/* Progressive enhancement only. Every control on this site already works as a plain
   form; this file localises times and adds push notifications and passkeys where the
   browser has them. */

/* ----------------------------------------------------------- list filter -- */

/**
 * Filter a list of leagues or teams as you type.
 *
 * Every word must appear somewhere in the row's `data-filter` text, in any order
 * and ignoring case: "city man" keeps Manchester City, "MAN" keeps it too. The
 * box is server-rendered `hidden` and only shown here, so with JavaScript off
 * nobody sees a control that does nothing.
 */
function listFilterWords(query) {
  return String(query || '')
    .toLocaleLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

function listFilterMatches(text, words) {
  const hay = String(text || '').toLocaleLowerCase();
  return words.every((w) => hay.includes(w));
}

function initListFilters(root = document) {
  for (const box of root.querySelectorAll('[data-list-filter]')) {
    if (box.dataset.ready) continue;
    const list = document.getElementById(box.dataset.listFilter);
    const input = box.querySelector('input');
    if (!list || !input) continue;
    box.dataset.ready = '1';
    box.hidden = false;
    const empty = box.querySelector('.list-filter-empty');
    const apply = () => {
      const words = listFilterWords(input.value);
      let shown = 0;
      for (const li of list.children) {
        const ok = listFilterMatches(li.dataset.filter ?? li.textContent, words);
        li.hidden = !ok;
        if (ok) shown++;
      }
      if (empty) empty.hidden = shown > 0;
    };
    input.addEventListener('input', apply);
    // A value the browser restored on back/forward must filter too.
    if (input.value) apply();
  }
}

/* ------------------------------------------------------------ local time -- */

/**
 * Rewrite server-rendered UTC times into the viewer's own zone.
 *
 * Schedule pages are cached in Redis and served byte-identical to everyone, so the
 * server cannot bake in a per-viewer timezone. It emits UTC plus a machine-readable
 * `datetime`, and this rewrites the visible text. With JavaScript off the page still
 * shows a correct time, labelled UTC.
 */
function localiseTimes(root = document) {
  // A zone the visitor picked in settings beats the browser's. Without this the
  // setting only affected email, so someone who set PST still saw their device's
  // zone on every page and reasonably concluded the app ignored them.
  const chosen = document.body?.dataset?.tz || null;
  const zone = chosen || Intl.DateTimeFormat().resolvedOptions().timeZone;
  const inZone = chosen ? { timeZone: chosen } : {};
  const time = new Intl.DateTimeFormat(undefined, {
    hour: 'numeric',
    minute: '2-digit',
    ...inZone,
  });
  const day = new Intl.DateTimeFormat(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    ...inZone,
  });

  for (const el of root.querySelectorAll('time[data-local]')) {
    const at = new Date(el.getAttribute('datetime'));
    if (Number.isNaN(+at)) continue;
    const t = el.querySelector('[data-local-time]');
    const d = el.querySelector('[data-local-day]');
    if (t) t.textContent = time.format(at);
    if (d) d.textContent = day.format(at);
    el.title = `${at.toLocaleString(undefined, inZone)} (${zone})`;
  }

  for (const el of document.querySelectorAll('[data-tz-label]')) el.textContent = zone;

  // Two forms, because they read in different places. Prose wants the full IANA
  // name ("America/Los_Angeles"); a scoreboard wants the abbreviation people
  // actually say ("PDT"), which is short enough to sit under the time.
  const abbr = shortZone(zone, inZone);
  for (const el of root.querySelectorAll('[data-tz-abbr]')) el.textContent = abbr;
}

/** "PDT" for a zone, falling back to its IANA name where there is no short form. */
function shortZone(zone, inZone) {
  try {
    const parts = new Intl.DateTimeFormat(undefined, {
      timeZoneName: 'short',
      ...inZone,
    }).formatToParts(new Date());
    const name = parts.find((p) => p.type === 'timeZoneName')?.value;
    return name || zone;
  } catch {
    return zone;
  }
}

/**
 * Tell the server which zone we are in, once.
 *
 * Email reminders are rendered on a server with no browser, so they need a stored
 * zone or they go out in UTC and look an hour or eight wrong. Only sent when it
 * actually differs from what the server already has.
 */
async function reportTimezone() {
  const el = document.querySelector('[data-known-tz]');
  if (!el) return;
  const known = el.getAttribute('data-known-tz');

  // Auto-detect only while the account is still on the untouched default. Once a
  // zone has been set, the device must not quietly overwrite it -- that is how
  // "my timezone is set to PST" ends up displaying something else entirely.
  if (known && known !== 'UTC') return;

  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (!zone || zone === known) return;
  await fetch('/api/timezone', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ timezone: zone }),
  }).catch(() => {});
}

/* --------------------------------------------------------------- helpers -- */

const postJson = (url, body, { timeoutMs } = {}) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    // A request with no ceiling is another way for a button to sit on a message
    // forever. AbortSignal.timeout is missing on older Safari; there it just waits.
    signal: timeoutMs && AbortSignal.timeout ? AbortSignal.timeout(timeoutMs) : undefined,
  });

/** Say what happened. The passkey button used to fail in total silence. */
function say(el, message, kind = 'info') {
  if (!el) return;
  el.textContent = message;
  el.className = `feedback ${kind}`;
  el.hidden = false;
}

/* ------------------------------------------------------------------ push -- */

/**
 * The house push client (@profullstack/notifications), served by the app at a stable
 * path and imported on first use. It says why push is unavailable when it is, and
 * fetches the server's public key at runtime rather than trusting one written into
 * the page. `window` is passed as its environment explicitly, so the same calls
 * work in the tests, which run this file with stubbed globals.
 */
const loadPushClient = () => import('/vendor-notifications.js');

/**
 * Register the worker and wait for it to be *active*.
 *
 * `register()` resolves while the worker is still installing, and subscribing
 * against a registration with no active worker fails -- so on a first visit the
 * button could fail for a reason that had nothing to do with the user.
 */
async function registerSw() {
  if (!('serviceWorker' in navigator)) return null;
  try {
    await navigator.serviceWorker.register('/sw.js');
    return await navigator.serviceWorker.ready;
  } catch (err) {
    console.warn('sw registration failed', err);
    return null;
  }
}

/* How long each hangable step is given before the button says something useful.
   The prompt gets the longer one: a real person reading a permission dialog is
   slow, and cutting them off mid-decision would be its own bug. */
const PERMISSION_DEADLINE_MS = 90_000;
/** How often the browser's own permission state is re-read while the prompt is up. */
const PERMISSION_POLL_MS = 400;
const SUBSCRIBE_DEADLINE_MS = 20_000;
/** Reading back an existing subscription is local, so it gets a short one. */
const READBACK_DEADLINE_MS = 3_000;
const SAVE_DEADLINE_MS = 15_000;

/** Race a promise against a deadline, so no branch can leave the button waiting forever. */
const withDeadline = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(Object.assign(new Error('timed out'), { timedOut: true })), ms),
    ),
  ]);

/**
 * Ask for permission, and notice an answer given anywhere else.
 *
 * `Notification.requestPermission()` settles only when the page's own prompt is
 * answered. Chrome shows that prompt quietly -- a bell in the address bar -- and
 * lets the choice be made from site settings instead; answer it there and the
 * promise stays pending for the life of the page. That is the reported bug:
 * notifications allowed in the browser, button still saying it is waiting.
 *
 * So the browser's own permission state is polled alongside the prompt, and
 * whichever reports first wins. Polling rather than the Permissions API, which
 * cannot observe notifications in every browser we serve.
 */
function askPermission() {
  if (Notification.permission !== 'default') return Promise.resolve(Notification.permission);

  return new Promise((resolve) => {
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      resolve(state ?? Notification.permission);
    };

    const poll = setInterval(() => {
      if (Notification.permission !== 'default') finish(Notification.permission);
    }, PERMISSION_POLL_MS);

    // Safari long took only a callback and returned undefined; newer browsers
    // return a promise and still honour the callback.
    let request;
    try {
      request = Notification.requestPermission(finish);
    } catch (err) {
      console.warn('requestPermission threw', err);
      finish(Notification.permission);
      return;
    }
    if (request && typeof request.then === 'function') {
      request.then(finish, () => finish(Notification.permission));
    }
  });
}

/**
 * Is this Brave?
 *
 * Brave ships with Google's push service switched off, and `subscribe()` then never
 * settles rather than failing -- so the generic "unreachable" message is true but
 * useless. Brave exposes `navigator.brave.isBrave()` for exactly this kind of
 * feature-specific advice.
 */
async function isBrave() {
  try {
    return (await navigator.brave?.isBrave?.()) === true;
  } catch {
    return false;
  }
}

/**
 * Notification toggle.
 *
 * Every branch reports what happened and re-enables the button. The two awaits
 * that can hang indefinitely -- the permission prompt, and the browser's own call
 * out to its push service -- are bounded, because a control sitting on "waiting"
 * with no way forward is indistinguishable from a broken one.
 */
async function initPush() {
  const box = document.getElementById('push-optin');
  const btn = document.getElementById('enable-push');
  const label = document.getElementById('push-state');
  const msg = document.getElementById('push-msg');
  if (!box || !btn) return;

  let push;
  try {
    push = await loadPushClient();
  } catch (err) {
    console.warn('[push] client failed to load', err);
    box.hidden = false;
    if (label)
      label.textContent = 'Notifications are unavailable here. Email reminders still work.';
    btn.hidden = true;
    return;
  }

  // Blocked is handled by paint() below, which re-reads it when the tab comes back.
  const support = push.pushSupport(window);
  let unavailable = support.supported || support.reason === 'denied' ? null : support.message;
  if (!unavailable) {
    // Asked now rather than on the click, so a server with no key says so up front
    // instead of offering a button that cannot work. Cached for the click.
    unavailable = await push
      .getVapidPublicKey({ fetch })
      .then(() => null)
      .catch((err) => err?.message ?? String(err));
  }
  if (unavailable) {
    box.hidden = false;
    if (label) label.textContent = `${unavailable} Email reminders still work.`;
    btn.hidden = true;
    return;
  }

  const reg = await registerSw();
  if (!reg) {
    box.hidden = false;
    if (label)
      label.textContent = 'Notifications are unavailable here. Email reminders still work.';
    btn.hidden = true;
    return;
  }

  async function paint() {
    // Bounded: this read is what reveals the control, so a wedged push manager must
    // not be able to hide the whole thing behind a promise that never settles.
    const sub = await withDeadline(
      push.getSubscription({ env: window }),
      READBACK_DEADLINE_MS,
    ).catch(() => null);
    box.hidden = false;

    if (Notification.permission === 'denied') {
      // Nothing the page can do: only the browser's own site settings can undo it.
      if (label)
        label.textContent = 'Notifications are blocked for this site in your browser settings.';
      btn.hidden = true;
      return null;
    }

    btn.hidden = false;
    if (sub) {
      if (label)
        label.textContent = 'Notifications are on — an hour before kickoff, and a minute out.';
      btn.textContent = 'Turn off notifications';
      btn.className = 'ghost';
    } else {
      if (label)
        label.textContent = 'Get a notification an hour before kickoff, and one minute out.';
      btn.textContent = 'Turn on notifications';
      btn.className = 'cta';
    }
    return sub;
  }

  let current = await paint();

  // Coming back to the tab -- from the browser's site settings, say -- re-reads the
  // real state, so the control is never a stale snapshot of an abandoned attempt.
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden || btn.disabled) return;
    current = await paint();
  });

  /** Hand the subscription to the server, and say so if it will not take it. */
  async function save(sub) {
    say(msg, 'Saving…', 'info');
    let res;
    try {
      res = await postJson('/api/push/subscribe', sub, { timeoutMs: SAVE_DEADLINE_MS });
    } catch (err) {
      console.warn('[push] save failed', err);
      await push.unsubscribe({ env: window }).catch(() => {});
      say(msg, 'Could not reach the server. Try again in a moment.', 'error');
      return;
    }
    // A redirect means the session went away: fetch follows it and hands back a
    // perfectly fine 200 for the sign-in page, which used to read as success.
    if (res.redirected || !res.ok) {
      // Do not leave the browser subscribed to something the server never stored.
      await push.unsubscribe({ env: window }).catch(() => {});
      say(
        msg,
        res.redirected
          ? 'You have been signed out. Sign in again and turn these on.'
          : 'Could not save that. Try again in a moment.',
        'error',
      );
      return;
    }
    say(msg, 'Notifications are on.', 'ok');
  }

  btn.addEventListener('click', async () => {
    btn.disabled = true;
    try {
      if (current) {
        say(msg, 'Turning off…', 'info');
        const { endpoint } = current;
        await push.unsubscribe({ env: window });
        await postJson('/api/push/unsubscribe', { endpoint });
        say(msg, 'Notifications are off.', 'info');
        return;
      }

      if (Notification.permission === 'default') say(msg, 'Waiting for your browser…', 'info');
      let permission;
      try {
        permission = await withDeadline(askPermission(), PERMISSION_DEADLINE_MS);
      } catch (err) {
        if (!err?.timedOut) throw err;
        say(
          msg,
          'Your browser never answered. Allow notifications for this site from the icon in the address bar, then try again.',
          'error',
        );
        return;
      }
      if (permission !== 'granted') {
        say(
          msg,
          permission === 'denied'
            ? 'Your browser blocked notifications for this site.'
            : 'No answer from the browser prompt — nothing changed.',
          'error',
        );
        return;
      }

      say(msg, 'Setting up…', 'info');
      let sub;
      try {
        // Permission is already granted above, so this never prompts. It uses the key
        // fetched at startup, and replaces a subscription made with an older key.
        sub = await withDeadline(
          push.subscribe({ env: window, fetch, serviceWorkerUrl: '/sw.js' }),
          SUBSCRIBE_DEADLINE_MS,
        );
      } catch (err) {
        // The client's own errors are sentences meant for the reader.
        if (err?.name === 'PushError') {
          say(msg, err.message, 'error');
          return;
        }
        if (!err?.timedOut) throw err;
        console.warn('[push] subscribe did not finish within', SUBSCRIBE_DEADLINE_MS, 'ms');
        // It may still have completed after the deadline; take that if it did. Bounded
        // too, because a wedged push manager makes this read hang alongside subscribe.
        sub = await withDeadline(push.getSubscription({ env: window }), READBACK_DEADLINE_MS).catch(
          () => null,
        );
        if (!sub) {
          say(
            msg,
            (await isBrave())
              ? 'Brave keeps push notifications off until you turn on “Use Google services for push messaging” in brave://settings/privacy and restart Brave. Email reminders still work meanwhile.'
              : 'Your browser never finished subscribing — its push service is unreachable. Some Chromium builds ship without one, and some networks block it. Email reminders still work.',
            'error',
          );
          return;
        }
      }
      await save(sub);
    } catch (err) {
      say(msg, `Could not change that: ${err?.message ?? err}`, 'error');
    } finally {
      btn.disabled = false;
      current = await paint();
    }
  });
}

/* -------------------------------------------------------------- passkeys -- */

async function initPasskeys() {
  const { startAuthentication, startRegistration } = window.SimpleWebAuthnBrowser ?? {};

  const signin = document.getElementById('passkey-signin');
  const signinMsg = document.getElementById('passkey-signin-msg');
  if (signin) {
    if (!window.PublicKeyCredential || !startAuthentication) {
      signin.hidden = true;
    } else {
      signin.addEventListener('click', async () => {
        signin.disabled = true;
        try {
          const options = await (await postJson('/api/auth/passkey/authenticate/options')).json();
          const asseResp = await startAuthentication({ optionsJSON: options });
          const res = await postJson('/api/auth/passkey/authenticate/verify', asseResp);
          if (res.ok) {
            location.href = '/following';
            return;
          }
          const body = await res.json().catch(() => ({}));
          say(signinMsg, body.error ?? 'That passkey was not recognised.', 'error');
        } catch (err) {
          if (err?.name !== 'NotAllowedError') {
            say(signinMsg, `Could not sign in with a passkey: ${err?.message ?? err}`, 'error');
          }
        } finally {
          signin.disabled = false;
        }
      });
    }
  }

  const add = document.getElementById('add-passkey');
  const addMsg = document.getElementById('add-passkey-msg');
  if (add) {
    if (!window.PublicKeyCredential || !startRegistration) {
      add.hidden = true;
      return;
    }
    add.addEventListener('click', async () => {
      add.disabled = true;
      say(addMsg, 'Follow your browser or password manager prompt…', 'info');
      try {
        const optRes = await postJson('/api/auth/passkey/register/options');
        if (!optRes.ok) {
          say(addMsg, 'Could not start registration. Try signing in again.', 'error');
          return;
        }
        const options = await optRes.json();
        const attResp = await startRegistration({ optionsJSON: options });

        const res = await postJson('/api/auth/passkey/register/verify', attResp);
        const body = await res.json().catch(() => ({}));

        if (res.ok && body.ok) {
          // Reload so the new key appears in the list -- and say so first, because
          // the previous version reloaded silently and looked like nothing happened.
          say(addMsg, 'Passkey added.', 'ok');
          setTimeout(() => location.reload(), 600);
          return;
        }
        // The real failure this replaces: the server rejected the credential and the
        // page did nothing at all, while the password manager had already saved it.
        say(addMsg, body.error ?? 'The server rejected that passkey. Nothing was saved.', 'error');
      } catch (err) {
        if (err?.name === 'NotAllowedError') say(addMsg, 'Cancelled.', 'info');
        else if (err?.name === 'InvalidStateError')
          say(addMsg, 'That device already has a passkey for this account.', 'info');
        else say(addMsg, `Could not add a passkey: ${err?.message ?? err}`, 'error');
      } finally {
        add.disabled = false;
      }
    });
  }
}

/* --------------------------------------------------------------- confirm -- */

/**
 * `data-confirm="..."` on a submit button: ask before the form goes.
 *
 * Only for the handful of controls that destroy something a person built up over
 * time -- clearing the whole follow list -- never for an ordinary toggle, where a
 * dialog is noise and the undo is one click away.
 *
 * It listens on submit rather than click so a keyboard Enter in the form is caught
 * too, and reads the message off the submitter, because the button is what carries
 * the consequence. With script off nothing asks and the form simply posts; that is
 * the same trade every other control here makes, and the page reports afterwards
 * exactly what was removed.
 */
function initConfirmForms() {
  document.addEventListener(
    'submit',
    (event) => {
      const button = event.submitter ?? event.target?.querySelector?.('[data-confirm]');
      const message = button?.getAttribute?.('data-confirm');
      if (!message) return;
      if (!window.confirm(message)) {
        event.preventDefault();
        // Stop the follow-form handler below from acting on a submit that the
        // person just declined.
        event.stopImmediatePropagation();
      }
    },
    true,
  );
}

/* ------------------------------------------------------------------ copy -- */

/**
 * Say on the button itself what just happened, then put it back.
 *
 * The button IS the feedback here: there is no room beside a row of four small
 * controls for a message, and a toast for "Copied" is more machinery than the
 * fact deserves. `idle` remembers the real label so a second press during the
 * flash cannot leave the button permanently reading "Copied".
 */
function flashButton(btn, label) {
  btn.dataset.idle = btn.dataset.idle ?? btn.textContent;
  btn.textContent = label;
  clearTimeout(Number(btn.dataset.flashTimer) || 0);
  btn.dataset.flashTimer = String(
    setTimeout(() => {
      btn.textContent = btn.dataset.idle;
    }, 1600),
  );
}

/**
 * Put a string on the clipboard, or fail in a way the reader can finish by hand.
 *
 * navigator.clipboard is absent outside a secure context and can be refused
 * outright even inside one. The fallback puts the text into a readonly field the
 * reader can see and copy, which is the same shape as the settings page's copy
 * row -- a dead button that swallowed the address would be the worst of the
 * three outcomes.
 *
 * @returns {Promise<boolean>} whether the clipboard itself took it
 */
async function writeClipboard(text) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * Show an address that could not be copied, ready to be selected.
 *
 * Inserted after the button rather than replacing it: the button still works on
 * the next press, and a reader who reached this because the page is on http://
 * gets the URL rather than an apology.
 */
function revealAddress(btn, url) {
  let field = btn.parentElement?.querySelector('.copy-url-fallback');
  if (!field) {
    field = document.createElement('input');
    field.className = 'input copy-url-fallback';
    field.readOnly = true;
    btn.after(field);
  }
  field.value = url;
  field.focus();
  field.select?.();
}

/**
 * Copy buttons: `data-copy="<selector>"` copies that field's value.
 *
 * The field is a real readonly input, so the URL is visible and selectable with no
 * script at all; this is only the shortcut. navigator.clipboard is absent outside a
 * secure context and can be refused outright, so the fallback leaves the text
 * selected -- one keystroke from copied rather than a dead button.
 */
function initCopyButtons() {
  // Clicking into the field selects the whole URL: nobody wants to drag-select a
  // token by hand, and a partial copy produces a calendar that never loads.
  document.addEventListener('focusin', (event) => {
    if (event.target?.closest?.('.copy-row')) event.target.select?.();
  });

  document.addEventListener('click', async (event) => {
    const btn = event.target?.closest?.('[data-copy]');
    if (!btn) return;
    const field = document.querySelector(btn.getAttribute('data-copy'));
    if (!field) return;

    let text = field.value ?? field.textContent;

    // Never the mask. The playlist field shows the address with the credential
    // dotted out until Show is pressed, and Copy used to take whatever was on
    // screen -- so a list copied without pressing Show first was a row of bullets
    // pasted into another player, which 404s everywhere. A copy is a request for
    // the real thing, and it asks the server for it the same way Show does.
    if (field.hasAttribute('data-playlist-url')) {
      btn.disabled = true;
      try {
        const real = await fetchPlaylistAddress(field.closest('[data-line]'));
        if (!real) {
          flashButton(btn, 'Failed');
          return;
        }
        text = real;
      } finally {
        btn.disabled = false;
      }
    }

    field.focus?.();
    field.select?.();
    flashButton(btn, (await writeClipboard(text)) ? 'Copied' : 'Press Ctrl-C');
  });
}

/* -------------------------------------------------------------- copy url -- */

/**
 * Copy a stream address: `data-copy-url="<url>"`.
 *
 * The sibling of the buttons above, for the places where there is no field to
 * copy FROM. A channel row already carries its address in the VLC link beside
 * this button, and the news channel page carries a public playlist route, so
 * neither has anything worth rendering into a visible input -- the address is
 * long, ugly, and wanted in a clipboard rather than on the screen.
 *
 * A site path is made absolute here rather than in the view. Only the browser
 * knows which of the sibling brands it is on, and a player handed "/watch/1/…"
 * has nowhere to send it.
 */
function initCopyUrlButtons() {
  document.addEventListener('click', async (event) => {
    const btn = event.target?.closest?.('[data-copy-url]');
    if (!btn) return;
    const raw = btn.getAttribute('data-copy-url');
    if (!raw) return;

    let url = raw;
    try {
      url = new URL(raw, window.location.href).toString();
    } catch {
      // Not a URL this browser can resolve. Hand over what the page said rather
      // than nothing: a player may well understand a form URL() does not.
    }

    if (await writeClipboard(url)) flashButton(btn, 'Copied');
    else {
      flashButton(btn, 'Copy it here');
      revealAddress(btn, url);
    }
  });
}

/* -------------------------------------------------------- playlist source -- */

/**
 * Show me the address I gave you.
 *
 * The settings page renders the playlist URL masked, because a credential printed
 * into a page is a credential in a screenshot and a back-forward cache. The whole
 * value lives behind `/api/playlist/source`, which is JSON, `no-store`, and keyed
 * on the session's own row -- so this is a deliberate request rather than
 * something a page view leaks.
 *
 * The button is `hidden` in the markup and unhidden here. Without script there is
 * nothing to press and the masked value stands, which is the honest state: the
 * reveal cannot work without a fetch.
 *
 * Revealing also fills the edit form's URL field, because the two things somebody
 * does after looking at an address are copy it and change it, and re-typing a
 * password-bearing URL to change the host is exactly the chore this replaces.
 */
function initPlaylistReveal(root = document) {
  for (const btn of root.querySelectorAll?.('[data-playlist-reveal]') ?? []) {
    btn.hidden = false;
  }
}

/**
 * The whole address of one list, from the server.
 *
 * Asked by card, because with several lists a bare request answered with the
 * first line's address whichever card was pressed. Shared by Show and Copy so
 * they cannot disagree about which list, or about the answer. Empty when the
 * server would not say.
 *
 * @param {Element | null} card the `[data-line]` card, or null for the only list
 * @returns {Promise<string>}
 */
async function fetchPlaylistAddress(card) {
  const id = card?.dataset?.line;
  try {
    const res = await fetch(
      id ? `/api/playlist/source?playlist_id=${encodeURIComponent(id)}` : '/api/playlist/source',
      { headers: { accept: 'application/json' }, cache: 'no-store' },
    );
    const data = await res.json().catch(() => ({}));
    return res.ok && typeof data.url === 'string' ? data.url : '';
  } catch {
    return '';
  }
}

document.addEventListener('click', async (event) => {
  const btn = event.target?.closest?.('[data-playlist-reveal]');
  if (!btn) return;

  /*
   * The card this button is in, not the first one on the page.
   *
   * With one list per account a bare document query was the same thing. With
   * several it meant every Show button revealed the first line's address into the
   * first line's field, whichever card was pressed -- so the second subscription
   * looked like a copy of the first. The card carries its own id, and the fetch
   * asks for that line.
   */
  const card = btn.closest('[data-line]');
  const scope = card ?? document;
  const field = scope.querySelector('[data-playlist-url]');
  if (!field) return;

  // Second press hides it again, and puts back the mask the server sent rather
  // than a mask computed here -- there is only one place that decides how much of
  // a password is safe to show.
  if (btn.dataset.shown === '1') {
    field.value = btn.dataset.masked ?? field.value;
    btn.dataset.shown = '0';
    btn.textContent = 'Show';
    return;
  }

  btn.disabled = true;
  try {
    const url = await fetchPlaylistAddress(card);
    if (!url) {
      btn.textContent = 'Failed';
      return;
    }
    btn.dataset.masked = field.value;
    field.value = url;
    field.select?.();
    btn.dataset.shown = '1';
    btn.textContent = 'Hide';

    // Fill the edit form too, so changing one character of the host does not mean
    // typing the credential out again.
    const input = scope.querySelector('[data-playlist-input]');
    if (input && !input.value) input.value = url;
  } finally {
    btn.disabled = false;
  }
});

/* ------------------------------------------------------------------ ajax -- */

/**
 * Follow / unfollow without a round trip.
 *
 * The markup stays a real <form> that posts and redirects, so the site works with
 * JavaScript off and for anything that does not run it. This intercepts the submit
 * and does the same request in the background, then flips the button in place.
 *
 * The button is updated optimistically and reverted if the request fails, because
 * the honest alternative -- a spinner on a 60ms request -- is slower to read than
 * the state change itself.
 */
function initFollowForms() {
  document.addEventListener('submit', async (event) => {
    const form = event.target;
    if (!(form instanceof HTMLFormElement)) return;
    const action = form.getAttribute('action') ?? '';
    if (action !== '/api/follow' && action !== '/api/unfollow') return;

    event.preventDefault();
    const button = form.querySelector('button');
    const following = action === '/api/unfollow';
    const chip = form.closest('.chip');
    const label = button?.getAttribute('data-label') ?? '';
    const who = label ? ` ${label}` : '';

    form.setAttribute('data-pending', '');
    try {
      const res = await fetch(action, {
        method: 'POST',
        headers: { accept: 'application/json' },
        body: new FormData(form),
      });
      if (!res.ok) throw new Error(String(res.status));

      // A chip only exists to be removed; everything else toggles.
      if (chip) {
        chip.remove();
        return;
      }
      form.setAttribute('action', following ? '/api/follow' : '/api/unfollow');
      if (button) {
        // The name belongs in both states, not just the unfollowed one: two of these
        // sit side by side on an event page and "Following" alone does not say who.
        button.textContent = following ? `☆ Follow${who}` : `★ Following${who}`;
        button.classList.toggle('following', !following);
        button.classList.toggle('cta', false);
        button.classList.toggle('ghost', true);
      }
    } catch {
      // Put it back rather than leaving a button claiming something untrue.
      if (button) button.textContent = following ? `★ Following${who}` : `☆ Follow${who}`;
    } finally {
      form.removeAttribute('data-pending');
    }
  });
}

/**
 * Same-origin navigation without a full document load.
 *
 * Fetches the next page, swaps <main> and the title, and pushes history. Anything
 * this cannot handle -- a modified click, a different origin, a download, a form
 * post -- is left to the browser, which is the correct behaviour rather than a
 * fallback.
 */
function initNavigation() {
  if (!window.history?.pushState) return;

  const main = () => document.querySelector('main');
  let token = 0;

  async function go(url, { push = true } = {}) {
    const mine = ++token;
    document.body.setAttribute('data-loading', '');
    try {
      const res = await fetch(url, { headers: { 'x-requested-with': 'navigation' } });
      if (!res.ok) throw new Error(String(res.status));
      const html = await res.text();
      // A newer click already started; discard this one rather than racing it onto
      // the page out of order.
      if (mine !== token) return;

      const doc = new DOMParser().parseFromString(html, 'text/html');
      const next = doc.querySelector('main');
      if (!next || !main()) {
        location.href = url;
        return;
      }
      // Before the swap: the player lives inside <main>, and removing its <video>
      // from the document does not stop it pulling the stream.
      window.__tipoffStopPlayer?.();
      window.__tipoffStopPlayer = null;
      main().replaceWith(next);
      document.title = doc.title;
      if (push) history.pushState({}, '', url);
      window.scrollTo(0, 0);
      localiseTimes();
      initListFilters();
      initMarketTabs();
      initOwnChannelActions();
      initInlinePlayer();
      initMultiviewFeature();
      initRadio();
      initPush();
      initPasskeys();
      initPlaylistReveal();
    } catch {
      location.href = url;
    } finally {
      if (mine === token) document.body.removeAttribute('data-loading');
    }
  }

  document.addEventListener('click', (event) => {
    if (event.defaultPrevented || event.button !== 0) return;
    if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const link = event.target.closest?.('a');
    if (!link) return;
    const href = link.getAttribute('href');
    if (!href || href.startsWith('#')) return;
    if (link.target || link.hasAttribute('download') || link.hasAttribute('data-no-ajax')) return;

    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin) return;
    // The API and static assets are not pages; let the browser have them.
    if (url.pathname.startsWith('/api/') || /\.[a-z0-9]+$/i.test(url.pathname)) return;

    event.preventDefault();
    go(url.pathname + url.search);
  });

  window.addEventListener('popstate', () =>
    go(location.pathname + location.search, { push: false }),
  );
}

localiseTimes();
initListFilters();
reportTimezone();
initMarketTabs();
initOwnChannelActions();
initInlinePlayer();
initMultiviewFeature();
initRadio();
initPush();
initPasskeys();
// Before initFollowForms: it must be able to cancel a submit that handler would
// otherwise have already sent.
initConfirmForms();
initFollowForms();
initCopyButtons();
initCopyUrlButtons();
// Delegated at the document, so it is armed once and covers every tile the grid
// stamps out later. initMultiviewFeature runs again per navigation; this must not.
initMultiviewCopy();
initPlaylistReveal();
initNavigation();

/* -------------------------------------------------------- where to watch -- */

/**
 * The reader's country, as the name TheSportsDB would use for it.
 *
 * `navigator.language` carries a region subtag ("en-AU") far more often than any
 * other signal a static page has, and Intl turns that code into the same English
 * display name the listings are stored under -- "AU" becomes "Australia", "GB"
 * becomes "United Kingdom". That is why there is no country lookup table here:
 * maintaining one would mean shipping a second copy of ICU and getting it wrong.
 *
 * Returns null when the locale carries no region ("en", "fr"), which is common and
 * simply means we do not know -- the caller falls back to the widest market rather
 * than guessing.
 */
function readerCountry() {
  const tags = [navigator.language, ...(navigator.languages || [])].filter(Boolean);
  for (const tag of tags) {
    let region = null;
    try {
      region = new Intl.Locale(tag).region;
    } catch {
      region = tag.split('-')[1] || null;
    }
    if (!region) continue;
    try {
      const name = new Intl.DisplayNames(['en'], { type: 'region' }).of(region);
      if (name && name !== region) return name;
    } catch {
      /* No Intl.DisplayNames: fall through and let the caller use the default. */
    }
  }
  return null;
}

/**
 * Turn the full "where to watch" list into a tab strip.
 *
 * The server renders every market because it cannot know who is reading -- event
 * pages are cached and served byte-identical, the same constraint that makes
 * kickoff times UTC on the wire. This collapses the list once the browser can say
 * which country to open on, and does nothing at all if there is one market or the
 * markup is absent.
 */
function initMarketTabs(root = document) {
  for (const section of root.querySelectorAll('[data-markets]')) {
    if (section.dataset.tabbed) continue;
    const items = [...section.querySelectorAll('.market')];
    if (items.length < 2) continue;

    const mine = readerCountry();
    // The server already ordered these widest-first, so index 0 is the sensible
    // answer for a reader whose own country is not carried.
    let active = items.findIndex((li) => li.dataset.country === mine);
    if (active < 0) active = 0;

    const tabs = document.createElement('div');
    tabs.className = 'market-tabs';
    tabs.setAttribute('role', 'tablist');

    const select = (i) => {
      items.forEach((li, n) => {
        li.hidden = n !== i;
      });
      [...tabs.children].forEach((b, n) => {
        b.setAttribute('aria-selected', String(n === i));
        // Only the selected tab is in the tab order; arrow keys move between them,
        // which is what a tablist is supposed to do.
        b.tabIndex = n === i ? 0 : -1;
      });
    };

    items.forEach((li, i) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'market-tab';
      b.setAttribute('role', 'tab');
      b.textContent = li.dataset.country;
      b.addEventListener('click', () => select(i));
      b.addEventListener('keydown', (e) => {
        const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
        if (!step) return;
        e.preventDefault();
        const next = (i + step + items.length) % items.length;
        select(next);
        tabs.children[next].focus();
      });
      tabs.appendChild(b);
    });

    section.querySelector('.market-list').before(tabs);
    section.classList.add('is-tabbed');
    section.dataset.tabbed = '1';
    select(active);
  }
}

/* --------------------------------------------------- your own channels -- */

/**
 * Offer each device the hand-off that works on it, and only that one.
 *
 * There are two ways off this page and into a real player, and they are exact
 * opposites: a .m3u file, and a deep link into a player app. Neither works
 * everywhere, and the page ships both because the markup is identical for every
 * device -- so one of them is removed here, once it is known which device this is.
 *
 * The .m3u hand-off is right on a desktop, where the file opens in whatever
 * player is registered. On iOS it is a trap with two endings, and both were hit
 * before this existed: Safari either offers to download the playlist, or follows
 * it to the stream and offers to download a .ts instead. Neither plays. These
 * providers serve MPEG-2 Transport Stream and Safari has no demuxer for it, which
 * is a missing codec rather than a missing hint -- no header changes it.
 *
 * The deep links are the mirror image, and that was missed for a while. Both are
 * `x-callback-url` schemes, which VLC and Infuse register on iOS and Android and
 * which have no meaning on a desktop: the desktop app opens, is handed the whole
 * `vlc-x-callback://...` string as its MRL, and fails to open it. So the button
 * appeared to do something and then produced a player error, while the .m3u next
 * to it worked -- which is exactly what was reported.
 *
 * Done here rather than by sniffing the User-Agent server-side: the markup stays
 * the same for everyone, and a laptop with a touchscreen keeps the download it can
 * actually use.
 */
function initOwnChannelActions(root = document) {
  // Pointer, not screen width. A touchscreen laptop still has a filesystem and a
  // registered handler; a phone has neither.
  const phone = window.matchMedia?.('(hover: none) and (pointer: coarse)')?.matches;

  for (const actions of root.querySelectorAll('.own-channel-actions')) {
    if (actions.dataset.mobile) continue;
    actions.dataset.mobile = '1';

    if (!phone) {
      /*
       * A desktop keeps the file and loses the deep links.
       *
       * Not rewritten to some desktop equivalent, because there is no reliable
       * one: `vlc://` is registered on some platforms and not others, and what it
       * does with a URL after the scheme differs between them. The .m3u beside
       * these opens VLC and plays, which is the thing the buttons were for.
       */
      for (const a of actions.querySelectorAll('a[href^="vlc-x-callback:"], a[href^="infuse:"]')) {
        a.remove();
      }
      continue;
    }

    for (const a of actions.querySelectorAll('a[href*="playlist.m3u"]')) a.remove();

    // A deep link to an app that is not installed does nothing at all: iOS
    // ignores an unregistered scheme silently, which reads exactly like a broken
    // button. Say where to get one, once per list.
    const section = actions.closest('.own-line');
    if (section && !section.querySelector('.player-hint')) {
      const hint = document.createElement('p');
      hint.className = 'muted small player-hint';
      hint.textContent = 'These open in a player that can handle these streams. ';
      const link = document.createElement('a');
      link.href = 'https://www.videolan.org/vlc/download-ios.html';
      link.rel = 'noopener';
      link.textContent = 'Get VLC';
      hint.append(link, ' if nothing happens when you tap.');
      section.append(hint);
    }
  }
}

/* ------------------------------------------------------------ in-page player -- */

/**
 * Playing a channel in the page, for the screens that have nowhere else to play it.
 *
 * The VLC and Infuse buttons assume a device with apps on it. A Fire TV, an
 * Android TV box or a locked-down desktop has a browser and nothing else, and
 * "install VLC" is not an answer on a television. This is that answer.
 *
 * It is strictly an addition. The deep links stay exactly where they were, the
 * button ships disabled, and it is enabled only after the browser has been asked
 * whether it can do the job -- so the failure mode of every check below is the
 * page exactly as it was before this existed.
 */

/**
 * The two pieces of state this needs, on `window` rather than in module scope.
 *
 * Not a stylistic choice. This section sits below the block that calls
 * initInlinePlayer() at boot, and a `let` at the bottom of the file is in its
 * temporal dead zone when that call runs -- so the first reader with a channel
 * list would get a ReferenceError instead of a player. Function declarations
 * hoist and bindings do not, which is why every other late section here gets away
 * with holding no state at all. `window.__tipoffPlayer` is already the handoff
 * between the two files, so this stays beside it.
 *
 * `__tipoffPlayerLoading` is the in-flight bundle fetch: two presses must not
 * pull a quarter of a megabyte twice.
 *
 * `__tipoffStopPlayer` is how anything else stops playback, and the navigation
 * handler is what needs it: it replaces <main> wholesale, and a player whose
 * <video> has been removed from the document does not stop -- it keeps pulling
 * the stream, holding the one connection the reader's line allows, until the tab
 * closes. The symptom is the next channel refusing to start with "you are already
 * watching", on a page showing no player at all.
 */

function loadPlayerBundle(src) {
  if (window.__tipoffPlayer) return Promise.resolve(window.__tipoffPlayer);
  if (window.__tipoffPlayerLoading) return window.__tipoffPlayerLoading;
  window.__tipoffPlayerLoading = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = src;
    el.onload = () =>
      window.__tipoffPlayer ? resolve(window.__tipoffPlayer) : reject(new Error('no player'));
    el.onerror = () => {
      // Cleared, so a reader on a flaky connection can press again rather than
      // being left holding a promise that will never settle.
      window.__tipoffPlayerLoading = null;
      reject(new Error('could not load the player'));
    };
    document.head.append(el);
  });
  return window.__tipoffPlayerLoading;
}

/**
 * Can this browser transmux at all?
 *
 * Asked WITHOUT loading the bundle, which is the whole point of asking here: an
 * iPhone would otherwise download 270KB of demuxer to be told it cannot use it.
 * MediaSource with an H.264/AAC fragment is precisely what the library needs, so
 * a yes here and a yes from the library agree in practice -- and the library is
 * asked again anyway before anything is attached.
 */
function canTransmux() {
  try {
    return Boolean(
      window.MediaSource?.isTypeSupported?.('video/mp4; codecs="avc1.42E01E,mp4a.40.2"'),
    );
  } catch {
    return false;
  }
}

/**
 * Ask the provider whether each listed channel is actually streaming.
 *
 * A provider playlist is mostly aspirational: the slot exists, the title matches
 * the fixture, and a large share of them answer with an HTML error page rather
 * than video. Offering those and letting the reader find out by pressing Play is
 * how "Your provider did not send a stream for that channel" became a routine
 * outcome of using the feature as intended -- the .m3u route has probed since it
 * was written, and the page had no way to.
 *
 * Sequential, one row at a time, and that is not a detail. These are one
 * subscriber's own connections on a line that usually permits exactly one, so
 * five checks at once is how an account gets flagged. A row clears the moment its
 * own answer arrives rather than when the slowest of five has timed out.
 *
 * Rows that fail are removed outright. Greying one out leaves the reader deciding
 * whether to try it anyway, and the answer is no.
 *
 * @param section  the .own-line section
 * @param onLive   called with each row that came back streaming
 * @param signal   aborts the sweep -- pressing Play must not leave a probe
 *                 competing with the stream it just started
 */
async function checkOwnChannels(section, onLive, signal) {
  const rows = [...section.querySelectorAll('li[data-check]')];
  if (rows.length === 0) return;

  // Already confirmed by the server, within the ten minutes a verdict is worth
  // trusting. Reopening a page must not re-probe a line that counts connections.
  for (const li of rows.filter((li) => li.dataset.verified)) onLive(li);

  const pending = rows.filter((li) => !li.dataset.verified);
  if (pending.length === 0) return;

  for (const li of pending) li.classList.add('checking');
  const say = (li, text) => {
    const slot = li.querySelector('.own-channel-state');
    if (slot) slot.textContent = text;
  };
  for (const li of pending) say(li, 'checking…');

  let dropped = 0;
  for (const li of pending) {
    if (signal?.aborted) {
      for (const rest of pending.slice(pending.indexOf(li))) {
        rest.classList.remove('checking');
        say(rest, '');
      }
      return;
    }

    let verdict;
    try {
      const res = await fetch(li.dataset.check, {
        headers: { accept: 'application/json' },
        signal,
      });
      verdict = await res.json();
    } catch {
      /*
       * An abort is not a verdict.
       *
       * The reader pressed Play, and this row is simply unchecked -- it must not
       * be enabled on the strength of a check that never finished, and it must
       * not be left saying "checking" with nothing checking it. The sweep is
       * restarted when playback stops, and the row gets its answer then.
       */
      if (signal?.aborted) {
        for (const rest of pending.slice(pending.indexOf(li))) {
          rest.classList.remove('checking');
          say(rest, '');
        }
        return;
      }

      // A genuine network failure here says nothing about the channel, so the row
      // is left usable rather than removed. Better an unchecked row than one
      // wrongly deleted because our own connection dropped.
      li.classList.remove('checking');
      say(li, '');
      onLive(li);
      continue;
    }

    /*
     * The line is busy: this account is watching something, here or in another
     * tab. The check cannot run without becoming a second connection on a line
     * that permits one, so it does not run.
     *
     * The remaining rows are left usable rather than disabled. Nothing has
     * vouched for them -- pressing one is exactly the gamble it was before any of
     * this -- but a row that can never be re-enabled from this tab is worse: the
     * sweep restarts when playback stops HERE, and a stream stopped in another
     * tab would never reach it.
     */
    if (verdict?.skipped) {
      for (const rest of pending.slice(pending.indexOf(li))) {
        rest.classList.remove('checking');
        say(rest, '');
        onLive(rest);
      }
      return;
    }

    li.classList.remove('checking');
    if (verdict?.live) {
      li.dataset.verified = '1';
      say(li, '');
      onLive(li);
      continue;
    }

    // Named, not silent. "returned a web page, not a stream" tells you the slot is
    // empty; "timed out" tells you it is not. The row goes, and the note goes with
    // it into the summary rather than being lost.
    dropped += 1;
    li.remove();
  }

  if (dropped === 0) return;

  // Every list that lost all its rows goes with them. There are two -- the
  // fixture's channels and the competition's -- and an emptied <ul> left behind
  // is a bordered gap where a list used to be.
  for (const ul of section.querySelectorAll('ul.own-channels')) {
    if (!ul.querySelector('li')) ul.remove();
  }

  const left = section.querySelectorAll('li[data-check]').length;
  const note = document.createElement('p');
  note.className = 'muted small channels-dropped';
  note.textContent = left
    ? `${dropped} ${dropped === 1 ? 'channel is' : 'channels are'} not streaming right now, so ${dropped === 1 ? 'it was' : 'they were'} removed.`
    : 'None of your matching channels are streaming right now. Your provider lists them, but the slots are empty.';
  section.querySelector('.channels-dropped')?.remove();
  section.appendChild(note);
}

/**
 * There can be two player sections on a page, not one.
 *
 * The reader's own matched channels are one; the broadcaster listings, once the
 * ones on their line are playable, are the other. querySelector took the first
 * and left the second inert -- which showed as a Play button under a country tab
 * that never enabled, because nothing ever swept those rows.
 *
 * Each section gets its own state: its own sweep, its own generation counter, its
 * own teardown. Stopping is global -- `__tipoffStopPlayer` chains across them,
 * because the line permits one connection and two <video> elements pulling at
 * once is exactly what the ceiling exists to prevent.
 */
/**
 * Fill the screen, because that is what pressing Play on a match means.
 *
 * The <video> itself, NOT the .player-stage wrapper around it, and that
 * distinction is the whole of this function.
 *
 * Fullscreening the stage looks equivalent -- the stage holds nothing but the
 * video -- but it breaks the control bar's own minimise button. That button is
 * a toggle on the VIDEO's fullscreen state: with the stage as the fullscreen
 * element the video does not consider itself fullscreen, so the button offers
 * to enter rather than to leave, and pressing it appears to do nothing. Escape
 * still worked, because Escape exits whatever is fullscreen regardless, which
 * is exactly the shape of "the minimise button does nothing, I have to hit
 * Esc".
 *
 * The stage is also actively the wrong box to blow up: `.player-stage` carries
 * `aspect-ratio: 16 / 9` and `overflow: hidden` so the page does not jump
 * before the first frame, and neither of those is something you want fighting a
 * fullscreen element for the shape of the screen. The video letterboxes itself
 * with `object-fit: contain` and needs no help.
 *
 * Every part of this is allowed to fail without consequence. Fullscreen needs
 * transient activation, and by the time we get here the player bundle may have
 * been fetched over a slow link and spent it -- so the request is rejected and
 * the reader simply watches in the page, which is what used to happen anyway.
 * A rejection is a Promise rejection in modern browsers and a synchronous throw
 * in older ones, hence both guards.
 *
 * `webkitEnterFullscreen` is the iOS spelling and exists only on a media
 * element. iPhone Safari has no Media Source Extensions so it never reaches
 * this player, but an iPad that does should not be the one device where the
 * button quietly does nothing.
 */
function goFullscreen(video) {
  try {
    const request = video.requestFullscreen ?? video.webkitRequestFullscreen;
    if (request) {
      request.call(video)?.catch?.(() => {});
      return;
    }
    video.webkitEnterFullscreen?.();
  } catch {
    // Denied, unsupported, or no longer in a gesture. The stream plays in the
    // page regardless, so there is nothing to tell the reader about.
  }
}

function initInlinePlayer(root = document) {
  const sections = [...root.querySelectorAll('[data-player-src]')].filter(
    (el) => !el.dataset.player,
  );
  if (sections.length === 0) return;

  /*
   * The chain starts empty for each fresh set of sections.
   *
   * A client-side navigation replaces <main> wholesale and calls this again, so
   * without the reset the chain would accumulate a teardown per section per
   * navigation, each holding a reference to a section long gone from the
   * document. The navigation handler runs the old chain before the swap, so
   * there is nothing live to lose.
   */
  window.__tipoffStopPlayer = null;
  for (const section of sections) initPlayerSection(section);
}

function initPlayerSection(section) {
  if (!section || section.dataset.player) return;
  section.dataset.player = '1';

  const buttons = [...section.querySelectorAll('button[data-play]')];

  /*
   * The sweep aborts when a stream starts.
   *
   * A probe is a connection like any other, and the line permits one. Pressing
   * Play while the sweep is still walking the list would put a background check
   * alongside the reader's own match -- which, now that a new claim evicts the
   * old, is not merely rude but would take their match off them.
   */
  let sweep = new AbortController();

  /*
   * A browser that cannot play these loses the button rather than keeping a dead
   * one.
   *
   * iPhone Safari is the case: no Media Source Extensions, so there is nothing to
   * push fragments into, and no header or container that changes it. It already
   * has the right answer on the page -- VLC, which demuxes TS natively -- and a
   * "Play here" that silently failed would pull people away from the button that
   * works.
   *
   * The check sweep still runs there. VLC and .m3u are handed the same channels,
   * and a dead slot is just as dead in VLC.
   */
  if (!canTransmux() || buttons.length === 0) {
    for (const b of buttons) b.remove();
    checkOwnChannels(section, () => {}, sweep.signal);
    return;
  }

  const src = section.dataset.playerSrc;
  let stop = null;
  let stage = null;
  // The address of whatever is playing, under the picture. Torn down with the
  // stage, because it names the channel that stage is carrying and nothing else.
  let copyBar = null;

  /*
   * Which press is the live one.
   *
   * Starting a player is not instant -- the bundle has to arrive on the first
   * press -- and a second press during that wait used to run the whole handler a
   * second time. Both then reached `stop = player.attach(...)`, the later one
   * overwrote the earlier handle, and the earlier player kept running with
   * nothing left that could destroy it: two <video> elements, two connections on
   * a line that permits one, and a stray one that only a reload could stop.
   *
   * A press that is no longer the newest abandons itself rather than racing.
   */
  let generation = 0;

  /** One at a time, because the reader's line allows one. */
  const teardown = () => {
    if (stop) stop();
    stop = null;
    stage?.remove();
    stage = null;
    copyBar?.remove();
    copyBar = null;
  };
  // Chained, not assigned. With two sections the second would otherwise replace
  // the first's handle, and a navigation would tear down one player while the
  // other kept pulling the stream.
  const previousStop = window.__tipoffStopPlayer;
  window.__tipoffStopPlayer = () => {
    previousStop?.();
    teardown();
  };

  const fail = (message) => {
    teardown();
    for (const b of buttons) {
      b.dataset.playing = '';
      b.textContent = 'Play here';
      // Only rows the provider has confirmed. Re-enabling everything after an
      // error would quietly undo the check and put the unverified ones back.
      b.disabled = !b.closest('li')?.dataset.verified;
    }
    section.querySelector('.player-error')?.remove();
    const p = document.createElement('p');
    p.className = 'feedback error player-error';
    p.textContent = message;
    section.prepend(p);
    // Nothing is playing after a failure, so the line is free and the rows the
    // sweep abandoned when Play was pressed can be finished off.
    startSweep();
  };

  /*
   * Something is being worked through, and the reader should not have to guess.
   *
   * Distinct from fail() in the two ways that matter: nothing is torn down, and
   * the buttons keep saying Stop, because the channel they pressed is still the
   * channel they are going to get. The player calls this while it rebuilds itself
   * around a stream that changed shape or a connection that dropped -- roughly ten
   * seconds during which a frozen picture with no message reads as a dead page.
   *
   * Same element and same class as fail() on purpose, so a notice and an error can
   * never stack up two paragraphs deep; whichever came last is the true one.
   */
  const notice = (message) => {
    section.querySelector('.player-error')?.remove();
    if (!message) return;
    const p = document.createElement('p');
    p.className = 'feedback player-error';
    p.textContent = message;
    section.prepend(p);
  };

  /*
   * Play is offered per row, once that row's channel has answered.
   *
   * The button ships disabled from the server for a different reason -- this
   * browser might have no Media Source Extensions -- and now stays disabled for a
   * second one: nothing has established that the provider is actually sending
   * this channel. Both are answered before it lights up, so a button that can be
   * pressed is one that works.
   */
  const enableRow = (li) => {
    const button = li.querySelector('button[data-play]');
    if (button) button.disabled = false;
  };

  /*
   * Restartable, because the sweep is abandoned every time playback starts.
   *
   * Without this, a reader who presses Play while the list is still being checked
   * leaves every unchecked row disabled for the life of the page -- the buttons
   * would never be handed their answer, and stopping the stream would not bring
   * them back.
   */
  const startSweep = () => {
    sweep = new AbortController();
    checkOwnChannels(section, enableRow, sweep.signal);
  };
  startSweep();

  for (const button of buttons) {
    button.addEventListener('click', async () => {
      // Whatever is left of the sweep stops here: the line permits one connection
      // and the reader has just said what they want it used for.
      sweep.abort();
      section.querySelector('.player-error')?.remove();

      // Pressing the channel that is already playing stops it. Without this the
      // only way to release the connection is to leave the page.
      if (button.dataset.playing) {
        generation += 1;
        button.dataset.playing = '';
        button.textContent = 'Play here';
        teardown();
        // The line is free again, so anything the sweep never reached can be
        // checked now.
        startSweep();
        return;
      }

      generation += 1;
      const mine = generation;

      // The old channel goes before the new one is asked for: its <video> comes
      // out of the page and its connection is dropped here rather than being left
      // for the server to evict, which it now would.
      teardown();
      for (const b of buttons) {
        b.dataset.playing = '';
        b.textContent = 'Play here';
      }

      button.disabled = true;
      button.textContent = 'Starting…';

      let player;
      try {
        player = await loadPlayerBundle(src);
      } catch {
        button.disabled = false;
        button.textContent = 'Play here';
        fail('The player could not be loaded. Try VLC, or reload the page.');
        return;
      }

      // Somebody pressed a different channel while the bundle was arriving. That
      // press owns the player now; this one puts its own button back and leaves.
      if (mine !== generation) {
        button.disabled = false;
        button.textContent = 'Play here';
        return;
      }

      button.disabled = false;

      if (!player.supported()) {
        for (const b of buttons) b.remove();
        fail('This browser cannot play these streams. Open the channel in VLC instead.');
        return;
      }

      stage = document.createElement('div');
      stage.className = 'player-stage';
      const video = document.createElement('video');
      video.controls = true;
      video.autoplay = true;
      video.playsInline = true;

      /*
       * Starts muted, ends audible, and the order is the whole trick.
       *
       * Every browser refuses to autoplay audible video without a user gesture,
       * and the refusal arrives as a rejected play() that leaves a black
       * rectangle -- which reads as a broken stream rather than a blocked one.
       * Pressing Play IS a gesture, but this handler has already awaited the
       * player bundle by now, and on a cold cache that download can outlast the
       * activation the click granted. Starting muted is the one way to be sure
       * a picture appears.
       *
       * So the sound is turned up on the first `playing` instead, when there is
       * demonstrably a stream to turn up, and `volume` is set before `muted` is
       * lifted so nobody gets a frame of full-volume broadcast before the
       * element knows what level to use.
       */
      video.muted = true;
      video.volume = 1;
      video.addEventListener(
        'playing',
        () => {
          video.volume = 1;
          video.muted = false;
          /*
           * If the browser disagrees it says so by pausing rather than by
           * throwing, so the paused element is the only signal there is. Going
           * back to muted keeps a picture on the screen, which is strictly
           * better than being correct about the audio and showing nothing.
           */
          if (video.paused) {
            video.muted = true;
            video.play().catch(() => {});
          }
        },
        { once: true },
      );

      stage.append(video);
      const row = button.closest('li');
      row?.after(stage);

      /*
       * The address of the thing on the screen, directly under it.
       *
       * The row above already has a Copy URL button, but the picture is what the
       * reader is looking at by the time they want to send it somewhere else --
       * on a phone the row has scrolled off, and on a desktop the video is
       * fullscreen. Same address, same attribute, same handler: this is a second
       * place to press the control rather than a second control.
       *
       * Nothing is rendered for a row that has no address to give. A managed
       * line has no Copy button on the row either, which is where that rule
       * lives; this only follows it.
       */
      const address = row?.querySelector('[data-copy-url]')?.getAttribute('data-copy-url');
      if (address) {
        copyBar = document.createElement('p');
        copyBar.className = 'player-copy';
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'ghost small-btn copy-url-btn';
        copy.dataset.copyUrl = address;
        copy.textContent = 'Copy URL';
        const hint = document.createElement('span');
        hint.className = 'muted small';
        hint.textContent = 'The address of this channel, for another player.';
        copyBar.append(copy, hint);
        stage.after(copyBar);
      }

      stop = player.attach(video, button.dataset.play, fail, notice);
      goFullscreen(video);
      button.dataset.playing = '1';
      button.textContent = 'Stop';
    });
  }

  // Leaving the page must drop the provider connection rather than wait for a
  // socket to time out. pagehide rather than unload: it is the one that fires on
  // iOS and on a back/forward navigation.
  window.addEventListener('pagehide', teardown);
}

/* -------------------------------------------------------------- multiview -- */

/**
 * The multiview grid now lives in @profullstack/multiview.
 *
 * It came out of this file because a sibling brand was about to copy six
 * hundred lines of it and a third is being talked about. What is left here is
 * the wiring: which global the player bundle uses, which key the remembered
 * tile set is filed under, and when to load the thing at all.
 *
 * Loaded on demand rather than up front. It is only ever needed on the grid
 * page or on a page carrying an "add to grid" link, and a dynamic import keeps
 * it off every other page's critical path. The promise is cached, so a
 * client-side navigation that hits both branches loads it once.
 *
 * `playerGlobal` is deliberately the SAME global the single-stream player above
 * uses: the demuxer is a quarter of a megabyte, and a page carrying both
 * players must fetch it once rather than twice.
 */
/*
 * The cache hangs off the function, and that is load-bearing.
 *
 * It was `let multiviewModule` declared here, below the boot calls near the top
 * of this file. A `let` is in the temporal dead zone until its own line runs, so
 * the boot call read it before it existed and threw -- which, at top level,
 * abandoned the rest of this file. Every page carrying multiview markup lost
 * ALL of its behaviour: the player, the nav, everything after that line. An
 * event page has the Multiview button on it, so "no streams play" was the
 * symptom, and the grid page looked simply dead.
 *
 * A function declaration hoists whole, and a property on it is written when the
 * function first runs. There is no window in which reading it can throw.
 */
function loadMultiview() {
  if (!loadMultiview.promise) {
    loadMultiview.promise = import('/vendor-multiview.js').then((m) => {
      m.configure({ storageKey: 'tw.multiview', playerGlobal: '__tipoffPlayer' });
      return m;
    });
  }
  return loadMultiview.promise;
}

/**
 * Both initialisers, but only when their markup is on the page.
 *
 * Checked here rather than inside the module, so a page with neither never
 * fetches it. Failure is swallowed: a grid that does not arrive leaves a page
 * that still lists its tiles and says what the line permits, which is exactly
 * what a reader with JavaScript off has always seen.
 */
function initMultiviewFeature(root = document) {
  const needed =
    root.querySelector('[data-multiview]') || root.querySelector('a[data-multiview-add]');
  if (!needed) return;
  loadMultiview()
    .then((m) => {
      m.initMultiview(root);
      m.initMultiviewAdd(root);
    })
    .catch(() => {
      // Nothing to say to the reader: the page without it is the page they had.
    });
}

/**
 * Copy a tile's channel address, asked for on the press.
 *
 * Its own handler rather than a `data-copy-url` value, because the grid holds no
 * addresses: a tile is a row id and a proxy route, which is what lets the page
 * be rendered, bookmarked and popped out without the reader's provider
 * credential travelling with it. So the address is fetched from
 * /api/my/channels/<id>/address on the press instead, which is a deliberate act
 * rather than something every page view leaks.
 *
 * Delegated at the document, and that is what makes it work for a tile added
 * after load. @profullstack/multiview stamps new tiles out of the page's own
 * <template>, sets `data-play` and `data-mv-tile-id` on the clone and knows
 * nothing about this button -- so there is nothing to wire per tile, and no
 * change to the package.
 *
 * A managed line answers 403 here for the same reason its rows carry no VLC
 * link: that address is our reseller credential and not the reader's to hold.
 */
function initMultiviewCopy() {
  document.addEventListener('click', async (event) => {
    const btn = event.target?.closest?.('[data-mv-copy]');
    if (!btn) return;
    const id = btn.closest('[data-mv-tile-id]')?.dataset.mvTileId;
    if (!id) return;

    flashButton(btn, 'Asking…');
    let url = null;
    try {
      const res = await fetch(`/api/my/channels/${encodeURIComponent(id)}/address`, {
        headers: { accept: 'application/json' },
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) url = body.url ?? null;
      else {
        // Two different noes, and the tile bar has room for neither at length:
        // 403 is a managed line, which has no address to give out, and anything
        // else is a row that is no longer on the reader's list.
        flashButton(btn, res.status === 403 ? 'No address' : 'Gone');
        return;
      }
    } catch {
      flashButton(btn, 'Failed');
      return;
    }
    if (!url) {
      flashButton(btn, 'Gone');
      return;
    }

    if (await writeClipboard(url)) flashButton(btn, 'Copied');
    else {
      flashButton(btn, 'Copy it here');
      revealAddress(btn, url);
    }
  });
}

/* ------------------------------------------------------------------ radio -- */

/**
 * The SiriusXM sections: the lineup on /radio and the lookup on an event page.
 *
 * Same shape as initPlayerSection, and the same rules, because the reasons are
 * the same. One station at a time -- a SiriusXM account is one subscription and
 * the second stream is what gets it flagged -- so the teardown chains into
 * `__tipoffStopPlayer` with the video players, and a client-side navigation or a
 * press on a TV channel stops the radio too. The bundle is fetched on the first
 * press, never on load.
 *
 * The station plays through the house player's own bar (it has volume, mute
 * and a LIVE badge of its own), so the button on the row only ever says Play
 * here or Stop.
 */
const RADIO_QUALITY_KEY = 'tw.radio.quality';

function radioQuality() {
  try {
    const v = localStorage.getItem(RADIO_QUALITY_KEY);
    return ['256', '128', '64', '32'].includes(v) ? v : '256';
  } catch {
    return '256';
  }
}

function loadRadioBundle(section) {
  if (window.__tipoffRadio) return Promise.resolve(window.__tipoffRadio);
  if (window.__tipoffRadioLoading) return window.__tipoffRadioLoading;
  // The stylesheet first, and not awaited: a bar drawn a frame before its CSS
  // arrives is a bar, and a bar that never gets its CSS because the link
  // failed is still a bar with buttons on it.
  const css = section.dataset.radioCss;
  if (css && !document.querySelector(`link[href="${css}"]`)) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = css;
    document.head.append(link);
  }
  window.__tipoffRadioLoading = new Promise((resolve, reject) => {
    const el = document.createElement('script');
    el.src = section.dataset.radioSrc;
    el.onload = () =>
      window.__tipoffRadio ? resolve(window.__tipoffRadio) : reject(new Error('no player'));
    el.onerror = () => {
      window.__tipoffRadioLoading = null;
      reject(new Error('could not load the player'));
    };
    document.head.append(el);
  });
  return window.__tipoffRadioLoading;
}

/** Can this browser push HLS audio into Media Source? Asked without the bundle, for the same reason canTransmux is. */
function canPlayRadio() {
  try {
    return (
      typeof MediaSource !== 'undefined' &&
      MediaSource.isTypeSupported('audio/mp4; codecs="mp4a.40.2"')
    );
  } catch {
    return false;
  }
}

function initRadio(root = document) {
  for (const section of root.querySelectorAll('[data-radio-src]')) initRadioSection(section);
  for (const select of root.querySelectorAll('select[data-radio-quality]')) {
    select.value = radioQuality();
    select.addEventListener('change', () => {
      try {
        localStorage.setItem(RADIO_QUALITY_KEY, select.value);
      } catch {
        // A browser that refuses storage still gets the stream it asked for,
        // just not next time.
      }
    });
  }
}

function initRadioSection(section) {
  if (!section || section.dataset.radio) return;
  section.dataset.radio = '1';

  let stop = null;
  let stage = null;
  let generation = 0;
  let playing = null;

  const teardown = () => {
    if (stop) stop();
    stop = null;
    stage?.remove();
    stage = null;
    if (playing) {
      playing.dataset.playing = '';
      playing.textContent = 'Play here';
      playing = null;
    }
  };
  const previousStop = window.__tipoffStopPlayer;
  window.__tipoffStopPlayer = () => {
    previousStop?.();
    teardown();
  };
  window.addEventListener('pagehide', teardown);

  const message = (text, error) => {
    section.querySelector('.player-error')?.remove();
    if (!text) return;
    const p = document.createElement('p');
    p.className = error ? 'feedback error player-error' : 'feedback player-error';
    p.textContent = text;
    section.prepend(p);
  };

  const fail = (text) => {
    teardown();
    message(text, true);
  };

  const wire = (scope) => {
    const buttons = [...scope.querySelectorAll('button[data-radio-play]')];
    if (!canPlayRadio()) {
      // Nothing to offer instead: SiriusXM streams only play with the bearer,
      // and there is no app link that could carry it.
      for (const b of buttons) b.closest('li')?.remove();
      if (buttons.length) {
        message(
          'This browser cannot play SiriusXM streams here. Chrome, Firefox, Edge or an Android or TV browser can.',
          true,
        );
      }
      return;
    }
    for (const button of buttons) {
      if (button.dataset.wired) continue;
      button.dataset.wired = '1';
      button.disabled = false;
      button.addEventListener('click', async () => {
        message(null);
        if (button.dataset.playing) {
          generation += 1;
          teardown();
          return;
        }
        generation += 1;
        const mine = generation;
        // Whatever else is playing -- a station in this section, a TV channel in
        // another -- goes first. One stream per reader is the rule everywhere.
        window.__tipoffStopPlayer?.();

        button.disabled = true;
        button.textContent = 'Starting…';
        let player;
        try {
          player = await loadRadioBundle(section);
        } catch {
          button.disabled = false;
          button.textContent = 'Play here';
          fail('The player could not be loaded. Reload the page and try again.');
          return;
        }
        if (mine !== generation) {
          button.disabled = false;
          button.textContent = 'Play here';
          return;
        }
        button.disabled = false;
        if (!player.supported()) {
          fail('This browser cannot play SiriusXM streams here.');
          return;
        }

        const separator = button.dataset.radioPlay.includes('?') ? '&' : '?';
        const src = `${button.dataset.radioPlay}${separator}quality=${radioQuality()}`;
        stage = document.createElement('div');
        stage.className = 'player-stage audio';
        button.closest('li')?.after(stage);
        playing = button;
        button.dataset.playing = '1';
        button.textContent = 'Stop';
        stop = player.play(stage, src, {
          title: button.dataset.title,
          artwork: button.dataset.artwork || undefined,
          onError: fail,
          onNotice: (text) => message(text, false),
          onStop: () => {
            generation += 1;
            teardown();
          },
        });
      });
    }
  };

  wire(section);

  /*
   * A fixture's or a team's own feeds, asked for as soon as the section is up.
   *
   * The server drew the section without asking SiriusXM, so the page arrived
   * as fast as it always has; the lookup runs on the reader's own session
   * here, and the rows come back as HTML from the same template as the lineup
   * page. A failure is said in words with a way to try again, because "no
   * feed" and "the lookup broke" must never look alike.
   */
  const results = section.querySelector('[data-radio-results]');
  if (results && section.dataset.radioFind) {
    const look = async () => {
      results.innerHTML = '<p class="muted small radio-looking">Looking on SiriusXM…</p>';
      try {
        const res = await fetch(section.dataset.radioFind, {
          headers: { accept: 'text/html', 'x-requested-with': 'fetch' },
        });
        const html = await res.text();
        if (!res.ok) throw new Error(html.slice(0, 200) || String(res.status));
        results.innerHTML = html;
        wire(results);
      } catch (err) {
        results.innerHTML = '';
        const p = document.createElement('p');
        p.className = 'feedback error';
        p.textContent = `${err?.message || 'SiriusXM did not answer.'} `;
        const retry = document.createElement('button');
        retry.type = 'button';
        retry.className = 'ghost small-btn';
        retry.textContent = 'Try again';
        retry.addEventListener('click', look);
        p.append(retry);
        results.append(p);
      }
    };
    look();
  }
}

/* ---------------------------------------------------------- IPTV promos -- */
// Pick in the browser so visitors sharing a cached page still get a fresh draw.
function initPromoBanners() {
  const available = [];
  for (const banner of document.querySelectorAll('[data-promo-key]')) {
    banner.hidden = true;
    try {
      if (localStorage.getItem(banner.dataset.promoKey) === '1') continue;
    } catch {
      // Storage may be blocked. Rotation and dismissal still work on this page.
    }
    available.push(banner);
  }
  if (!available.length) return;

  const selected = available[Math.floor(Math.random() * available.length)];
  selected.dataset.promoActive = '';
  selected.hidden = false;
  selected.querySelector('[data-promo-close]')?.addEventListener('click', () => {
    selected.hidden = true;
    try {
      localStorage.setItem(selected.dataset.promoKey, '1');
    } catch {
      // The browser cannot remember this dismissal.
    }
  });
}

initPromoBanners();
