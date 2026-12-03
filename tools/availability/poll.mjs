// Checks live room availability and prices for the stays in a stays.json config (china-stays/live/ or china-stays/beijing-live/).
// Usage: node poll.mjs <stays.json> <previous availability.json or -> <out.json>
// Trip.com: reads the page's own getHotelRoomListOversea response. Booking.com: reads the room table.
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const [, , CFG, PREV, OUT] = process.argv;
const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
let prev = {};
try { if (PREV && PREV !== '-') prev = JSON.parse(fs.readFileSync(PREV, 'utf8')); } catch { prev = {}; }
const UA = process.platform === 'linux'
  ? 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36'
  : 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const HISTORY_CAP = 400;
// POLL_SITES=booking checks only those sites and carries the others over from the previous snapshot as they were.
const SITES = (process.env.POLL_SITES || 'trip,booking').split(',').map(x => x.trim());
const nights = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 864e5);
const money = s => { const m = String(s ?? '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/); return m ? +m[1] : null; };
const ymd = d => d.replace(/-/g, '');

export const urlFor = (src, st) => src.site === 'trip'
  ? `https://www.trip.com/hotels/detail/?cityId=${src.cityId}&hotelId=${src.hotelId}&checkIn=${st.checkIn}&checkOut=${st.checkOut}&adult=3&children=0&crn=${src.rooms || 1}&curr=NZD&barcurr=NZD&locale=en-XX`
  : `https://www.booking.com/hotel/cn/${src.slug}.en-gb.html?checkin=${st.checkIn}&checkout=${st.checkOut}&group_adults=3&no_rooms=${src.rooms || 1}&group_children=0&selected_currency=NZD`;

async function newPage(browser, locale) {
  const ctx = await browser.newContext({ locale, userAgent: UA, viewport: { width: 1366, height: 900 } });
  await ctx.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
  return [ctx, await ctx.newPage()];
}

// One Trip.com session for the whole run, warmed up on the home page first (fewer anti-bot hits).
let tripCtx = null;
async function tripPage(browser) {
  if (!tripCtx) {
    const [ctx, page] = await newPage(browser, 'en-NZ');
    tripCtx = ctx;
    await page.goto('https://www.trip.com/hotels/?locale=en-XX&curr=NZD', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(3000);
    await page.mouse.move(400, 300); await page.mouse.wheel(0, 600);
    await page.waitForTimeout(1500);
    await page.close();
  }
  return tripCtx.newPage();
}

async function pollTrip(browser, src, st) {
  const page = await tripPage(browser);
  const ctx = { close: () => page.close() };
  try {
    const got = page.waitForResponse(r => r.url().includes('getHotelRoomListOversea'), { timeout: 45000 });
    await page.goto(urlFor(src, st), { waitUntil: 'domcontentloaded', timeout: 60000 });
    const body = await (await got).json();
    const d = body?.data || {};
    if (d.htlSpiderActionErrorCode) throw new Error(`Trip.com anti-bot code ${d.htlSpiderActionErrorCode}`);
    if (!d.saleRoomMap && !d.isRoomListSoldOut) throw new Error('Trip.com sent no room list');
    const rooms = Object.values(d.saleRoomMap || {}).map(s => {
      const b = s.bookingStatusInfo || {};
      const remain = b.remainRoomQuantity;
      return {
        name: d.physicRoomMap?.[String(s.physicalRoomId)]?.name || s.name || '',
        guests: s.guestCountInfo?.guestCount ?? null,
        // Searched with crn=N rooms, Trip.com prices N rooms together; store the price of one room.
        total: (t => t == null ? null : Math.round(t / (src.rooms || 1) * 100) / 100)(money(s.totalPriceInfo?.total?.content) ?? money(s.priceInfo?.priceExplanation)),
        freeCancel: !!s.totalPriceInfo?.isFreeCancel,
        cancel: s.cancelInfo?.simpleDesc || s.cancelInfo?.title || '',
        pay: s.paymentInfo?.paymentTitleNew || s.paymentInfo?.subTitle || '',
        bookable: b.isBooking !== false && !b.isFullRoom,
        left: Number.isFinite(remain) && remain > 0 && remain < 100 ? remain : null,
      };
    }).filter(r => r.name);
    return { ok: true, soldOut: !!d.isRoomListSoldOut || !rooms.some(r => r.bookable), rooms };
  } finally { await ctx.close(); }
}

async function pollBooking(browser, src, st) {
  const [ctx, page] = await newPage(browser, 'en-GB');
  try {
    await page.goto(urlFor(src, st), { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForSelector('#hprt-table, #no_availability_msg, .soldout_property, [data-testid="property-section--content"]', { timeout: 25000 }).catch(() => {});
    await page.waitForTimeout(1500);
    const res = await page.evaluate(() => {
      const table = document.querySelector('#hprt-table');
      const text = document.body.innerText || '';
      const none = /no availability|not available on our site|sold out on your dates|There are no available/i.test(text) && !table;
      if (!table) return { table: false, none };
      let last = '';
      const rows = [...table.querySelectorAll('tbody tr')].map(tr => {
        const n = tr.querySelector('.hprt-roomtype-icon-link')?.textContent.trim();
        if (n) last = n;
        const opts = [...(tr.querySelector('select.hprt-nos-select')?.options || [])].map(o => +o.value).filter(Number.isFinite);
        const cond = (tr.querySelector('.hprt-table-cell-conditions')?.innerText || '').replace(/\s+/g, ' ').trim();
        const leftM = tr.innerText.match(/Only (\d+) (?:room|apartment|unit)s? left/i);
        const guests = tr.querySelectorAll('.hprt-table-cell-occupancy .bicon-occupancy, .hprt-table-cell-occupancy .c-occupancy-icons__adults i').length || null;
        return {
          name: last,
          price: tr.querySelector('.bui-price-display__value, .prco-valign-middle-helper')?.textContent.trim() || '',
          maxQty: opts.length ? Math.max(...opts) : 0,
          left: leftM ? +leftM[1] : null,
          cancel: (cond.match(/(Free cancellation[^•]*?)(?: •|$)|(Non-refundable)/i) || [])[0]?.replace(/ •$/, '') || '',
          freeCancel: /Free cancellation/i.test(cond),
          pay: (cond.match(/Pay (?:the property|online|nothing)[^•]*/i) || [''])[0].trim(),
          guests,
        };
      });
      return { table: true, rows };
    });
    if (!res.table) {
      if (res.none) return { ok: true, soldOut: true, rooms: [] };
      throw new Error('Booking.com page had no room table (blocked or changed)');
    }
    const money = s => { const m = String(s ?? '').replace(/,/g, '').match(/(\d+(?:\.\d+)?)/); return m ? +m[1] : null; };
    const rooms = res.rows.filter(r => r.name).map(r => ({
      name: r.name, guests: r.guests, total: money(r.price), freeCancel: r.freeCancel, cancel: r.cancel, pay: r.pay,
      bookable: r.maxQty > 0 && money(r.price) != null, left: r.left ?? (r.maxQty > 0 && r.maxQty < 5 ? r.maxQty : null),
    }));
    return { ok: true, soldOut: !rooms.some(r => r.bookable), rooms };
  } finally { await ctx.close(); }
}

// Cheapest bookable way to get every part of a target from one source.
function evalTarget(t, src, st) {
  if (!src?.ok) return null;
  const n = nights(st.checkIn, st.checkOut);
  let total = 0, freeCancel = true, cancel = '', left = null, missing = [], picked = [];
  for (const part of t.parts) {
    const re = new RegExp(part.match, 'i');
    const cands = src.rooms.filter(r => re.test(r.name.trim()) && r.bookable && r.total != null)
      .sort((a, b) => (b.freeCancel - a.freeCancel) || (a.total - b.total));
    const ok = cands.filter(r => r.left == null || r.left >= part.qty);
    const c = ok[0];
    if (!c) {
      const label = (src.rooms.find(r => re.test(r.name.trim()))?.name || part.match.replace(/^\^|\$$/g, '')).split(/\s+(?:MAX|\[)/)[0];
      missing.push(cands[0] ? `${label}: only ${cands[0].left} left, need ${part.qty}` : `${label}: sold out`);
      continue;
    }
    picked.push({ name: c.name, qty: part.qty, total: c.total });
    total += c.total * part.qty;
    freeCancel = freeCancel && c.freeCancel;
    cancel = cancel || c.cancel;
    if (c.left != null) left = left == null ? c.left : Math.min(left, c.left);
  }
  if (missing.length) return { site: src.site, available: false, missing };
  return { site: src.site, available: true, total: Math.round(total), perNight: Math.round(total / n), freeCancel, cancel, left, picked };
}

const now = new Date().toISOString();
const browser = await chromium.launch({ headless: !process.env.POLL_HEADFUL, args: ['--disable-blink-features=AutomationControlled'] });
const out = { generated: now, runner: process.env.GITHUB_ACTIONS ? 'github' : 'local', stays: {} };

for (const st of cfg.stays) {
  const before = prev.stays?.[st.id] || {};
  const sources = [];
  for (const src of st.sources) {
    const old = (before.sources || []).find(s => s.site === src.site);
    if (!SITES.includes(src.site)) {
      sources.push(old ? { ...old, url: urlFor(src, st) } : { site: src.site, url: urlFor(src, st), ok: false, error: 'Not checked yet' });
      continue;
    }
    let r;
    for (let attempt = 1; attempt <= 2 && !r?.ok; attempt++) {
      try { r = await (src.site === 'trip' ? pollTrip : pollBooking)(browser, src, st); }
      catch (e) { r = { ok: false, error: String(e.message || e).slice(0, 200) }; }
      if (!r.ok && attempt === 1) await new Promise(z => setTimeout(z, 4000));
    }
    const url = urlFor(src, st);
    if (r.ok) sources.push({ site: src.site, url, checkedAt: now, ...r });
    else if (old?.ok) sources.push({ ...old, url, stale: true, lastError: r.error, lastErrorAt: now });
    else sources.push({ site: src.site, url, ok: false, error: r.error, checkedAt: now });
    console.log(`${st.id} ${src.site}: ${r.ok ? (r.soldOut ? 'SOLD OUT' : `${r.rooms.length} rates`) : 'ERROR ' + r.error}`);
  }
  const history = before.history || {};
  const targets = st.targets.map(t => {
    const options = sources.filter(s => !t.site || s.site === t.site).map(s => evalTarget(t, s, st)).filter(Boolean);
    const best = options.filter(o => o.available).sort((a, b) => a.total - b.total)[0] || null;
    const key = t.label;
    const h = history[key] = (history[key] || []);
    const val = best ? best.total : (options.length ? 0 : null); // 0 = checked and unavailable, null = could not check
    if (val !== null && (!h.length || h[h.length - 1][1] !== val)) h.push([now, val]);
    if (h.length > HISTORY_CAP) h.splice(0, h.length - HISTORY_CAP);
    return { label: t.label, privacy: t.privacy, note: t.note, best, options };
  });
  out.stays[st.id] = { sources, targets, history };
  await new Promise(z => setTimeout(z, 1500));
}
await browser.close();
fs.mkdirSync(path.dirname(path.resolve(OUT)), { recursive: true });
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
const bad = Object.values(out.stays).flatMap(s => s.sources).filter(s => !s.ok || s.stale).length;
console.log(`wrote ${OUT} (${bad} source(s) failed or stale)`);
