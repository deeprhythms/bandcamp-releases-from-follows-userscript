// ==UserScript==
// @name         Bandcamp – New releases from followed artists & labels, full page
// @namespace    deeprhythms
// @version      2.7
// @description  Full-page view of new releases from every artist and label you follow on Bandcamp. Goes beyond the 40-item sidebar by checking your follow list through Bandcamp's app API, slowly and resumably.
// @match        https://bandcamp.com/*/feed*
// @run-at       document-idle
// @grant        none
// @license      MIT
// @homepageURL  https://github.com/deeprhythms/bandcamp-releases-from-follows-userscript
// @supportURL   https://github.com/deeprhythms/bandcamp-releases-from-follows-userscript/issues
// @downloadURL  https://raw.githubusercontent.com/deeprhythms/bandcamp-releases-from-follows-userscript/main/bandcamp-releases-from-follows.user.js
// @updateURL    https://raw.githubusercontent.com/deeprhythms/bandcamp-releases-from-follows-userscript/main/bandcamp-releases-from-follows.user.js
// ==/UserScript==

/*
  Open: "open as full page" link under the sidebar list, or bandcamp.com/<you>/feed#releases

  Data sources
  - Sidebar (40 newest, instant): <li class="new-release" data-item-json> on the feed page.
  - Follow list: pagedata.feed.following_bands on the feed page.
  - Per artist/label: POST /api/mobile/25/band_details   -> discography + release dates.
  - Per release:      POST /api/mobile/25/tralbum_details -> URL, label, price, pre-order, formats, tags, preview stream.

  Bandcamp rate-limits these endpoints (HTTP 429, and a temporary site block if pushed hard).
  So requests go one at a time with a pause between them, back off on 429, and the scan resumes
  where it stopped. The first full pass over ~1000 follows takes roughly 25–30 minutes with the
  page open; after that only due artists are re-checked (active ones daily, dormant ones weekly).
  Everything is stored in localStorage for bandcamp.com in this browser.
*/

