// Collects Trip.com's own photos and facts for the exact room types each target books.
// Usage: node room-photos.mjs <stays.json> <out.json>
// Output: { generated, stays: { <id>: { <target label>: [ { room, photos[], area, beds, window, floor, layout, smoking } ] } } }
// Photos are the listing's per-room-type gallery (physicRoomMap.pictureInfo), not the hotel-wide gallery.
import { chromium } from 'playwright';
import fs from 'node:fs';

const [, , CFG, OUT] = process.argv;
const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const big = u => u.replace(/(\.jpg|\.png|\.webp)(\?.*)?$/i, '_R_960_660_R5_D$1');

const browser = await chromium.launch({ headless: true, args: ['--disable-blink-features=AutomationControlled'] });
const ctx = await browser.newContext({ locale: 'en-NZ', userAgent: UA, viewport: { width: 1366, height: 900 } });
await ctx.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
const warm = await ctx.newPage();
await warm.goto('https://www.trip.com/hotels/?locale=en-XX&curr=NZD', { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
await warm.waitForTimeout(2500);
await warm.close();

async function roomMap(src, st) {
  const page = await ctx.newPage();
  try {
    const got = page.waitForResponse(r => r.url().includes('getHotelRoomListOversea'), { timeout: 45000 });
    await page.goto(`https://www.trip.com/hotels/detail/?cityId=${src.cityId}&hotelId=${src.hotelId}&checkIn=${st.checkIn}&checkOut=${st.checkOut}&adult=3&children=0&crn=${src.rooms || 1}&curr=NZD&barcurr=NZD&locale=en-XX`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    const d = (await (await got).json())?.data || {};
    if (d.htlSpiderActionErrorCode) throw new Error('anti-bot ' + d.htlSpiderActionErrorCode);
    return Object.values(d.physicRoomMap || {});
  } finally { await page.close(); }
}

const out = { generated: new Date().toISOString(), stays: {} };
for (const st of cfg.stays) {
  const src = st.sources.find(s => s.site === 'trip');
  if (!src) continue;
  let rooms;
  try { rooms = await roomMap(src, st); }
  catch (e) { console.log(`${st.id}: ERROR ${e.message}`); continue; }
  const res = {};
  for (const t of st.targets) {
    const seen = new Set();
    res[t.label] = t.parts.flatMap(p => rooms.filter(r => new RegExp(p.match, 'i').test((r.name || '').trim())))
      .filter(r => !seen.has(r.id) && seen.add(r.id))
      .map(r => ({
        room: r.name,
        photos: (r.pictureInfo || []).map(p => p.url).filter(Boolean).map(big).slice(0, 10),
        area: r.areaInfo?.title || null,
        beds: (r.noStandardBedInfos?.length ? r.noStandardBedInfos.join('; ') : r.bedInfo?.title) || null,
        window: r.windowInfo?.title || null,
        floor: r.floorInfo?.title || null,
        layout: r.houseTypeInfo?.houseTypeDesc?.join(', ') || null,
        smoking: r.smokeInfo?.title || null,
      }));
  }
  out.stays[st.id] = res;
  console.log(`${st.id}: ${Object.entries(res).map(([k, v]) => `${k} → ${v.map(x => `${x.room.slice(0, 40)} (${x.photos.length})`).join(' + ') || 'NO MATCH'}`).join(' | ')}`);
  await new Promise(z => setTimeout(z, 1200));
}
await browser.close();
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
