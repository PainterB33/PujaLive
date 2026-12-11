import path from 'node:path';
import { expect, test, type Browser, type BrowserContext } from '@playwright/test';
import { Client } from 'pg';

/**
 * RNF-013 / §9 E2E: publish → two users bid → auction closes → winner pays
 * with PAYMENT_PROVIDER=fake. Runs against the compiled app served by the
 * backend (SPA + API on one origin).
 *
 * Auctions cannot be shorter than 2 minutes (RN-10), so the spec shrinks
 * `starts_at`/`closes_at` directly in Postgres — the UI, SSE, sweeper, bids
 * and payment flow all stay real.
 */

const BASE_URL = process.env.E2E_BASE_URL ?? 'http://localhost:3000';
const DATABASE_URL =
  process.env.E2E_DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/pujalive';
const LOT_PHOTO = path.join(__dirname, '..', 'fixtures', 'lot.png');

const pad = (n: number): string => String(n).padStart(2, '0');
const localDateTime = (date: Date): string =>
  `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}` +
  `T${pad(date.getHours())}:${pad(date.getMinutes())}`;

async function registerUser(context: BrowserContext, name: string, email: string): Promise<void> {
  // context.request shares the cookie jar with the browser context, so the
  // session cookie set by /auth/register is sent on subsequent page loads.
  const res = await context.request.post(`${BASE_URL}/api/auth/register`, {
    data: { name, email, password: 'password123' },
  });
  expect(res.ok(), `register ${email}`).toBeTruthy();
}

async function newUser(browser: Browser, name: string, tag: string): Promise<BrowserContext> {
  const context = await browser.newContext({ baseURL: BASE_URL });
  await registerUser(context, name, `e2e-${tag}-${Date.now()}@example.com`);
  return context;
}

async function setAuctionWindow(auctionId: string, liveSeconds: number, closeInSeconds: number) {
  const db = new Client({ connectionString: DATABASE_URL });
  await db.connect();
  try {
    await db.query(
      `UPDATE auctions
       SET starts_at = now() - ($2 || ' seconds')::interval,
           closes_at = now() + ($3 || ' seconds')::interval
       WHERE id = $1`,
      [auctionId, String(liveSeconds), String(closeInSeconds)],
    );
  } finally {
    await db.end();
  }
}

test('publish → two bids → close → winner pays (fake provider)', async ({ browser }) => {
  const runId = Date.now();
  const seller = await newUser(browser, 'E2E Seller', `seller-${runId}`);
  const sellerPage = await seller.newPage();

  // 1. Publish through the real form (multipart photo upload).
  await sellerPage.goto('/auctions/new');
  await sellerPage.locator('#f-title').fill('E2E lote relámpago');
  await sellerPage.locator('#f-description').fill('Lote de prueba E2E.');
  await sellerPage.locator('#f-category').selectOption('electronics');
  await sellerPage.locator('#f-starting').fill('50000');
  await sellerPage.locator('#f-increment').fill('5000');
  await sellerPage.locator('#f-starts').fill(localDateTime(new Date(Date.now() + 5 * 60_000)));
  await sellerPage.locator('#f-duration').fill('2');
  await sellerPage.locator('#f-photo').setInputFiles(LOT_PHOTO);
  await sellerPage.locator('button[type="submit"]').click();
  await sellerPage.waitForURL(/\/auctions\/[0-9a-f-]{36}/);

  const auctionUrl = sellerPage.url();
  const auctionId = auctionUrl.split('/auctions/')[1];

  // Make it live now and give the bidders a comfortable window.
  await setAuctionWindow(auctionId, 5, 60);

  // 2. Two bidders place bids through the live room UI.
  const bidderOne = await newUser(browser, 'E2E Bidder One', `b1-${runId}`);
  const pageOne = await bidderOne.newPage();
  await pageOne.goto(auctionUrl);
  await pageOne.locator('#bid-amount').fill('60000');
  await pageOne.locator('.bid-form button[type="submit"]').click();
  await expect(pageOne.locator('#bid-amount')).toHaveValue('', { timeout: 15_000 });

  const bidderTwo = await newUser(browser, 'E2E Bidder Two', `b2-${runId}`);
  const pageTwo = await bidderTwo.newPage();
  await pageTwo.goto(auctionUrl);
  await pageTwo.locator('#bid-amount').fill('90000');
  await pageTwo.locator('.bid-form button[type="submit"]').click();
  await expect(pageTwo.locator('#bid-amount')).toHaveValue('', { timeout: 15_000 });

  // 3. Close the auction shortly; the sweeper finalizes it and crowns bidder two.
  //    "Adjudicado" only renders once winnerAlias is persisted — the plain
  //    "finalizada" status is clock-derived and can show before the sweep.
  await setAuctionWindow(auctionId, 0, 8);
  await pageTwo.reload();
  await expect(pageTwo.getByText(/adjudicado|sold/i).first()).toBeVisible({ timeout: 60_000 });
  await pageTwo.reload();

  // 4. Winner pays through the fake hosted checkout and lands back paid.
  await expect(pageTwo.getByText(/pago pendiente|payment pending/i)).toBeVisible({
    timeout: 30_000,
  });
  await Promise.all([
    pageTwo.waitForURL(/payment=success/, { timeout: 30_000 }),
    pageTwo.getByRole('button', { name: /pagar ahora|pay now/i }).click(),
  ]);
  await expect(pageTwo.getByText(/pago confirmado|payment confirmed/i)).toBeVisible({
    timeout: 30_000,
  });

  await seller.close();
  await bidderOne.close();
  await bidderTwo.close();
});
