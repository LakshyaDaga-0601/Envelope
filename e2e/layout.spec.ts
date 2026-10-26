import { expect, test } from '@playwright/test';
import { openFresh } from './helpers';

/**
 * Responsive layout (D-028): below 1,760 px the Inspector becomes the Indicators dropdown, below
 * 1,440 px Layers does too, and the map takes the width they leave.
 */
test.describe('compact layout (125% zoom on a 1920 px screen)', () => {
  test.use({ viewport: { width: 1536, height: 864 } });

  test('Indicators dropdown opens over the map, scrolls, and closes with Escape', async ({ page }) => {
    await openFresh(page);
    await expect(page.getByTestId('panel-inspector')).toBeHidden();
    await expect(page.getByTestId('panel-left')).toBeVisible();
    const map = await page.getByTestId('panel-viewport').boundingBox();
    expect(map!.width).toBeGreaterThan(1050);
    const bar = await page.evaluate(() => {
      const el = document.querySelector('[data-testid="panel-viewport"]')!.previousElementSibling!;
      return el.scrollWidth - el.clientWidth;
    });
    expect(bar).toBe(0);

    await page.getByTestId('ctl-inspector-toggle').click();
    // Hovering the toggle shows its tooltip; Escape must still close the dropdown.
    await page.getByTestId('ctl-inspector-toggle').hover();
    await page.waitForTimeout(800);
    await expect(page.getByTestId('sheet-inspector')).toBeVisible();
    await expect(page.getByTestId('ctl-show-baseline')).toBeVisible();
    const scroll = await page
      .getByTestId('panel-inspector')
      .evaluate((el) => [el.scrollHeight, el.clientHeight] as const);
    expect(scroll[0]).toBeGreaterThan(scroll[1]);
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('sheet-inspector')).toBeHidden();
  });
});

test.describe('narrow layout (small laptop)', () => {
  test.use({ viewport: { width: 1366, height: 700 } });

  test('Layers dropdown toggles with L', async ({ page }) => {
    await openFresh(page);
    await expect(page.getByTestId('panel-left')).toBeHidden();
    await page.keyboard.press('l');
    await expect(page.getByTestId('sheet-layers')).toBeVisible();
    await expect(page.getByTestId('ctl-layer-dust')).toBeVisible();
    await page.getByTestId('ctl-layers-toggle').click();
    await expect(page.getByTestId('sheet-layers')).toBeHidden();
  });
});
