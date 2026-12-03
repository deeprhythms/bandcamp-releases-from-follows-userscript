# Bandcamp new releases, full page
 
A userscript that shows new releases from every artist and label you follow on Bandcamp on one full page.
 
Bandcamp's feed has a sidebar called "New releases from artists you follow". It holds the 40 most recent releases, about two weeks' worth, in a narrow column. This script goes through your whole follow list and shows the results as a grid you can sort, filter and listen through.
 
## What you get
 
- A grid of releases grouped by day, with cover, title, artist, label, price, pre-order and physical-format markers, and genre tags
- Sort by **release date** or by **date added** to Bandcamp. The second catches back-catalogue uploads that carry their original release date (a 2011 album uploaded last week).
- Time window from 2 weeks to a year
- Search by artist, title or label. More filters sit behind the **Show filters** link: out now or pre-orders only, physical only, in or not in your wishlist, new since your last visit, and genre tags (shown A–Z, case duplicates merged)
- Preview player with previous/next, continuing to the next release automatically
- A **wishlist** button on every card that adds the release to your Bandcamp wishlist, using the same request as Bandcamp's own "♡ wishlist" link
- Dismiss releases you're not interested in with the × on a cover (only on this page; nothing changes on Bandcamp). **Show dismissed** under Show filters brings them back.
## Install
 
1. Install a userscript manager: [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open [bandcamp-releases-from-follows.user.js](https://raw.githubusercontent.com/deeprhythms/bandcamp-releases-from-follows-userscript/main/bandcamp-releases-from-follows.user.js). The manager offers to install it, and later picks up new versions from the same address.
3. Log in to Bandcamp and open your feed: `https://bandcamp.com/<your-username>/feed`.
4. Click **open as full page ↗** under the sidebar list, or add `#releases` to the feed URL.
## The first run is slow on purpose
 
The script asks Bandcamp about each artist and label you follow, one at a time. Bandcamp limits how fast this can happen: requests that come too quickly get refused, and a burst can get your session blocked from the site for a few minutes.
 
So the script:
 
- sends one request every 1.5 seconds or more
- waits longer whenever Bandcamp asks it to slow down
- runs only while the full page is open, and continues where it stopped next time
With about 1,000 follows, the first full pass takes roughly 30 minutes. Pause and Resume are in the header. After the first pass, it re-checks only what is due: artists and labels with a release in the past year once a day, the rest once a week. The 40 sidebar releases are saved whenever you open the feed, so recent releases appear straight away.
 
## Release date and date added
 
Bandcamp shows two different dates for a release:
 
- **Release date**: set by the artist or label. It can be decades old for a reissue, or in the future for a pre-order.
- **Date added**: when the release appeared on Bandcamp.
The date added is exact for releases that pass through the feed sidebar. For the rest, the script records the day a release first appears in a discography it had already checked, so it can be up to a week late for less active labels. Releases found the first time an artist or label is checked have no date added. For those, the script uses the earlier of the release date and the day it first saw them.
 
A release uploaded more than a year after its release date gets a "back catalogue" tag.
 
## How it works
 
| Data | Source |
|---|---|
| Latest 40 releases with publish dates | `data-item-json` on the sidebar items of the feed page |
| Your follow list | `pagedata.feed.following_bands` on the feed page |
| Discography per artist/label | `POST /api/mobile/25/band_details` |
| Label, price, formats, tags, release date, preview | `POST /api/mobile/25/tralbum_details` |
| Your current wishlist | `POST /api/fancollection/1/wishlist_items` |
| Add to / remove from wishlist | `POST /collect_item_cb`, `POST /uncollect_item_cb`, through Bandcamp's own `Crumb.ajax` |
 
All requests go to bandcamp.com from your logged-in browser tab. Nothing is sent anywhere else.
 
Data is stored in your browser's `localStorage` for bandcamp.com, under keys starting with `bcnr.`. To reset, clear those keys or the site data for bandcamp.com.
 
## Limitations
 
- These are Bandcamp's internal endpoints, not a public API. They can change or stop working without notice.
- Followed fans are not included, only artists and labels.
- Preview links expire, so each one is fetched when you press play.
- Data lives in one browser. It doesn't sync between devices.
## License
 
MIT. See [LICENSE](LICENSE).
 
## Not affiliated with Bandcamp
 
This is an unofficial script. Use it at your own discretion and keep the request pace as it is.
 
