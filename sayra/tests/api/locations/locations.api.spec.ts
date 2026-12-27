import request from 'supertest';
import app from '../../../src/app';
import {
  IRAN_CITIES,
  IRAN_PROVINCES,
  LocationsService,
} from '../../../src/modules/locations/locations.data';

describe('Locations API', () => {
  it('GET /api/v1/locations/provinces returns a list of Iran provinces', async () => {
    const res = await request(app).get('/api/v1/locations/provinces');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBe(31);
    expect(res.body.data.some((p: { slug: string }) => p.slug === 'tehran')).toBe(true);

    const returnedIds = new Set(res.body.data.map((p: { id: string }) => p.id));
    const newlyAddedProvinces = [
      'province_ardabil',
      'province_kurdistan',
      'province_sistan_and_baluchestan',
      'province_zanjan',
      'province_bushehr',
      'province_markazi',
      'province_lorestan',
      'province_golestan',
      'province_hamadan',
      'province_ilam',
      'province_qazvin',
      'province_semnan',
      'province_chaharmahal_and_bakhtiari',
      'province_kohgiluyeh_and_boyer_ahmad',
      'province_north_khorasan',
      'province_south_khorasan',
    ];
    for (const id of newlyAddedProvinces) {
      expect(returnedIds.has(id)).toBe(true);
    }
  });

  it('GET /api/v1/locations/major-cities returns the 10 major Iranian cities', async () => {
    const res = await request(app).get('/api/v1/locations/major-cities');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data).toHaveLength(10);
    expect(res.body.data.map((c: { id: string }) => c.id)).toEqual([
      'city_tehran',
      'city_mashhad',
      'city_isfahan',
      'city_karaj',
      'city_shiraz',
      'city_tabriz',
      'city_qom',
      'city_ahvaz',
      'city_kermanshah',
      'city_urmia',
    ]);
    for (const city of res.body.data) {
      expect(LocationsService.findProvinceById(city.provinceId)).toBeDefined();
      expect(typeof city.name).toBe('string');
      expect(typeof city.slug).toBe('string');
    }
  });

  it('GET /api/v1/locations/provinces/:id/cities returns cities for a valid province', async () => {
    const res = await request(app).get('/api/v1/locations/provinces/province_tehran/cities');

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
    expect(res.body.data.length).toBeGreaterThan(0);
    expect(res.body.data.some((c: { slug: string }) => c.slug === 'tehran')).toBe(true);
  });

  it('GET /api/v1/locations/provinces/:id/cities returns cities for newly added provinces', async () => {
    const ardabilRes = await request(app).get('/api/v1/locations/provinces/province_ardabil/cities');
    expect(ardabilRes.status).toBe(200);
    expect(ardabilRes.body.data.some((c: { name: string }) => c.name === 'اردبیل')).toBe(true);

    const kurdistanRes = await request(app).get('/api/v1/locations/provinces/province_kurdistan/cities');
    expect(kurdistanRes.status).toBe(200);
    expect(kurdistanRes.body.data.some((c: { name: string }) => c.name === 'سنندج')).toBe(true);

    const lorestanRes = await request(app).get('/api/v1/locations/provinces/province_lorestan/cities');
    expect(lorestanRes.status).toBe(200);
    expect(lorestanRes.body.data.some((c: { id: string }) => c.id === 'city_khorramabad')).toBe(true);
  });

  it('GET /api/v1/locations/provinces/:id/cities returns 404 for unknown province', async () => {
    const res = await request(app).get('/api/v1/locations/provinces/non_existent_province/cities');

    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('preserves all legacy province and city IDs for backwards compatibility', () => {
    const legacyProvinceIds = [
      'province_tehran',
      'province_isfahan',
      'province_fars',
      'province_khorasan_razavi',
      'province_east_azerbaijan',
      'province_west_azerbaijan',
      'province_alborz',
      'province_mazandaran',
      'province_gilan',
      'province_khuzestan',
      'province_kermanshah',
      'province_qom',
      'province_yazd',
      'province_kerman',
      'province_hormozgan',
    ];
    for (const id of legacyProvinceIds) {
      expect(LocationsService.findProvinceById(id)).toBeDefined();
    }

    const legacyCityIds = [
      'city_rey',
      'city_shemiranat',
      'city_najafabad',
      'city_shahinshahr',
      'city_neyshabur',
      'city_anzali',
      'city_shahriar',
      'city_bandar_abbas',
    ];
    for (const id of legacyCityIds) {
      expect(LocationsService.findCityById(id)).toBeDefined();
    }
    expect(LocationsService.findCityById('city_shahriar')?.provinceId).toBe('province_tehran');
  });

  it('maintains data integrity across all 31 provinces and all cities', () => {
    expect(IRAN_PROVINCES).toHaveLength(31);
    expect(IRAN_CITIES.length).toBeGreaterThanOrEqual(1250);

    const provinceIds = new Set(IRAN_PROVINCES.map((p) => p.id));
    const provinceSlugs = new Set(IRAN_PROVINCES.map((p) => p.slug));
    expect(provinceIds.size).toBe(IRAN_PROVINCES.length);
    expect(provinceSlugs.size).toBe(IRAN_PROVINCES.length);

    const cityIds = new Set(IRAN_CITIES.map((c) => c.id));
    const citySlugs = new Set(IRAN_CITIES.map((c) => c.slug));
    expect(cityIds.size).toBe(IRAN_CITIES.length);
    expect(citySlugs.size).toBe(IRAN_CITIES.length);

    const citiesByProvince = new Map<string, Set<string>>();
    for (const province of IRAN_PROVINCES) {
      expect(/[\u064a\u0643]/.test(province.name)).toBe(false);
      citiesByProvince.set(province.id, new Set());
    }

    for (const city of IRAN_CITIES) {
      expect(provinceIds.has(city.provinceId)).toBe(true);
      expect(/[\u064a\u0643]/.test(city.name)).toBe(false);
      const seenNames = citiesByProvince.get(city.provinceId)!;
      expect(seenNames.has(city.name)).toBe(false);
      seenNames.add(city.name);
    }

    for (const province of IRAN_PROVINCES) {
      expect(LocationsService.getCitiesByProvinceId(province.id).length).toBeGreaterThan(0);
    }
  });
});
