// After the request is sent (and the fee paid), Tom texts the customer to set up a call and the visit (Tom, 12/14).
// There is no booking calendar (decided 12/8): the site must say Tom will be in touch, and never link to one.
const { test, expect } = require('@playwright/test');
const { openSite, openEstimator, next, pick, agree, FORM_URL } = require('./helpers');

async function finish(page) {
  await openEstimator(page);
  await next(page);
  await page.locator('[data-multi="types"][data-value="patio"]').click();
  await next(page); await next(page); await next(page);
  await page.locator('[data-text="zip"]').fill('27511');
  await next(page);
  await pick(page, 'fit', 'yes');
  await agree(page);
  await page.locator('[data-text="c.name"]').fill('Pat Doe');
  await page.locator('[data-text="c.phone"]').fill('919-555-0199');
  await page.locator('[data-text="c.email"]').fill('pat@example.com');
  await page.locator('[data-text="c.address"]').fill('101 Main St, Cary');
  await next(page);
  await expect(page.locator('#quote-dialog .q-pay')).toContainText(/Tom texts you/i);
  await expect(page.locator('#quote-dialog .q-facts')).toContainText(/Tuesdays and Thursdays/i);
  await expect(page.locator('#quote-dialog .q-facts')).toContainText(/refund/i);
  await page.locator('[data-paid]').click();
}

test('after paying, "You\'re all set" says Tom will text within one business day, with his number', async ({ page }) => {
  await openSite(page, { site: { formEndpoint: FORM_URL, stripePaymentLink: '' } });
  await finish(page);
  const dlg = page.locator('#quote-dialog');
  await expect(dlg.locator('.q-title')).toHaveText(/all set/i);
  // The "Tom will text you" message is a big highlighted panel, not small print.
  const panel = dlg.locator('.q-next-up');
  await expect(panel).toBeVisible();
  await expect(panel.locator('.q-next-big')).toHaveText(/tom will text you within one business day/i);
  await expect(panel).toContainText('919-555-0199');          // the customer's own number
  await expect(panel).toContainText('(919) 665-7652');        // the number Tom texts from
  const size = await panel.locator('.q-next-big').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  expect(size).toBeGreaterThanOrEqual(24);
  await expect(dlg.locator('a[href^="tel:"]')).toHaveAttribute('href', 'tel:9196657652');
});

test('first screen: content fills the middle, the only button is centred', async ({ page }) => {
  await openSite(page);
  await openEstimator(page);
  const dlg = page.locator('#quote-dialog');
  await expect(dlg.locator('.q-how li')).toHaveCount(3);
  await expect(dlg.locator('.q-back')).toBeHidden();
  const btn = await dlg.locator('.q-next').boundingBox();
  const foot = await dlg.locator('.q-foot').boundingBox();
  const offCentre = Math.abs((btn.x + btn.width / 2) - (foot.x + foot.width / 2));
  expect(offCentre, 'button centred in the footer').toBeLessThan(3);
});

test('the price range must be acknowledged as "not final" before booking', async ({ page }) => {
  const { posts } = await openSite(page, { site: { formEndpoint: FORM_URL, stripePaymentLink: '' } });
  await openEstimator(page);
  await next(page);
  await page.locator('[data-multi="types"][data-value="patio"]').click();
  await next(page); await next(page); await next(page);
  await page.locator('[data-text="zip"]').fill('27511');
  await next(page);
  await pick(page, 'fit', 'yes');
  const dlg = page.locator('#quote-dialog');
  await expect(dlg.locator('.q-title')).toHaveText(/before you book/i);
  await expect(dlg).toContainText(/price range works for me and I'd like to book a consultation/i);
  await expect(dlg).toContainText(/estimate, not a final quote/i);
  await next(page);                                             // box not ticked
  await expect(dlg.locator('.q-error')).toHaveText(/check the box/i);
  await expect(dlg.locator('.q-title')).toHaveText(/before you book/i);
  await dlg.locator('[data-agree]').check();
  await expect(dlg.locator('.q-error')).toHaveText('');
  await next(page);
  await expect(dlg.locator('[data-text="c.name"]')).toBeVisible();
  expect(posts).toHaveLength(0);
  // Going Back keeps the box ticked.
  await dlg.locator('.q-back').click();
  await expect(dlg.locator('[data-agree]')).toBeChecked();
});

test('the "close, a little high" path also asks for the checkbox', async ({ page }) => {
  await openSite(page, { site: { formEndpoint: FORM_URL, stripePaymentLink: '' } });
  await openEstimator(page);
  await next(page);
  await page.locator('[data-multi="types"][data-value="patio"]').click();
  await next(page); await next(page); await next(page);
  await page.locator('[data-text="zip"]').fill('27511');
  await next(page);
  await pick(page, 'fit', 'close');
  await next(page);                                             // keep the plan
  await expect(page.locator('#quote-dialog .q-title')).toHaveText(/before you book/i);
});

test('no step links to a booking calendar', async ({ page }) => {
  await openSite(page, { site: { formEndpoint: FORM_URL, stripePaymentLink: '' } });
  await finish(page);
  await expect(page.locator('a[href*="book.html"], a[href*="calendly"], .q-book')).toHaveCount(0);
});

test('"More than I planned": no way to send info without paying; "Plan something smaller" starts over', async ({ page }) => {
  const { posts } = await openSite(page, { site: { formEndpoint: FORM_URL, stripePaymentLink: '' } });
  await openEstimator(page);
  await next(page);
  await page.locator('[data-multi="types"][data-value="patio"]').click();
  await next(page); await next(page); await next(page);
  await page.locator('[data-text="zip"]').fill('27511');
  await next(page);
  await pick(page, 'fit', 'no');
  const dlg = page.locator('#quote-dialog');
  await expect(dlg.locator('.q-title')).toHaveText(/thanks for being upfront/i);
  await expect(dlg.locator('[data-pick="over"]')).toHaveCount(1);
  await expect(dlg).not.toContainText(/send my info|no fee/i);
  await expect(dlg.locator('.q-next')).toBeHidden();
  await pick(page, 'over', 'smaller');
  await expect(dlg.locator('[data-multi="types"]').first()).toBeVisible();
  expect(posts).toHaveLength(0);
});

test('coming back from Stripe still shows the "Tom will text you" message', async ({ page }) => {
  await openSite(page, { site: { formEndpoint: FORM_URL } });
  await page.goto('/?paid=1&session_id=cs_test_1');
  await expect(page.locator('#quote-dialog')).toContainText(/text you within one business day/i);
});
