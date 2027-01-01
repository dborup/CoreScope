'use strict';
const assert = require('assert');
const { createHash } = require('node:crypto');
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://localhost:13581';
if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(BASE).hostname)) throw new Error('Local test server required');
const names = ['Å', 'Ø', 'Æ', 'Z'];
// Shapes checked against ChannelAnalyticsResponse / AreaAnalyticsResponse.
const channels = { activeChannels: 4, decryptable: 4, topSenders: [], channelTimeline: [], msgLengths: [],
  channels: names.map((name,i)=>({name, hash:i, messages:i+1, senders:i+1, encrypted:false, lastActivity:`2026-01-0${i+1}T00:00:00Z`})) };
const areas = { density: names.map((label,i)=>({label,total:i+1,active:i+1,degraded:0,silent:0,roleCounts:{}})),
  bridgeNodes:names.map((name,i)=>({name,label:name,publicKey:String(i).repeat(64),edgeCount:i+1,otherAreaCount:i+1,otherAreas:[]})),
  positionGaps:names.map((label,i)=>({label,realFix:i+1,approximated:1})), estimatedNodes:[] };
const hashes = { distribution:{1:0,2:4,3:0},total:4,hourly:[],topHops:[],
  // #2052: Nodes by hash size (HashSizeNode rows) replaced the adopters table.
  nodes:names.map((name,i)=>({pubkey:String(i).repeat(64),name,role:'repeater',hashSize:2,evidence:'confirmed',evidenceSource:'advert',adverts:i+1,lastAdvert:`2026-01-0${i+1}T00:00:00Z`,kommune:null,postnummer:null})),
  multiByteNodes:[],oneByteNodes:[],multiByteCapability:[] };
