/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, jest } from '@jest/globals';
import {
  gamingCenterSlugSchema,
  generateUniqueGamingCenterSlug,
  normalizeGamingCenterSlug,
  recordGamingCenterSlugChange,
} from '../../../src/common/utils/gamingCenterSlug';

describe('gamingCenterSlug utilities', () => {
  describe('normalizeGamingCenterSlug', () => {
    it('generates clean Persian slugs without random suffixes', () => {
      expect(normalizeGamingCenterSlug('گیمنت اینفرنو')).toBe('گیمنت-اینفرنو');
      expect(normalizeGamingCenterSlug('گیم‌نت الماس نور')).toBe('گیم-نت-الماس-نور');
      expect(normalizeGamingCenterSlug('گیم نت آریا ۲')).toBe('گیم-نت-آریا-2');
      expect(normalizeGamingCenterSlug('كافه گيم يک')).toBe('کافه-گیم-یک');
      expect(normalizeGamingCenterSlug('Play Zone Tajrish')).toBe('play-zone-tajrish');
      expect(normalizeGamingCenterSlug('!!!')).toBe('');
    });
  });

  describe('gamingCenterSlugSchema', () => {
    it('accepts valid Persian, English, and mixed slugs and normalizes Arabic variants/digits/ZWNJ', () => {
      expect(gamingCenterSlugSchema.parse('گیمنت-اینفرنو')).toBe('گیمنت-اینفرنو');
      expect(gamingCenterSlugSchema.parse('گیم-نت-آریا-2')).toBe('گیم-نت-آریا-2');
      expect(gamingCenterSlugSchema.parse('گیم‌نت-اینفرنو')).toBe('گیم-نت-اینفرنو');
      expect(gamingCenterSlugSchema.parse('گیمنت-اینفرنو-۲')).toBe('گیمنت-اینفرنو-2');
      expect(gamingCenterSlugSchema.parse('play-zone-tajrish')).toBe('play-zone-tajrish');
      expect(gamingCenterSlugSchema.parse('گیمنت-VIP')).toBe('گیمنت-vip');
    });

    it('rejects too-short, leading/trailing hyphens, double hyphens, spaces, and punctuation', () => {
      for (const bad of ['ا', '-گیمنت', 'گیمنت-', 'گیمنت--اینفرنو', 'گیمنت اینفرنو', 'گیمنت/اینفرنو', 'bad!slug']) {
        const res = gamingCenterSlugSchema.safeParse(bad);
        expect(res.success).toBe(false);
      }
    });
  });

  describe('generateUniqueGamingCenterSlug', () => {
    it('returns the clean base slug when no duplicate exists', async () => {
      const tx = {
        gamingCenter: {
          findMany: jest.fn(async () => []),
        },
        gamingCenterSlugHistory: {
          findMany: jest.fn(async () => []),
        },
      };

      const slug = await generateUniqueGamingCenterSlug('گیمنت اینفرنو', tx);
      expect(slug).toBe('گیمنت-اینفرنو');
    });

    it('appends -2 when the base slug already exists in gamingCenter', async () => {
      const tx = {
        gamingCenter: {
          findMany: jest.fn(async () => [{ slug: 'گیمنت-اینفرنو' }]),
        },
        gamingCenterSlugHistory: {
          findMany: jest.fn(async () => []),
        },
      };

      const slug = await generateUniqueGamingCenterSlug('گیمنت اینفرنو', tx);
      expect(slug).toBe('گیمنت-اینفرنو-2');
    });

    it('appends -3 when base and -2 already exist across gamingCenter and gamingCenterSlugHistory', async () => {
      const tx = {
        gamingCenter: {
          findMany: jest.fn(async () => [{ slug: 'گیمنت-اینفرنو' }]),
        },
        gamingCenterSlugHistory: {
          findMany: jest.fn(async () => [{ slug: 'گیمنت-اینفرنو-2' }]),
        },
      };

      const slug = await generateUniqueGamingCenterSlug('گیمنت اینفرنو', tx);
      expect(slug).toBe('گیمنت-اینفرنو-3');
    });

    it('supports fallback findUnique probing when findMany is not defined on mock', async () => {
      const taken = new Set(['گیمنت-اینفرنو', 'گیمنت-اینفرنو-2']);
      const tx = {
        gamingCenter: {
          findUnique: jest.fn(async ({ where }: any) =>
            taken.has(where.slug) ? { id: 'existing' } : null
          ),
        },
      };

      const slug = await generateUniqueGamingCenterSlug('گیمنت اینفرنو', tx);
      expect(slug).toBe('گیمنت-اینفرنو-3');
    });
  });

  describe('recordGamingCenterSlugChange', () => {
    it('removes stale history matching newSlug and upserts oldSlug', async () => {
      const client = {
        gamingCenterSlugHistory: {
          deleteMany: jest.fn<any>(async () => ({ count: 1 })),
          upsert: jest.fn<any>(async () => ({ id: 'hist_1' })),
        },
      };

      await recordGamingCenterSlugChange(client, 'gc_1', 'گیمنت-اینفرنو-atg2', 'گیمنت-اینفرنو');

      expect(client.gamingCenterSlugHistory.deleteMany).toHaveBeenCalledWith({
        where: { slug: 'گیمنت-اینفرنو' },
      });
      expect(client.gamingCenterSlugHistory.upsert).toHaveBeenCalledWith({
        where: { slug: 'گیمنت-اینفرنو-atg2' },
        update: { gamingCenterId: 'gc_1' },
        create: { gamingCenterId: 'gc_1', slug: 'گیمنت-اینفرنو-atg2' },
      });
    });
  });
});
