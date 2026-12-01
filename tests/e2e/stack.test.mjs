// Ring stacks: up to 3 rings on one finger (placed just above each other), a full finger replaces its top ring,
// removing a ring closes the gap, and a saved / shared look puts the whole stack back in the same order.
// Product page ("Try more pieces"): tapping a ring card stacks it on the current finger.
import { chromium } from 'playwright';
const ORIGIN = 'http://localhost:8811';
const products = Array.from({ length: 4 }, (_, i) => ({ key: String(1000 + i), title: `Ring ${i + 1}`, image: `${ORIGIN}/public/viewer/products/metal-${'YWRP'[i]}.png`, price: 100, url: null, tryon: null, available: true, metal: 'Y' }));
const hash = Buffer.from(JSON.stringify({ currency: 'USD', locale: 'en', origin: ORIGIN, current: '1000', products })).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const results = []; const check = (n, ok, x = '') => results.push(`${ok ? 'PASS' : 'FAIL'}  ${n}${x ? '  — ' + x : ''}`);
process.on('exit', () => console.log(results.join('\n')));
const browser = await chromium.launch({ executablePath: process.env.CHROME, args: ['--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
const page = await browser.newPage({ viewport: { width: 1400, height: 900 } });
await page.addInitScript(() => { try { localStorage.setItem('ringTryonTour', '1'); } catch {} });
const errors = []; page.on('pageerror', e => errors.push(e.message));
await page.route('**/public/viewer/index.html*', async route => {
  const res = await route.fetch(); let body = await res.text();
  body = body.replace('renderer.setAnimationLoop(frame);',
    'window.__t = { state, setTone, rangeOf, stackBounds, activate, activeKey, placeNew, removeRing, lookData, applyLookData, stackLabel, handRings, STACK_MAX }; renderer.setAnimationLoop(frame);');
  await route.fulfill({ response: res, body });
});
await page.goto(`${ORIGIN}/public/viewer/index.html#c=${hash}`);
await page.waitForFunction(() => window.__t && !document.getElementById('loading'), null, { timeout: 30000 });
await page.waitForTimeout(500);

// [label, product key, slide] of every ring on the hand on screen, base of each finger first
const rings = () => page.evaluate(() => __t.handRings(__t.state.side).filter(r => r[0] !== 'wrist')
  .map(([k, pid, , slide]) => [__t.stackLabel(k), pid.replace(/^s/, ''), slide]));

// Product page: the "Try more pieces" list, tap = stack on the current finger
check('Product page shows "Try more pieces"', await page.locator('#morePick .ringcard').count() >= 3);
await page.click('#morePick .ringcard[data-id="s1001"]'); await page.waitForTimeout(300);
await page.click('#morePick .ringcard[data-id="s1002"]'); await page.waitForTimeout(300);
let r = await rings();
check('Tapping 2 ring cards stacks them: 3 rings on the ring finger', r.length === 3 && r.every(x => x[0].startsWith('Ring finger · ')), JSON.stringify(r));
check('Stacked rings sit above each other, in order', r[0][2] < r[1][2] && r[1][2] < r[2][2], JSON.stringify(r.map(x => x[2])));
check('Stack labels count from the base', r.map(x => x[0]).join('|') === 'Ring finger · 1 of 3|Ring finger · 2 of 3|Ring finger · 3 of 3');

// a full finger (3 rings) takes no 4th one — nothing is replaced or swapped
await page.evaluate(() => __t.placeNew('s1003', 'ring'));
r = await rings();
check('Full finger: a 4th ring is refused, the stack stays the same', r.length === 3 && r.map(x => x[1]).join() === '1000,1001,1002', JSON.stringify(r));

// dragging a ring along its finger can't pass through the ring above / below it
const order = await page.evaluate(() => {
  const ks = __t.handRings(__t.state.side).map(r => r[0]).filter(k => k.startsWith('ring'));
  return ks.map(k => [k, k === __t.activeKey() ? __t.state.slide : __t.state.worn[k].slide]).sort((a, b) => a[1] - b[1]).map(x => x[0]);
});
const bounds = await page.evaluate(k => { __t.activate(k);                      // the bottom ring, dragged up past the others
  return __t.stackBounds('ring', { finger0: 'ring', slide0: __t.state.slide }); }, order[0]);
const others = (await rings()).filter(x => x[0].startsWith('Ring finger')).map(x => x[2]).sort((a, b) => a - b);
check('A ring can\'t be dragged over the ring above it', bounds[1] < others[1], JSON.stringify({ bounds, others }));

// a ring only once on the hand: 1001 is already on the ring finger → not added again (on any finger)
const n0 = (await rings()).length;
await page.evaluate(() => __t.placeNew('s1001', 'middle'));
check('The same ring can\'t be put on the hand twice', (await rings()).length === n0 && !(await rings()).some(x => x[0] === 'Middle finger'), JSON.stringify(await rings()));

await page.evaluate(() => __t.placeNew('s1003', 'middle'));   // 1003 isn't on the hand yet
r = await rings();
check('Another finger still takes its own ring', r.some(x => x[0] === 'Middle finger' && x[1] === '1003'), JSON.stringify(r));

const before = await rings();
const middle = await page.evaluate(() => __t.handRings(__t.state.side).find(([k]) => __t.stackLabel(k) === 'Ring finger · 2 of 3')[0]);
await page.evaluate(k => __t.removeRing(k), middle);
r = (await rings()).filter(x => x[0].startsWith('Ring finger'));
const ringBefore = before.filter(x => x[0].startsWith('Ring finger'));
const gapBefore = ringBefore[1][2] - ringBefore[0][2];
const maxSlide = await page.evaluate(() => __t.rangeOf('ring')[1]);
// the stack is re-centred evenly: no empty gap left, both rings still under the middle joint
check('Removing a ring closes the gap in the stack', r.length === 2 && r[1][2] - r[0][2] <= gapBefore + .01 && r[1][2] <= maxSlide + .01, JSON.stringify({ r, gapBefore, maxSlide }));

const look = await page.evaluate(() => __t.lookData());
const saved = await rings();
await page.evaluate(d => __t.applyLookData(d), look);
const back = await rings();
check('A saved / shared look puts the stack back in the same order',
  JSON.stringify(back.map(x => [x[0], x[1]])) === JSON.stringify(saved.map(x => [x[0], x[1]])), JSON.stringify({ saved, back }));

// the skin tone is saved with the look and comes back with it
await page.evaluate(() => { __t.setTone(80); });
const toned = await page.evaluate(() => __t.lookData());
await page.evaluate(() => { __t.setTone(10); });
await page.evaluate(d => __t.applyLookData(d), toned);
check('A look keeps the skin tone it was saved with', toned.t === 80 && await page.evaluate(() => Math.round(__t.state.tone)) === 80, JSON.stringify({ saved: toned.t, now: await page.evaluate(() => __t.state.tone) }));

check('No page errors', !errors.length, errors.join(' | '));
await browser.close();
