import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { SiteData } from '@envelope/data';
import type { BuildingSpec } from '@envelope/models';
import { Engine, NO_MITIGATIONS, defaultAssumptions } from '@envelope/models';
import { TABLE_ORDER, templateNarrative, validateNarrative } from '@envelope/report';
import { describe, expect, it } from 'vitest';
import { delta } from './kpis';
import { buildPayload } from './payload';

const fx = (f: string) =>
  JSON.parse(readFileSync(resolve(__dirname, '../../../../fixtures/demo', f), 'utf8'));
const spec = fx('building.json') as BuildingSpec;
const weather = fx('weather.json').data.series;
const air = fx('airQuality.json').data;
const engine = new Engine({ spec, weatherYear: 2025, weather: weather.values, air: air.values, osm: null });
const mitigations = {
  ...NO_MITIGATIONS,
  sprinkling: true,
  windBarriers: true,
  coverStockpiles: true,
  greenNetting: true,
  wheelWashing: true,
};
const input = {
  assumptions: defaultAssumptions(),
  programmeOverride: null,
  constructionMonth: 7,
  dayOfMonth: 15,
  hour: 14,
};
const results = {
  baseline: engine.run({ ...input, mitigations: NO_MITIGATIONS }),
  mitigated: engine.run({ ...input, mitigations }),
};
const siteData = { weatherYear: 2025, weather, airQuality: air, provenance: {} } as unknown as SiteData;
const payload = buildPayload({
  results,
  mitigations,
  assumptions: {},
  siteData,
  projectName: 'Test',
  title: 'Test',
  company: 'Test',
  preparedBy: 'Test',
});
const table = (id: string) => payload.tables.find((t) => t.id === id)!;

describe('report payload on the 2025 demo snapshot', () => {
  it('numbers tables in the order they appear in the report', () => {
    expect(payload.tables.map((t) => t.id)).toEqual(TABLE_ORDER);
  });

  it('splits site diesel into plant, DG sets and site vehicles that add up to Scope 1', () => {
    const rows = table('ghg').rows;
    const v = (label: string) => Number(rows.find((r) => r[0] === label)![1]!.replace(/,/g, ''));
    // 48,000 L plant + 50,400 L DG + 44 L haul at 2.68 kgCO2/L: 128.6 + 135.1 + 0.1 = 263.8 t
    expect(v('A5 diesel, construction plant')).toBe(129);
    expect(v('A5 diesel, DG sets for site power')).toBe(135);
    expect(v('A5 diesel, haul vehicles on site')).toBe(0);
    expect(table('ghg').note).toContain('50,400 L of diesel in Scope 1, so Scope 2 is 0');
  });

  it('states the selected hour and the working-hour denominator of heat-stress hours', () => {
    const note = table('kpi').note!;
    expect(note).toContain('15 Jul 2025, 14:00 IST');
    expect(note).toContain(
      `of ${new Intl.NumberFormat('en-IN').format(results.baseline.heat.workingHours)} h`,
    );
  });

  it('reports PM10 by source, summing to the total', () => {
    const rows = table('dustSources').rows;
    const sum = rows.slice(0, -1).reduce((s, r) => s + Number(r[1]), 0);
    expect(sum).toBeCloseTo(results.baseline.dust.totalPm10T, 1);
  });

  it('keeps every sentence of the template narrative through the number validator', () => {
    const { dropped } = validateNarrative(templateNarrative(payload), payload);
    expect(dropped).toEqual([]);
  });
});

describe('delta', () => {
  it('shows no percentage when both values round to zero', () => {
    expect(delta(0.02, 0.01, 1)).toEqual({ abs: '0', pct: '–' });
    expect(delta(104.6, 51.7, 1).pct).toBe('−51%');
  });
});