(function () {
  'use strict';

  const K = { items: 'bcnr.items.v2', bands: 'bcnr.bands.v2', meta: 'bcnr.meta.v2' };
  const HASH = '#releases';
  const DAY = 864e5, HOUR = 36e5;
  const KEEP_DAYS = 400;              // archive horizon
  const ACTIVE_RECHECK = 24 * HOUR;   // artist/label with a release in the last year
  const DORMANT_RECHECK = 7 * DAY;    // everyone else
  const MIN_GAP = 1500;               // ms between requests when all is well
  const MAX_GAP = 60000;

  // ---------- storage ----------
  const load = (k, d) => { try { return JSON.parse(localStorage.getItem(k)) ?? d; } catch (e) { return d; } };
  const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { console.warn('[bcnr] save failed', e); } };

  let items = load(K.items, {});
  let bands = load(K.bands, {});
  let meta = load(K.meta, {});
  let dirty = false;
  const persist = () => { if (dirty) { save(K.items, items); save(K.bands, bands); dirty = false; } };
  setInterval(persist, 3000);
  window.addEventListener('beforeunload', persist);

  function upsert(key, patch) {
    const prev = items[key];
    items[key] = Object.assign({ key, firstSeen: Date.now(), hidden: false }, prev || {}, patch);
    dirty = true;
    return !prev;
  }

  // ---------- paced API queue ----------
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  let gap = MIN_GAP, paused = false, running = false, pauseNote = '';

  async function api(path, body) {
    for (;;) {
      const r = await fetch('/api/mobile/25/' + path, {
        method: 'POST', credentials: 'include',
        headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      if (r.status === 429 || r.status >= 500) {
        gap = Math.min(gap * 2, MAX_GAP);
        const ra = Number(r.headers.get('retry-after'));
        const wait = ra > 0 ? ra * 1000 : Math.max(gap, 30000);
        pauseNote = `Bandcamp asked to slow down, waiting ${Math.round(wait / 1000)} s`;
        status();
        await sleep(wait);
        pauseNote = '';
        if (!document.getElementById('bcnr') || paused) throw new Error('stopped');
        continue;
      }
      if (!r.ok) throw new Error(path + ' ' + r.status);
      gap = Math.max(MIN_GAP, gap * 0.9);
      return r.json();
    }
  }

  function pagedata() {
    try { return JSON.parse(document.getElementById('pagedata').dataset.blob); } catch (e) { return null; }
  }
  let _followed = null;
  const followedIds = () => {
    if (_followed) return _followed;
    const pd = pagedata();
    _followed = pd && pd.feed && pd.feed.following_bands ? Object.keys(pd.feed.following_bands).map(Number) : [];
    return _followed;
  };

  function dueBands() {
    const now = Date.now();
    return followedIds()
      .map(id => ({ id, b: bands[id] }))
      .filter(({ b }) => !b || now - b.scanned > (b.lastRelease && now - b.lastRelease < 365 * DAY ? ACTIVE_RECHECK : DORMANT_RECHECK))
      .sort((x, y) => (x.b ? x.b.scanned : 0) - (y.b ? y.b.scanned : 0))
      .map(x => x.id);
  }
  function detailsDue() {
    const from = Date.now() - state.days * DAY;
    const retryBefore = Date.now() - DAY;   // failed detail loads are retried after a day
    return Object.values(items).filter(a => !a.detailed && !(a.detailFailed > retryBefore) && Math.max(a.released || 0, a.added || 0) >= from)
      .sort((a, b) => Math.max(b.released || 0, b.added || 0) - Math.max(a.released || 0, a.added || 0));
  }

  // Two dates per release:
  //  released – the release date the artist/label set (can be 1970 for a reissue, or in the future for a pre-order)
  //  added    – when it appeared on Bandcamp: the sidebar's publish date when we saw it there, otherwise the
  //             scan in which it first showed up in a discography we had already checked before.
  //             Releases found on the very first check of an artist/label have no known added date.
  async function scanBand(id) {
    const j = await api('band_details', { band_id: id });
    const keepFrom = Date.now() - KEEP_DAYS * DAY;
    const prevBand = bands[id];
    const baseline = !prevBand || !Array.isArray(prevBand.known);   // first check: nothing counts as newly added
    const known = new Set(baseline ? [] : prevBand.known);
    let lastRelease = 0;
    (j.discography || []).forEach(d => {
      const t = Date.parse(d.release_date);
      if (t > lastRelease && t <= Date.now()) lastRelease = t;
      const type = d.item_type === 'track' ? 't' : 'a';
      const key = type + d.item_id;
      const isNewUpload = !baseline && !known.has(key);
      known.add(key);
      if (!isNewUpload && (!t || t < keepFrom)) return;   // old and not new: skip
      const prev = items[key];
      upsert(key, {
        type, id: d.item_id, bandId: d.band_id || id,
        title: d.title, artist: (prev && prev.artist) || d.artist_name || d.band_name, artId: d.art_id,
        bandUrl: (prev && prev.bandUrl) || j.bandcamp_url,
        released: (prev && prev.releasedExact) ? prev.released : (t || (prev && prev.released) || null),
        added: (prev && prev.added) || (isNewUpload ? Date.now() : null),
        followedVia: j.name,
      });
    });
    bands[id] = { name: j.name, scanned: Date.now(), lastRelease: lastRelease || null, known: [...known] };
    dirty = true;
  }

  // Tags are free text on Bandcamp ("House", "house"): store them lower-case and de-duplicated
  const normTags = list => [...new Set((list || []).filter(Boolean).map(t => String(t).trim().toLowerCase()))].slice(0, 8);
  Object.values(items).forEach(a => { if (a.tags && a.tags.some(t => t !== t.toLowerCase())) { a.tags = normTags(a.tags); dirty = true; } });

  async function loadDetails(a) {
    try {
      const j = await api('tralbum_details', { band_id: a.bandId, tralbum_id: a.id, tralbum_type: a.type });
      // package_details_lite is an object keyed by package id: { "<id>": { title, image_ids } }
      const pkRaw = j.package_details_lite || {};
      const pk = Array.isArray(pkRaw) ? pkRaw : Object.values(pkRaw);
      upsert(a.key, {
        detailed: true, detailFailed: null, url: j.bandcamp_url, label: j.label || null,
        price: j.price, currency: j.currency, preorder: !!j.is_preorder,
        physical: pk.length > 0, soldOut: !!j.merch_sold_out,
        formats: pk.map(p => p.title).filter(Boolean).slice(0, 3),
        tags: normTags((j.tags || []).filter(t => !t.isloc).map(t => t.name)),
        artist: j.tralbum_artist || a.artist,
        ...(j.release_date ? { released: j.release_date * 1000, releasedExact: true } : {}),
      });
    } catch (e) {
      if (e.message !== 'stopped') upsert(a.key, { detailFailed: Date.now() });
      throw e;
    }
  }

  // One worker. Details for releases in view come first, then artists/labels that are due.
  async function runQueue() {
    if (running) return;
    running = true;
    try {
      while (document.getElementById('bcnr') && !paused) {
        const d = detailsDue()[0];
        const b = d ? null : dueBands()[0];
        if (!d && !b) break;
        try { d ? await loadDetails(d) : await scanBand(b); }
        catch (e) { if (e.message === 'stopped') break; console.warn('[bcnr]', e.message); if (b) { bands[b] = Object.assign({}, bands[b], { scanned: Date.now() }); dirty = true; } }
        scheduleRender();
        status();
        await sleep(gap);
      }
    } finally {
      running = false;
      persist();
      if (!dueBands().length && !detailsDue().length) { meta.lastFullPass = Date.now(); save(K.meta, meta); }
      status();
      render();
    }
  }

  // ---------- Bandcamp wishlist ----------
  // Same calls as the sidebar's "♡ wishlist" link: POST /collect_item_cb and /uncollect_item_cb,
  // form-encoded, with the page's crumb token handled by Bandcamp's own Crumb.ajax.
  let wishlist = new Set(load('bcnr.wishlist.v1', []));
  const fanId = () => { const pd = pagedata(); return pd && pd.feed ? pd.feed.dash_fan_id : null; };

  async function loadWishlist() {
    const id = fanId(); if (!id) return;
    const keys = new Set();
    let token = Math.floor(Date.now() / 1000) + '::a::';
    for (let page = 0; page < 20; page++) {
      const r = await fetch('/api/fancollection/1/wishlist_items', {
        method: 'POST', credentials: 'include', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fan_id: id, older_than_token: token, count: 500 }),
      });
      if (!r.ok) return;
      const j = await r.json();
      (j.items || []).forEach(it => keys.add((it.tralbum_type || it.item_type) + (it.tralbum_id || it.item_id)));
      if (!j.more_available || !j.last_token) break;
      token = j.last_token;
    }
    // sidebar items marked as wishlisted on the page itself
    document.querySelectorAll('li.new-release .collect-item.wishlisted').forEach(el => keys.add(el.dataset.collectItem));
    wishlist = keys;
    save('bcnr.wishlist.v1', [...keys]);
    render();
  }

  function crumbPost(url, data) {
    return new Promise((resolve, reject) => {
      if (!window.Crumb || !window.$) return reject(new Error('Bandcamp page helpers not available'));
      window.Crumb.ajax({
        url, type: 'POST', dataType: 'json', data: window.$.param(data),
        success: j => (j && j.ok ? resolve(j) : reject(new Error('not ok'))),
        error: () => reject(new Error('request failed')),
      });
    });
  }

  async function toggleWishlist(key, btn) {
    const a = items[key]; const id = fanId();
    if (!a || !id) return;
    const adding = !wishlist.has(key);
    adding ? wishlist.add(key) : wishlist.delete(key);   // optimistic
    paintWish(btn, adding);
    btn.disabled = true;
    try {
      await crumbPost(adding ? '/collect_item_cb' : '/uncollect_item_cb', {
        fan_id: id, item_id: a.id, item_type: a.type, band_id: a.bandId,
        context: 'newrel', stat_token: 'fanfeed_newrel_wishlist',
      });
      save('bcnr.wishlist.v1', [...wishlist]);
    } catch (e) {
      adding ? wishlist.delete(key) : wishlist.add(key);   // revert
      paintWish(btn, !adding);
      btn.title = 'Wishlist change failed, try again';
    } finally { btn.disabled = false; }
  }

  function paintWish(btn, on) {
    btn.classList.toggle('on', on);
    btn.textContent = on ? '♥ in wishlist' : '♡ wishlist';
    btn.title = on ? 'Remove from your Bandcamp wishlist' : 'Add to your Bandcamp wishlist';
  }

  async function freshStream(a) {
    const j = await api('tralbum_details', { band_id: a.bandId, tralbum_id: a.id, tralbum_type: a.type });
    const tracks = (j.tracks || []).filter(t => t.streaming_url);
    const t = tracks.find(x => x.track_id === j.featured_track_id) || tracks[0];
    return t ? { url: t.streaming_url['mp3-128'] || Object.values(t.streaming_url)[0], title: t.title } : null;
  }

  // ---------- sidebar harvest (instant, has real publish dates) ----------
  function harvestSidebar() {
    // one-off migration from v2.1/2.2, where a sidebar item's publish date was stored as its release date
    Object.values(items).forEach(a => {
      if (a.inSidebar && a.added == null) { a.added = a.released; a.detailed = false; a.releasedExact = false; dirty = true; }
    });
    document.querySelectorAll('li.new-release[data-item-json]').forEach(li => {
      let it; try { it = JSON.parse(li.dataset.itemJson); } catch (e) { return; }
      const key = it.tralbum_key || (it.tralbum_type + it.tralbum_id);
      const prev = items[key];
      const published = Date.parse(it.publish_date) || null;
      upsert(key, {
        type: it.tralbum_type, id: it.tralbum_id, bandId: it.band_id,
        title: it.item_title, artist: it.band_name, artId: it.item_art_id,
        url: it.item_url, bandUrl: it.band_url, label: it.label || null,
        added: published,
        // real release date comes from the details call; until then, the publish date stands in
        released: prev && prev.releasedExact ? prev.released : published,
        price: it.price, currency: it.currency, preorder: !!it.is_preorder,
        physical: Array.isArray(it.merch_ids) && it.merch_ids.length > 0, soldOut: !!it.merch_sold_out,
        inSidebar: true,
      });
    });
    persist();
  }

  // ---------- helpers ----------
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const art = id => id ? `https://f4.bcbits.com/img/a${id}_2.jpg` : '';
  const dayKey = ts => ts ? new Date(ts).toISOString().slice(0, 10) : '0000';
  const dayLabel = ts => ts ? new Date(ts).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' }) : 'Unknown date';

  function addSidebarLink() {
    const more = document.querySelector('.more-releases');
    if (!more || document.getElementById('bcnr-open')) return;
    const a = document.createElement('a');
    a.id = 'bcnr-open'; a.href = HASH; a.textContent = 'open as full page ↗';
    a.style.cssText = 'display:block;margin-top:6px;font-weight:bold;';
    more.parentNode.insertBefore(a, more.nextSibling);
  }

  // ---------- UI ----------
  const CSS = `
  #bcnr{position:fixed;inset:0;z-index:99999;background:#f3f3f3;overflow:auto;font:13px/1.35 "Helvetica Neue",Arial,sans-serif;color:#222}
  #bcnr header{position:sticky;top:0;z-index:2;background:#fff;border-bottom:1px solid #ddd;padding:10px 20px}
  #bcnr header .row{display:flex;flex-wrap:wrap;gap:8px 12px;align-items:center}
  #bcnr .panel{margin-top:10px;padding-top:10px;border-top:1px solid #eee}
  #bcnr .panel .tagbar{margin-top:10px}
  #bcnr h1{font-size:16px;margin:0 6px 0 0}
  #bcnr button.link{border:0;background:none;color:#0687f5;cursor:pointer;padding:0;font:inherit}
  #bcnr #bcnr-filters.active{font-weight:bold}
  #bcnr .chip{border:0;background:#222;color:#fff;border-radius:10px;padding:2px 9px;font-size:12px;cursor:pointer}
  #bcnr input[type=search]{padding:5px 8px;border:1px solid #ccc;border-radius:3px;width:220px}
  #bcnr label{display:flex;gap:4px;align-items:center;cursor:pointer;white-space:nowrap}
  #bcnr select{padding:4px}
  #bcnr .status{color:#777;margin-left:auto;white-space:nowrap}
  #bcnr button.btn{border:1px solid #bbb;background:#fff;padding:5px 10px;border-radius:3px;cursor:pointer}
  #bcnr button.close{border:0;background:#222;color:#fff;padding:6px 12px;border-radius:3px;cursor:pointer}
  #bcnr .tagbar{display:flex;flex-wrap:wrap;gap:4px}
  #bcnr .tagbar:empty{display:none}
  #bcnr .tagbar button{border:1px solid #ddd;background:#fafafa;border-radius:10px;padding:1px 8px;font-size:11px;cursor:pointer}
  #bcnr .tagbar button.on{background:#222;color:#fff;border-color:#222}
  #bcnr main{padding:10px 20px 90px}
  #bcnr .note{color:#777;margin:6px 0 0}
  #bcnr h2{font-size:13px;text-transform:uppercase;letter-spacing:.04em;color:#666;margin:22px 0 8px;border-bottom:1px solid #ddd;padding-bottom:4px}
  #bcnr .grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:16px}
  #bcnr .card{background:#fff;border:1px solid #e2e2e2;position:relative}
  #bcnr .card.hidden{opacity:.35}
  #bcnr .card.new{border-color:#1da0c3;box-shadow:0 0 0 1px #1da0c3}
  #bcnr .art{position:relative;aspect-ratio:1;background:#ddd}
  #bcnr .art img{width:100%;height:100%;object-fit:cover;display:block}
  #bcnr .play{position:absolute;left:8px;bottom:8px;width:34px;height:34px;border-radius:50%;border:0;background:rgba(0,0,0,.75);color:#fff;font-size:14px;cursor:pointer}
  #bcnr .card.playing .play{background:#1da0c3}
  #bcnr .hide{position:absolute;right:6px;top:6px;border:0;background:rgba(255,255,255,.85);width:22px;height:22px;border-radius:50%;cursor:pointer;font-size:13px;line-height:22px;padding:0;opacity:0}
  #bcnr .card:hover .hide{opacity:1}
  #bcnr .meta{padding:8px}
  #bcnr .t{font-weight:bold;display:block;color:#0687f5;text-decoration:none}
  #bcnr .a{color:#333;text-decoration:none}
  #bcnr .l{color:#777}
  #bcnr .wish{margin-top:6px;border:1px solid #ccc;background:#fff;border-radius:3px;padding:2px 7px;font-size:12px;cursor:pointer;color:#444}
  #bcnr .wish.on{border-color:#c0392b;color:#c0392b;background:#fdf1f0}
  #bcnr .wish[disabled]{opacity:.5}
  #bcnr .tags{margin-top:5px;display:flex;flex-wrap:wrap;gap:4px}
  #bcnr .tag{font-size:11px;padding:1px 5px;border-radius:2px;background:#eee;color:#444}
  #bcnr .tag.pre{background:#fff1c9}
  #bcnr .tag.phys{background:#e0f1e4}
  #bcnr .tag.old{background:#e6e3f4}
  #bcnr .tag.g{background:none;color:#888;padding:0 3px 0 0}
  #bcnr footer{position:fixed;left:0;right:0;bottom:0;background:#222;color:#eee;padding:8px 20px;display:flex;gap:14px;align-items:center;z-index:3}
  #bcnr footer audio{flex:1;max-width:520px;height:32px}
  #bcnr footer .np{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #bcnr footer a{color:#7fd3ec}
  #bcnr footer button{border:0;background:#444;color:#fff;border-radius:3px;padding:4px 8px;cursor:pointer}
  `;

  const state = { q: '', days: 30, sort: 'released', pre: 'all', wl: 'all', phys: false, sinceVisit: false, showHidden: false, tag: null };
  let lastVisit = 0, renderTimer = null;

  function status() {
    const el = document.querySelector('#bcnr-status'); if (!el) return;
    const total = followedIds().length;
    const checked = followedIds().filter(id => bands[id]).length;
    const due = dueBands().length, det = detailsDue().length;
    let s;
    if (pauseNote) s = pauseNote;
    else if (paused) s = `Paused · ${checked}/${total} follows checked`;
    else if (running && checked < total) s = `First pass: ${checked}/${total} follows checked · ~${Math.ceil((total - checked) * (gap + 400) / 60000)} min left`;
    else if (running) s = `Updating: ${det ? det + ' release details' : due + ' follows due'}`;
    else s = `${total} follows · up to date`;
    el.textContent = s;
    const btn = document.querySelector('#bcnr-pause');
    if (btn) { btn.textContent = paused ? 'resume' : 'pause'; btn.style.display = (running || paused) ? '' : 'none'; }
  }

  // Filters button shows how many filters are on; the selected tag also shows as a removable chip
  function filterSummary() {
    const root = document.getElementById('bcnr'); if (!root) return;
    const n = [state.pre !== 'all', state.wl !== 'all', state.phys, state.sinceVisit, state.showHidden, !!state.tag].filter(Boolean).length;
    const b = root.querySelector('#bcnr-filters');
    b.textContent = (root.querySelector('#bcnr-panel').hidden ? 'Show filters' : 'Hide filters') + (n ? ` (${n} on)` : '');
    b.classList.toggle('active', n > 0);
    root.querySelector('#bcnr-chip').innerHTML = state.tag ? `<button class="chip" title="Remove tag filter">${esc(state.tag)} ✕</button>` : '';
  }

  function openPage() {
    if (document.getElementById('bcnr')) return;
    lastVisit = meta.lastVisit || 0;
    meta.lastVisit = Date.now(); save(K.meta, meta);
    state.days = meta.days || 30;
    state.sort = meta.sort || 'released';
    paused = false;

    const style = document.createElement('style');
    style.id = 'bcnr-style'; style.textContent = CSS;
    document.head.appendChild(style);

    const root = document.createElement('div');
    root.id = 'bcnr';
    root.innerHTML = `
      <header>
        <div class="row">
          <h1>New releases</h1>
          <select id="bcnr-sort">
            <option value="released">By release date</option><option value="added">By date added</option>
          </select>
          <select id="bcnr-days">
            <option value="14">Last 2 weeks</option><option value="30">Last 30 days</option>
            <option value="60">Last 60 days</option><option value="90">Last 90 days</option>
            <option value="180">Last 6 months</option><option value="365">Last year</option>
          </select>
          <input type="search" placeholder="Search artist, title, label" id="bcnr-q">
          <button class="link" id="bcnr-filters">Show filters</button>
          <span id="bcnr-chip"></span>
          <span class="status"><span id="bcnr-status"></span> <button class="link" id="bcnr-pause">pause</button></span>
          <button class="close" id="bcnr-close" title="Close">✕</button>
        </div>
        <div class="panel" id="bcnr-panel" hidden>
          <div class="row">
            <select id="bcnr-pre">
              <option value="all">Out now + pre-orders</option><option value="out">Out now</option><option value="pre">Pre-orders only</option>
            </select>
            <select id="bcnr-wl">
              <option value="all">Wishlist: any</option><option value="not">Not in wishlist</option><option value="in">In wishlist</option>
            </select>
            <label><input type="checkbox" id="bcnr-phys"> Physical only</label>
            <label><input type="checkbox" id="bcnr-new"> New since last visit</label>
            <label><input type="checkbox" id="bcnr-hid"> Show dismissed (×)</label>
            <button class="link" id="bcnr-reset">reset filters</button>
          </div>
          <div class="tagbar" id="bcnr-tags"></div>
        </div>
      </header>
      <main id="bcnr-main"></main>
      <footer>
        <button id="bcnr-prev" title="Previous">⏮</button><button id="bcnr-next" title="Next">⏭</button>
        <span class="np" id="bcnr-np">Nothing playing</span>
        <audio id="bcnr-audio" controls preload="none"></audio>
      </footer>`;
    document.body.appendChild(root);
    document.documentElement.style.overflow = 'hidden';
    try { if (window.playerview && window.playerview.playing && window.playerview.playing()) window.playerview.playpause(); } catch (e) {}

    const $ = id => root.querySelector('#' + id);
    $('bcnr-sort').value = state.sort;
    $('bcnr-sort').addEventListener('change', e => { state.sort = e.target.value; meta.sort = state.sort; save(K.meta, meta); render(); });
    $('bcnr-days').value = String(state.days);
    $('bcnr-days').addEventListener('change', e => { state.days = +e.target.value; meta.days = state.days; save(K.meta, meta); render(); runQueue(); });
    $('bcnr-q').addEventListener('input', e => { state.q = e.target.value.toLowerCase(); render(); });
    $('bcnr-pre').addEventListener('change', e => { state.pre = e.target.value; render(); });
    $('bcnr-wl').addEventListener('change', e => { state.wl = e.target.value; render(); });
    $('bcnr-phys').addEventListener('change', e => { state.phys = e.target.checked; render(); });
    $('bcnr-new').addEventListener('change', e => { state.sinceVisit = e.target.checked; render(); });
    $('bcnr-hid').addEventListener('change', e => { state.showHidden = e.target.checked; render(); });
    $('bcnr-pause').addEventListener('click', () => { paused = !paused; status(); if (!paused) runQueue(); });
    $('bcnr-close').addEventListener('click', () => { history.pushState('', document.title, location.pathname + location.search); closePage(); });
    $('bcnr-tags').addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; state.tag = state.tag === b.dataset.tag ? null : b.dataset.tag; render(); });
    $('bcnr-chip').addEventListener('click', e => { if (e.target.closest('.chip')) { state.tag = null; render(); } });
    $('bcnr-filters').addEventListener('click', () => { const p = $('bcnr-panel'); p.hidden = !p.hidden; meta.filtersOpen = !p.hidden; save(K.meta, meta); filterSummary(); });
    $('bcnr-panel').hidden = !meta.filtersOpen;
    $('bcnr-reset').addEventListener('click', () => {
      Object.assign(state, { pre: 'all', wl: 'all', phys: false, sinceVisit: false, showHidden: false, tag: null });
      $('bcnr-pre').value = 'all'; $('bcnr-wl').value = 'all';
      ['bcnr-phys', 'bcnr-new', 'bcnr-hid'].forEach(id => { $(id).checked = false; });
      render();
    });
    $('bcnr-prev').addEventListener('click', () => playNext(-1));
    $('bcnr-next').addEventListener('click', () => playNext(1));

    const audio = $('bcnr-audio');
    audio.addEventListener('ended', () => playNext(1));
    audio.addEventListener('pause', () => setPlayIcon('▶'));
    audio.addEventListener('play', () => setPlayIcon('❚❚'));

    $('bcnr-main').addEventListener('click', e => {
      const card = e.target.closest('.card'); if (!card) return;
      if (e.target.closest('.play')) togglePlay(card.dataset.key);
      else if (e.target.closest('.wish')) toggleWishlist(card.dataset.key, e.target.closest('.wish'));
      else if (e.target.closest('.hide')) { const a = items[card.dataset.key]; if (a) { upsert(a.key, { hidden: !a.hidden }); render(); } }
    });

    render();
    status();
    loadWishlist().catch(e => console.warn('[bcnr] wishlist', e));
    runQueue();
  }

  function closePage() {
    const r = document.getElementById('bcnr');
    if (r) { r.querySelector('audio').pause(); r.remove(); }
    const s = document.getElementById('bcnr-style'); if (s) s.remove();
    document.documentElement.style.overflow = '';
    persist();
  }

  const scheduleRender = () => { if (!renderTimer) renderTimer = setTimeout(() => { renderTimer = null; render(); }, 1500); };

  // The date the grid sorts, groups and windows by.
  // "Date added" falls back to the earlier of release date and first sighting for releases found on an
  // artist's/label's first check, where the real upload date is unknown.
  const dateOf = a => state.sort === 'added'
    ? (a.added || Math.min(a.released || Date.now(), a.firstSeen || Date.now()))
    : (a.released || 0);
  const isBackCatalogue = a => a.added && a.released && a.added - a.released > 365 * DAY;

  function filtered() {
    const from = Date.now() - state.days * DAY;
    return Object.values(items)
      .filter(a => dateOf(a) >= from)
      .filter(a => state.showHidden || !a.hidden)
      .filter(a => state.pre === 'all' || (state.pre === 'pre' ? a.preorder : !a.preorder))
      .filter(a => !state.phys || a.physical)
      .filter(a => state.wl === 'all' || (state.wl === 'in' ? wishlist.has(a.key) : !wishlist.has(a.key)))
      .filter(a => !state.sinceVisit || (lastVisit && a.firstSeen > lastVisit))
      .filter(a => !state.tag || (a.tags || []).includes(state.tag))
      .filter(a => !state.q || [a.title, a.artist, a.label, a.followedVia, (a.tags || []).join(' ')].join(' ').toLowerCase().includes(state.q))
      .sort((a, b) => dateOf(b) - dateOf(a));
  }

  function render() {
    const root = document.getElementById('bcnr'); if (!root) return;
    const list = filtered();
    const from = Date.now() - state.days * DAY;

    const counts = {};
    Object.values(items).filter(a => dateOf(a) >= from && !a.hidden).forEach(a => (a.tags || []).forEach(t => counts[t] = (counts[t] || 0) + 1));
    // the 30 most common tags in view, shown A–Z (the selected tag always stays visible)
    const top = Object.entries(counts).sort((a, b) => b[1] - a[1]).slice(0, 30);
    if (state.tag && !top.some(([t]) => t === state.tag)) top.push([state.tag, counts[state.tag] || 0]);
    filterSummary();
    root.querySelector('#bcnr-tags').innerHTML = top.sort((a, b) => a[0].localeCompare(b[0], 'en', { sensitivity: 'base' }))
      .map(([t, n]) => `<button data-tag="${esc(t)}" class="${state.tag === t ? 'on' : ''}">${esc(t)} ${n}</button>`).join('');

    const playing = root.querySelector('#bcnr-audio').dataset.key;
    const groups = new Map();
    list.forEach(a => {
      const d = dateOf(a);
      const k = dayKey(d);
      if (!groups.has(k)) groups.set(k, { label: dayLabel(d) + (d > Date.now() ? ' · upcoming' : ''), items: [] });
      groups.get(k).items.push(a);
    });

    const note = state.sort === 'added'
      ? 'Sorted by when releases appeared on Bandcamp. Back-catalogue uploads show up here with their original year.'
      : 'Sorted by the release date set by the artist or label. Back-catalogue uploads carry their original date: switch to “Date added” to catch them.';
    let html = `<p class="note">${list.length} releases. ${note}</p>`;
    if (!list.length) html += '<p class="note" style="margin-top:30px">No releases match the filters yet.</p>';
    groups.forEach(g => {
      html += `<h2>${esc(g.label)}</h2><div class="grid">`;
      g.items.forEach(a => {
        const href = a.url || a.bandUrl || '#';
        const tags = [];
        if (isBackCatalogue(a)) tags.push(`<span class="tag old" title="Uploaded ${esc(dayLabel(a.added))}, originally released ${esc(dayLabel(a.released))}">back catalogue · ${new Date(a.released).getFullYear()}</span>`);
        else if (state.sort === 'added' && a.released > Date.now()) tags.push(`<span class="tag">out ${esc(dayLabel(a.released))}</span>`);
        if (a.preorder) tags.push('<span class="tag pre">pre-order</span>');
        if (a.physical) tags.push(`<span class="tag phys" title="${esc((a.formats || []).join(' · '))}">physical${a.soldOut ? ' · sold out' : ''}</span>`);
        if ((a.price || a.price === 0) && a.currency) tags.push(`<span class="tag">${esc(a.price)} ${esc(a.currency)}</span>`);
        (a.tags || []).slice(0, 3).forEach(t => tags.push(`<span class="tag g">#${esc(t)}</span>`));
        const showVia = a.followedVia && a.followedVia !== a.artist && a.followedVia !== a.label;
        const cls = ['card', a.hidden && 'hidden', lastVisit && a.firstSeen > lastVisit && 'new', a.key === playing && 'playing'].filter(Boolean).join(' ');
        html += `
          <div class="${cls}" data-key="${esc(a.key)}">
            <div class="art">
              <a href="${esc(href)}" target="_blank" rel="noopener"><img loading="lazy" src="${esc(art(a.artId))}" alt=""></a>
              <button class="play" title="Play preview">${a.key === playing ? '❚❚' : '▶'}</button>
              <button class="hide" title="${a.hidden ? 'Bring back' : 'Dismiss (only on this page)'}">${a.hidden ? '↺' : '×'}</button>
            </div>
            <div class="meta">
              <a class="t" href="${esc(href)}" target="_blank" rel="noopener">${esc(a.title)}</a>
              <a class="a" href="${esc(a.bandUrl || '#')}" target="_blank" rel="noopener">${esc(a.artist)}</a>
              ${a.label ? `<div class="l">${esc(a.label)}</div>` : showVia ? `<div class="l">via ${esc(a.followedVia)}</div>` : ''}
              <div class="tags">${tags.join('')}</div>
              <button class="wish${wishlist.has(a.key) ? ' on' : ''}" title="${wishlist.has(a.key) ? 'Remove from your Bandcamp wishlist' : 'Add to your Bandcamp wishlist'}">${wishlist.has(a.key) ? '♥ in wishlist' : '♡ wishlist'}</button>
            </div>
          </div>`;
      });
      html += '</div>';
    });
    const y = root.scrollTop;
    root.querySelector('#bcnr-main').innerHTML = html;
    root.scrollTop = y;
  }

  function setPlayIcon(icon) {
    const root = document.getElementById('bcnr'); if (!root) return;
    const key = root.querySelector('#bcnr-audio').dataset.key;
    root.querySelectorAll('.card').forEach(c => {
      const on = c.dataset.key === key;
      c.classList.toggle('playing', on);
      c.querySelector('.play').textContent = on ? icon : '▶';
    });
  }

  async function togglePlay(key) {
    const root = document.getElementById('bcnr');
    const audio = root.querySelector('#bcnr-audio');
    const np = root.querySelector('#bcnr-np');
    const a = items[key]; if (!a) return;
    if (audio.dataset.key === key) { audio.paused ? audio.play() : audio.pause(); return; }
    audio.pause();
    audio.dataset.key = key;
    np.innerHTML = `Loading <b>${esc(a.artist)}</b> – ${esc(a.title)}…`;
    setPlayIcon('…');
    try {
      const s = await freshStream(a);
      if (audio.dataset.key !== key) return;
      if (!s) { np.innerHTML = `No preview for <b>${esc(a.artist)}</b> – ${esc(a.title)}. <a target="_blank" rel="noopener" href="${esc(a.url || a.bandUrl)}">Open release</a>`; setPlayIcon('▶'); return; }
      audio.src = s.url;
      np.innerHTML = `<b>${esc(a.artist)}</b> – ${esc(s.title)} <span style="color:#999">(${esc(a.title)})</span> <a target="_blank" rel="noopener" href="${esc(a.url || a.bandUrl)}">open</a>`;
      await audio.play();
    } catch (e) {
      np.textContent = 'Could not load preview.'; setPlayIcon('▶');
    }
  }

  function playNext(dir) {
    const root = document.getElementById('bcnr');
    const cards = [...root.querySelectorAll('.card')];
    const i = cards.findIndex(c => c.dataset.key === root.querySelector('#bcnr-audio').dataset.key);
    const next = cards[i + dir];
    if (next) { togglePlay(next.dataset.key); next.scrollIntoView({ block: 'nearest', behavior: 'smooth' }); }
  }

  // ---------- boot ----------
  function boot() {
    harvestSidebar();
    addSidebarLink();
    if (location.hash === HASH) openPage();
  }
  window.addEventListener('hashchange', () => { location.hash === HASH ? openPage() : closePage(); });

  let tries = 0;
  (function wait() {
    if (document.querySelector('li.new-release') || tries++ > 20) boot();
    else setTimeout(wait, 250);
  })();
})();
