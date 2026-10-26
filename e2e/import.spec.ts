import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { expect, test } from '@playwright/test';
import { openFresh, trackConsoleErrors } from './helpers';

/**
 * Import flow (D-027): upload the hand-built IFC, check the values read from it, place it at the
 * demo site (so the committed snapshot serves the data offline), and check the models rerun from
 * the imported building. Reset returns to the demo building. No report export here: it would call
 * the LLM on every run.
 */
const SAMPLE = fileURLToPath(new URL('../fixtures/import/synthetic-block.ifc', import.meta.url));

const state = <T>(page: Page, pick: string) =>
  page.evaluate((p) => {
    const s = (
      window as unknown as { __envelope: { getState: () => Record<string, unknown> } }
    ).__envelope.getState();
    return p.split('.').reduce<unknown>((o, k) => (o as Record<string, unknown> | null)?.[k], s);
  }, pick) as Promise<T>;

test('imports an IFC, places it and the models follow; reset restores the demo', async ({ page }) => {
  test.setTimeout(180_000);
  const errors = trackConsoleErrors(page);
  await openFresh(page);
  await page.getByTestId('ctl-ribbon-tab-project').click();
  await page.getByTestId('ctl-import-open').click();
  await expect(page.getByTestId('dialog-import')).toBeVisible();

  await page.getByTestId('ctl-import-file').setInputFiles(SAMPLE);
  await expect(page.getByTestId('import-file-summary')).toContainText('concrete 160 m³');
  await expect(page.getByTestId('ctl-import-floors')).toHaveValue('3');
  await expect(page.getByTestId('ctl-import-height')).toHaveValue('3.50');
  await expect(page.getByTestId('ctl-import-lat')).toHaveValue('18.520000');

  // Place at the demo plot instead (pasted Google Maps pair), so the run stays offline.
  await page.getByTestId('ctl-import-lat').fill('28.4060, 77.0850');
  await expect(page.getByTestId('ctl-import-lon')).toHaveValue('77.085');
  await page.getByTestId('ctl-import-label').fill('E2E plot');
  await expect(page.getByTestId('import-facts')).toContainText('Footprint 200 m²');
  await page.getByTestId('ctl-import-place').click();
  await expect(page.getByTestId('dialog-import')).toBeHidden();

  await page.waitForFunction(
    () => {
      const s = (
        window as unknown as { __envelope: { getState: () => { results: unknown; buildingPlaced: boolean } } }
      ).__envelope.getState();
      return s.results != null && s.buildingPlaced;
    },
    null,
    { timeout: 60_000 },
  );
  expect(await state<string>(page, 'building.name')).toBe('Synthetic office block');
  expect(await state<number>(page, 'results.baseline.quantities.concreteM3')).toBe(160);
  expect(await state<number>(page, 'assumptions.basements')).toBe(1);
  await expect(page.getByTestId('kpi-table')).toContainText('PM10');
  await expect(page.getByText('synthetic-block.ifc').first()).toBeVisible();

  // Reset to the demo building from the dialog.
  await page.getByTestId('ctl-import-open').click();
  await page.getByTestId('ctl-import-reset').click();
  await page.waitForFunction(
    () =>
      (
        window as unknown as { __envelope: { getState: () => { building: { name: string } } } }
      ).__envelope.getState().building.name === 'Office tower (demo)',
  );
  expect(await state<number | undefined>(page, 'assumptions.basements')).toBeUndefined();
  expect(errors).toEqual([]);
});

test('a Revit file shows the export-to-IFC guide instead of an error', async ({ page }) => {
  await openFresh(page);
  await page.getByTestId('ctl-ribbon-tab-project').click();
  await page.getByTestId('ctl-import-open').click();
  await page
    .getByTestId('ctl-import-file')
    .setInputFiles({ name: 'tower.rvt', mimeType: 'application/octet-stream', buffer: Buffer.from('RVT') });
  await expect(page.getByTestId('import-guide')).toContainText('Autodesk Revit');
  await expect(page.getByTestId('ctl-import-place')).toBeDisabled();
});
