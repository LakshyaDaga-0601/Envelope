import { describe, expect, it } from 'vitest';
import { getSiteData, isDemoSite } from './siteData';

describe('site data and the demo snapshot', () => {
  it('treats only points within 1 km of the demo plot as the demo site', () => {
    expect(isDemoSite(28.406, 77.085)).toBe(true);
    expect(isDemoSite(28.412, 77.085)).toBe(true); // ~670 m north
    expect(isDemoSite(28.451, 77.085)).toBe(false); // ~5 km north
    expect(isDemoSite(13.08, 80.27)).toBe(false); // Chennai
  });

  it('offline, another city gets "unavailable" instead of the Gurugram snapshot', async () => {
    const d = await getSiteData(13.08, 80.27, 2025, { offline: true });
    expect(d.weather).toBeNull();
    expect(d.provenance.weather.status).toBe('unavailable');
    expect(d.provenance.osm.status).toBe('unavailable');
  });

  it('offline, the demo site still runs from cache or the committed snapshot', async () => {
    const d = await getSiteData(28.406, 77.085, 2025, { offline: true });
    expect(d.weather?.values.temperature_2m).toHaveLength(8760);
    expect(['cached', 'snapshot']).toContain(d.provenance.weather.status);
  });
});
