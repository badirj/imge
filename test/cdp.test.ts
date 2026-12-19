import { expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { CdpAttachment } from '../src/cdp/attach.js';

async function freePort(): Promise<number> {
  return new Promise(resolve => { const server = createServer().listen(0, () => { const { port } = server.address() as { port: number }; server.close(() => resolve(port)); }); });
}

// A Chrome that belongs to "another application": imge attaches to it, records, and must leave it running.
test('attaching over CDP records events and disconnecting leaves the browser running', async () => {
  const port = await freePort();
  const profile = await mkdtemp(join(tmpdir(), 'imge-cdp-'));
  const owner = await chromium.launchPersistentContext(profile, { channel: 'chrome', headless: true, args: [`--remote-debugging-port=${port}`] });
  try {
    const page = owner.pages()[0] || await owner.newPage();
    const endpoint = `http://127.0.0.1:${port}`;
    const attachment = await CdpAttachment.connect(endpoint);
    await page.setContent('<button onclick="console.error(`imge-test-error`)">Go</button>');
    await page.click('button');
    await new Promise(resolve => setTimeout(resolve, 200));
    expect(attachment.events.drain().some(event => event.type === 'console-error' && event.text.includes('imge-test-error'))).toBe(true);
    const shot = await attachment.capture();
    expect(shot.png?.length).toBeGreaterThan(100);
    expect(shot.viewport?.width).toBeGreaterThan(0);
    await attachment.disconnect();
    expect(attachment.connected).toBe(false);
    // The owner's browser and page still work, and its CDP endpoint still answers.
    expect((await fetch(`${endpoint}/json/version`)).ok).toBe(true);
    expect(await page.evaluate(() => 1 + 1)).toBe(2);
    expect(owner.pages().length).toBeGreaterThan(0);
  } finally {
    await owner.close();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}, 60_000);