(async()=>{
  const browser = await chromium.launch({headless:true,executablePath:process.env.CHROMIUM_PATH || undefined});
  try {
    const page = await browser.newPage({locale:'da-DK'});
    for (const [path, body] of [['channels',channels],['areas',areas],['hash-sizes',hashes]]) {
      await page.route('**/api/analytics/'+path+'*', route=>route.fulfill({json:body}));
    }
    async function load(tab,table) {
      await page.goto(BASE+'/#/analytics?tab='+tab);
      await page.locator(table+' tbody tr').first().waitFor();
      await page.waitForTimeout(500); // existing delayed Hash Stats handler/theme refresh
    }
    // innerText: the Node cell of #hashNodesTable also holds the line a phone
    // shows under the name, hidden here.
    const firstCells = table=>page.locator(table+' tbody tr').evaluateAll(rows=>rows.filter(r=>r.cells.length>1).map(r=>r.cells[0].innerText.trim()));
    async function exercise(table,attr,text,numeric) {
      const selector=table+' th['+attr+'="'+text+'"]';
      await page.locator(selector).focus();
      await page.keyboard.press('Enter');
      assert.equal(await page.locator(selector).getAttribute('aria-sort'),'ascending');
      assert.deepEqual(await firstCells(table),['Z','Æ','Ø','Å']);
      assert(await page.locator(selector).evaluate(el=>el===document.activeElement),'focus survives sort');
      await page.keyboard.press('Space');
      assert.equal(await page.locator(selector).getAttribute('aria-sort'),'descending');
      assert.deepEqual(await firstCells(table),names);
      assert(await page.locator(selector).evaluate(el=>el===document.activeElement));
      await page.keyboard.press('Tab');
      assert(await page.evaluate(()=>document.activeElement.matches('th[tabindex="0"]')),'Tab reaches next header');
      const numericSelector=table+' th['+attr+'="'+numeric+'"]';
      await page.locator(numericSelector).click();
      assert.equal(await page.locator(numericSelector).getAttribute('aria-sort'),'descending');
      assert.equal(await page.locator(table+' .sort-arrow:not([aria-hidden="true"])').count(),0);
    }
    await load('channels','#channelsTable');
    await exercise('#channelsTable','data-sort-col','name','senders');
    await page.reload();
    await page.locator('#channelsTable th[data-sort-col="senders"][aria-sort="descending"]').waitFor();

    // #1368: the API can return two decoded channel identities and one
    // opaque bucket sharing a byte. A local key hash match must not relabel
    // the opaque bucket as a verified channel or send the key to the server.
    const syntheticKey = Buffer.alloc(16, 0x42).toString('hex');
    const byte = createHash('sha256').update(Buffer.from(syntheticKey, 'hex')).digest()[0];
    const hash = String(byte);
    const collisionRows = [
      {hash, name:'Public', messages:2, senders:1, encrypted:false},
      {hash, name:'Approved', messages:1, senders:1, encrypted:false},
      {hash, name:'ch'+hash, messages:3, senders:0, encrypted:true}
    ].map(c=>({...c, lastActivity:'2026-01-01T00:00:00Z'}));
    const collisionData = {activeChannels:3, decryptable:2, topSenders:[], msgLengths:[],
      channels:collisionRows, channelTimeline:collisionRows.map(c=>({
        hour:'2026-01-01T00', channel:c.name, hash:c.hash, count:c.messages, encrypted:c.encrypted
      }))};
    await page.unroute('**/api/analytics/channels*');
    await page.route('**/api/analytics/channels*', route=>route.fulfill({json:collisionData}));
    let leakedKey = false;
    page.on('request', request=>{ if ((request.url()+' '+(request.postData() || '')).includes(syntheticKey)) leakedKey = true; });
    await page.evaluate(key=>localStorage.setItem('corescope_channel_keys', JSON.stringify({'Local-key-hint':key})), syntheticKey);
    await page.reload();
    const opaqueRow = page.locator('#channelsTable tbody tr[data-value="#/channels"]');
    await opaqueRow.getByText('Encrypted (0x'+byte.toString(16).toUpperCase().padStart(2,'0')+') — possible key: Local-key-hint', {exact:true}).waitFor();
    assert.equal(await opaqueRow.locator('td').nth(2).innerText(), '3');
    assert.equal(await page.locator('#channelsTable tbody tr[data-value="#/channels/Public"] td').nth(2).innerText(), '2');
    assert.equal(await page.locator('#channelsTable tbody tr[data-value="#/channels/Approved"] td').nth(2).innerText(), '1');
    assert.equal(await page.locator('svg[aria-label="Channel message activity over time"] polyline').count(), 3);
    assert(!leakedKey, 'locally stored PSK was sent to the server');

    await load('areas','#areasDensity table');
    await exercise('#areasDensity table','data-sort-col','area','total');
    await exercise('#areasBridgeNodes table','data-sort-col','node','edgeCount');
    await exercise('#areasPositionGaps table','data-sort-col','area','realFix');
    await load('hashsizes','#hashNodesTable');
    await exercise('#hashNodesTable','data-hash-sort','name','adverts');
    assert((await page.evaluate(()=>location.hash)).includes('hsdir=desc'));
    await page.reload();
    await page.locator('#hashNodesTable th[data-hash-sort="adverts"][aria-sort="descending"]').waitFor();
    await page.goto(BASE+'/#/analytics?tab=hashsizes&hssort=adverts&hsdir=asc');
    await page.reload();
    await page.locator('#hashNodesTable th[data-hash-sort="adverts"][aria-sort="ascending"]').waitFor();
    assert.deepEqual(await firstCells('#hashNodesTable'),names);
    await page.locator('#hashNodesTable th[data-hash-sort="name"]').focus();
    if (process.env.SCREENSHOT_PATH) await page.screenshot({path:process.env.SCREENSHOT_PATH,fullPage:true});
    console.log('PASS: five analytics tables, Danish collation, Enter/Space/Tab, focus, numeric defaults, persistence and explicit asc deep link');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
