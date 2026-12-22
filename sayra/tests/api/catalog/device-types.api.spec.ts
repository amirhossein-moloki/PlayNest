/* eslint-disable @typescript-eslint/no-explicit-any */
import request from 'supertest';
import { Prisma } from '@prisma/client';
import app from '../../../src/app';
import { prisma } from '../../../src/config/prisma';
import { generateAccessToken } from '../../../src/modules/auth/auth.tokens';

jest.mock('../../../src/config/prisma', () => {
  const mockPrisma: any = {
    deviceCategory: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    deviceType: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    deviceCatalog: {
      create: jest.fn(),
      findUnique: jest.fn(),
      findMany: jest.fn(),
      count: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    platformAdmin: {
      findUnique: jest.fn(),
      findFirst: jest.fn(),
    },
    platformSetting: {
      findUnique: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
    },
    customerAccount: {
      findUnique: jest.fn(),
    },
  };
  mockPrisma.$transaction = jest.fn((fn: any) => fn(mockPrisma));
  return { prisma: mockPrisma };
});

jest.mock('../../../src/config/redis', () => ({
  redis: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
  },
  redisCluster: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
  },
  DEFAULT_REDIS_CLIENT: {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue('OK'),
    del: jest.fn().mockResolvedValue(1),
  },
}));

