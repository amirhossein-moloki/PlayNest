/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

const mockUserDelegate: any = { findFirst: jest.fn() };

jest.mock('../../../../src/config/prisma', () => ({
  prisma: { user: mockUserDelegate },
}));

jest.mock('../../../../src/common/middleware/auth', () => ({
  invalidateActorCache: jest.fn(async () => undefined),
}));

jest.mock('../../../../src/common/utils/tenantCache', () => ({
  invalidateTenantCache: jest.fn(async () => undefined),
}));

jest.mock('../../../../src/common/utils/publicCache', () => ({
  invalidateAllPublicDiscoveryCaches: jest.fn(async () => undefined),
}));

jest.mock('../../../../src/modules/integrations/outbox.service', () => ({
  recordGamingCenterChangeEvent: jest.fn(async () => undefined),
}));

jest.mock('../../../../src/modules/audit/audit.station', () => ({
  auditService: {
    recordLog: jest.fn(async () => undefined),
    log: jest.fn(),
  },
}));

jest.mock('../../../../src/modules/platform-admin/platform-admin.repo', () => ({
  PlatformAdminRepo: {
    findUserById: jest.fn(),
    updateUser: jest.fn(),
  },
}));

import { PlatformAdminStation } from '../../../../src/modules/platform-admin/platform-admin.station';
import { PlatformAdminRepo } from '../../../../src/modules/platform-admin/platform-admin.repo';
import {
  createPlatformUserSchema,
  updatePlatformUserSchema,
} from '../../../../src/modules/platform-admin/platform-admin.validators';

const repoMock: any = PlatformAdminRepo;

const buildUser = (overrides: Record<string, unknown> = {}) => ({
  id: 'user-1',
  gamingCenterId: 'gc-1',
  fullName: 'مدیر تست',
  phone: '09990000000',
  email: null,
  ...overrides,
});

describe('platform-admin phone validators', () => {
  it('normalizes domestic, Persian-digit and dashed formats to +98', () => {
    const parse = (phone: string) =>
      updatePlatformUserSchema.parse({ params: { id: 'u-1' }, body: { phone } }).body.phone;

    expect(parse('09123456789')).toBe('+989123456789');
    expect(parse('۰۹۱۲۳۴۵۶۷۸۹')).toBe('+989123456789');
    expect(parse('0912-345-6789')).toBe('+989123456789');
    expect(parse('+989123456789')).toBe('+989123456789');
  });

  it('rejects garbage input instead of storing it', () => {
    expect(() =>
      updatePlatformUserSchema.parse({ params: { id: 'u-1' }, body: { phone: 'phone-please' } })
    ).toThrow();
  });

  it('normalizes phone on user creation as well', () => {
    const parsed = createPlatformUserSchema.parse({
      body: {
        gamingCenterId: 'gc-1',
        firstName: 'علی',
        lastName: 'محمدی',
        phone: '۰۹۱۲۳۴۵۶۷۸۹',
      },
    });
    expect(parsed.body.phone).toBe('+989123456789');
  });
});

describe('PlatformAdminStation.updateUser phone change', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockUserDelegate.findFirst.mockResolvedValue(null);
    repoMock.updateUser.mockImplementation(async (_id: string, data: Record<string, unknown>) => ({
      ...buildUser(),
      ...data,
    }));
  });

  it('stores the canonical +98 form and clears phoneVerifiedAt when the number changes', async () => {
    repoMock.findUserById.mockResolvedValue(buildUser());

    await PlatformAdminStation.updateUser(
      'user-1',
      { phone: '۰۹۱۲۳۴۵۶۷۸۹' } as any,
      { id: 'pa-1' }
    );

    expect(mockUserDelegate.findFirst).toHaveBeenCalledWith({
      where: {
        gamingCenterId: 'gc-1',
        phone: { in: expect.arrayContaining(['+989123456789', '09123456789']) },
        id: { not: 'user-1' },
      },
    });
    expect(repoMock.updateUser).toHaveBeenCalledWith('user-1', {
      phone: '+989123456789',
      phoneVerifiedAt: null,
    });
  });

  it('treats the same number in another format as unchanged', async () => {
    repoMock.findUserById.mockResolvedValue(buildUser({ phone: '+989123456789' }));

    await PlatformAdminStation.updateUser(
      'user-1',
      { phone: '09123456789' } as any,
      { id: 'pa-1' }
    );

    expect(mockUserDelegate.findFirst).not.toHaveBeenCalled();
    expect(repoMock.updateUser).toHaveBeenCalledWith('user-1', {});
  });

  it('rejects a duplicate number stored in a legacy format', async () => {
    repoMock.findUserById.mockResolvedValue(buildUser({ phone: '09990000000' }));
    mockUserDelegate.findFirst.mockResolvedValue({ id: 'other-user', phone: '09121111111' });

    await expect(
      PlatformAdminStation.updateUser(
        'user-1',
        { phone: '09121111111' } as any,
        { id: 'pa-1' }
      )
    ).rejects.toThrow('already exists in this gaming center');

    expect(repoMock.updateUser).not.toHaveBeenCalled();
  });
});
