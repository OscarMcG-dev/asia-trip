// Collects each stay's Trip.com "Property Policies" text (check-in/out times, how you get in) and luggage mentions.
// Usage: node policies.mjs <stays.json> <out.json>
// Output: { generated, stays: { <id>: { policy, luggage[] } } }; tools/build_shsz.py parses it into meta.arrive.
import { chromium } from 'playwright';
import fs from 'node:fs';

const [, , CFG, OUT] = process.argv;
const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8'));
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36';
const browser = await chromium.launch({ headless: true, args: ['--disable-blink-features=AutomationControlled'] });
const ctx = await browser.newContext({ locale: 'en-NZ', userAgent: UA, viewport: { width: 1366, height: 900 } });
await ctx.addInitScript(() => { Object.defineProperty(navigator, 'webdriver', { get: () => undefined }); });
const out = { generated: new Date().toISOString(), stays: {} };
for (const st of cfg.stays) {
  const src = st.sources.find(s => s.site === 'trip');
  if (!src) continue;
  const page = await ctx.newPage();
  try {
    await page.goto(`https://www.trip.com/hotels/detail/?cityId=${src.cityId}&hotelId=${src.hotelId}&checkIn=${st.checkIn}&checkOut=${st.checkOut}&adult=3&children=0&crn=${src.rooms || 1}&curr=NZD&locale=en-XX`, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.waitForTimeout(6000);
    for (let k = 0; k < 4; k++) { await page.mouse.wheel(0, 5000); await page.waitForTimeout(1200); }
    const t = await page.evaluate(() => document.body.innerText);
    const policy = (t.split('Property Policies')[1] || '').split(/Guests Accepted|Child policies/)[0].trim();
    const luggage = [...new Set(t.match(/[^\n]*luggage[^\n]*/gi) || [])].slice(0, 6);
    out.stays[st.id] = { policy, luggage };
    console.log(`${st.id}: ${policy.split('\n')[1] || 'NO POLICY'}`);
  } catch (e) { console.log(`${st.id}: ERROR ${e.message}`); }
  await page.close();
}
await browser.close();
fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