describe('Dynamic Device Categories & Device Types API Test Suite', () => {
  const adminId = 'clpa_test_admin_device_types_1';
  const managerUserId = 'cluser_test_manager_device_types_2';
  const pcCategoryId = 'cldevcat_pc_12345678901234';
  const ps5CategoryId = 'cldevcat_ps5_12345678901234';

  let adminToken: string;
  let managerToken: string;

  beforeAll(() => {
    adminToken = generateAccessToken({
      sessionId: 'sess_admin_device_types_1',
      actorId: adminId,
      actorType: 'PLATFORM_ADMIN',
      mfaVerified: true,
    });

    managerToken = generateAccessToken({
      sessionId: 'sess_manager_device_types_2',
      actorId: managerUserId,
      actorType: 'USER',
    });
  });

  beforeEach(() => {
    jest.clearAllMocks();

    (prisma.platformAdmin.findUnique as jest.Mock).mockResolvedValue({
      id: adminId,
      isActive: true,
      isSuperuser: true,
      totpEnabled: true,
      totpSetupCompleted: true,
      role: 'SUPERUSER',
    });

    (prisma.platformSetting.findUnique as jest.Mock).mockResolvedValue({
      id: 'default',
      maintenanceMode: false,
    });

    (prisma.user.findUnique as jest.Mock).mockResolvedValue({
      id: managerUserId,
      isActive: true,
      role: 'MANAGER',
    });
  });

  describe('1. Platform Admin Device Categories Management', () => {
    it('POST /api/v1/platform-admin/device-categories - creates a new category', async () => {
      const mockCreated = {
        id: 'cldevcat_sim_12345678901234',
        name: 'Racing Simulators',
        slug: 'racing-simulators',
        description: 'Motion rigs',
        icon: 'fa-car',
        isActive: true,
        sortOrder: 7,
        legacyStationType: null,
        _count: { deviceTypes: 0 },
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      (prisma.deviceCategory.create as jest.Mock).mockResolvedValue(mockCreated);

      const res = await request(app)
        .post('/api/v1/platform-admin/device-categories')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Racing Simulators',
          slug: 'racing-simulators',
          description: 'Motion rigs',
          icon: 'fa-car',
          sortOrder: 7,
          isActive: true,
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.name).toBe('Racing Simulators');
      expect(res.body.data.slug).toBe('racing-simulators');
      expect(res.body.data.sortOrder).toBe(7);
    });

    it('POST /api/v1/platform-admin/device-categories - returns 409 on duplicate slug', async () => {
      const p2002 = new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '5.22.0',
        meta: { target: ['slug'] },
      });
      (prisma.deviceCategory.create as jest.Mock).mockRejectedValue(p2002);

      const res = await request(app)
        .post('/api/v1/platform-admin/device-categories')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'PC Duplicate',
          slug: 'pc',
        });

      expect(res.status).toBe(409);
      expect(res.body.success).toBe(false);
    });

    it('POST /api/v1/platform-admin/device-categories - rejects non-admin user with 403', async () => {
      const res = await request(app)
        .post('/api/v1/platform-admin/device-categories')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({ name: 'Blocked Category' });

      expect(res.status).toBe(403);
      expect(prisma.deviceCategory.create).not.toHaveBeenCalled();
    });

    it('GET /api/v1/platform-admin/device-categories - lists categories sorted by sortOrder with counts', async () => {
      const mockList = [
        {
          id: pcCategoryId,
          name: 'PC',
          slug: 'pc',
          isActive: true,
          sortOrder: 1,
          _count: { deviceTypes: 3 },
        },
        {
          id: ps5CategoryId,
          name: 'PlayStation 5',
          slug: 'playstation-5',
          isActive: true,
          sortOrder: 3,
          _count: { deviceTypes: 2 },
        },
      ];

      (prisma.deviceCategory.findMany as jest.Mock).mockResolvedValue(mockList);
      (prisma.deviceCategory.count as jest.Mock).mockResolvedValue(2);

      const res = await request(app)
        .get('/api/v1/platform-admin/device-categories')
        .set('Authorization', `Bearer ${adminToken}`)
        .query({ page: 1, limit: 10, isActive: 'true' });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.data.data).toHaveLength(2);
      expect(res.body.data.data[0]._count.deviceTypes).toBe(3);
      expect(prisma.deviceCategory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        })
      );
    });

    it('GET /api/v1/platform-admin/device-categories/:id - returns category details with linked deviceTypes', async () => {
      const mockDetails = {
        id: ps5CategoryId,
        name: 'PlayStation 5',
        slug: 'playstation-5',
        isActive: true,
        sortOrder: 3,
        deviceTypes: [{ id: 'cldt_1', name: 'PS5 Pro', slug: 'ps5-pro', isActive: true }],
        _count: { deviceTypes: 1 },
      };

      (prisma.deviceCategory.findUnique as jest.Mock).mockResolvedValue(mockDetails);

      const res = await request(app)
        .get(`/api/v1/platform-admin/device-categories/${ps5CategoryId}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.deviceTypes).toHaveLength(1);
      expect(res.body.data.deviceTypes[0].name).toBe('PS5 Pro');
    });

    it('PATCH /api/v1/platform-admin/device-categories/:id - updates category fields', async () => {
      (prisma.deviceCategory.findUnique as jest.Mock).mockResolvedValue({ id: pcCategoryId, deviceTypes: [] });
      (prisma.deviceCategory.update as jest.Mock).mockResolvedValue({
        id: pcCategoryId,
        name: 'Gaming PCs',
        slug: 'pc',
        isActive: false,
        sortOrder: 10,
      });

      const res = await request(app)
        .patch(`/api/v1/platform-admin/device-categories/${pcCategoryId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'Gaming PCs', isActive: false, sortOrder: 10 });

      expect(res.status).toBe(200);
      expect(res.body.data.name).toBe('Gaming PCs');
      expect(res.body.data.isActive).toBe(false);
    });

    it('DELETE /api/v1/platform-admin/device-categories/:id - deletes category with no device types', async () => {
      (prisma.deviceCategory.findUnique as jest.Mock).mockResolvedValue({ id: pcCategoryId, deviceTypes: [] });
      (prisma.deviceType.count as jest.Mock).mockResolvedValue(0);
      (prisma.deviceCategory.delete as jest.Mock).mockResolvedValue({ id: pcCategoryId });

      const res = await request(app)
        .delete(`/api/v1/platform-admin/device-categories/${pcCategoryId}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(204);
      expect(prisma.deviceCategory.delete).toHaveBeenCalledWith({ where: { id: pcCategoryId } });
    });

    it('DELETE /api/v1/platform-admin/device-categories/:id - returns 409 when category has linked device types', async () => {
      (prisma.deviceCategory.findUnique as jest.Mock).mockResolvedValue({ id: ps5CategoryId, deviceTypes: [{ id: 'dt_1' }] });
      (prisma.deviceType.count as jest.Mock).mockResolvedValue(2);

      const res = await request(app)
        .delete(`/api/v1/platform-admin/device-categories/${ps5CategoryId}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(409);
      expect(res.body.success).toBe(false);
      expect(prisma.deviceCategory.delete).not.toHaveBeenCalled();
    });
  });

  describe('2. Platform Admin Device Types Management (with categoryId)', () => {
    it('POST /api/v1/platform-admin/catalog/device-types - creates a new device type with active categoryId', async () => {
      const mockCreated = {
        id: 'cldevicetype_12345678901234',
        name: 'Racing Simulator',
        slug: 'racing-simulator',
        description: 'Motion rig with steering wheel & pedals',
        icon: 'fa-gamepad-steering',
        categoryId: pcCategoryId,
        category: { id: pcCategoryId, name: 'PC', slug: 'pc', icon: null, isActive: true, sortOrder: 1, legacyStationType: 'PC' },
        isActive: true,
        extraControllerEnabled: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      (prisma.deviceCategory.findUnique as jest.Mock).mockResolvedValue({ id: pcCategoryId, isActive: true });
      (prisma.deviceType.create as jest.Mock).mockResolvedValue(mockCreated);

      const res = await request(app)
        .post('/api/v1/platform-admin/catalog/device-types')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Racing Simulator',
          slug: 'racing-simulator',
          description: 'Motion rig with steering wheel & pedals',
          icon: 'fa-gamepad-steering',
          categoryId: pcCategoryId,
          isActive: true,
        });

      expect(res.status).toBe(201);
      expect(res.body.success).toBe(true);
      expect(res.body.data.categoryId).toBe(pcCategoryId);
      expect(res.body.data.category.name).toBe('PC');
      expect(res.body.data.category.slug).toBe('pc');
    });

    it('POST /api/v1/platform-admin/catalog/device-types - rejects inactive categoryId with 400', async () => {
      (prisma.deviceCategory.findUnique as jest.Mock).mockResolvedValue({ id: pcCategoryId, isActive: false });

      const res = await request(app)
        .post('/api/v1/platform-admin/catalog/device-types')
        .set('Authorization', `Bearer ${adminToken}`)
        .send({
          name: 'Inactive Category Type',
          categoryId: pcCategoryId,
        });

      expect(res.status).toBe(400);
      expect(prisma.deviceType.create).not.toHaveBeenCalled();
    });

    it('POST /api/v1/platform-admin/catalog/device-types - rejects non-admin credentials', async () => {
      const res = await request(app)
        .post('/api/v1/platform-admin/catalog/device-types')
        .set('Authorization', `Bearer ${managerToken}`)
        .send({
          name: 'Unauthorized Type',
          categoryId: pcCategoryId,
        });

      expect(res.status).toBe(403);
      expect(prisma.deviceType.create).not.toHaveBeenCalled();
    });

    it('GET /api/v1/platform-admin/catalog/device-types - lists device types with category details', async () => {
      const mockList = [
        {
          id: 'cldevicetype_1',
          name: 'PlayStation 5 Pro',
          slug: 'playstation-5-pro',
          categoryId: ps5CategoryId,
          category: { id: ps5CategoryId, name: 'PlayStation 5', slug: 'playstation-5', icon: null },
          isActive: true,
          _count: { deviceCatalogs: 2, stations: 5 },
        },
      ];

      (prisma.deviceType.findMany as jest.Mock).mockResolvedValue(mockList);
      (prisma.deviceType.count as jest.Mock).mockResolvedValue(1);

      const res = await request(app)
        .get('/api/v1/platform-admin/catalog/device-types')
        .set('Authorization', `Bearer ${adminToken}`)
        .query({ page: 1, limit: 10, categoryId: ps5CategoryId });

      expect(res.status).toBe(200);
      expect(res.body.data.data).toHaveLength(1);
      expect(res.body.data.data[0].category.name).toBe('PlayStation 5');
    });

    it('PATCH /api/v1/platform-admin/catalog/device-types/:id - updates device type and validates new categoryId', async () => {
      const targetId = 'cldevicetype_12345678901234';
      (prisma.deviceType.findUnique as jest.Mock).mockResolvedValue({ id: targetId });
      (prisma.deviceCategory.findUnique as jest.Mock).mockResolvedValue({ id: ps5CategoryId, isActive: true });
      (prisma.deviceType.update as jest.Mock).mockResolvedValue({
        id: targetId,
        name: 'PS5 Slim',
        slug: 'ps5-slim',
        categoryId: ps5CategoryId,
        category: { id: ps5CategoryId, name: 'PlayStation 5', slug: 'playstation-5', icon: null },
        isActive: true,
      });

      const res = await request(app)
        .patch(`/api/v1/platform-admin/catalog/device-types/${targetId}`)
        .set('Authorization', `Bearer ${adminToken}`)
        .send({ name: 'PS5 Slim', slug: 'ps5-slim', categoryId: ps5CategoryId });

      expect(res.status).toBe(200);
      expect(res.body.data.categoryId).toBe(ps5CategoryId);
    });

    it('DELETE /api/v1/platform-admin/catalog/device-types/:id - deletes device type', async () => {
      const targetId = 'cldevicetype_12345678901234';
      (prisma.deviceType.findUnique as jest.Mock).mockResolvedValue({ id: targetId });
      (prisma.deviceType.delete as jest.Mock).mockResolvedValue({ id: targetId });

      const res = await request(app)
        .delete(`/api/v1/platform-admin/catalog/device-types/${targetId}`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(204);
      expect(prisma.deviceType.delete).toHaveBeenCalledWith({ where: { id: targetId } });
    });
  });

  describe('3. Public & Gaming Center Manager Catalog Endpoints', () => {
    it('GET /api/v1/catalog/device-categories - returns only active categories sorted by sortOrder', async () => {
      const mockCategories = [
        { id: pcCategoryId, name: 'PC', slug: 'pc', isActive: true, sortOrder: 1, _count: { deviceTypes: 2 } },
        { id: ps5CategoryId, name: 'PlayStation 5', slug: 'playstation-5', isActive: true, sortOrder: 3, _count: { deviceTypes: 1 } },
      ];

      (prisma.deviceCategory.findMany as jest.Mock).mockResolvedValue(mockCategories);
      (prisma.deviceCategory.count as jest.Mock).mockResolvedValue(2);

      const res = await request(app).get('/api/v1/catalog/device-categories').query({ isActive: 'false' });

      expect(res.status).toBe(200);
      expect(res.body.data.data).toHaveLength(2);
      expect(prisma.deviceCategory.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ isActive: true }),
          orderBy: [{ sortOrder: 'asc' }, { createdAt: 'asc' }],
        })
      );
    });

    it('GET /api/v1/catalog/device-types - returns active device types with category info', async () => {
      const mockList = [
        {
          id: 'cldevicetype_1',
          name: 'PlayStation 5',
          slug: 'playstation-5',
          categoryId: ps5CategoryId,
          category: { id: ps5CategoryId, name: 'PlayStation 5', slug: 'playstation-5', icon: null },
          isActive: true,
        },
      ];

      (prisma.deviceType.findMany as jest.Mock).mockResolvedValue(mockList);
      (prisma.deviceType.count as jest.Mock).mockResolvedValue(1);

      const res = await request(app)
        .get('/api/v1/catalog/device-types')
        .query({ categoryId: ps5CategoryId });

      expect(res.status).toBe(200);
      expect(res.body.data.data[0].category.slug).toBe('playstation-5');
    });
  });
});
